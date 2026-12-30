import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join as pathJoin } from 'node:path';
import { tmpdir } from 'node:os';
import { MIGRATIONS, runMigrations, readUserVersion } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { backupProject, ensureCollaborationStorage } from '../src/collaboration/storage/paths';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

const projectId = 'b'.repeat(64);
const source = {
  environmentId: 'local:' + process.platform, adapterId: 'codex',
  installationId: 'install', nativeSessionId: 'thread', nativeAgentId: null
};
const join = {
  requestId: 'join', expectedStateRevision: 0, source, groupId: 'g', newGroupName: 'Orders',
  sessionId: 's', name: 'History', role: 'Tester', membershipId: 'm', topics: ['test', 'api']
};

/** @param {import('node:test').TestContext} t */
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.equal(runMigrations(db, projectId).ok, true);
  return { db, store: new CollaborationStore(db, projectId, ':memory:') };
}

/** @template T @param {import('../src/collaboration/storage/worker-protocol').WorkerQueryResult<T>} result */
function success(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

test('older projects upgrade without inferring historical links and roll back a broken migration', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const old = MIGRATIONS.slice(0, 11);
  assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
  db.exec("INSERT INTO sessions(id,agent,name,role) VALUES ('s','Codex','History','Tester')");
  db.exec("INSERT INTO bindings(session_id,id,environment_id,adapter_id,installation_id,native_session_id,native_agent_id) VALUES ('s','b','local','codex','install','thread','')");
  const next = MIGRATIONS[11];
  const broken = { ...next, up(/** @type {DatabaseSync} */ database) {
    next.up(database, projectId);
    database.exec('DROP TABLE history_links');
  } };
  const failed = runMigrations(db, projectId, { migrations: [...old, broken] });
  assert.ok(!failed.ok && failed.migrationPhase === 'verify');
  assert.equal(readUserVersion(db), 11);
  assert.ok(runMigrations(db, projectId).ok);
  assert.equal(db.prepare('SELECT id FROM bindings').get()?.id, 'b');
  assert.equal(db.prepare('SELECT * FROM history_links').get(), undefined);
});

test('one confirmation joins at the current time and grants no native or receipt authority', t => {
  const { db, store } = setup(t);
  const before = Date.now();
  const created = success(store.joinHistory(join));
  assert.equal(created.stateRevision, 1);
  assert.deepEqual(JSON.parse(created.data), ['s','g','m']);
  const page = success(store.getSessionPage('s')).data;
  assert.equal(page.historyLinked, true);
  assert.equal(page.detail.membership?.groupName, 'Orders');
  assert.ok((page.detail.membership?.joinedAtMs ?? 0) >= before);
  assert.deepEqual(page.detail.membership?.topics, ['api','test']);
  assert.equal(page.detail.session.mode, 'confirm');
  assert.equal(page.detail.session.agent, 'Codex');
  for (const table of ['bindings','approvals','receipts','revisions']) {
    assert.equal(db.prepare('SELECT 1 FROM ' + table).get(), undefined);
  }
  const replay = success(store.joinHistory(join));
  assert.ok(replay.replayed);
  assert.equal(replay.stateRevision, 1);
  assert.equal(replay.data, created.data);
  assert.deepEqual(success(store.getHistoryProfiles([
    { ...source, installationId: 'other' }, source, { ...source, adapterId: 'claude-code' }
  ])).data, [null, {
    sessionId:'s', name:'History', role:'Tester', mode:'confirm', historyLinked: true,
    groupId:'g', groupName:'Orders', membershipId:'m', topics:['api','test']
  }, null]);
});

