import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { historyWorkspaces } from '../src/collaboration/adapters/history-workspace';
import { stamp } from '../src/collaboration/adapters/history-jsonl';
import { ownWindowsFixture } from './fixtures/windows-owner.mjs';

const worker = resolve('dist/pairing-worker.cjs');
const signal = new AbortController().signal;

/** @param {number} tag @param {string | Buffer} value */
function field(tag, value) {
  const bytes = Buffer.from(value);
  const size = [];
  let n = bytes.length;
  do {
    size.push((n & 127) | (n >= 128 ? 128 : 0));
    n >>>= 7;
  } while (n);
  return Buffer.concat([Buffer.from([tag * 8 + 2, ...size]), bytes]);
}

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const dir = resolve('.vscode-test');
  await mkdir(dir, { recursive: true });
  const home = await mkdtemp(join(await realpath(dir), 'offline-workspaces-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const conversations = join(home, 'conversations');
  const project = join(home, '中文 #1');
  /** @param {string} id */
  const path = id => join(conversations, id + '.db');
  /** @param {Buffer} metadata @param {string} [id] */
  function add(metadata, id = randomUUID().toString()) {
    const db = new DatabaseSync(path(id));
    try {
      db.exec('CREATE TABLE trajectory_metadata_blob(id PRIMARY KEY, data)');
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES('main', ?)").run(metadata);
    } finally { db.close(); }
    return id;
  }
  return { home, conversations, project, path, add };
}

test('offline Antigravity metadata reads nested and legacy local workspaces without touching the database', async t => {
  const { home, conversations, project, path, add } = await fixture(t);
  assert.equal((await historyWorkspaces(home, [randomUUID()], signal, 'not-a-worker')).size, 0);
  await mkdir(conversations);
  const one = add(field(1, field(1, pathToFileURL(project).href)));
  const many = add(Buffer.concat([field(1, field(1, project)), field(1, field(2, home))]));
  const legacy = add(field(7, project.replaceAll('\\', '/')));
  const absent = randomUUID();
  await ownWindowsFixture(home);
  const initial = await readFile(path(one));
  const files = await readdir(conversations);
  const result = await historyWorkspaces(home, [one, many, legacy, absent], signal, worker);
  assert.deepEqual(result.get(one), [project]);
  assert.deepEqual(result.get(many), [project, home]);
  assert.deepEqual(result.get(legacy), [project]);
  assert.ok(!result.has(absent));
  assert.deepEqual(await readdir(conversations), files);
  assert.deepEqual(await readFile(path(one)), initial);
});

test('unreadable or hot databases cannot silently fall back to a weaker project hint', async t => {
  const { home, conversations, project, path, add } = await fixture(t);
  await mkdir(conversations);
  const valid = field(7, project);
  const ok = add(valid);
  const wal = add(valid);
  const journal = add(valid);
  const remote = add(field(1, field(1, 'vscode-remote://ssh-remote+host/tmp')));
  const relative = add(field(7, 'relative/project'));
  const malformed = add(Buffer.from([58, 100, 2]));
  const oversized = add(Buffer.alloc(1024 * 1024));
  const alias = randomUUID();
  const db = add(valid);
  const view = randomUUID();
  const fake = new DatabaseSync(path(view));
  try {
    fake.exec("CREATE VIEW trajectory_metadata_blob AS SELECT 'main' AS id, X'" + valid.toString('hex') + "' AS data");
  } finally { fake.close(); }
  const generated = randomUUID();
  const computed = new DatabaseSync(path(generated));
  try {
    computed.exec("CREATE TABLE trajectory_metadata_blob(id PRIMARY KEY, data AS (X'" +
      valid.toString('hex') + "')); INSERT INTO trajectory_metadata_blob(id) VALUES ('main')");
  } finally { computed.close(); }
  await ownWindowsFixture(home);
  await Promise.all([
    writeFile(path(wal) + '-wal', 'active'), writeFile(path(journal) + '-journal', 'hot'),
    link(path(db), path(alias))
  ]);
  const blocked = [wal, journal, remote, relative, malformed, oversized, alias, db, view, generated];
  const result = await historyWorkspaces(home, [...blocked, ok, '../' + ok], signal, worker);
  for (const id of blocked) assert.deepEqual(result.get(id), []);
  assert.deepEqual(result.get(ok), [project]);
  assert.ok(!result.has('../' + ok));
  assert.equal(await readFile(path(wal) + '-wal', 'utf8'), 'active');
  assert.equal(await readFile(path(journal) + '-journal', 'utf8'), 'hot');
});

test('directory aliases and cancellation never supply project evidence', async t => {
  const { home, conversations, project } = await fixture(t);
  const id = randomUUID();
  await mkdir(project);
  await symlink(project, conversations, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual((await historyWorkspaces(home, [id], signal, worker)).get(id), []);
  const abort = new AbortController();
  abort.abort();
  assert.equal((await historyWorkspaces(home, [id], abort.signal, worker)).size, 0);
});

test('agy database identity rejects renamed roots and child metadata before a transcript can be trusted', async t => {
  const { home, conversations, project, add } = await fixture(t);
  await mkdir(conversations);
  const id = randomUUID();
  const workspace = field(1, field(1, project));
  const root = Buffer.concat([workspace, field(6, id)]);
  add(root, id);
  const blocked = [
    add(root), // An unchanged copy with a new filename still belongs to the original root.
    add(Buffer.concat([workspace, field(5, id)])),
    add(Buffer.concat([workspace, field(8, field(1, 'self'))])),
    add(Buffer.concat([workspace, Buffer.from([0x88, 1, 1])])), // Field 17, depth 1.
    add(Buffer.concat([workspace, field(6, id), field(6, randomUUID())]))
  ];
  await ownWindowsFixture(home);
  const result = await historyWorkspaces(home, [id, ...blocked], signal, worker);
  assert.deepEqual(result.get(id), [project]);
  for (const child of blocked) assert.deepEqual(result.get(child), []);
});

test('a changed database cannot be read under an earlier check of its identity', async t => {
  const { conversations, project, path, add } = await fixture(t);
  await mkdir(conversations);
  const id = add(field(7, project));
  const version = stamp(await lstat(path(id), { bigint: true }));
  const db = new DatabaseSync(path(id));
  try {
    db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(field(7, conversations));
    db.exec('CREATE TABLE extra(id)');
  } finally { db.close(); }
  const task = new Worker(worker, { workerData: { directory: conversations, files: new Map([[id, version]]) } });
  try {
    const [result] = await once(task, 'message');
    assert.equal(result.has(id), false);
  } finally { await task.terminate(); }
});
