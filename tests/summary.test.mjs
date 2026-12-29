import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeDashboard, summarizeRecords } from '../src/summary';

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
  assert.equal('aborted' in summary.todayHours[12], false);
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
  assert.deepEqual(summary.historyDays, []);
  assert.ok(summary.ranges);
  for (const bucket of Object.values(summary.ranges)) {
    assert.equal(bucket.totalAborted, 0);
    assert.deepEqual(bucket.recentErrors, []);
  }
});

test('card breakdowns reconcile per range and count an aborted error only once', () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const day = 86400000;
  const codex = { agent: 'codex', model: 'main', projectName: 'one' };
  const summary = summarizeDashboard({ requests: [
    { ...codex, timestampMs: now - 10 * day, inputTokens: 1, cacheReadTokens: 2, outputTokens: 3,
      status: 'error', aborted: true },
    { ...codex, timestampMs: now, inputTokens: 4, cacheReadTokens: 5, outputTokens: 6, aborted: true },
    { source: 'cli', timestampMs: now - day, model: 'other', projectName: 'two', inputTokens: 1,
      outputTokens: 8, status: 'failed', aborted: 'true' },
    { ...codex, timestampMs: now - 1000, inputTokens: 10, cacheReadTokens: 20, outputTokens: 30,
      status: 'error', aborted: true }
  ] }, { now });
  assert.ok(summary.ranges);
  const { all, '7d': week, today } = summary.ranges;
  assert.equal(summary.totalAborted, 2);
  assert.deepEqual([all, week, today].map(range => [
    range.totalRequests, range.totalErrors, range.totalAborted, range.errorRate
  ]), [[4, 3, 2, 3 / 4], [3, 2, 1, 2 / 3], [2, 1, 1, 1 / 2]]);
  for (const range of [all, week, today]) {
    for (const group of [range.sources, range.models, range.projects]) {
      const details = group.map(row => [
        row.requests, row.errors, row.aborted, row.inputTokens, row.cacheReadTokens, row.outputTokens, row.tokens
      ]);
      assert.deepEqual(details[0], range === all ? [3, 2, 2, 15, 27, 39, 81] : [2, 1, 1, 14, 25, 36, 75]);
      assert.deepEqual(details.slice(1), range === today ? [] : [[1, 1, 0, 1, 0, 8, 9]]);
    }
    assert.deepEqual(range.recentErrors, range.recent.filter(row => row.status === 'error'));
    assert.equal('aborted' in range.recent[0], false);
    assert.equal(range.recent[1].aborted, true);
  }
  assert.equal('aborted' in all.recentErrors[1], false);
  assert.deepEqual(summary.historyDays.map(day => day.aborted), [1, undefined, 1]);
  assert.equal('aborted' in week.days[0], false);
  assert.equal(today.days[0].aborted, 1);
  assert.equal(summary.todayHours?.[11].aborted, 1);
  assert.equal(summary.todayHours?.[12].aborted, undefined);
});

test('recent errors have an independent limit and exclude raw failure and path details', () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const failure = { source: 'codex', error: 'private error', projectPath: '/private/path',
    model: 'main', id: 'private id', sessionId: 'private session', outputTokens: 4 };
  const requests = [
    { ...failure, timestampMs: now - 3000, projectName: 'one', aborted: true },
    { ...failure, timestampMs: now - 4000, projectName: 'older' },
    { timestampMs: now },
    { ...failure, timestampMs: now - 2000 },
    { timestampMs: now - 1000 }
  ];
  const summary = summarizeDashboard({ requests }, { now, recentLimit: 2 });
  assert.ok(summary.ranges);
  for (const range of [summary, ...Object.values(summary.ranges)]) {
    assert.deepEqual(range.recent.map(row => row.status), ['ok', 'ok']);
    assert.deepEqual(range.recentErrors, [
      { timestampMs: now - 2000, source: 'Codex', model: 'main', project: 'Unattributed', tokens: 4, status: 'error' },
      { timestampMs: now - 3000, source: 'Codex', model: 'main', project: 'one', tokens: 4,
        status: 'error', aborted: true }
    ]);
  }
  const disabled = summarizeDashboard({ requests }, { now, recentLimit: 0 });
  assert.deepEqual(disabled.recent, []);
  assert.deepEqual(disabled.recentErrors, []);
  assert.equal(disabled.totalErrors, 3);
});