test('missing, ambiguous and stale selections fail before committing any new profile', t => {
  const { store, db } = setup(t);
  for (const changes of [
    { sessionId: 'not a valid id' }, { source: { ...source, nativeAgentId: 'subagent' } },
    { source: { ...source, path: '/not-an-input' } }, { topics: ['api', 'api'] },
    { name: '' }, { role: '' }, { newGroupName: '' }, { newGroupName: undefined },
    { expectedStateRevision: 1 }, { switchFrom: 'gone' }
  ]) {
    assert.equal(store.joinHistory({ ...join, ...changes }).ok, false);
  }
  db.exec(`CREATE TEMP TRIGGER reject_subscription AFTER INSERT ON subscriptions
    BEGIN SELECT RAISE(ABORT,'no space'); END;`);
  assert.equal(store.joinHistory(join).ok, false);
  for (const table of ['groups', 'sessions', 'history_links', 'memberships', 'subscriptions', 'commands']) {
    assert.equal(db.prepare('SELECT 1 FROM ' + table).get(), undefined);
  }
  db.exec('DROP TRIGGER reject_subscription');
  assert.equal(success(store.joinHistory(join)).stateRevision, 1);
  const duplicate = { ...join, requestId: 'another', expectedStateRevision: 1, sessionId: 'other' };
  assert.equal(store.joinHistory(duplicate).ok, false);
  assert.equal(success(store.getStateRevision()).data, 1);
  assert.equal(success(store.getHistoryProfiles(Array(100).fill(source))).data.length, 100);
  assert.equal(store.getHistoryProfiles(Array(101).fill(source)).ok, false);
  assert.equal(store.getHistoryProfiles([{ ...source, nativeAgentId: 'child' }]).ok, false);
  assert.equal(success(store.getSessionDetail('s')).data.membership?.membershipId, 'm');
});

/** @type {import('../src/collaboration/storage/store-history').JoinHistoryInput} */
const reuse = {
  requestId: 'reuse', expectedStateRevision: 2, sessionId: 's', source, reuse: true,
  groupId: 'g', membershipId: 'm', topics: ['api']
};
/** @type {import('../src/collaboration/storage/store').PublishRevisionInput} */
const revision = {
  requestId: 'publish', groupId: 'g', subject: 'orders', topic: 'api',
  title: 'Orders', body: 'timeout', risk: 'normal', status: 'active', publishedAtMs: 1
};

test('an exact pairing may be reused explicitly, and switching revokes grants without reusing receipts', t => {
  const { store, db } = setup(t);
  success(store.createSession({ requestId: 'new', id: 's', agent: 'Codex', name: 'Keep', role: 'Test', mode: 'auto' }));
  const binding = { requestId: 'bind', sessionId: 's', source, expectedStateRevision: 1 };
  success(store.bindSession(binding));
  const candidates = success(store.getHistoryProfiles([source])).data;
  assert.deepEqual(candidates, [{ sessionId: 's', name: 'Keep', role: 'Test', mode: 'auto' }]);
  assert.equal(store.joinHistory({ ...join, expectedStateRevision: 2 }).ok, false);
  success(store.joinHistory({ ...reuse, newGroupName: 'Orders' }));
  success(store.publishRevision(revision));
  const member = { groupId: 'g', membershipId: 'm' };
  success(store.confirmReceipts({ requestId: 'read', ...member, seqs: [1], receivedAtMs: 2 }));
  const repeated = { ...reuse, expectedStateRevision: 5, requestId: 'again', membershipId: 'new', topics: ['data'] };
  const sameGroup = success(store.joinHistory(repeated));
  assert.equal(sameGroup.stateRevision, 5);
  assert.deepEqual(JSON.parse(sameGroup.data), ['s', 'g', 'm']);
  assert.equal(success(store.getSessionPage('s')).data.inbox?.items[0].state, 'received');
  assert.deepEqual(success(store.getSessionDetail('s')).data.membership?.topics, ['api']);
  db.exec("INSERT INTO approvals SELECT 'g','m',1,id,hex(zeroblob(32)),9999999999999 FROM bindings");
  const move = { ...repeated, requestId: 'move', groupId: 'next', newGroupName: 'Next', switchFrom: 'm' };
  for (const changes of [{ switchFrom: undefined }, { switchFrom: 'other' }, { membershipId: 'm' }]) {
    assert.equal(store.joinHistory({ ...move, ...changes }).ok, false);
    assert.equal(success(store.listGroups()).data.length, 1);
    assert.equal(db.prepare('SELECT member_id FROM approvals').get()?.member_id, 'm');
  }
  success(store.joinHistory(move));
  assert.equal(success(store.getBinding('s')).data, undefined);
  assert.equal(db.prepare('SELECT 1 FROM approvals').get(), undefined);
  const returned = success(store.joinHistory({
    ...reuse, requestId: 'return', expectedStateRevision: 6, membershipId: 'fresh', switchFrom: 'new'
  }));
  assert.equal(returned.stateRevision, 7);
  const page = success(store.getSessionPage('s')).data;
  assert.equal(page.detail.membership?.membershipId, 'fresh');
  const outdated = store.getRevisionHead('g', 'orders', 's', 'm', source);
  assert.ok(!outdated.ok && outdated.code === 'NOT_AUTHORIZED');
  assert.equal(success(store.getRevisionHead('g', 'orders', 's', 'fresh', source)).data?.seq, 1);
  assert.equal(page.detail.session.mode, 'auto');
  assert.equal(page.inbox?.items[0].state, 'ready');
  assert.equal(db.prepare('SELECT member_id FROM receipts').get()?.member_id, 'm');
  success(store.leaveGroup({ ...member, requestId: 'leave', membershipId: 'fresh', leftAtMs: 'now' }));
  assert.equal(success(store.getHistoryProfiles([source])).data[0]?.groupId, undefined);
  success(store.deleteSession({ requestId: 'delete', sessionId: 's' }));
  assert.deepEqual(success(store.getHistoryProfiles([source])).data, [null]);
});

