import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readUsageSnapshot } from '../src/provider';
import { AntigravityProvider } from '../src/providers/antigravity';
import { ScanWorkerClient } from '../src/worker/client';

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

/** @param {string} directory @param {string} name @param {number} tokens @param {number} [timestampMs] */
async function seedUsage(directory, name, tokens, timestampMs) {
  const conversations = join(directory, 'conversations');
  await mkdir(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, name + '.db'));
  try {
    db.exec('CREATE TABLE steps(idx, metadata); CREATE TABLE gen_metadata(idx, data);');
    const data = [10, 4, 34, 2, 16, tokens];
    if (timestampMs) {
      // A dated step also exercises the vendor's on-disk usage archive.
      const seconds = [];
      for (let n = Math.floor(timestampMs / 1000); n; n = Math.floor(n / 128)) {
        seconds.push((n & 127) | (n >= 128 ? 128 : 0));
      }
      db.prepare('INSERT INTO steps VALUES (1, ?)').run(Buffer.from([10, seconds.length + 1, 8, ...seconds]));
      data.push(16, 1);
    }
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(Buffer.from(data));
  } finally {
    db.close();
  }
}

test('14 selecting only agy CLI skips an installed desktop and preserves CLI cache attribution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-source-selection-'));
  const dataDirectory = join(root, 'antigravity');
  const cli = join(root, 'antigravity-cli');
  const previous = process.env.ANTIGRAVITY_CLI_DATA_DIR;
  delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
    else process.env.ANTIGRAVITY_CLI_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await seedUsage(dataDirectory, 'desktop', 5);
  await seedUsage(cli, 'cli', 7, Date.now());
  const options = { dataDirectory, includeAntigravity: false, includeCodex: false, includeClaude: false };
  const history = new Map();
  const snapshot = await readUsageSnapshot(options, history);
  if (!snapshot.ok) assert.fail(snapshot.message);
  assert.deepEqual(snapshot.data.sources, [{
    id: 'cli', label: 'agy CLI', requests: 1, tokens: 7,
    inputTokens: 7, cacheReadTokens: 0, outputTokens: 0, errors: 0, aborted: 0
  }]);
  assert.deepEqual(snapshot.providers.map(p => [p.providerId, p.path, p.status]), [['agy-cli', cli, 'ok']]);
  assert.equal(snapshot.dataDir, cli);
  assert.deepEqual(await readdir(dataDirectory), ['conversations']);
  const cache = join(cli, 'plugin_data', 'extensor');
  for (const name of ['db-events-cache.json', 'usage-history-cache.json']) {
    assert.match(await readFile(join(cache, name), 'utf8'), /"source":"cli"/);
  }
  await rename(cli, cli + '-offline');
  const offline = await readUsageSnapshot(options, history);
  assert.ok(offline.ok && offline.providers[0].stale);
  assert.equal(offline.data.totalTokens, 7);
});

test('F11 an explicit CLI directory works without a desktop install and respects the switch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-cli-only-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = join(root, 'absent');
  const cli = join(root, 'custom-cli');
  await seedUsage(cli, 'cli', 7);
  const options = { ...context, env: { ANTIGRAVITY_CLI_DATA_DIR: cli } };
  const disabled = await new AntigravityProvider({ dataDirectory, includeCli: false }).scan(options);
  assert.ok(!disabled.ok && disabled.code === 'DATA_DIRECTORY_NOT_FOUND');
  assert.deepEqual(await readdir(cli), ['conversations']);
  const provider = new AntigravityProvider({ dataDirectory });
  for (const force of [true, false]) {
    const result = await provider.scan({ ...options, force });
    if (!result.ok) assert.fail(result.error);
    assert.equal(result.path, cli);
    assert.equal(result.warning, undefined);
    assert.deepEqual(result.records.map(row => [row.agent, row.inputTokens]), [['agy-cli', 7]]);
  }
  assert.deepEqual(await readdir(root), ['custom-cli']);
  await mkdir(dataDirectory);
  const emptyDesktop = await provider.scan(options);
  assert.ok(emptyDesktop.ok && !emptyDesktop.warning);
  assert.equal(emptyDesktop.records[0].agent, 'agy-cli');
  assert.deepEqual(await readdir(dataDirectory), []);
});