test('unknown source names stay distinct from object properties and empty names have fallbacks', () => {
  const { sources, projects, models } = summarizeDashboard({ requests: [
    { source: '__proto__', inputTokens: 4 }, { source: 'constructor', inputTokens: 3 },
    { source: 'toString', inputTokens: 2 }, { inputTokens: 1 }
  ] });
  assert.deepEqual(sources.map(row => [row.id, row.label]), [
    ['__proto__', '__proto__'], ['constructor', 'constructor'], ['toString', 'toString'], ['unknown', 'unknown']
  ]);
  assert.equal(projects[0].name, 'Unattributed');
  assert.equal(models[0].model, 'Unknown model');
});

test('history retains 366 dated days independently of the trend and scans records once', () => {
  const now = new Date(2026, 11, 31, 12).getTime();
  const record = /** @type {const} */ ({ agent: 'codex', model: 'm', inputTokens: 1,
    cacheReadTokens: 3, outputTokens: 2, status: 'error', aborted: true });
  const records = Array.from({ length: 400 }, (_, i) => ({
    ...record, timestampMs: new Date(2026, 11, 31 - i, 12).getTime()
  }));
  records.push({ ...record, timestampMs: 0 }, { ...record, timestampMs: now });
  let scans = 0;
  const data = summarizeRecords(new Proxy(records, {
    get(target, key, receiver) {
      if (key === Symbol.iterator) scans += 1;
      return Reflect.get(target, key, receiver);
    }
  }), { now });
  assert.equal(scans, 1);
  assert.equal(data.totalRequests, 402);
  assert.equal(data.totalAborted, 402);
  assert.equal(data.historyDays.length, 366);
  assert.equal(data.historyDays[0].date, '2025-12-31');
  assert.deepEqual(data.historyDays.at(-1), {
    date: '2026-12-31', requests: 2, tokens: 12, inputTokens: 2, cacheReadTokens: 6, outputTokens: 4, errors: 2, aborted: 2
  });
  assert.deepEqual(data.days, data.historyDays.slice(-14));
  assert.deepEqual(data.ranges?.['7d'].days, data.historyDays.slice(-7));
  assert.deepEqual(data.ranges?.today.days, data.historyDays.slice(-1));
  assert.equal(data.todayHours?.[12].errors, 2);
  assert.equal(data.todayHours?.[12].aborted, 2);
});

test('undated and invalid timestamps remain in all totals and never displace valid history', () => {
  const now = new Date(2026, 11, 31, 12).getTime();
  const record = /** @type {const} */ ({ agent: 'codex', model: 'm', inputTokens: 1,
    cacheReadTokens: 0, outputTokens: 0, status: 'error', projectName: 'D:\\private\\path' });
  const data = summarizeRecords([0, 1e20, now, now - 86400000].map(timestampMs => ({
    ...record, timestampMs, aborted: true
  })), { now, dayLimit: 1, recentLimit: 1 });
  assert.equal(data.totalErrors, 4);
  assert.equal(data.totalAborted, 4);
  assert.equal(data.updatedAtMs, now);
  assert.deepEqual(data.historyDays.map(row => row.date), ['2026-12-30', '2026-12-31']);
  assert.deepEqual(data.historyDays.map(row => row.aborted), [1, 1]);
  assert.deepEqual(data.days, data.historyDays.slice(-1));
  assert.equal(data.ranges?.['7d'].totalErrors, 2);
  assert.equal(data.ranges?.today.totalErrors, 1);
  assert.equal(data.ranges?.['7d'].totalAborted, 2);
  assert.equal(data.ranges?.today.totalAborted, 1);
  assert.equal(data.todayHours?.[12].aborted, 1);
  assert.deepEqual(data.recentErrors.map(row => [row.timestampMs, row.project]), [[now, 'Unattributed']]);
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
