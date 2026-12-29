import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodexProvider } from '../src/providers/codex';
import { summarizeRecords } from '../src/summary-records';

/** @typedef {import('../src/providers/types').ProviderContext} ProviderContext */

/** @type {ProviderContext} */
const context = {
  workspaceFolders: ['D:\\NIII\\extensor'],
  timeRange: { preset: 'all', startMs: 0, endMs: Number.MAX_SAFE_INTEGER },
  force: true,
  env: {}
};

/**
 * @param {string} root
 * @param {string} relativePath
 * @param {unknown[]} events
 */
async function writeSession(root, relativePath, events) {
  const filePath = join(root, 'sessions', relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, events.map(event => JSON.stringify(event)).join('\n'), 'utf8');
}

test('R1 attributes late usage per turn and deduplicates fallback by cumulative count', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-turns-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fallback = { type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: 40 }, last_token_usage: { input_tokens: 30 }
  } } };
  await writeSession(root, 'mixed.jsonl', [
    { type: 'session_meta', payload: { id: 's', cwd: '/a', git: { branch: 'main' } } },
    { type: 'turn_context', payload: { turn_id: 'a', model: 'A' } },
    fallback,
    { type: 'turn_context', payload: { turn_id: 'b', model: 'B', cwd: '/b', git: { branch: 'dev' } } },
    fallback, fallback,
    { type: 'event_msg', payload: { type: 'token_count', info: null } },
    { type: 'token_usage_record', payload: { turn_id: 'a', response_id: 'r', usage: { input_tokens: 10 } } }
  ]);
  const provider = new CodexProvider({ dataDirectory: root });
  for (const force of [true, false]) {
    const result = await provider.scan({ ...context, force });
    if (!result.ok) assert.fail(result.error);
    assert.deepEqual(result.records.map(r =>
      [r.model, r.projectPath, r.gitBranch, r.inputTokens]).sort(),
      [['A', '/a', 'main', 10], ['B', '/b', 'dev', 30]]);
  }
});

test('R1 skips empty telemetry and preserves independent equal-sized requests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const usage = { last_token_usage: { output_tokens: 3 } };
  await writeSession(root, 'fallback.jsonl', [null, {}, usage, usage].map(info => ({
    type: 'event_msg', payload: { type: 'token_count', info }
  })));
  const result = await new CodexProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  assert.equal(result.records.length, 2);
});

const beforeMidnight = new Date(2026, 11, 23, 23, 59, 50).getTime();
const afterMidnight = new Date(2026, 11, 24, 0, 0, 1).getTime();

/** @param {number} timestamp @param {number} total */
function tokenCount(timestamp, total) {
  return {
    timestamp: new Date(timestamp).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', turn_id: 'turn', info: {
      total_token_usage: { total_tokens: total },
      last_token_usage: { input_tokens: 40, cached_input_tokens: 10, output_tokens: 2 }
    } }
  };
}

test('R06 keeps cumulative counts file-local even for the same session, turn and ordinal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-counter-copies-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const meta = { type: 'session_meta', payload: { session_id: 's' } };
  const count = { ...tokenCount(beforeMidnight, 42), ordinal: '1' };
  await writeSession(root, 'one.jsonl', [meta, count, count, tokenCount(afterMidnight, 84)]);
  await writeSession(root, 'two.jsonl', [meta, count, count]);
  const provider = new CodexProvider({ dataDirectory: root });
  for (const force of [true, false]) {
    const result = await provider.scan({ ...context, force });
    if (!result.ok) assert.fail(result.error);
    const summary = summarizeRecords(result.records, { now: afterMidnight });
    assert.deepEqual(summary.days.map(day => [day.requests, day.tokens]), [[2, 84], [1, 42]]);
  }
});

