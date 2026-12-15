import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodexProvider } from '../src/providers/codex';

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
