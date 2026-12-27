import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { constants, existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION } from '../src/collaboration/storage/migrations';
import { backupProject, ensureCollaborationStorage } from '../src/collaboration/storage/paths';
import { CollaborationStore, openCollaborationStore } from '../src/collaboration/storage/store';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

const projectId = 'd'.repeat(64);
const workerPath = join(process.cwd(), 'dist', 'collaboration-worker.cjs');
const fixture = fileURLToPath(new URL('./fixtures/collaboration-crash.cjs', import.meta.url));
const groupId = 'main';
const member = { groupId, membershipId: 'reader' };
const original = /** @type {const} */ ({
  groupId, subject: 'api.one', topic: 'api', title: 'Original', body: 'Original body',
  status: 'active', risk: 'normal', publishedAtMs: 10
});
/** @param {number} [expectedStateRevision] @param {string} [requestId] */
function scenarios(expectedStateRevision, requestId) {
  return /** @type {const} */ ([
    ['publishRevision', {
      ...original, title: 'Replacement', body: 'New body', baseSeq: 1, publishedAtMs: 12, expectedStateRevision
    }, requestId],
    ['confirmReceipts', { ...member, seqs: [1, 2], receivedAtMs: 12, expectedStateRevision }, requestId],
    ['switchGroup', {
      ...member, targetGroupId: 'other', newMembershipId: 'next', topics: ['model', 'test'],
      leftAtMs: 12, joinedAtMs: 13, expectedStateRevision
    }, requestId]
  ]);
}
/** @typedef {ReturnType<typeof scenarios>[number]} Scenario */

/** @template T @param {import('../src/collaboration/storage/worker-protocol').WorkerQueryResult<T>} result */
function success(result) {
  if (!result.ok) assert.fail(result.code + ' ' + result.message);
  return result;
}

/** @param {import('node:test').TestContext} t */
async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

/** @param {import('node:test').TestContext} t */
async function seed(t) {
  const dataRoot = await temporaryRoot(t);
  const opened = await openCollaborationStore({ dataRoot, projectId });
  if (!opened.ok) assert.fail(opened.message);
  const { store } = opened;
  try {
    success(store.createGroup({ id: groupId, name: 'Main', requestId: 'group' }));
    success(store.createGroup({ id: 'other', name: 'Other', requestId: 'other' }));
    success(store.createSession({
      id: 'session', agent: 'codex', name: 'Reader', role: 'Review', requestId: 'session'
    }));
    success(store.joinGroup({
      ...member, sessionId: 'session', topics: ['api'], joinedAtMs: 1, requestId: 'join'
    }));
    success(store.publishRevision({ ...original, requestId: 'first' }));
    success(store.publishRevision({ ...original, subject: 'api.two', requestId: 'second' }));
    const state = success(store.getStateRevision()).data;
    return { dataRoot, databasePath: store.databasePath, state };
  } finally {
    store.close();
  }
}

/** @typedef {Awaited<ReturnType<typeof seed>>} Project */