test('R06 preserves the first billing day, lower corrections and late errors across Codex copies', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-response-copies-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const meta = { type: 'session_meta', payload: { id: 's', cwd: '/work' } };
  const response = { type: 'token_usage_record', timestamp: beforeMidnight,
    payload: { response_id: 'r', turn_id: 't', usage: { input_tokens: 34 } } };
  const correction = { ...response, timestamp: afterMidnight,
    payload: { ...response.payload, usage: { input_tokens: 5, cached_input_tokens: 2, output_tokens: 1 } } };
  const failure = { ...response, timestamp: afterMidnight + 1,
    payload: { session_id: 's', response_id: 'r', error: 'private-text' } };
  await writeSession(root, 'a.jsonl', [meta, response, correction]);
  await writeSession(root, 'b.jsonl', [failure]);
  await writeSession(root, 'c.jsonl', [meta, response]);
  const provider = new CodexProvider({ dataDirectory: root });
  for (const force of [true, false]) {
    const result = await provider.scan({ ...context, force });
    if (!result.ok) assert.fail(result.error);
    assert.deepEqual(result.records.map(r => [r.id, r.timestampMs, r.status, r.inputTokens,
      r.cacheReadTokens, r.outputTokens, r.projectPath]), [['s:r', beforeMidnight, 'error', 3, 2, 1, '/work']]);
  }
  await rm(join(root, 'sessions', 'a.jsonl'));
  await rm(join(root, 'sessions', 'b.jsonl'));
  const original = await provider.scan({ ...context, force: false });
  if (!original.ok) assert.fail(original.error);
  assert.deepEqual(original.records.map(r => [r.status, r.inputTokens]), [['ok', 34]]);
});

test('Codex turn_aborted survives cross-file corrections and partial reads without marking unrelated errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-codex-abort-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const provider = new CodexProvider({ dataDirectory: root });
  const meta = { type: 'session_meta', payload: { id: 's' } };
  const response = { type: 'token_usage_record', timestamp: beforeMidnight,
    payload: { response_id: 'r', turn_id: 't', usage: { input_tokens: 34 } } };
  const aborted = { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't', reason: 'private reason' } };
  await writeSession(root, 'a.jsonl', [meta, response, aborted, aborted]);
  await writeSession(root, 'b.jsonl', [
    meta,
    { ...response, timestamp: afterMidnight, payload: { ...response.payload, usage: { input_tokens: 5 } } },
    { ...response, payload: { ...response.payload, response_id: 'e', turn_id: 'other', error: 'turn_aborted' } },
    { ...response, payload: { ...response.payload, session_id: 'other' } }
  ]);
  for (const [force, partial] of [[true, false], [false, false], [true, true]]) {
    if (partial) await writeFile(join(root, 'sessions', 'a.jsonl'), '{"incomplete"');
    const result = await provider.scan({ ...context, force });
    if (!result.ok) assert.fail(result.error);
    if (partial) assert.equal(result.sources?.[0].status, 'cached');
    assert.deepEqual(result.records.map(r => [r.id, r.inputTokens, r.status, r.aborted]).sort(), [
      ['other:r', 34, 'ok', undefined], ['s:e', 34, 'error', undefined], ['s:r', 5, 'error', true]
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private reason|turn_aborted/);
  }
  // The merged marker belongs to the source with turn_aborted. Never write it into the other copy's cache.
  await rm(join(root, 'sessions', 'a.jsonl'));
  const clean = await provider.scan({ ...context, force: false });
  if (!clean.ok) assert.fail(clean.error);
  assert.ok(clean.records.every(record => record.aborted === undefined));
});

test('Codex turn_aborted still applies when a correction for the same response omits the turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-codex-abort-correction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ids = { session_id: 's', response_id: 'r' };
  await writeSession(root, 's.jsonl', [
    { type: 'token_usage_record', payload: { ...ids, turn_id: 't', usage: { input_tokens: 20 } } },
    { type: 'event_msg', payload: { type: 'turn_aborted', session_id: 's', turn_id: 't' } },
    { type: 'token_usage_record', payload: { ...ids, usage: { input_tokens: 5 } } }
  ]);
  const result = await new CodexProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  assert.deepEqual(result.records.map(r => [r.inputTokens, r.status, r.aborted]), [[5, 'error', true]]);
});