test('unlinking stays separate from native binding, and conflicting re-pairing fails closed', t => {
  const { store } = setup(t);
  success(store.joinHistory(join));
  success(store.createSession({ requestId: 'create', id: 'other', agent: 'Codex', name: 'History', role: 'Test' }));
  const binding = { requestId: 'pair', expectedStateRevision: 2, sessionId: 's', source };
  assert.equal(store.bindSession({ ...binding, sessionId: 'other' }).ok, false);
  assert.equal(store.bindSession({ ...binding, source: { ...source, nativeSessionId: 'other' } }).ok, false);
  success(store.bindSession(binding));
  const stale = { requestId: 'unlink', expectedStateRevision: 2, sessionId: 's' };
  assert.equal(store.unlinkHistory(stale).ok, false);
  success(store.unlinkHistory({ ...stale, expectedStateRevision: 3 }));
  const page = success(store.getSessionPage('s')).data;
  assert.equal(page.historyLinked, undefined);
  assert.equal(page.detail.membership?.membershipId, 'm');
  assert.equal(success(store.getBinding('s')).data?.nativeSessionId, 'thread');
  assert.equal(store.getRevisionHead('g', 'orders', 's', 'm', source).ok, false);
  const replacement = { ...source, nativeSessionId: 'other' };
  success(store.bindSession({ ...binding, requestId: 'rebind', source: replacement, expectedStateRevision: 4 }));
  success(store.joinHistory({ ...reuse, requestId: 'relink', source: replacement, expectedStateRevision: 5 }));
  const old = store.getRevisionHead('g', 'orders', 's', 'm', source);
  assert.ok(!old.ok && old.code === 'NOT_AUTHORIZED');
  assert.ok(store.getRevisionHead('g', 'orders', 's', 'm', replacement).ok);
});

