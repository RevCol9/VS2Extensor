import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { readUsageSnapshot } from '../src/provider';

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'extensor-attribution-'));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const dir = join(dataDirectory, 'conversations');
  await mkdir(dir);
  const file = join(dir, 'usage.db');
  const cache = join(dataDirectory, 'plugin_data', 'extensor');
  const index = join(cache, 'db-events-cache.json');
  const archive = join(cache, 'usage-history-cache.json');
  const db = new DatabaseSync(file);
  let stamp = Math.floor(Date.now() / 1000);
  try {
    db.exec(`CREATE TABLE steps(idx, metadata);
      CREATE TABLE gen_metadata(idx, data);
      CREATE TABLE trajectory_metadata_blob(id PRIMARY KEY, data);
      INSERT INTO gen_metadata VALUES(1, X'0A04220210251001');`);
    const seconds = [];
    for (let n = stamp; n; n = Math.floor(n / 128)) seconds.push((n & 127) | (n >= 128 ? 128 : 0));
    db.prepare('INSERT INTO steps VALUES(1, ?)').run(Buffer.from([10, seconds.length + 1, 8, ...seconds]));
  } finally {
    db.close();
  }
  /** @param {string} path */
  async function setProject(path) {
    const db = new DatabaseSync(file);
    try {
      const bytes = Buffer.from(path.replaceAll('\\', '/'));
      assert.ok(bytes.length < 128);
      db.prepare("REPLACE INTO trajectory_metadata_blob VALUES('main', ?)").run(
        Buffer.from([58, bytes.length, ...bytes]));
    } finally {
      db.close();
    }
    await utimes(file, stamp, ++stamp);
  }
  /** @param {string} path */
  async function checkDisk(path) {
    const parsed = JSON.parse(await readFile(index, 'utf8'));
    assert.equal(parsed.version, 6);
    const archived = JSON.parse(await readFile(archive, 'utf8'));
    for (const events of [parsed.files['usage.db'].events, archived]) {
      assert.equal(events.length, 1);
      assert.equal(events[0].projectPath, path.replaceAll('\\', '/'));
      assert.equal(events[0].projectName, basename(path));
      assert.equal(events[0].inputTokens, 37);
    }
  }
  const options = { dataDirectory, includeCli: false, includeClaude: false, includeCodex: false };
  /** @param {string} workspace */
  const scan = (workspace) => readUsageSnapshot({ ...options, scope: 'current', workspaceFolders: [workspace] });
  /** @param {string} workspace */
  async function freshScan(workspace) {
    const source = `
      import { DatabaseSync } from 'node:sqlite';
      import { readUsageSnapshot } from './src/provider.ts';
      let reads = 0;
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (...args) {
        reads++;
        return exec.apply(this, args);
      };
      const snapshot = await readUsageSnapshot(JSON.parse(process.argv[1]));
      if (!snapshot.ok || snapshot.providers[0].status !== 'ok') throw new Error('Unexpected scan failure');
      console.log(JSON.stringify({ reads, tokens: snapshot.data.totalTokens }));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', '--input-type=module', '--eval', source,
      JSON.stringify({ ...options, scope: 'current', workspaceFolders: [workspace] })
    ]);
    return JSON.parse(stdout);
  }
  const a = join(dataDirectory, 'A', 'project');
  const b = join(dataDirectory, 'B', 'project');
  return { a, b, setProject, scan, freshScan, checkDisk, index };
}

test('R06 ordinary refresh backfills attribution and moves between same-named workspaces', async t => {
  const { a, b, setProject, scan, freshScan, checkDisk } = await fixture(t);
  const unassigned = await scan(a);
  assert.ok(unassigned.ok && unassigned.data.totalTokens === 0 && unassigned.unattributedRecords === 1);
  await setProject(a);
  const assigned = await scan(a);
  assert.ok(assigned.ok && assigned.data.totalTokens === 37);
  await checkDisk(a);
  await setProject(b);
  const moved = await scan(a);
  assert.ok(moved.ok && moved.data.totalTokens === 0);
  await checkDisk(b);
  assert.deepEqual(await freshScan(b), { reads: 0, tokens: 37 });
  assert.deepEqual(await freshScan(a), { reads: 0, tokens: 0 });
});

test('R06 fresh processes replace a wrong name and invalidate v5 even with a matching stamp', async t => {
  const { a, b, setProject, scan, freshScan, checkDisk, index } = await fixture(t);
  await setProject(a);
  await scan(a);
  const parsed = JSON.parse(await readFile(index, 'utf8'));
  const entry = parsed.files['usage.db'];
  entry.events[0].projectName = 'old-name';
  entry.stamp = 'older';
  await writeFile(index, JSON.stringify(parsed));
  assert.deepEqual(await freshScan(a), { reads: 1, tokens: 37 });
  await checkDisk(a);
  await setProject(b);
  assert.deepEqual(await freshScan(b), { reads: 1, tokens: 37 });
  await checkDisk(b);
  const legacy = JSON.parse(await readFile(index, 'utf8'));
  legacy.version = 5;
  legacy.files['usage.db'].events[0].projectPath = a.replaceAll('\\', '/');
  await writeFile(index, JSON.stringify(legacy));
  assert.deepEqual(await freshScan(b), { reads: 1, tokens: 37 });
  await checkDisk(b);
  assert.deepEqual(await freshScan(b), { reads: 0, tokens: 37 });
});
