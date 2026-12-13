import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityProvider } from '../src/providers/antigravity';

/** @typedef {import('../src/providers/types').ProviderContext} ProviderContext */
/** @typedef {import('../src/providers/antigravity').AntigravityDashboardReader} AntigravityDashboardReader */

/** @type {ProviderContext} */
const context = {
  workspaceFolders: ['D:\\NIII\\extensor'],
  timeRange: { preset: 'today', startMs: 0, endMs: 2000 },
  force: true,
  env: { TEST_ENV: '1' }
};

test('reads and normalizes Antigravity requests through the provider contract', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'extensor-antigravity-'));
  /** @type {import('../vendor/agy-core/analytics.mjs').UsageDashboardOptions | undefined} */
  let receivedOptions;
  /** @type {AntigravityDashboardReader} */
  const dashboardReader = (_dataDirectory, options) => {
    receivedOptions = options;
    return {
      requests: [
        {
          id: 'r1',
          timestampMs: 1000,
          model: 'Gemini 4 Carbon',
          source: 'app',
          projectName: 'extensor',
          inputTokens: 100,
          cacheReadTokens: 50,
          outputTokens: 25
        },
        {
          id: 'r2',
          timestampMs: 1100,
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
  };

  try {
    const provider = new AntigravityProvider({
      dataDirectory,
      includeCli: true,
      dashboardReader
    });
    const result = await provider.scan(context);

    assert.equal(result.ok, true);
    if (!result.ok) assert.fail('provider should succeed');
    assert.deepEqual(result.records.map(record => record.agent), [
      'antigravity',
      'agy-cli'
    ]);
    assert.equal(result.records[1].status, 'error');
    assert.ok(receivedOptions);
    assert.equal(receivedOptions.force, true);
    assert.equal(receivedOptions.maxAgeMs, 0);
    assert.equal(receivedOptions.includeCli, true);
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('R1 scans closed desktop and live CLI WAL without touching source files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-wal-'));
  /** @type {DatabaseSync | undefined} */
  let live;
  t.after(async () => {
    live?.close();
    await rm(root, { recursive: true, force: true });
  });
  const cli = join(root, 'cli');
  for (const dir of [root, cli]) {
    const dbDir = join(dir, 'conversations');
    await mkdir(dbDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, dir === root ? 'desktop.db' : 'cli.db'));
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE steps(idx, metadata);
      CREATE TABLE gen_metadata(idx, data);
      INSERT INTO gen_metadata VALUES(1, X'0A04220210052A06736563726574');`);
    if (dir === root) db.close();
    else live = db;
  }
  const sources = [join(root, 'conversations'), join(cli, 'conversations')];
  const snapshot = () => Promise.all(sources.map(async dir =>
    Promise.all((await readdir(dir)).map(async name => [name,
      createHash('sha256').update(await readFile(join(dir, name))).digest('hex')]))));
  const before = await snapshot();
  const provider = new AntigravityProvider({ dataDirectory: root });
  const result = await provider.scan({ ...context, env: { ANTIGRAVITY_CLI_DATA_DIR: cli } });
  if (!result.ok) assert.fail(result.error);
  assert.deepEqual(result.records.map(r => [r.agent, r.inputTokens]).sort(),
    [['agy-cli', 5], ['antigravity', 5]]);
  assert.deepEqual(await snapshot(), before);
  for (const dir of [root, cli]) {
    const cache = join(dir, 'plugin_data', 'extensor');
    assert.deepEqual(await readdir(cache), ['db-events-cache.json']);
    assert.doesNotMatch(await readFile(join(cache, 'db-events-cache.json'), 'utf8'), /secret/);
  }
});

test('R1 distinguishes complete failure, partial results and an empty readable database', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-broken-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'conversations');
  const provider = new AntigravityProvider({ dataDirectory: root });
  assert.equal((await provider.scan(context)).ok, false);
  await mkdir(dir);
  const bad = join(dir, 'broken.db');
  await writeFile(bad, 'invalid database');
  const failed = await provider.scan(context);
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, 'SCAN_FAILED');
  const db = new DatabaseSync(join(dir, 'valid.db'));
  db.exec('CREATE TABLE steps(idx, metadata); CREATE TABLE gen_metadata(idx, data);');
  db.close();
  const partial = await provider.scan(context);
  if (!partial.ok) assert.fail(partial.error);
  assert.match(partial.warning ?? '', /1/);
  await rm(bad);
  const empty = await provider.scan(context);
  if (!empty.ok) assert.fail(empty.error);
  assert.equal(empty.warning, undefined);
  assert.equal(empty.records.length, 0);
});

test('R1 redacts prior archive errors while preserving usage and failure status', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'conversations'));
  const cache = join(root, 'plugin_data', 'extensor');
  await mkdir(cache, { recursive: true });
  const archive = join(cache, 'usage-history-cache.json');
  await writeFile(archive, JSON.stringify([{
    id: 'archived', conversationId: 'old', timestampMs: Date.now(), inputTokens: 7,
    error: 'secret body', retryErrors: ['secret retry']
  }]));
  const result = await new AntigravityProvider({ dataDirectory: root }).scan(context);
  if (!result.ok) assert.fail(result.error);
  assert.equal(result.records[0].status, 'error');
  assert.equal(result.records[0].inputTokens, 7);
  assert.doesNotMatch(await readFile(archive, 'utf8'), /secret/);
});

test('reports a stable error code when the data directory is missing', async () => {
  const dataDirectory = join(tmpdir(), `extensor-missing-${Date.now()}`);
  const provider = new AntigravityProvider({ dataDirectory });
  const result = await provider.scan(context);

  assert.equal(result.ok, false);
  if (result.ok) assert.fail('provider should fail');
  assert.equal(result.code, 'DATA_DIRECTORY_NOT_FOUND');
});