test('older chats get exact active gaps and a stale draft cannot replace a newer revision', t => {
  const { store } = setup(t);
  success(store.createGroup({ requestId: 'group', id: 'g', name: 'Orders' }));
  success(store.publishRevision({ ...revision, subject: 'data', topic: 'data' }));
  success(store.publishRevision({ ...revision, requestId: 'v2', subject: 'pagination' }));
  success(store.publishRevision({ ...revision, requestId: 'v3' }));
  success(store.publishRevision({ ...revision, requestId: 'v4', subject: 'pagination', baseSeq: 2 }));
  const before = store.getRevisionHead('g', 'orders', 's', 'm', source);
  assert.ok(!before.ok && before.code === 'NOT_AUTHORIZED');
  const claude = { ...source, adapterId: 'claude-code' };
  success(store.joinHistory({ ...join, source: claude, expectedStateRevision: 5, newGroupName: undefined }));
  const pending = () => success(store.getSessionPage('s', undefined, 30, true)).data.inbox?.items.map(row => row.seq);
  assert.deepEqual(pending(), [4, 3]);
  success(store.confirmReceipts({ requestId: 'v4-read', groupId: 'g', membershipId: 'm', seqs: [4], receivedAtMs: 'now' }));
  assert.deepEqual(pending(), [3]);
  const draft = success(store.getRevisionHead('g', ' orders ', 's', 'm', claude));
  assert.equal(draft.data?.seq, 3);
  assert.equal(draft.data?.body, 'timeout');
  assert.equal(success(store.getRevisionHead('g', 'absent', 's', 'm', claude)).data, undefined);
  assert.equal(store.getRevisionHead('another', 'orders', 's', 'm', claude).ok, false);
  const edit = {
    ...revision, sourceMemberId: 'm', requestId: 'edit', expectedStateRevision: draft.stateRevision,
    baseSeq: draft.data?.seq, body: 'timeout after 30s'
  };
  success(store.publishRevision({ ...revision, requestId: 'v5', baseSeq: 3, requiresSeqs: [4] }));
  const conflict = store.publishRevision(edit);
  assert.ok(!conflict.ok && conflict.code === 'REVISION_CONFLICT');
  const head = success(store.getRevisionHead('g', 'orders', 's', 'm', claude));
  assert.deepEqual(head.data?.requiresSeqs, [4]);
  assert.equal(head.data?.seq, 5);
  assert.deepEqual(pending(), [5]);
  const corrected = { ...edit, expectedStateRevision: head.stateRevision, baseSeq: 5 };
  assert.deepEqual(JSON.parse(success(store.publishRevision(corrected)).data), ['g', 6]);
  assert.ok(success(store.publishRevision(corrected)).replayed);
  assert.deepEqual(pending(), []);
  success(store.publishRevision({ ...revision, requestId: 'private', status: 'review', subject: 'private' }));
  const hidden = store.getRevisionHead('g', 'private', 's', 'm', claude);
  assert.ok(!hidden.ok && hidden.code === 'NOT_AUTHORIZED');
});

test('a second window waits for a slow v11 backup without making a second snapshot', async t => {
  const dataRoot = await mkdtemp(pathJoin(tmpdir(), 'extensor-upgrade-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const path = await ensureCollaborationStorage({ projectId, dataRoot });
  if (!path.ok) assert.fail(path.message);
  const client = new CollaborationWorkerClient(pathJoin(process.cwd(), 'dist', 'collaboration-worker.cjs'));
  const first = new DatabaseSync(path.databasePath);
  try {
    assert.ok(runMigrations(first, projectId, { migrations: MIGRATIONS.slice(0, 11) }).ok);
    first.exec("INSERT INTO groups VALUES ('g', 'Existing')");
    /** @type {Promise<Awaited<ReturnType<CollaborationWorkerClient['open']>>>[]} */
    const competing = [];
    const migration = runMigrations(first, projectId, {
      backup(version) {
        // Start a real second Worker while the first window holds the migration
        // write lock. Simulate a backup slower than the normal 1 s write timeout.
        competing.push(client.open(dataRoot, projectId));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1800);
        backupProject(DatabaseSync, path, version);
      }
    });
    if (!migration.ok) assert.fail(migration.message);
    assert.equal(competing.length, 1);
    const result = await competing[0];
    if (!result.ok) assert.fail(JSON.stringify(result));
    assert.deepEqual(success(await result.data.query('listGroups')).data, [{ id: 'g', name: 'Existing' }]);
    const backups = await readdir(pathJoin(path.projectDirectory, 'backups'));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^v11-/);
  } finally {
    first.close();
    await client.dispose();
  }
});

