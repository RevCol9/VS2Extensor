import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readUsageSnapshot } from '../src/provider';

test('returns Codex usage when the Antigravity provider is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-snapshot-'));
  const workspace = join(root, 'extensor');
  const codexDirectory = join(root, 'codex');
  const antigravityDirectory = join(root, 'missing-antigravity');
  const sessionFile = join(
    codexDirectory,
    'sessions',
    '2026',
    '12',
    '13',
    'session.jsonl'
  );
  await mkdir(dirname(sessionFile), { recursive: true });
  await writeFile(sessionFile, [
    {
      timestamp: '2026-12-13T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'session-1', cwd: workspace }
    },
    {
      timestamp: '2026-12-13T00:00:01.000Z',
      type: 'token_usage_record',
      payload: {
        session_id: 'session-1',
        turn_id: 'turn-1',
        response_id: 'response-1',
        model: 'gpt-5-codex',
        usage: {
          input_tokens: 100,
          cached_input_tokens: 40,
          output_tokens: 10
        }
      }
    }
  ].map(event => JSON.stringify(event)).join('\n'), 'utf8');

  try {
    const snapshot = await readUsageSnapshot({
      dataDirectory: antigravityDirectory,
      codexDataDirectory: codexDirectory,
      includeCli: false,
      includeCodex: true,
      includeClaude: false,
      scope: 'all',
      workspaceFolders: [workspace]
    });

    if (!snapshot.ok) assert.fail(snapshot.message);
    assert.equal(snapshot.data.totalRequests, 1);
    assert.equal(snapshot.data.sources[0].label, 'Codex');
    assert.equal(snapshot.providerFailures?.length, 1);
    assert.equal(snapshot.providerFailures?.[0].providerId, 'antigravity');
    assert.equal(snapshot.providers.length, 2);
    assert.deepEqual(
      snapshot.providers.map(provider => [provider.providerId, provider.status]),
      [['antigravity', 'error'], ['codex', 'ok']]
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('returns Claude Code usage when other providers are unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-snapshot-claude-'));
  const workspace = join(root, 'extensor');
  const claudeDirectory = join(root, 'claude');
  const sessionFile = join(
    claudeDirectory,
    'projects',
    '-D-NIII-extensor',
    'session.jsonl'
  );
  await mkdir(dirname(sessionFile), { recursive: true });
  await writeFile(sessionFile, [
    {
      type: 'assistant',
      sessionId: 'session-claude',
      requestId: 'request-claude',
      cwd: workspace,
      timestamp: '2026-12-13T00:00:00.000Z',
      message: {
        id: 'message-claude',
        role: 'assistant',
        model: 'claude-sonnet-4',
        usage: {
          input_tokens: 50,
          cache_creation_input_tokens: 10,
          cache_read_input_tokens: 20,
          output_tokens: 5
        }
      }
    }
  ].map(event => JSON.stringify(event)).join('\n'), 'utf8');

  try {
    const snapshot = await readUsageSnapshot({
      dataDirectory: join(root, 'missing-antigravity'),
      codexDataDirectory: join(root, 'missing-codex'),
      claudeDataDirectory: claudeDirectory,
      includeCli: false,
      includeCodex: false,
      includeClaude: true,
      scope: 'all',
      workspaceFolders: [workspace]
    });

    if (!snapshot.ok) assert.fail(snapshot.message);
    assert.equal(snapshot.data.totalRequests, 1);
    assert.equal(snapshot.data.sources[0].label, 'Claude Code');
    assert.equal(snapshot.providerFailures?.length, 1);
    assert.equal(snapshot.providerFailures?.[0].providerId, 'antigravity');
    assert.equal(snapshot.providers.length, 2);
    assert.deepEqual(
      snapshot.providers.map(provider => [provider.providerId, provider.status]),
      [['antigravity', 'error'], ['claude-code', 'ok']]
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reports provider record counts within the current workspace scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-snapshot-scope-'));
  const workspace = join(root, 'extensor');
  const outsideWorkspace = join(root, 'other');
  const codexDirectory = join(root, 'codex');
  const files = [
    {
      id: 'inside',
      cwd: workspace,
      responseId: 'response-inside'
    },
    {
      id: 'outside',
      cwd: outsideWorkspace,
      responseId: 'response-outside'
    }
  ];

  try {
    for (const item of files) {
      const sessionFile = join(
        codexDirectory,
        'sessions',
        '2026',
        '12',
        '13',
        `${item.id}.jsonl`
      );
      await mkdir(dirname(sessionFile), { recursive: true });
      await writeFile(sessionFile, [
        {
          timestamp: '2026-12-13T00:00:00.000Z',
          type: 'session_meta',
          payload: { id: item.id, cwd: item.cwd }
        },
        {
          timestamp: '2026-12-13T00:00:01.000Z',
          type: 'token_usage_record',
          payload: {
            session_id: item.id,
            turn_id: 'turn-1',
            response_id: item.responseId,
            model: 'gpt-5-codex',
            usage: {
              input_tokens: 100,
              cached_input_tokens: 40,
              output_tokens: 10
            }
          }
        }
      ].map(event => JSON.stringify(event)).join('\n'), 'utf8');
    }

    const snapshot = await readUsageSnapshot({
      dataDirectory: join(root, 'missing-antigravity'),
      codexDataDirectory: codexDirectory,
      includeCli: false,
      includeCodex: true,
      includeClaude: false,
      scope: 'current',
      workspaceFolders: [workspace]
    });

    if (!snapshot.ok) assert.fail(snapshot.message);
    assert.equal(snapshot.data.totalRequests, 1);
    const codex = snapshot.providers.find(provider => provider.providerId === 'codex');
    assert.ok(codex);
    assert.equal(codex.recordCount, 1);
    assert.equal(codex.path, codexDirectory);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
