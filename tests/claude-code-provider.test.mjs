import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ClaudeCodeProvider } from '../src/providers/claude-code';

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
 * @param {unknown[]} events
 */
async function writeSession(root, events) {
  const filePath = join(root, 'projects', '-D-NIII-extensor', 'session.jsonl');
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, events.map(event => JSON.stringify(event)).join('\n'), 'utf8');
}

test('parses Claude usage, cache creation, and deduplicates request ids', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-claude-'));

  try {
    await writeSession(root, [
      {
        type: 'user',
        sessionId: 'session-1',
        cwd: 'D:\\NIII\\extensor',
        gitBranch: 'main',
        timestamp: '2026-12-13T00:00:00.000Z',
        message: { role: 'user', content: 'ignored' }
      },
      {
        type: 'assistant',
        sessionId: 'session-1',
        requestId: 'request-1',
        cwd: 'D:\\NIII\\extensor',
        gitBranch: 'main',
        timestamp: '2026-12-13T00:00:01.000Z',
        message: {
          id: 'message-1',
          role: 'assistant',
          model: 'claude-sonnet-4',
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 20,
            cache_read_input_tokens: 30,
            output_tokens: 40
          }
        }
      },
      {
        type: 'assistant',
        sessionId: 'session-1',
        requestId: 'request-1',
        cwd: 'D:\\NIII\\extensor',
        gitBranch: 'main',
        timestamp: '2026-12-13T00:00:02.000Z',
        message: {
          id: 'message-1',
          role: 'assistant',
          model: 'claude-sonnet-4',
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 20,
            cache_read_input_tokens: 30,
            output_tokens: 40
          }
        }
      },
      {
        type: 'assistant',
        sessionId: 'session-1',
        requestId: 'request-2',
        isApiErrorMessage: true,
        cwd: 'D:\\NIII\\extensor',
        gitBranch: 'main',
        timestamp: '2026-12-13T00:00:03.000Z',
        message: {
          id: 'message-2',
          role: 'assistant',
          model: 'claude-sonnet-4',
          content: 'overloaded',
          usage: {
            input_tokens: 5,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 1
          }
        }
      }
    ]);

    const provider = new ClaudeCodeProvider({ dataDirectory: root });
    const result = await provider.scan(context);

    if (!result.ok) assert.fail(result.error);
    assert.equal(result.records.length, 2);
    assert.deepEqual(result.records[0], {
      id: 'session-1:request-1',
      agent: 'claude-code',
      sessionId: 'session-1',
      timestampMs: Date.parse('2026-12-13T00:00:02.000Z'),
      model: 'claude-sonnet-4',
      projectName: 'extensor',
      projectPath: 'D:\\NIII\\extensor',
      gitBranch: 'main',
      inputTokens: 120,
      cacheReadTokens: 30,
      outputTokens: 40,
      status: 'ok'
    });
    assert.equal(result.records[1].status, 'error');
    assert.doesNotMatch(JSON.stringify(result.records), /overloaded/);

    const cachePath = join(
      root,
      'plugin_data',
      'extensor',
      'claude-code-usage-cache.json'
    );
    await access(cachePath);
    assert.doesNotMatch(await readFile(cachePath, 'utf8'), /overloaded/);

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

test('isolates Claude subagent sidechain records by agentId and parses numeric timestamps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-claude-sidechain-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeSession(root, [
    {
      type: 'assistant',
      sessionId: 'parent-session',
      cwd: 'D:\\NIII\\extensor',
      timestamp: 1797292800,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        usage: { input_tokens: 10, output_tokens: 2 }
      }
    }
  ]);

  const subagentPath = join(
    root,
    'projects',
    '-D-NIII-extensor',
    'parent-session',
    'subagents',
    'agent-child-1.jsonl'
  );
  await mkdir(dirname(subagentPath), { recursive: true });
  await writeFile(subagentPath, [
    {
      type: 'assistant',
      isSidechain: true,
      sessionId: 'parent-session',
      agentId: 'agent-child-1',
      cwd: 'D:\\NIII\\extensor',
      timestamp: 1797292805500,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        usage: { input_tokens: 30, output_tokens: 6 }
      }
    },
    {
      type: 'assistant',
      isSidechain: true,
      sessionId: 'parent-session',
      cwd: 'D:\\NIII\\extensor',
      timestamp: '2026-12-15T00:00:10.000Z',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        usage: { input_tokens: 40, output_tokens: 8 }
      }
    }
  ].map(event => JSON.stringify(event)).join('\n'), 'utf8');

  const result = await new ClaudeCodeProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  assert.equal(result.records.length, 3);
  const bySession = new Map();
  for (const record of result.records) {
    bySession.set(record.sessionId, (bySession.get(record.sessionId) ?? 0) + 1);
  }
  assert.equal(bySession.get('parent-session'), 1);
  assert.equal(bySession.get('agent-child-1'), 2);
  assert.equal(new Set(result.records.map(record => record.id)).size, 3);
  assert.ok(result.records.some(record => record.timestampMs === 1797292800000));
  assert.ok(result.records.some(record => record.timestampMs === 1797292805500));
});

test('returns an empty result when Claude projects are missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-claude-missing-'));

  try {
    const result = await new ClaudeCodeProvider({ dataDirectory: root }).scan(context);

    if (!result.ok) assert.fail(result.error);
    assert.deepEqual(result.records, []);
    assert.match(result.warning || '', /not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