/** @param {Project} project @param {Scenario} scenario @param {string} boundary */
async function crashProcess({ dataRoot, databasePath }, [operation, payload], boundary) {
  assert.ok(existsSync(workerPath), `Built collaboration worker missing at ${workerPath}. Run npm run build first.`);
  const child = fork(fixture, [], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const signal = AbortSignal.timeout(10_000);
  /** @param {object} request */
  async function send(request) {
    const reply = once(child, 'message', { signal });
    child.send({ generation: 1, ...request });
    return (await reply)[0];
  }
  try {
    const opened = await send({ type: 'open', callId: 1, dataRoot, projectId });
    assert.ok(opened.result?.ok);
    const reached = await send({
      type: 'mutate', callId: 2, operation, requestId: boundary,
      payload
    });
    assert.deepEqual(reached, { boundary });
    assert.ok(child.kill('SIGKILL'));
    const [code, reason] = await exited;
    assert.ok(reason === 'SIGKILL' || (process.platform === 'win32' && code !== 0));
    assert.ok((await stat(databasePath + '-wal')).size > 32);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}

/** @param {Project} project @param {string} boundary */
async function crashWorker({ dataRoot, state }, boundary) {
  assert.ok(existsSync(workerPath), `Built collaboration worker missing at ${workerPath}. Run npm run build first.`);
  const client = new CollaborationWorkerClient(fixture);
  try {
    const connection = success(await client.open(dataRoot, projectId)).data;
    const writing = connection.mutate(...scenarios(state, boundary)[0]);
    const queued = connection.mutate('createGroup', { id: 'queued', name: 'Queued' }, 'queued');
    const result = await writing;
    if (result.ok || result.code !== 'WORKER_FAILED') assert.fail('Expected worker exit');
    assert.match(result.message, boundary === 'before' ? /code 71/ : /code 72/);
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.requestId, boundary);
    const cancelled = await queued;
    if (cancelled.ok || cancelled.code !== 'WORKER_FAILED') assert.fail('Expected queued failure');
    assert.equal(cancelled.outcome, undefined);
    const reopened = success(await client.open(dataRoot, projectId)).data;
    assert.equal(success(await reopened.query('hasCommand', { commandId: 'queued' })).data, false);
    assert.equal((await connection.query('getStateRevision')).ok, false);
  } finally {
    await client.dispose();
  }
}

/** @param {Project} project @param {Scenario} scenario @param {string} boundary @param {boolean} committed */
function verifyRows({ databasePath, state }, [operation], boundary, committed) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('SELECT state_rev FROM meta').get()?.state_rev, state + Number(committed));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commands').get()?.n, state + Number(committed));
    const command = db.prepare('SELECT operation, result_ref FROM commands WHERE request_id = ?').get(boundary);
    assert.equal(command?.operation, committed ? operation : undefined);
    const replaced = committed && operation === 'publishRevision';
    const revisions = db.prepare('SELECT seq, base_seq, status, body FROM revisions ORDER BY seq')
      .all().map(r => [r.seq, r.base_seq, r.status, r.body]);
    assert.deepEqual(revisions, [
      [1, null, replaced ? 'replaced' : 'active', 'Original body'],
      [2, null, 'active', 'Original body'],
      ...(replaced ? [[3, 1, 'active', 'New body']] : [])
    ]);
    const receipts = db.prepare('SELECT * FROM receipts ORDER BY seq').all()
      .map(r => [r.group_id, r.member_id, r.seq, r.received_ms]);
    assert.deepEqual(receipts, committed && operation === 'confirmReceipts'
      ? [['main', 'reader', 1, 12], ['main', 'reader', 2, 12]] : []);
    const switched = committed && operation === 'switchGroup';
    const memberships = db.prepare('SELECT * FROM memberships ORDER BY joined_ms').all()
      .map(m => [m.group_id, m.id, m.session_id, m.joined_ms, m.left_ms]);
    assert.deepEqual(memberships, [
      ['main', 'reader', 'session', 1, switched ? 12 : null],
      ...(switched ? [['other', 'next', 'session', 13, null]] : [])
    ]);
    const topics = db.prepare('SELECT * FROM subscriptions ORDER BY topic').all()
      .map(s => [s.group_id, s.member_id, s.topic]);
    assert.deepEqual(topics, switched
      ? [['other', 'next', 'model'], ['other', 'next', 'test']] : [['main', 'reader', 'api']]);
    return command?.result_ref;
  } finally {
    db.close();
  }
}

/** @param {Project} project @param {Scenario} scenario @param {string} boundary */
async function recover(project, scenario, boundary) {
  assert.ok(existsSync(workerPath), `Built collaboration worker missing at ${workerPath}. Run npm run build first.`);
  const { dataRoot, state } = project;
  const committed = boundary === 'after';
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const connection = success(await client.open(dataRoot, projectId)).data;
    const found = success(await connection.query('hasCommand', { commandId: boundary }));
    assert.equal(found.data, committed);
    assert.equal(found.stateRevision, state + Number(committed));
    const previous = verifyRows(project, scenario, boundary, committed);
    const retry = success(await connection.mutate(...scenario));
    assert.equal(retry.replayed, committed);
    if (committed) assert.equal(retry.data, previous);
    assert.equal(retry.stateRevision, state + 1);
    const again = success(await connection.mutate(...scenario));
    assert.equal(again.replayed, true);
    assert.equal(again.data, retry.data);
    const conflict = await connection.mutate('createGroup', { id: 'bad', name: 'Bad' }, boundary);
    assert.equal(conflict.ok ? null : conflict.code, 'IDEMPOTENCY_MISMATCH');
    assert.equal(verifyRows(project, scenario, boundary, true), retry.data);
  } finally {
    await client.dispose();
  }
}

const options = { timeout: 30_000 };
for (const boundary of ['before', 'after']) {
  for (const [index, [operation]] of scenarios().entries()) {
    test(`R4 process killed ${boundary} COMMIT without reply: ${operation}`, options, async t => {
      const project = await seed(t);
      const scenario = scenarios(project.state, boundary)[index];
      await crashProcess(project, scenario, boundary);
      await recover(project, scenario, boundary);
    });
  }

  test(`R4 worker exits ${boundary} COMMIT and preserves only the in-flight request ID`, options, async t => {
    const project = await seed(t);
    await crashWorker(project, boundary);
    await recover(project, scenarios(project.state, boundary)[0], boundary);
  });
}

