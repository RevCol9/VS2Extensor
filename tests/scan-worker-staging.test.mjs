import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getEnvironmentData, isMainThread, setEnvironmentData, threadId } from 'node:worker_threads';
import { tsImport } from 'tsx/esm/api';

// Exercise the real source worker. Pause after SQLite opens the copied WAL,
// so cancellation cannot race a fast query or rely on a large fixture.
if (!isMainThread) {
  // Listening here can consume the only scan request while tsImport is pending.
  const dataDirectory = getEnvironmentData(import.meta.url);
  if (typeof dataDirectory !== 'string') throw new Error('Missing isolated staging fixture');
  const pause = join(dataDirectory, 'pause');
  if (existsSync(pause)) {
    DatabaseSync.prototype.exec = function () {
      // Windows cannot rename a directory containing an open SQLite handle.
      if (existsSync(join(dataDirectory, 'close-before-pause'))) this.close();
      writeFileSync(join(pause, String(threadId)), '');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
  }
  await tsImport('../src/worker/scan-worker.ts', import.meta.url);
} else {
  const { ScanWorkerClient } = await import('../src/worker/client');

  /** @param {import('node:test').TestContext} t @param {boolean} [cli] */
  async function fixture(t, cli = false) {
    const root = await mkdtemp(join(tmpdir(), 'extensor-stages-'));
    const dataDirectory = join(root, 'antigravity');
    const dir = cli ? join(root, 'antigravity-cli') : dataDirectory;
    const pause = join(dataDirectory, 'pause');
    const cache = join(dir, 'plugin_data', 'extensor');
    const conversations = join(dir, 'conversations');
    const directories = [pause, conversations, cache];
    if (cli) directories.push(join(dataDirectory, 'conversations'));
    await Promise.all(directories.map(path => mkdir(path, { recursive: true })));
    const db = new DatabaseSync(join(conversations, 'sample.db'));
    const worker = fileURLToPath(import.meta.url);
    const client = new ScanWorkerClient(worker);
    const other = new ScanWorkerClient(worker);
    const previous = process.env.ANTIGRAVITY_CLI_DATA_DIR;
    setEnvironmentData(import.meta.url, dataDirectory);
    process.env.ANTIGRAVITY_CLI_DATA_DIR = cli ? dir : '';
    t.after(async () => {
      client.dispose();
      other.dispose();
      setEnvironmentData(import.meta.url, undefined);
      if (previous === undefined) delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
      else process.env.ANTIGRAVITY_CLI_DATA_DIR = previous;
      db.close();
      await rm(root, { recursive: true, force: true });
    });
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE steps(idx, metadata);
      CREATE TABLE gen_metadata(idx, data);
      CREATE TABLE body(text);
      INSERT INTO body VALUES ('synthetic-main');
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO body VALUES ('synthetic-wal');
      INSERT INTO gen_metadata VALUES(1, X'0A0422021005');`);
    const options = { dataDirectory, includeCli: cli, includeClaude: false, includeCodex: false, force: true };
    const stages = async () => (await readdir(cache)).filter(name => name.startsWith('sqlite-'));
    async function copied(count = 1) {
      const end = Date.now() + 8000;
      while ((await readdir(pause)).length < count) {
        assert.ok(Date.now() < end, `Timed out waiting for SQLite pause markers (expected ${count})`);
        await delay(15);
      }
      const names = await stages();
      assert.equal(names.length, count);
      for (const name of names) {
        const stage = join(cache, name);
        const [subdir] = await readdir(stage);
        const path = join(stage, subdir, 'db.sqlite');
        assert.ok((await readFile(path)).includes('synthetic-main'));
        assert.ok((await readFile(path + '-wal')).includes('synthetic-wal'));
      }
      return names;
    }
    const source = async () => Promise.all((await readdir(conversations)).map(async name =>
      [name, await readFile(join(conversations, name))]));
    return { client, other, options, stages, copied, source, cache, pause, conversations };
  }

  test('R01 hiding a view cancels only that window and cleans before scan resolves', async t => {
    const { client, other, options, stages, copied, source } = await fixture(t);
    const before = await source();
    const hidden = client.scan(options);
    const [first] = await copied();
    const visible = other.scan(options);
    const both = await copied(2);
    client.cancel();
    const result = await hidden;
    assert.ok(!result.ok && result.code === 'WORKER_CANCELLED');
    assert.deepEqual(await stages(), both.filter(name => name !== first));
    other.dispose();
    const disposed = await visible;
    assert.ok(!disposed.ok && disposed.code === 'WORKER_CANCELLED');
    assert.deepEqual(await stages(), []);
    assert.deepEqual(await source(), before);
  });

  test('R01 replacing a CLI scan retains the old cleanup target and handles normal completion', async t => {
    const { client, options, copied, source, stages, pause } = await fixture(t, true);
    const before = await source();
    const old = client.scan(options);
    await copied();
    await rm(pause, { recursive: true });
    process.env.ANTIGRAVITY_CLI_DATA_DIR = '';
    const replacement = client.scan({ ...options, includeCli: false, scope: 'all' });
    const cancelled = await old;
    assert.ok(!cancelled.ok && cancelled.code === 'WORKER_CANCELLED');
    assert.deepEqual(await stages(), []);
    const appOnly = await replacement;
    if (!appOnly.ok) assert.fail(appOnly.message);
    assert.equal(appOnly.data.totalTokens, 0);
    process.env.ANTIGRAVITY_CLI_DATA_DIR = join(options.dataDirectory, '..', 'antigravity-cli');
    const normal = await client.scan(options);
    assert.ok(normal.ok && normal.data.totalTokens === 5);
    assert.deepEqual(await stages(), []);
    assert.deepEqual(await source(), before);
  });

  test('R01 timeout removes the staged database, WAL and sidecars', async t => {
    const { client, options, copied, stages, source } = await fixture(t);
    const before = await source();
    const scan = client.scan(options, 3000);
    await copied();
    const result = await scan;
    assert.ok(!result.ok && result.code === 'WORKER_TIMEOUT');
    assert.deepEqual(await stages(), []);
    assert.deepEqual(await source(), before);
  });

  test('R01 a substituted stage cannot redirect cleanup to source data', async t => {
    const { client, options, copied, cache, source, conversations } = await fixture(t);
    const before = await source();
    writeFileSync(join(options.dataDirectory, 'close-before-pause'), '');
    const scan = client.scan(options);
    const [name] = await copied();
    const path = join(cache, name);
    await rename(path, join(cache, 'moved'));
    await symlink(conversations, path, 'junction');
    client.cancel();
    await scan;
    assert.deepEqual(await source(), before);
    assert.ok(existsSync(path));
  });
}