test('Codex corrections without a turn stay with their response after turn_context changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-codex-turn-correction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const provider = new CodexProvider({ dataDirectory: root });
  const ids = { response_id: 'r' };
  for (const abortedTurn of ['first', 'next']) {
    await writeSession(root, 's.jsonl', [
      { type: 'session_meta', payload: { id: 's' } },
      { type: 'turn_context', payload: { turn_id: 'first', model: 'A', cwd: '/work/a' } },
      { type: 'token_usage_record', payload: { ...ids, turn_id: 'first', usage: { input_tokens: 20 } } },
      { type: 'turn_context', payload: { turn_id: 'next', model: 'B', cwd: '/work/b' } },
      { type: 'token_usage_record', payload: { ...ids, usage: { input_tokens: 5 } } },
      { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: abortedTurn } }
    ]);
    const result = await provider.scan(context);
    if (!result.ok) assert.fail(result.error);
    const interrupted = abortedTurn === 'first';
    assert.deepEqual(result.records.map(r => [r.model, r.projectPath, r.inputTokens, r.status, r.aborted]),
      [['A', '/work/a', 5, interrupted ? 'error' : 'ok', interrupted ? true : undefined]], abortedTurn);
  }
});

test('Codex turn_aborted is rebuilt from the log for old or invalid file cache entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-codex-abort-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeSession(root, 's.jsonl', [
    tokenCount(beforeMidnight, 42),
    { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn', reason: 'private reason' } }
  ]);
  const provider = new CodexProvider({ dataDirectory: root });
  await provider.scan(context);
  const path = join(root, 'plugin_data', 'extensor', 'codex-usage-cache.json');
  const file = join(root, 'sessions', 's.jsonl');
  for (const marker of [undefined, 'private marker', false]) {
    const cache = JSON.parse(await readFile(path, 'utf8'));
    if (marker === undefined) cache.parserVersion = 3;
    cache.files[file].records[0].aborted = marker;
    await writeFile(path, JSON.stringify(cache));
    const restored = await provider.scan({ ...context, force: false });
    if (!restored.ok) assert.fail(restored.error);
    assert.equal(restored.records[0].aborted, true);
    assert.equal(restored.records[0].status, 'error');
    const saved = await readFile(path, 'utf8');
    assert.notEqual(JSON.parse(saved).parserVersion, 3);
    assert.doesNotMatch(saved, /private reason|private marker/);
  }
});

test('F12 repeated counts across midnight keep the original request and day', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-midnight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeSession(root, 's.jsonl', [
    tokenCount(beforeMidnight, 42), tokenCount(afterMidnight, 42)
  ]);
  const provider = new CodexProvider({ dataDirectory: root });
  for (const force of [true, false]) {
    const result = await provider.scan({ ...context, force });
    if (!result.ok) assert.fail(result.error);
    const summary = summarizeRecords(result.records, { now: afterMidnight });
    assert.deepEqual(summary.days.map(d => [d.date, d.requests, d.tokens]), [['2026-12-23', 1, 42]]);
    assert.equal(summary.ranges?.today.totalTokens, 0);
    assert.equal(summary.ranges?.['7d'].totalTokens, 42);
    assert.equal(summary.updatedAtMs, beforeMidnight);
    assert.deepEqual(result.records.map(r => r.id), ['s:token:1']);
  }
});

test('F12 fills a missing timestamp once and keeps equal deltas with different totals', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-deltas-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeSession(root, 's.jsonl', [
    { ...tokenCount(beforeMidnight, 42), timestamp: 'invalid' },
    tokenCount(beforeMidnight, 42), tokenCount(afterMidnight, 42), tokenCount(afterMidnight, 84)
  ]);
  const result = await new CodexProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  const summary = summarizeRecords(result.records, { now: afterMidnight });
  assert.deepEqual(summary.days.map(d => [d.date, d.tokens]), [['2026-12-23', 42], ['2026-12-24', 42]]);
  assert.equal(summary.ranges?.today.totalRequests, 1);
  assert.equal(summary.totalTokens, 84);
});

