import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeDashboard } from '../src/summary';

test('summarizes usage by model, source, project and day', () => {
  const now = new Date(2026, 11, 12, 12, 0, 0).getTime();
  const dashboard = {
    updatedAtMs: now,
    requests: [
      {
        id: 'r1',
        timestampMs: now - 1000,
        model: 'Gemini 4 Carbon',
        source: 'app',
        projectName: 'extensor',
        inputTokens: 100,
        cacheReadTokens: 50,
        outputTokens: 25
      },
      {
        id: 'r2',
        timestampMs: now,
        model: 'Claude Sonnet',
        source: 'cli',
        projectName: 'extensor',
        inputTokens: 200,
        cacheReadTokens: 0,
        outputTokens: 40,
        status: 'error',
        error: 'rate limited'
      }
    ]
  };

  const summary = summarizeDashboard(dashboard, { now });
  assert.equal(summary.totalRequests, 2);
  assert.equal(summary.totalErrors, 1);
  assert.equal(summary.inputTokens, 300);
  assert.equal(summary.cacheReadTokens, 50);
  assert.equal(summary.outputTokens, 65);
  assert.equal(summary.totalTokens, 415);
  assert.equal(summary.cacheHitRate, 50 / 350);
  assert.equal(summary.errorRate, 0.5);
  assert.deepEqual(summary.sources.map(item => item.id), ['cli', 'app']);
  assert.equal(summary.models[0].model, 'Claude Sonnet');
  assert.equal(summary.projects[0].name, 'extensor');
  assert.equal(summary.recent[0].status, 'error');
  assert.deepEqual(summary.days, [{
    date: '2026-12-12',
    requests: 2,
    tokens: 415,
    inputTokens: 300,
    cacheReadTokens: 50,
    outputTokens: 65,
    errors: 1
  }]);
  assert.equal(summary.ranges?.today.totalRequests, 2);
  assert.equal(summary.ranges?.['7d'].totalTokens, 415);
  assert.equal(summary.ranges?.all.totalTokens, 415);
  assert.ok(Array.isArray(summary.todayHours) && summary.todayHours.length >= 13);
  assert.equal(summary.todayHours[11].tokens, 175);
  assert.equal(summary.todayHours[12].tokens, 240);
});

test('splits all, 7d, and today range summaries in one pass', () => {
  const now = new Date(2026, 11, 12, 15, 30, 0).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  const dashboard = {
    updatedAtMs: now,
    requests: [
      { id: 'old', timestampMs: now - 10 * dayMs, model: 'm-old', source: 'app', inputTokens: 100, outputTokens: 20 },
      { id: 'mid', timestampMs: now - 3 * dayMs, model: 'm-7d', source: 'codex', inputTokens: 200, outputTokens: 50 },
      { id: 'now', timestampMs: now - 60_000, model: 'm-today', source: 'claude-code', inputTokens: 300, cacheReadTokens: 100, outputTokens: 80 }
    ]
  };
  const summary = summarizeDashboard(dashboard, { now });
  assert.equal(summary.ranges?.all.totalRequests, 3);
  assert.equal(summary.ranges?.all.totalTokens, 850);
  assert.equal(summary.ranges?.['7d'].totalRequests, 2);
  assert.equal(summary.ranges?.['7d'].totalTokens, 730);
  assert.equal(summary.ranges?.today.totalRequests, 1);
  assert.equal(summary.ranges?.today.totalTokens, 480);
  assert.equal(summary.ranges?.today.models[0].model, 'm-today');
});

for (const [day, instants, expected] of /** @type {const} */ ([
  ['2026-03-08', ['01:30-05:00', '03:30-04:00', '12:30-04:00', '23:59-04:00'],
    [['01:00', 1, 1], ['03:00', 1, 2], ['12:00', 1, 3], ['23:00', 1, 4]]],
  ['2026-11-01', ['01:30-04:00', '01:30-05:00', '12:30-05:00', '23:59-05:00'],
    [['01:00', 2, 3], ['12:00', 1, 3], ['23:00', 1, 4]]]
])) {
  test('F14 New York local hours and day totals on ' + day, t => {
    const original = process.env.TZ;
    t.after(() => {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    });
    process.env.TZ = 'America/New_York';
    const requests = instants.map((time, i) => ({
      timestampMs: Date.parse(day + 'T' + time), inputTokens: i + 1
    }));
    const now = new Date(day + 'T23:59:59').getTime();
    const summary = summarizeDashboard({ requests: [...requests,
      { timestampMs: now + 1000, inputTokens: 100 }
    ] }, { now });
    const hours = summary.todayHours ?? [];
    assert.deepEqual(hours.filter(h => h.requests).map(h => [h.hour, h.requests, h.tokens]), expected);
    assert.equal(hours.length, 24);
    assert.equal(hours[2].requests, 0);
    assert.equal(summary.ranges?.today.totalTokens, 10);
    assert.equal(hours.reduce((sum, h) => sum + h.tokens, 0), summary.ranges?.today.totalTokens);
    assert.equal(summary.ranges?.today.totalRequests, 4);
  });
}

test('handles an empty dashboard', () => {
  const summary = summarizeDashboard({ requests: [] }, { now: 1 });
  assert.equal(summary.totalRequests, 0);
  assert.equal(summary.totalTokens, 0);
  assert.equal(summary.cacheHitRate, null);
  assert.deepEqual(summary.models, []);
  assert.deepEqual(summary.days, []);
});

test('cache reuse distinguishes output-only ranges from zero hits and weights eligible tokens', () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const day = 24 * 60 * 60 * 1000;
  const summary = summarizeDashboard({ requests: [
    { id: 'old', timestampMs: now - 10 * day, inputTokens: 100, cacheReadTokens: 300, outputTokens: 50 },
    { id: 'miss', timestampMs: now - day, inputTokens: 100, cacheReadTokens: 0 },
    { id: 'output', timestampMs: now, outputTokens: 10 }
  ] }, { now });
  assert.equal(summary.ranges?.today.cacheHitRate, null);
  assert.equal(summary.ranges?.['7d'].cacheHitRate, 0);
  assert.equal(summary.ranges?.all.cacheHitRate, 300 / 500);
});