test('R4 replacement failures between writes leave the original revision usable', async t => {
  const project = await seed(t);
  const db = new DatabaseSync(project.databasePath);
  const store = new CollaborationStore(db, projectId, project.databasePath);
  const requestId = 'replace';
  const input = { ...scenarios()[0][1], requestId };
  try {
    for (const step of ['INSERT ON revisions', 'UPDATE ON meta', 'INSERT ON commands']) {
      db.exec(`CREATE TEMP TRIGGER interrupt BEFORE ${step}
        BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END`);
      const failed = store.publishRevision(input);
      if (failed.ok) assert.fail('Expected interruption at ' + step);
      assert.match(failed.message, /synthetic interruption/);
      db.exec('DROP TRIGGER interrupt');
      verifyRows(project, scenarios()[0], requestId, false);
    }
    const saved = success(store.publishRevision(input));
    assert.equal(saved.replayed, false);
    assert.equal(verifyRows(project, scenarios()[0], requestId, true), saved.data);
  } finally {
    store.close();
  }
});

test('R4 SQLite page limit rejects a growing write and allows the same command after reopening', async t => {
  const { databasePath, dataRoot, state } = await seed(t);
  const db = new DatabaseSync(databasePath);
  const limited = new CollaborationStore(db, projectId, databasePath);
  const command = { id: 'session', requestId: 'large', name: 'Changed', workNote: '文'.repeat(8000) };
  try {
    const pages = Number(db.prepare('PRAGMA page_count').get()?.page_count);
    assert.ok(Number.isSafeInteger(pages) && pages > 0);
    assert.equal(db.prepare(`PRAGMA max_page_count = ${pages}`).get()?.max_page_count, pages);
    const failed = limited.saveProfile(command);
    if (failed.ok) assert.fail('Expected the SQLite file size limit to reject the write');
    assert.equal(failed.code, 'STORAGE_IO');
    assert.match(failed.message, /database or disk is full/i);
    assert.equal(success(limited.getSession('session')).data.name, 'Reader');
    assert.equal(success(limited.hasCommand('large')).data, false);
    assert.equal(success(limited.getStateRevision()).data, state);
  } finally {
    limited.close();
  }
  const opened = await openCollaborationStore({ dataRoot, projectId });
  if (!opened.ok) assert.fail(opened.message);
  try {
    const saved = success(opened.store.saveProfile(command));
    assert.equal(saved.replayed, false);
    assert.equal(saved.stateRevision, state + 1);
    assert.equal(success(opened.store.saveProfile(command)).replayed, true);
    assert.equal(success(opened.store.getSession('session')).data.workNote, command.workNote);
  } finally {
    opened.store.close();
  }
});

test('R4 a deferred foreign key error at COMMIT rolls back the command and releases the writer', async t => {
  const project = await seed(t);
  const { databasePath, state } = project;
  const db = new DatabaseSync(databasePath);
  const store = new CollaborationStore(db, projectId, databasePath);
  const requestId = 'deferred';
  const input = { ...scenarios()[0][1], requestId };
  try {
    // The trigger runs after the domain rows, revision counter and command have all been written.
    db.exec(`
      CREATE TEMP TRIGGER bad_reference AFTER INSERT ON commands
      BEGIN
        INSERT INTO receipts (group_id, member_id, seq, received_ms) VALUES ('main', 'reader', 9999, 20);
      END;
      PRAGMA defer_foreign_keys = ON;
    `);
    const exec = db.exec.bind(db);
    let attempted = false;
    db.exec = sql => {
      if (sql === 'COMMIT') attempted = true;
      exec(sql);
    };
    const failed = store.publishRevision(input);
    assert.equal(attempted, true);
    if (failed.ok) assert.fail('Expected COMMIT to fail');
    assert.match(failed.message, /foreign key constraint/i);
    verifyRows(project, scenarios()[0], requestId, false);

    // A second connection must be able to acquire the lock while the first is still open.
    const other = await openCollaborationStore({ dataRoot: project.dataRoot, projectId, busyTimeoutMs: 0 });
    if (!other.ok) assert.fail(other.message);
    try {
      const retry = success(other.store.publishRevision(input));
      assert.equal(retry.stateRevision, state + 1);
      assert.equal(retry.replayed, false);
      assert.equal(verifyRows(project, scenarios()[0], requestId, true), retry.data);
    } finally {
      other.store.close();
    }
  } finally {
    store.close();
  }
});