test('F12 repeated counts retain the original usage and a late failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-late-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repeat = tokenCount(afterMidnight, 42);
  await writeSession(root, 's.jsonl', [
    tokenCount(beforeMidnight, 42),
    { ...repeat, payload: { ...repeat.payload, error: 'failed' } },
    repeat
  ]);
  const result = await new CodexProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  assert.deepEqual(result.records.map(r => [r.timestampMs, r.status, r.inputTokens, r.cacheReadTokens]),
    [[beforeMidnight, 'error', 30, 10]]);
});

test('F12 a failure without tokens cannot mask the first billable event', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-first-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const failure = tokenCount(beforeMidnight, 42);
  const { payload } = failure;
  await writeSession(root, 's.jsonl', [
    { ...failure, payload: { ...payload, error: 'failed', info: { ...payload.info, last_token_usage: {} } } },
    tokenCount(afterMidnight, 42)
  ]);
  const result = await new CodexProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  assert.deepEqual(result.records.map(r => [r.timestampMs, r.status, r.inputTokens]),
    [[afterMidnight, 'error', 30]]);
});

test('zero-token explicit failures preserve fallback billing in either order until a response is billed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-zero-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const provider = new CodexProvider({ dataDirectory: root });
  const fallback = tokenCount(beforeMidnight, 45);
  fallback.payload.info.last_token_usage.output_tokens = 5;
  const response = { type: 'token_usage_record', timestamp: afterMidnight };
  const ids = { turn_id: 'turn', response_id: 'r' };
  for (const usage of [{}, { input_tokens: 0 }, undefined]) {
    const failure = { ...response, payload: { ...ids, usage, error: 'private failure' } };
    for (const events of [[failure, fallback], [fallback, failure]]) {
      await writeSession(root, 's.jsonl', [...events, failure]);
      const result = await provider.scan(context);
      if (!result.ok) assert.fail(result.error);
      const summary = summarizeRecords(result.records, { now: afterMidnight });
      assert.equal(summary.totalTokens, 45);
      assert.equal(summary.totalErrors, 1);
      assert.equal(summary.ranges?.today.totalTokens, 0);
      assert.equal(summary.ranges?.today.totalErrors, 1);
      assert.doesNotMatch(JSON.stringify(result), /private failure/);

      const billed = { ...response, timestamp: afterMidnight + 1,
        payload: { ...ids, usage: { input_tokens: 40, output_tokens: 5 } } };
      await writeSession(root, 's.jsonl', [...events, billed, failure, billed]);
      const updated = await provider.scan(context);
      if (!updated.ok) assert.fail(updated.error);
      assert.deepEqual(updated.records.map(r => [r.id, r.timestampMs, r.status, r.inputTokens, r.outputTokens]),
        [['s:r', afterMidnight + 1, 'error', 40, 5]]);
    }
  }
});

test('F12 rebuilds old Codex cache entries even when session files are unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-date-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeSession(root, 's.jsonl', [tokenCount(beforeMidnight, 42)]);
  const provider = new CodexProvider({ dataDirectory: root });
  await provider.scan(context);
  const path = join(root, 'plugin_data', 'extensor', 'codex-usage-cache.json');
  const { files } = JSON.parse(await readFile(path, 'utf8'));
  const key = join(root, 'sessions', 's.jsonl');
  files[key].records[0].timestampMs = afterMidnight;
  await writeFile(path, JSON.stringify({ version: 3, files }));
  const result = await provider.scan({ ...context, force: false });
  if (!result.ok) assert.fail(result.error);
  assert.equal(result.records[0].timestampMs, beforeMidnight);
  const rebuilt = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(rebuilt.files[key].records[0].timestampMs, beforeMidnight);
});

