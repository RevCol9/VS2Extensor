import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateCacheHitRate,
  calculateErrorRate,
  isTimestampInRange,
  normalizeUsageRecord,
  sumTokens
} from '../src/model/usage';
import { filterUsageRecordsByScope } from '../src/workspace/scope';

test('Antigravity paths retain POSIX filename characters through workspace filtering', () => {
  const path = '/tmp/repo\\name ';
  for (const fields of [{ projectPath: path }, { project: { path } }, { workspace: { path } }]) {
    const row = normalizeUsageRecord({ source: 'app', ...fields });
    assert.ok(row);
    assert.equal(row.projectPath, path);
    const options = /** @type {const} */ ({ mode: 'current', platform: 'posix' });
    assert.equal(filterUsageRecordsByScope([row], {
      ...options, workspaceFolders: [{ path: path.trim() }]
    }).matchedRecords, 0);
    assert.equal(filterUsageRecordsByScope([row], {
      ...options, workspaceFolders: [{ path }]
    }).matchedRecords, 1);
  }
});

test('normalizes an Antigravity request into a usage record', () => {
  const record = normalizeUsageRecord({
    id: 'r1',
    conversationId: 'conversation-1',
    timestampMs: 1000,
    model: 'Gemini 4 Carbon',
    source: 'app',
    projectName: 'extensor',
    project: { path: 'D:\\NIII\\extensor' },
    branch: 'main',
    inputTokens: 100,
    cacheReadTokens: 50,
    outputTokens: 25
  });

  assert.deepEqual(record, {
    id: 'r1',
    agent: 'antigravity',
    sessionId: 'conversation-1',
    timestampMs: 1000,
    model: 'Gemini 4 Carbon',
    projectName: 'extensor',
    projectPath: 'D:\\NIII\\extensor',
    gitBranch: 'main',
    inputTokens: 100,
    cacheReadTokens: 50,
    outputTokens: 25,
    status: 'ok'
  });
});

test('normalizes CLI aliases and sanitizes invalid token values', () => {
  const record = normalizeUsageRecord(
    {
      source: 'cli',
      model: ' Claude Sonnet ',
      inputTokens: -5,
      cacheReadTokens: 'invalid',
      outputTokens: '40',
      status: 'failed',
      error: 'rate limited'
    },
    { fallbackId: 'fallback-1', sessionId: 'session-1' }
  );

  assert.ok(record);
  assert.equal(record.agent, 'agy-cli');
  assert.equal(record.id, 'fallback-1');
  assert.equal(record.sessionId, 'session-1');
  assert.equal(record.model, 'Claude Sonnet');
  assert.equal(record.inputTokens, 0);
  assert.equal(record.cacheReadTokens, 0);
  assert.equal(record.outputTokens, 40);
  assert.equal(record.status, 'error');
  assert.equal(record.error, 'rate limited');
});

test('calculates shared usage and query metrics', () => {
  assert.equal(sumTokens(100, 50, 25), 175);
  assert.equal(calculateCacheHitRate(100, 50), 50 / 150);
  assert.equal(calculateCacheHitRate(0, 0), null);
  assert.equal(calculateCacheHitRate(100, 0), 0);
  assert.equal(calculateCacheHitRate(0, 100), 1);
  assert.equal(calculateErrorRate(2, 8), 0.25);
  assert.equal(calculateErrorRate(1, 0), 0);
  assert.equal(
    isTimestampInRange(1500, { preset: 'custom', startMs: 1000, endMs: 2000 }),
    true
  );
  assert.equal(
    isTimestampInRange(2500, { preset: 'custom', startMs: 1000, endMs: 2000 }),
    false
  );
});