test('two windows migrate v11 with one backup and serialize history joins and replacements', async t => {
  const dataRoot = await mkdtemp(pathJoin(tmpdir(), 'extensor-history-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const path = await ensureCollaborationStorage({ projectId, dataRoot });
  if (!path.ok) assert.fail(path.message);
  const old = new DatabaseSync(path.databasePath);
  try {
    assert.ok(runMigrations(old, projectId, { migrations: MIGRATIONS.slice(0, 11) }).ok);
    old.exec("INSERT INTO groups VALUES ('g', 'Existing')");
  } finally { old.close(); }
  const worker = pathJoin(process.cwd(), 'dist', 'collaboration-worker.cjs');
  const first = new CollaborationWorkerClient(worker);
  const second = new CollaborationWorkerClient(worker);
  try {
    const [a, b] = (await Promise.all([first.open(dataRoot, projectId), second.open(dataRoot, projectId)]))
      .map(result => success(result).data);
    const backups = pathJoin(path.projectDirectory, 'backups');
    const files = await readdir(backups);
    assert.equal(files.length, 1);
    const backup = new DatabaseSync(pathJoin(backups, files[0]), { readOnly: true });
    try {
      assert.equal(readUserVersion(backup), 11);
      assert.equal(backup.prepare('SELECT name FROM groups').get()?.name, 'Existing');
    } finally { backup.close(); }
    const candidate = { source, groupId: 'g', name: 'History', role: 'Testing', topics: ['api'], expectedStateRevision: 0 };
    const extra = { ...candidate, sessionId: 'a', membershipId: 'a', path: 'do-not-echo' };
    const denied = await a.mutate('joinHistory', extra);
    assert.ok(!denied.ok && denied.code === 'INVALID_INPUT' && !denied.message.includes(extra.path));
    const joins = await Promise.all([
      a.mutate('joinHistory', { ...candidate, sessionId: 'a', membershipId: 'a' }),
      b.mutate('joinHistory', { ...candidate, sessionId: 'b', membershipId: 'b' })
    ]);
    assert.equal(joins.filter(result => result.ok).length, 1);
    assert.ok(joins.some(result => !result.ok && result.code === 'CONFLICT'));
    const sessionId = joins[0].ok ? 'a' : 'b';
    assert.deepEqual(success(await b.query('listIndependentSessions')).data, []);
    assert.equal(success(await a.query('listMembers', { groupId: 'g' })).data.length, 1);
    const { requestId, ...initial } = revision;
    success(await a.mutate('publishRevision', initial, requestId));
    const target = { groupId: 'g', sessionId, membershipId: sessionId, subject: 'orders', source };
    const head = success(await b.query('getRevisionHead', target));
    assert.equal(head.data?.seq, 1);
    const update = { ...initial, expectedStateRevision: head.stateRevision, baseSeq: 1 };
    const updates = await Promise.all([
      a.mutate('publishRevision', { ...update, body: '10 seconds' }),
      b.mutate('publishRevision', { ...update, body: '20 seconds' })
    ]);
    assert.equal(updates.filter(result => result.ok).length, 1);
    assert.ok(updates.some(result => !result.ok && result.code === 'REVISION_CONFLICT'));
    await first.close();
    const restored = success(await first.open(dataRoot, projectId)).data;
    assert.equal((await a.query('getHistoryProfiles', { sources: [source] })).ok, false);
    const result = success(await restored.query('getHistoryProfiles', { sources: [source] }));
    assert.equal(result.data[0]?.sessionId, sessionId);
    assert.equal(result.data[0]?.historyLinked, true);
    success(await restored.mutate('unlinkHistory', { sessionId, expectedStateRevision: result.stateRevision }));
    assert.equal((await b.query('getRevisionHead', target)).ok, false);
  } finally {
    await Promise.all([first.dispose(), second.dispose()]);
  }
});