test('prefers explicit token usage records and splits cached input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-codex-'));

  try {
    await writeSession(root, '2026/12/13/session.jsonl', [
      {
        timestamp: '2026-12-13T00:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'session-1',
          cwd: 'D:\\NIII\\extensor',
          git: { branch: 'main' }
        }
      },
      {
        timestamp: '2026-12-13T00:00:01.000Z',
        type: 'turn_context',
        payload: {
          turn_id: 'turn-1',
          model: 'gpt-5-codex',
          cwd: 'D:\\NIII\\extensor'
        }
      },
      {
        timestamp: '2026-12-13T00:00:02.000Z',
        type: 'token_usage_record',
        payload: {
          session_id: 'session-1',
          turn_id: 'turn-1',
          response_id: 'response-1',
          model: 'gpt-5-codex',
          usage: {
            input_tokens: 1000,
            cached_input_tokens: 800,
            output_tokens: 50,
            reasoning_output_tokens: 20,
            total_tokens: 1050
          }
        }
      },
      {
        timestamp: '2026-12-14T00:00:02.000Z',
        type: 'token_usage_record',
        payload: {
          session_id: 'session-1',
          turn_id: 'turn-1',
          response_id: 'response-1',
          model: 'gpt-5-codex',
          usage: {
            input_tokens: 1000,
            cached_input_tokens: 800,
            output_tokens: 50,
            reasoning_output_tokens: 20,
            total_tokens: 1050
          }
        }
      },
      {
        timestamp: '2026-12-13T00:00:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 800,
              output_tokens: 50
            }
          }
        }
      },
      {
        timestamp: '2026-12-13T00:00:04.000Z',
        type: 'token_usage_record',
        payload: {
          session_id: 'session-1',
          turn_id: 'turn-1',
          response_id: 'response-2',
          model: 'gpt-5-codex',
          error: 'stream failed',
          usage: {
            input_tokens: 200,
            cached_input_tokens: 0,
            output_tokens: 10
          }
        }
      }
    ]);

    const provider = new CodexProvider({ dataDirectory: root });
    const result = await provider.scan(context);

    if (!result.ok) assert.fail(result.error);
    assert.equal(result.records.length, 2);
    assert.deepEqual(result.records[0], {
      id: 'session-1:response-1',
      agent: 'codex',
      sessionId: 'session-1',
      timestampMs: Date.parse('2026-12-13T00:00:02.000Z'),
      model: 'gpt-5-codex',
      projectName: 'extensor',
      projectPath: 'D:\\NIII\\extensor',
      gitBranch: 'main',
      inputTokens: 200,
      cacheReadTokens: 800,
      outputTokens: 50,
      status: 'ok'
    });
    assert.equal(result.records[1].status, 'error');
    assert.doesNotMatch(JSON.stringify(result.records), /stream failed/);

    const cachePath = join(root, 'plugin_data', 'extensor', 'codex-usage-cache.json');
    await access(cachePath);
    const cache = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(cache.version, 3);
    assert.doesNotMatch(JSON.stringify(cache), /stream failed/);

    const secondResult = await provider.scan({ ...context, force: false });
    if (!secondResult.ok) assert.fail(secondResult.error);
    assert.deepEqual(
      secondResult.records.map(record => record.id),
      result.records.map(record => record.id)
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('falls back to token_count events and marks aborted turns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-codex-fallback-'));

  try {
    await writeSession(root, '2026/12/13/fallback.jsonl', [
      {
        timestamp: '2026-12-13T01:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'session-2',
          cwd: '/work/extensor'
        }
      },
      {
        timestamp: '2026-12-13T01:00:01.000Z',
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_id: 'turn-2'
        }
      },
      {
        timestamp: '2026-12-13T01:00:02.000Z',
        type: 'turn_context',
        payload: {
          turn_id: 'turn-2',
          model: 'gpt-5-codex'
        }
      },
      {
        timestamp: '2026-12-13T01:00:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 40,
              output_tokens: 10
            }
          }
        }
      },
      {
        timestamp: '2026-12-13T01:00:04.000Z',
        type: 'event_msg',
        payload: {
          type: 'turn_aborted',
          turn_id: 'turn-2'
        }
      }
    ]);

    const provider = new CodexProvider({ dataDirectory: root });
    const result = await provider.scan(context);

    if (!result.ok) assert.fail(result.error);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].inputTokens, 60);
    assert.equal(result.records[0].cacheReadTokens, 40);
    assert.equal(result.records[0].outputTokens, 10);
    assert.equal(result.records[0].status, 'error');
    assert.equal(result.records[0].aborted, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('R1 never writes through a redirected Extensor cache directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-redirect-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sibling = join(root, 'plugin_data', 'other-plugin');
  await mkdir(sibling, { recursive: true });
  await symlink(sibling, join(root, 'plugin_data', 'extensor'), 'junction');
  await writeSession(root, 'file.jsonl', [
    { type: 'token_usage_record', payload: { usage: { input_tokens: 10 } } }
  ]);
  const result = await new CodexProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  assert.equal(result.records.length, 1);
  assert.deepEqual(await readdir(sibling), []);
});