test('F11 the sibling CLI default can be overridden, suppressed or combined with desktop data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-sibling-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = join(root, 'antigravity');
  const cli = join(root, 'antigravity-cli');
  const custom = join(root, 'custom');
  await seedUsage(cli, 'cli', 7);
  await seedUsage(custom, 'configured', 11);
  /** @param {NodeJS.ProcessEnv} env @param {boolean} [includeCli] */
  async function totals(env, includeCli = true) {
    const result = await new AntigravityProvider({ dataDirectory, includeCli }).scan({ ...context, env });
    if (!result.ok) return result.code;
    assert.equal(result.warning, undefined);
    return result.records.map(r => [r.agent, r.inputTokens]).sort();
  }
  assert.deepEqual(await totals({}), [['agy-cli', 7]]);
  assert.deepEqual(await totals({ ANTIGRAVITY_CLI_DATA_DIR: custom }), [['agy-cli', 11]]);
  assert.equal(await totals({ ANTIGRAVITY_CLI_DATA_DIR: ' ' }), 'DATA_DIRECTORY_NOT_FOUND');
  assert.equal(await totals({ ANTIGRAVITY_CLI_DATA_DIR: join(root, 'missing') }), 'DATA_DIRECTORY_NOT_FOUND');
  await seedUsage(dataDirectory, 'desktop', 5);
  assert.deepEqual(await totals({}), [['agy-cli', 7], ['antigravity', 5]]);
  assert.deepEqual(await totals({}, false), [['antigravity', 5]]);
  assert.deepEqual(await totals({ ANTIGRAVITY_CLI_DATA_DIR: dataDirectory }), [['antigravity', 5]]);
  await rm(cli, { recursive: true });
  assert.deepEqual(await totals({}), [['antigravity', 5]]);
});

test('F11 a broken CLI database still reports a read failure without desktop data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-broken-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, 'antigravity-cli');
  const provider = new AntigravityProvider({ dataDirectory: join(root, 'antigravity') });
  await mkdir(join(cli, 'conversations'), { recursive: true });
  await writeFile(join(cli, 'conversations', 'broken.db'), 'invalid');
  const failed = await provider.scan(context);
  assert.ok(!failed.ok && failed.code === 'SCAN_FAILED');
  await seedUsage(cli, 'ok', 11);
  const partial = await provider.scan(context);
  assert.ok(partial.ok);
  assert.match(partial.warning ?? '', /^1 /);
  assert.equal(partial.records.length, 1);
});

test('F11 a CLI-only Worker snapshot updates, survives an outage and clears on disable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-cli-worker-'));
  const cli = join(root, 'cli');
  const client = new ScanWorkerClient(join(process.cwd(), 'dist', 'scan-worker.cjs'));
  const previous = process.env.ANTIGRAVITY_CLI_DATA_DIR;
  t.after(async () => {
    client.dispose();
    if (previous === undefined) delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
    else process.env.ANTIGRAVITY_CLI_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  process.env.ANTIGRAVITY_CLI_DATA_DIR = cli;
  const scan = (includeCli = true) => client.scan({
    dataDirectory: join(root, 'missing'), includeCli, includeClaude: false, includeCodex: false,
    scope: 'all', workspaceFolders: []
  });
  await seedUsage(cli, 'first', 7);
  const first = await scan();
  assert.ok(first.ok);
  assert.equal(first.providers[0].path, cli);
  assert.equal(first.providers[0].status, 'ok');
  assert.deepEqual(first.data.sources, [{
    id: 'cli', label: 'agy CLI', requests: 1, tokens: 7,
    inputTokens: 7, cacheReadTokens: 0, outputTokens: 0, errors: 0, aborted: 0
  }]);
  await seedUsage(cli, 'second', 11);
  const second = await scan();
  assert.ok(second.ok && !second.providers[0].stale);
  assert.equal(second.data.totalTokens, 18);
  await rm(cli, { recursive: true });
  const offline = await scan();
  assert.ok(offline.ok && offline.providers[0].stale);
  assert.equal(offline.data.totalTokens, 18);
  const disabled = await scan(false);
  assert.ok(!disabled.ok && disabled.code === 'DATA_DIRECTORY_NOT_FOUND');
  assert.equal((await scan()).ok, false);
});

