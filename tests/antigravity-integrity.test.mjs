import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readUsageSnapshot } from '../src/provider';

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'extensor-integrity-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const dir = join(dataDirectory, 'conversations');
  const cache = join(dataDirectory, 'plugin_data', 'extensor');
  await mkdir(dir);
  const dbPath = join(dir, 'usage.db');
  const seconds = [];
  for (let n = Math.floor(Date.now() / 1000); n; n = Math.floor(n / 128)) {
    seconds.push((n & 127) | (n >= 128 ? 128 : 0));
  }
  const time = Buffer.from([10, seconds.length + 1, 8, ...seconds]);
  const history = new Map();
  let stamp = Math.floor(Date.now() / 1000);
  /** @param {number | null} first @param {number | null} second @param {boolean} [badStep] */
  async function seed(first, second, badStep = false) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS steps(idx PRIMARY KEY, metadata);
        CREATE TABLE IF NOT EXISTS gen_metadata(idx PRIMARY KEY, data);`);
      for (const [i, tokens] of [first, second].entries()) {
        const data = tokens === null ? [10, 4, 34] : [10, 4, 34, 2, 16, tokens, 16, i];
        db.prepare('REPLACE INTO gen_metadata VALUES (?, ?)').run(i, Buffer.from(data));
        db.prepare('REPLACE INTO steps VALUES (?, ?)').run(i, badStep && i === 0 ? Buffer.from([10, 6]) : time);
      }
    } finally {
      db.close();
    }
    await utimes(dbPath, stamp, ++stamp);
  }
  const readCaches = () => Promise.all(['db-events-cache.json', 'usage-history-cache.json']
    .map(name => readFile(join(cache, name), 'utf8')));
  const scan = (force = false, previous = history) => readUsageSnapshot({
    dataDirectory, includeCli: false, includeClaude: false, includeCodex: false, scope: 'all', force
  }, previous);
  return { seed, dir, cache, history, readCaches, scan };
}

test('R06 one or all bad rows preserve history, event stamps and archive through an outage and repair', async t => {
  const { seed, dir, history, readCaches, scan } = await fixture(t);
  await seed(41, 9);
  const first = await scan();
  assert.ok(first.ok && first.data.totalTokens === 50);
  const trusted = [...history.values()][0];
  const before = await readCaches();
  for (const [a, b, badStep] of /** @type {const} */ ([[null, 9, false], [null, null, false], [41, 9, true]])) {
    await seed(a, b, badStep);
    for (const force of [false, true]) {
      const result = await scan(force);
      assert.ok(result.ok);
      assert.equal(result.data.totalTokens, 50);
      assert.equal(result.providers[0].status, 'warning');
      assert.equal(result.providers[0].stale, true);
      assert.equal(result.providers[0].lastSuccessAtMs, first.data.generatedAt);
      assert.equal([...history.values()][0], trusted);
      assert.deepEqual(await readCaches(), before);
    }
    const cold = new Map();
    const fallback = await scan(false, cold);
    assert.ok(fallback.ok && fallback.data.totalTokens === 50);
    assert.equal(cold.size, 0);
  }
  await rename(dir, dir + '-offline');
  const offline = await scan();
  assert.ok(offline.ok && offline.providers[0].stale && offline.data.totalTokens === 50);
  await rename(dir + '-offline', dir);
  await seed(52, 9);
  const repaired = await scan();
  assert.ok(repaired.ok && repaired.data.totalTokens === 61);
  assert.equal(repaired.providers[0].status, 'ok');
  assert.equal(repaired.providers[0].stale, false);
  assert.notEqual([...history.values()][0], trusted);
  await rename(dir, dir + '-offline');
  const latest = await scan();
  assert.ok(latest.ok && latest.providers[0].stale && latest.data.totalTokens === 61);
});

test('R06 a first partial read warns without persisting incomplete usage and all bad rows fail', async t => {
  const { seed, history, scan, cache } = await fixture(t);
  await seed(null, 9);
  const partial = await scan();
  assert.ok(partial.ok && partial.data.totalTokens === 9);
  assert.equal(partial.providers[0].status, 'warning');
  assert.equal(partial.providers[0].lastSuccessAtMs, undefined);
  await seed(null, null);
  const failed = await scan(true);
  assert.ok(!failed.ok && failed.code === 'SCAN_FAILED');
  assert.equal(history.size, 0);
  assert.deepEqual(await readdir(cache).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }), []);
  await seed(41, 9);
  const complete = await scan();
  assert.ok(complete.ok && complete.data.totalTokens === 50);
  assert.equal(complete.providers[0].status, 'ok');
});

test('R06 refreshing a healthy sibling keeps the damaged file indexed with its last good stamp', async t => {
  const { seed, scan, dir, readCaches } = await fixture(t);
  await seed(41, 9);
  await scan();
  const [index, archive] = await readCaches();
  await seed(null, 9);
  const sibling = new DatabaseSync(join(dir, 'sibling.db'));
  sibling.exec('CREATE TABLE steps(idx, metadata); CREATE TABLE gen_metadata(idx, data);');
  sibling.close();
  const result = await scan(true);
  assert.ok(result.ok && result.data.totalTokens === 50 && result.providers[0].stale);
  const [updated, retained] = await readCaches();
  const files = JSON.parse(updated).files;
  assert.ok(files['sibling.db']);
  assert.deepEqual(files['usage.db'], JSON.parse(index).files['usage.db']);
  assert.equal(retained, archive);
});