test('R01 preserves a committed WAL until the missing or empty main database is restored', async t => {
  const source = await openCollaborationStore({ dataRoot: await temporaryRoot(t), projectId });
  if (!source.ok) assert.fail(source.message);
  const { store } = source;
  const input = { id: 'session', workNote: 'Committed in the WAL', requestId: 'saved' };
  let main, wal;
  try {
    assert.equal(success(store.getStateRevision()).data, 0);
    main = await readFile(store.databasePath);
    success(store.createSession({ id: 'session', agent: 'codex', name: 'Reader', role: 'Review', requestId: 'create' }));
    assert.equal(success(store.saveProfile(input)).stateRevision, 2);
    wal = await readFile(store.databasePath + '-wal');
    assert.ok(wal.length > 32);
  } finally {
    store.close();
  }

  for (const empty of [false, true]) {
    const options = { dataRoot: await temporaryRoot(t), projectId };
    const path = await ensureCollaborationStorage(options);
    if (!path.ok) assert.fail(path.message);
    const { databasePath } = path;
    if (empty) await writeFile(databasePath, '');
    await writeFile(databasePath + '-wal', wal);
    const rejected = await openCollaborationStore(options);
    if (rejected.ok) {
      rejected.store.close();
      assert.fail('Opening an incomplete WAL snapshot must fail');
    }
    assert.equal(rejected.code, 'STORAGE_IO');
    assert.match(rejected.message, /WAL.*restore/i);
    assert.deepEqual(await readFile(databasePath + '-wal'), wal);
    assert.equal(existsSync(databasePath + '-shm'), false);
    if (empty) assert.equal((await stat(databasePath)).size, 0);
    else assert.equal(existsSync(databasePath), false);

    await writeFile(databasePath, main);
    const restored = await openCollaborationStore(options);
    if (!restored.ok) assert.fail(restored.message);
    try {
      assert.equal(success(restored.store.getStateRevision()).data, 2);
      assert.equal(success(restored.store.getSession(input.id)).data.workNote, input.workNote);
      assert.equal(success(restored.store.hasCommand(input.requestId)).data, true);
      assert.equal(success(restored.store.saveProfile(input)).replayed, true);
    } finally {
      restored.store.close();
    }
  }
});

test('R01 an empty WAL does not prevent first-time initialization', async t => {
  const options = { dataRoot: await temporaryRoot(t), projectId };
  const path = await ensureCollaborationStorage(options);
  if (!path.ok) assert.fail(path.message);
  await writeFile(path.databasePath + '-wal', '');
  const opened = await openCollaborationStore(options);
  if (!opened.ok) assert.fail(opened.message);
  try {
    assert.equal(success(opened.store.getStateRevision()).data, 0);
  } finally {
    opened.store.close();
  }
});

test('R4 refuses damaged input and recovers an independent WAL backup without replacing the source', async t => {
  const project = await seed(t);
  const path = await ensureCollaborationStorage({ dataRoot: project.dataRoot, projectId });
  if (!path.ok) assert.fail(path.message);
  const db = new DatabaseSync(path.databasePath);
  const writer = new CollaborationStore(db, projectId, path.databasePath);
  const requestId = 'backed-up';
  const input = { ...scenarios()[0][1], requestId };
  try {
    db.exec('PRAGMA wal_autocheckpoint = 0');
    success(writer.publishRevision(input));
    assert.ok((await stat(path.databasePath + '-wal')).size > 32);
    backupProject(DatabaseSync, path, SCHEMA_VERSION);
    success(writer.createGroup({ id: 'later', name: 'Later', requestId: 'later' }));
  } finally {
    writer.close();
  }

  const backups = join(path.projectDirectory, 'backups');
  const files = await readdir(backups);
  assert.equal(files.length, 1);
  const backup = join(backups, files[0]);
  const bytes = await readFile(backup);
  const damagedRoot = await temporaryRoot(t);
  const damaged = await ensureCollaborationStorage({ dataRoot: damagedRoot, projectId });
  if (!damaged.ok) assert.fail(damaged.message);
  const corrupted = Buffer.from(bytes);
  corrupted.fill(0xff, 0, 16);
  await writeFile(damaged.databasePath, corrupted, { flag: 'wx' });
  const rejected = await openCollaborationStore({ dataRoot: damagedRoot, projectId });
  if (rejected.ok) {
    rejected.store.close();
    assert.fail('Damaged SQLite header must not be silently replaced');
  }
  assert.equal(rejected.code, 'STORAGE_IO');
  assert.ok((await readFile(damaged.databasePath)).equals(corrupted));

  const dataRoot = await temporaryRoot(t);
  const target = await ensureCollaborationStorage({ dataRoot, projectId });
  if (!target.ok) assert.fail(target.message);
  await copyFile(backup, target.databasePath, constants.COPYFILE_EXCL);
  const restored = await openCollaborationStore({ dataRoot, projectId });
  if (!restored.ok) assert.fail(restored.message);
  try {
    assert.equal(success(restored.store.hasCommand('later')).data, false);
    const replay = success(restored.store.publishRevision(input));
    assert.equal(replay.replayed, true);
    assert.equal(verifyRows({ ...project, databasePath: target.databasePath },
      scenarios()[0], requestId, true), replay.data);
    assert.ok((await readFile(backup)).equals(bytes));
    assert.ok((await readFile(damaged.databasePath)).equals(corrupted));
  } finally {
    restored.store.close();
  }
});
