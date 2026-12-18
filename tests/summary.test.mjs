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

test('handles an empty dashboard', () => {
  const summary = summarizeDashboard({ requests: [] }, { now: 1 });
  assert.equal(summary.totalRequests, 0);
  assert.equal(summary.totalTokens, 0);
  assert.equal(summary.cacheHitRate, 0);
  assert.deepEqual(summary.models, []);
  assert.deepEqual(summary.days, []);
});
