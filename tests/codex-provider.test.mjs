import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    assert.equal(result.records[1].error, 'stream failed');

    const cachePath = join(root, 'plugin_data', 'extensor', 'codex-usage-cache.json');
    await access(cachePath);
    const cache = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(cache.version, 1);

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