test('R1 rebuilds legacy caches instead of replaying sensitive records', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeSession(root, 'file.jsonl', [
    { type: 'token_usage_record', payload: { usage: { input_tokens: 10 } } }
  ]);
  const provider = new CodexProvider({ dataDirectory: root });
  await provider.scan(context);
  const path = join(root, 'plugin_data', 'extensor', 'codex-usage-cache.json');
  const cache = JSON.parse(await readFile(path, 'utf8'));
  cache.version = 1;
  const record = cache.files[join(root, 'sessions', 'file.jsonl')].records[0];
  record.error = 'sensitive message';
  record.inputTokens = 99;
  await writeFile(path, JSON.stringify(cache));
  const result = await provider.scan({ ...context, force: false });
  if (!result.ok) assert.fail(result.error);
  assert.equal(result.records[0].inputTokens, 10);
  assert.doesNotMatch(await readFile(path, 'utf8'), /sensitive message/);
});

test('reads session_meta.session_id and numeric Unix timestamps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-codex-meta-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeSession(root, '2026/12/15/rollout-abc.jsonl', [
    {
      timestamp: 1797292800,
      type: 'session_meta',
      payload: {
        session_id: 'codex-session-7',
        cwd: 'D:\\NIII\\extensor'
      }
    },
    {
      timestamp: 1797292801,
      type: 'token_usage_record',
      payload: {
        turn_id: 'turn-1',
        response_id: 'resp-sec',
        model: 'gpt-5-codex',
        usage: { input_tokens: 15, output_tokens: 5 }
      }
    },
    {
      timestamp: 1797292802500,
      type: 'token_usage_record',
      payload: {
        turn_id: 'turn-1',
        response_id: 'resp-ms',
        model: 'gpt-5-codex',
        usage: { input_tokens: 20, output_tokens: 10 }
      }
    }
  ]);

  const result = await new CodexProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  assert.equal(result.records.length, 2);
  assert.equal(result.records[0].sessionId, 'codex-session-7');
  assert.equal(result.records[0].id, 'codex-session-7:resp-sec');
  assert.equal(result.records[0].timestampMs, 1797292801000);
  assert.equal(result.records[1].sessionId, 'codex-session-7');
  assert.equal(result.records[1].timestampMs, 1797292802500);
});

test('returns an empty result when the Codex sessions directory is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-codex-missing-'));

  try {
    const provider = new CodexProvider({ dataDirectory: root });
    const result = await provider.scan(context);

    if (!result.ok) assert.fail(result.error);
    assert.deepEqual(result.records, []);
    assert.match(result.warning || '', /not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