/** @param {import('node:test').TestContext} t */
async function dualUsage(t) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-dual-'));
  const dataDirectory = join(root, 'antigravity');
  const cli = join(root, 'antigravity-cli');
  const client = new ScanWorkerClient(join(process.cwd(), 'dist', 'scan-worker.cjs'));
  const previous = process.env.ANTIGRAVITY_CLI_DATA_DIR;
  delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
  t.after(async () => {
    client.dispose();
    if (previous === undefined) delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
    else process.env.ANTIGRAVITY_CLI_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  /** @param {import('../src/worker/types').WorkerScanOptions} [options] */
  async function scan(options) {
    const result = await client.scan({
      dataDirectory, includeClaude: false, includeCodex: false, scope: 'all', ...options
    });
    if (!result.ok) assert.fail(result.message);
    assert.deepEqual(result.providers.map(p => p.providerId), [options?.includeAntigravity === false ? 'agy-cli' : 'antigravity']);
    assert.equal(result.providers[0].recordCount, result.data.totalRequests);
    return result;
  }
  await seedUsage(dataDirectory, 'desktop', 5);
  await seedUsage(cli, 'cli', 7);
  return { dataDirectory, cli, scan };
}

test('14 Worker drops disabled desktop history without losing CLI data or double-counting a shared path', async t => {
  const { dataDirectory, scan } = await dualUsage(t);
  assert.equal((await scan()).data.totalTokens, 12);
  const onlyCli = { includeAntigravity: false };
  await rename(dataDirectory, dataDirectory + '-offline');
  assert.equal((await scan(onlyCli)).data.totalTokens, 7);
  const enabled = await scan();
  assert.equal(enabled.data.totalTokens, 7);
  assert.ok(!enabled.providers[0].stale);
  await rename(dataDirectory + '-offline', dataDirectory);
  process.env.ANTIGRAVITY_CLI_DATA_DIR = dataDirectory;
  const usage = { requests: 1, tokens: 5, inputTokens: 5, cacheReadTokens: 0, outputTokens: 0, errors: 0, aborted: 0 };
  assert.deepEqual((await scan(onlyCli)).data.sources, [{ id: 'cli', label: 'agy CLI', ...usage }]);
  assert.deepEqual((await scan()).data.sources, [{ id: 'app', label: 'Antigravity', ...usage }]);
});

test('S02 a vanished desktop keeps its last success while CLI usage advances and recovers independently', async t => {
  const { dataDirectory, cli, scan } = await dualUsage(t);
  const first = await scan();
  assert.equal(first.data.totalTokens, 12);
  const desktop = join(dataDirectory, 'conversations');
  await rename(desktop, desktop + '-offline');
  const offline = await scan();
  assert.equal(offline.data.totalTokens, 12);
  assert.equal(offline.providers[0].status, 'warning');
  assert.ok(offline.providers[0].stale);
  assert.equal(offline.providers[0].lastSuccessAtMs, first.providers[0].lastSuccessAtMs);
  assert.match(offline.providers[0].message ?? '', /desktop/);
  assert.deepEqual(offline.providerWarnings, [offline.providers[0].message]);
  await seedUsage(cli, 'second', 9);
  const updated = await scan({ force: true });
  assert.equal(updated.data.totalTokens, 21);
  assert.equal(updated.totalRecords, 3);
  assert.equal(updated.unattributedRecords, 3);
  await rename(desktop + '-offline', desktop);
  const recovered = await scan();
  assert.equal(recovered.data.totalTokens, 21);
  assert.equal(recovered.providers[0].status, 'ok');
  assert.ok(!recovered.providers[0].stale);
  await writeFile(join(desktop, 'broken.db'), 'invalid');
  await seedUsage(dataDirectory, 'partial', 41);
  await seedUsage(cli, 'third', 11);
  const partial = await scan();
  assert.equal(partial.data.totalTokens, 32);
  assert.equal(partial.providers[0].lastSuccessAtMs, recovered.providers[0].lastSuccessAtMs);
  assert.ok(partial.providers[0].stale);
  assert.deepEqual(partial.data.sources.map(row => [row.id, row.tokens]).sort(), [['app', 5], ['cli', 27]]);
  await rm(cli, { recursive: true });
  const both = await scan();
  assert.equal(both.data.totalTokens, 32);
  assert.ok(both.providers[0].stale);
  assert.match(both.providers[0].message ?? '', /desktop.*agy CLI/);
  assert.equal(both.providers[0].lastSuccessAtMs, recovered.providers[0].lastSuccessAtMs);
  await rm(join(desktop, 'broken.db'));
  const cliOffline = await scan();
  assert.equal(cliOffline.data.totalTokens, 73);
  assert.match(cliOffline.providers[0].message ?? '', /agy CLI/);
  assert.equal(cliOffline.providers[0].lastSuccessAtMs, partial.data.generatedAt);
  await mkdir(join(cli, 'conversations'), { recursive: true });
  const empty = await scan();
  assert.equal(empty.data.totalTokens, 46);
  assert.ok(!empty.providers[0].stale);
});

test('S02 a complete empty source clears history even when its sibling is unreadable', async t => {
  const { dataDirectory, cli, scan } = await dualUsage(t);
  await scan();
  await rm(join(dataDirectory, 'conversations', 'desktop.db'));
  await writeFile(join(cli, 'conversations', 'cli.db'), 'invalid');
  const empty = await scan({ force: true });
  assert.equal(empty.data.totalTokens, 7);
  assert.equal(empty.providers[0].status, 'warning');
  assert.ok(empty.providers[0].stale);
  assert.match(empty.providers[0].message ?? '', /agy CLI/);
  await rm(dataDirectory, { recursive: true });
  const disabled = await scan({ includeCli: false });
  assert.equal(disabled.data.totalTokens, 0);
  assert.ok(disabled.providers[0].stale);
  await seedUsage(dataDirectory, 'restored', 13);
  const restored = await scan();
  assert.equal(restored.data.totalTokens, 13);
  assert.ok(!restored.providers[0].stale);
  await rm(cli, { recursive: true });
  assert.equal((await scan()).providers[0].status, 'ok');
});

test('S02 returning empty directories clear dated usage despite on-disk archives', async t => {
  const { dataDirectory, cli, scan } = await dualUsage(t);
  await seedUsage(dataDirectory, 'dated-app', 13, Date.now());
  await seedUsage(cli, 'dated-cli', 17, Date.now());
  const first = await scan();
  assert.equal(first.data.totalTokens, 42);
  assert.equal(first.data.ranges?.['7d'].totalTokens, 30);
  const desktop = join(dataDirectory, 'conversations');
  const terminal = join(cli, 'conversations');
  await rename(desktop, desktop + '-offline');
  await rename(terminal, terminal + '-offline');
  const offline = await scan();
  assert.equal(offline.data.totalTokens, 42);
  assert.ok(offline.providers[0].stale);
  await mkdir(desktop);
  assert.equal((await scan()).data.totalTokens, 24);
  await mkdir(terminal);
  const empty = await scan({ force: true });
  assert.equal(empty.data.totalRequests, 0);
  assert.equal(empty.totalRecords, 0);
  assert.equal(empty.providers[0].status, 'ok');
  assert.ok(!empty.providers[0].stale);
});

test('S02 CLI history follows its own directory, switch and scope, and never doubles a shared root', async t => {
  const { dataDirectory, cli, scan } = await dualUsage(t);
  await scan();
  await rm(join(cli, 'conversations'), { recursive: true });
  await seedUsage(dataDirectory, 'second', 11);
  const stale = await scan();
  assert.equal(stale.data.totalTokens, 23);
  assert.ok(stale.providers[0].stale);
  const disabled = await scan({ includeCli: false });
  assert.equal(disabled.data.totalTokens, 16);
  assert.equal(disabled.providers[0].status, 'ok');
  assert.equal((await scan()).data.totalTokens, 16);
  await seedUsage(cli, 'next', 9);
  assert.equal((await scan()).data.totalTokens, 25);
  process.env.ANTIGRAVITY_CLI_DATA_DIR = dataDirectory;
  const shared = await scan();
  assert.equal(shared.data.totalTokens, 16);
  assert.deepEqual(shared.data.sources.map(row => row.id), ['app']);
  assert.ok(!shared.providers[0].stale);
  process.env.ANTIGRAVITY_CLI_DATA_DIR = cli;
  await rm(cli, { recursive: true });
  assert.equal((await scan()).data.totalTokens, 16);
  await seedUsage(cli, 'next', 9);
  await scan();
  await rm(cli, { recursive: true });
  const scoped = await scan({ scope: 'current', workspaceFolders: [dataDirectory] });
  assert.equal(scoped.totalRecords, 2);
  assert.equal(scoped.data.totalTokens, 0);
  assert.ok(!scoped.providers[0].stale);
  assert.equal((await scan()).data.totalTokens, 16);
});

test('S02 a CLI alias of the desktop drops the previous independent CLI history', async t => {
  const { dataDirectory, cli, scan } = await dualUsage(t);
  await scan();
  await rm(cli, { recursive: true });
  await symlink(dataDirectory, cli, 'junction');
  const shared = await scan();
  assert.equal(shared.data.totalTokens, 5);
  assert.equal(shared.providers[0].status, 'ok');
  await unlink(cli);
  const desktop = await scan();
  assert.equal(desktop.data.totalTokens, 5);
  assert.ok(!desktop.providers[0].stale);
});

test('S02 the first partial scan saves only its healthy source across outages and directory changes', async t => {
  const { dataDirectory, cli, scan } = await dualUsage(t);
  process.env.ANTIGRAVITY_CLI_DATA_DIR = cli;
  await writeFile(join(dataDirectory, 'conversations', 'broken.db'), 'invalid');
  const partial = await scan();
  assert.equal(partial.data.totalTokens, 12);
  assert.equal(partial.providers[0].status, 'warning');
  assert.ok(!partial.providers[0].stale);
  await rm(cli, { recursive: true });
  await rm(dataDirectory, { recursive: true });
  const both = await scan();
  assert.equal(both.data.totalTokens, 7);
  assert.equal(both.providers[0].status, 'error');
  assert.ok(both.providers[0].stale);
  assert.equal(both.providers[0].lastSuccessAtMs, partial.data.generatedAt);
  const moved = await scan({ dataDirectory: dataDirectory + '-other' });
  assert.equal(moved.data.totalTokens, 7);
  assert.ok(moved.providers[0].stale);
});

test('reports a stable error code when the data directory is missing', async () => {
  const dataDirectory = join(tmpdir(), `extensor-missing-${Date.now()}`);
  const provider = new AntigravityProvider({ dataDirectory });
  const result = await provider.scan(context);

  assert.equal(result.ok, false);
  if (result.ok) assert.fail('provider should fail');
  assert.equal(result.code, 'DATA_DIRECTORY_NOT_FOUND');
});
