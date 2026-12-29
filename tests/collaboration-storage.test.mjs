import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatHandoffPayload } from '../src/collaboration/host/sanitize';
import { backupProject, ensureCollaborationStorage } from '../src/collaboration/storage/paths';
import {
  MIGRATIONS,
  readUserVersion,
  runMigrations,
  SCHEMA_VERSION
} from '../src/collaboration/storage/migrations';
import { CollaborationStore, openCollaborationStore } from '../src/collaboration/storage/store';

const PROJECT_ID = 'a'.repeat(64);

/** @param {import('node:test').TestContext} t */
async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-storage-r2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** @param {import('node:test').TestContext} t */
function memoryStore(t) {
  const db = new DatabaseSync(':memory:');
  const migrated = runMigrations(db, PROJECT_ID);
  if (!migrated.ok) assert.fail(migrated.message);
  const store = new CollaborationStore(db, PROJECT_ID, ':memory:');
  t.after(() => store.close());
  seedGroupAndMember(store);
  return { db, store };
}

const revision = /** @type {const} */ ({
  requestId: 'revision', groupId: 'group-main', subject: 'api.one',
  topic: 'api', title: 'One', body: 'one', risk: 'normal', status: 'active', publishedAtMs: 1
});

test('F05 schema v8 migration is atomic and does not infer dependencies from historical base versions', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const old = MIGRATIONS.slice(0, 7);
  assert.ok(runMigrations(db, PROJECT_ID, { migrations: old }).ok);
  db.exec(`
    INSERT INTO groups VALUES ('g', 'Group');
    INSERT INTO revisions (group_id, seq, subject, base_seq, topic, title, body, critical, status, published_ms)
    VALUES ('g',1,'one',NULL,'api','first','old',0,'replaced',1),
      ('g',2,'one',1,'api','second','new',0,'active',2);
  `);
  const failed = runMigrations(db, PROJECT_ID, { migrations: [...old, {
    ...MIGRATIONS[7], up(database, id) { MIGRATIONS[7].up(database, id); throw Error('interrupted'); }
  }] });
  assert.equal(failed.ok, false);
  assert.equal(readUserVersion(db), 7);
  assert.ok(runMigrations(db, PROJECT_ID).ok);
  const store = new CollaborationStore(db, PROJECT_ID, ':memory:');
  const item = assertResult(store.getRevision('g', 2)).data;
  assert.equal(item.baseSeq, 1);
  assert.equal(item.requiresSeqs, undefined);
  assert.equal(item.body, 'new');
});

test('F05 prerequisite references are local, active, immutable, canonical and distinct from replacement', t => {
  const { store, db } = memoryStore(t);
  const groupId = revision.groupId;
  assertResult(store.publishRevision(revision));
  assertResult(store.publishRevision({ ...revision, subject: 'two', requestId: 'two' }));
  const third = { ...revision, subject: 'three', requestId: 'three', requiresSeqs: [2, 1] };
  assertResult(store.publishRevision(third));
  assert.ok(assertResult(store.publishRevision({ ...third, requiresSeqs: [1, 2] })).replayed);
  const mismatch = store.publishRevision({ ...third, requiresSeqs: [1] });
  assert.ok(!mismatch.ok && mismatch.code === 'IDEMPOTENCY_MISMATCH');
  assert.deepEqual(assertResult(store.listRevisions(groupId)).data[0].requiresSeqs, [1, 2]);
  assert.equal(store.getDeliverableRevisions(groupId, 'member-a', [3]).ok, false);
  assertResult(store.getDeliverableRevisions(groupId, 'member-a', [1, 2, 3]));
  assertResult(store.createGroup({ requestId: 'group-other', id: 'other', name: 'Other' }));
  assert.equal(store.publishRevision({ ...third, requestId: 'wrong-group', groupId: 'other' }).ok, false);
  assert.equal(store.publishRevision({ ...revision, requestId: 'invalid', baseSeq: 1, requiresSeqs: [3] }).ok, false);
  assert.equal(assertResult(store.getRevision(groupId, 1)).data.status, 'active');
  assertResult(store.publishRevision({ ...revision, subject: 'three', requestId: 'replace', baseSeq: 3 }));
  assert.deepEqual(assertResult(store.getRevision(groupId, 4)).data.requiresSeqs, [1, 2]);
  assertResult(store.withdrawRevision({ groupId, seq: 1, requestId: 'withdraw' }));
  assert.equal(store.publishRevision({ ...third, subject: 'new', requestId: 'stale' }).ok, false);
  assertResult(store.publishRevision({ ...revision, subject: 'three', requestId: 'clear', baseSeq: 4, requiresSeqs: [] }));
  assert.equal(assertResult(store.getRevision(groupId, 5)).data.requiresSeqs, undefined);
  assertResult(store.deleteGroup({ groupId, requestId: 'delete' }));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM revision_dependencies').get()?.n, 0);
});

test('F05 a subscribed author can check a prerequisite manually without receiving or granting it', t => {
  const { store, db } = memoryStore(t);
  const { groupId } = revision;
  const membershipId = 'member-b';
  const sessionId = 'session-b';
  const inbox = () => assertResult(store.projectInbox(groupId, membershipId)).data;
  const preview = () => store.getDeliverableRevisions(groupId, membershipId, [2]);
  assertResult(store.createSession({ requestId: 'b', id: sessionId, agent: 'Codex', name: 'B', role: 'API' }));
  assertResult(store.joinGroup({ requestId: 'join-b', groupId, membershipId, sessionId, topics: ['api', 'test'], joinedAtMs: 1 }));
  assertResult(store.bindSession({ requestId: 'bind', sessionId, expectedStateRevision: assertResult(store.getStateRevision()).data,
    source: { adapterId: 'codex', installationId: 'b'.repeat(64), environmentId: 'local:' + process.platform,
      nativeSessionId: 'test-thread', nativeAgentId: null } }));
  const bindingId = assertResult(store.getBinding(sessionId)).data?.id;
  assert.ok(bindingId);
  assertResult(store.publishRevision({ ...revision, sourceMemberId: membershipId, risk: 'critical',
    title: 'SELF_TITLE', body: 'SELF_BODY' }));
  assertResult(store.publishRevision({ ...revision, requestId: 'tests', subject: 'tests', sourceMemberId: 'member-a',
    topic: 'test', requiresSeqs: [1], body: 'TEST_BODY' }));
  const { items } = inbox();
  assert.deepEqual(items.map(item => item.seq), [2]);
  assert.deepEqual(items[0].prerequisiteCheck, { knownSeqs: [1], selectSeqs: [] });
  const batch = assertResult(preview());
  assert.deepEqual(batch.data.knownPrerequisiteSeqs, [1]);
  assert.deepEqual(batch.data.revisions.map(item => item.seq), [2]);
  assert.deepEqual(batch.data.revisions[0].requiresSeqs, [1]);
  assert.doesNotMatch(JSON.stringify(batch), /SELF_/);
  const formatted = formatHandoffPayload(batch.data, batch.stateRevision);
  assert.match(formatted.text, /已知前置 v1.*无需签收/);
  assert.match(formatted.text, /TEST_BODY/);
  assert.equal(batch.data.binding, undefined);
  const grant = store.approveContext({ groupId, membershipId, bindingId, requestId: 'approve',
    expectedStateRevision: batch.stateRevision, seqs: [2], criticalSeqs: [],
    digest: formatted.digest, deadlineMs: Date.now() + 60_000 });
  assert.ok(!grant.ok && grant.code === 'NOT_AUTHORIZED');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM approvals').get()?.n, 0);
  assert.deepEqual(store.authorizedContext({
    groupId, membershipId, sessionId, bindingId, trusted: true, projectId: PROJECT_ID,
    environmentId: 'local:' + process.platform, purpose: 'target-context', permissions: { global: ['target-context'] }
  }, { kind: 'list' }), []);
  for (const seqs of [[1], [1, 2]]) {
    const delivery = store.getDeliverableRevisions(groupId, membershipId, seqs);
    assert.ok(!delivery.ok && delivery.code === 'NOT_AUTHORIZED');
    const receipt = store.confirmReceipts({ groupId, membershipId, seqs, requestId: 'receive', receivedAtMs: 2 });
    assert.ok(!receipt.ok && receipt.code === 'NOT_AUTHORIZED');
  }
  assertResult(store.confirmReceipts({ groupId, membershipId, seqs: [2], requestId: 'receive', receivedAtMs: 2 }));
  assert.deepEqual(db.prepare('SELECT seq FROM receipts').all().map(row => row.seq), [2]);

  assertResult(store.setSubscriptions({ requestId: 'only-test', groupId, membershipId, topics: ['test'] }));
  assert.equal(inbox().items[0].prerequisiteCheck, 'unavailable');
  const unsubscribed = preview();
  assert.ok(!unsubscribed.ok && unsubscribed.code === 'NOT_AUTHORIZED');
  assertResult(store.setSubscriptions({ requestId: 'again', groupId, membershipId, topics: ['api', 'test'] }));
  assertResult(preview());
  assertResult(store.withdrawRevision({ requestId: 'withdraw', groupId, seq: 1 }));
  const withdrawn = preview();
  assert.ok(!withdrawn.ok && withdrawn.code === 'NOT_AUTHORIZED');
});

test('F05 self-authored prerequisites still require all other ancestors, including received ones', t => {
  const { store } = memoryStore(t);
  const { groupId } = revision;
  const membershipId = 'member-a';
  const own = { ...revision, sourceMemberId: membershipId, title: 'SELF_TITLE', body: 'SELF_BODY' };
  assertResult(store.publishRevision(revision));
  assertResult(store.publishRevision({ ...own, requestId: 'two', subject: 'two', requiresSeqs: [1] }));
  assertResult(store.publishRevision({ ...own, requestId: 'three', subject: 'three', requiresSeqs: [1, 2] }));
  assertResult(store.publishRevision({ ...revision, requestId: 'four', subject: 'four', requiresSeqs: [2, 3] }));
  assertResult(store.confirmReceipts({ requestId: 'receive', groupId, membershipId, seqs: [1], receivedAtMs: 2 }));
  const inbox = assertResult(store.getSessionPage('session-a', undefined, 30, true)).data.inbox;
  assert.deepEqual(inbox?.items[0].prerequisiteCheck, { knownSeqs: [2, 3], selectSeqs: [1] });
  const missing = store.getDeliverableRevisions(groupId, membershipId, [4]);
  assert.ok(!missing.ok && missing.code === 'NOT_AUTHORIZED');
  const batch = assertResult(store.getDeliverableRevisions(groupId, membershipId, [4, 1])).data;
  assert.deepEqual(batch.knownPrerequisiteSeqs, [2, 3]);
  assert.deepEqual(batch.revisions.map(item => item.seq), [1, 4]);
  assert.doesNotMatch(JSON.stringify(batch), /SELF_/);
  assertResult(store.withdrawRevision({ requestId: 'withdraw', groupId, seq: 1 }));
  assert.equal(store.getDeliverableRevisions(groupId, membershipId, [4]).ok, false);
  assert.equal(assertResult(store.projectInbox(groupId, membershipId)).data.items[0].prerequisiteCheck, 'unavailable');
});

test('F05 the 100-item handoff includes the dependent and counts shared prerequisites once', t => {
  const { store, db } = memoryStore(t);
  const { groupId } = revision;
  const seqs = Array.from({ length: 100 }, (_, i) => i + 1);
  for (const seq of seqs) {
    assertResult(store.publishRevision({ ...revision, requestId: 'pub-' + seq, subject: 'item-' + seq }));
  }
  const input = { ...revision, requestId: 'direct', subject: 'direct', requiresSeqs: seqs };
  const overflow = store.publishRevision(input);
  assert.ok(!overflow.ok && overflow.code === 'INVALID_INPUT' && overflow.message.includes('100'));
  const first99 = seqs.slice(0, 99);
  assertResult(store.publishRevision({ ...input, requiresSeqs: first99 }));
  assertResult(store.getDeliverableRevisions(groupId, 'member-a', [...first99, 101]));
  db.prepare('INSERT INTO revision_dependencies VALUES (?, 101, 100)').run(groupId);
  assert.ok(assertResult(store.getRevision(groupId, 101)).data.handoffOverflow);
  assert.equal(assertResult(store.projectInbox(groupId, 'member-a')).data.items[0].prerequisiteCheck, 'overflow');

  const shared = seqs.slice(0, 97);
  for (const subject of ['left', 'right']) {
    assertResult(store.publishRevision({ ...revision, requestId: subject, subject, requiresSeqs: shared }));
  }
  const merge = { ...revision, requestId: 'merge', subject: 'merge', requiresSeqs: [102, 103, 1, 98] };
  const tooMany = store.publishRevision(merge);
  assert.ok(!tooMany.ok && tooMany.code === 'INVALID_INPUT' && tooMany.message.includes('100'));
  assertResult(store.publishRevision({ ...merge, requiresSeqs: [102, 103, 1] }));
  assertResult(store.getDeliverableRevisions(groupId, 'member-a', [...shared, 102, 103, 104]));
});

test('F05 chains stop at 100 items and legacy overflow can be repaired by replacement', t => {
  const { store, db } = memoryStore(t);
  const { groupId } = revision;
  const seqs = [];
  for (let seq = 1; seq <= 100; seq++) {
    assertResult(store.publishRevision({ ...revision, requestId: 'pub-' + seq, subject: 'item-' + seq,
      requiresSeqs: seq > 1 ? [seq - 1] : [] }));
    seqs.push(seq);
    if (seq >= 99) assertResult(store.getDeliverableRevisions(groupId, 'member-a', seqs));
  }
  const tail = { ...revision, requestId: 'tail', subject: 'tail' };
  const before = assertResult(store.getStateRevision()).data;
  const rejected = store.publishRevision({ ...tail, requiresSeqs: [100] });
  assert.ok(!rejected.ok && rejected.code === 'INVALID_INPUT' && rejected.message.includes('100'));
  assert.equal(assertResult(store.getStateRevision()).data, before);
  assertResult(store.publishRevision(tail));
  // Simulate a chain accepted before the publication limit was enforced.
  db.prepare('INSERT INTO revision_dependencies VALUES (?, 101, 100)').run(groupId);
  const inbox = assertResult(store.projectInbox(groupId, 'member-a')).data;
  assert.equal(inbox.items[0].prerequisiteCheck, 'overflow');
  assert.equal(inbox.items[1].prerequisiteCheck, undefined);
  const detail = assertResult(store.getRevision(groupId, 101)).data;
  assert.ok(detail.handoffOverflow);
  const blocked = store.getDeliverableRevisions(groupId, 'member-a', [101]);
  assert.ok(!blocked.ok && blocked.code === 'INVALID_INPUT' && blocked.message.includes('100'));
  const replacement = { ...tail, requestId: 'repair', baseSeq: 101 };
  assert.equal(store.publishRevision(replacement).ok, false);
  assert.deepEqual(assertResult(store.getRevision(groupId, 101)).data, detail);
  assertResult(store.publishRevision({ ...replacement, requiresSeqs: [1] }));
  assertResult(store.getDeliverableRevisions(groupId, 'member-a', [1, 102]));
});

test('R2 reads inbox counts, rows and revision from the same WAL snapshot', async t => {
  const root = await temporaryRoot(t);
  const writer = requireOpen(await openCollaborationStore({ dataRoot: root, projectId: PROJECT_ID }));
  const readerDb = new DatabaseSync(writer.databasePath);
  const reader = new CollaborationStore(readerDb, PROJECT_ID, writer.databasePath);
  try {
    seedGroupAndMember(writer);
    assertResult(writer.publishRevision(revision));
    const before = assertResult(writer.getStateRevision()).data;
    const prepare = readerDb.prepare.bind(readerDb);
    let injected = false;
    readerDb.prepare = sql => {
      if (!injected && sql.includes('SELECT r.seq, r.title')) {
        injected = true;
        assertResult(writer.setSubscriptions({
          requestId: 'unsubscribe', groupId: 'group-main', membershipId: 'member-a', topics: []
        }));
      }
      return prepare(sql);
    };
    const snapshot = assertResult(reader.projectInbox('group-main', 'member-a'));
    assert.ok(injected);
    assert.equal(snapshot.data.counts.total, 1);
    assert.equal(snapshot.data.items.length, 1);
    assert.equal(snapshot.stateRevision, before);
    assert.equal(reader.getSession('missing').ok, false);
    const next = assertResult(reader.projectInbox('group-main', 'member-a'));
    assert.equal(next.data.counts.total, 0);
    assert.equal(next.stateRevision, before + 1);
  } finally {
    reader.close();
    writer.close();
  }
});

test('F03 handoff source, target and receipts share a WAL snapshot during withdrawal, erasure and a group switch', async t => {
  const root = await temporaryRoot(t);
  const writer = requireOpen(await openCollaborationStore({ dataRoot: root, projectId: PROJECT_ID }));
  const db = new DatabaseSync(writer.databasePath);
  const reader = new CollaborationStore(db, PROJECT_ID, writer.databasePath);
  try {
    seedGroupAndMember(writer);
    const groupId = 'group-main';
    const membershipId = 'member-b';
    assertResult(writer.createGroup({ requestId: 'other', id: 'other', name: 'Other' }));
    assertResult(writer.createSession({ requestId: 'target', id: 'session-b', agent: 'codex',
      name: 'Target', role: 'Engineering', mode: 'confirm' }));
    assertResult(writer.joinGroup({ requestId: 'join', groupId, membershipId, sessionId: 'session-b',
      topics: ['api'], joinedAtMs: 1 }));
    assertResult(writer.publishRevision({ ...revision, sourceMemberId: 'member-a' }));
    assertResult(writer.publishRevision({ ...revision, sourceMemberId: 'member-a',
      requestId: 'second', subject: 'api.two', body: 'two' }));
    const before = assertResult(writer.confirmReceipts({ requestId: 'receive', groupId, membershipId,
      seqs: [1, 2], receivedAtMs: 2 })).stateRevision;
    const prepare = db.prepare.bind(db);
    let profiles = 0;
    db.prepare = sql => {
      // Commit on the other connection between the source and target profile reads.
      if (sql.includes('role, rules, file_label, work_note, mode') && ++profiles === 2) {
        assertResult(writer.withdrawRevision({ requestId: 'withdraw', groupId, seq: 1 }));
        assertResult(writer.deleteRevisionContent({ requestId: 'erase', groupId, seq: 2 }));
        assertResult(writer.switchGroup({ requestId: 'switch', groupId, membershipId, targetGroupId: 'other',
          newMembershipId: 'member-new', topics: ['model'], leftAtMs: 3, joinedAtMs: 3 }));
      }
      return prepare(sql);
    };
    const snapshot = assertResult(reader.getRestoreBundle('session-a', 'session-b'));
    assert.equal(profiles, 2);
    assert.equal(snapshot.stateRevision, before);
    assert.equal(snapshot.data.handoffTarget?.membership?.membershipId, membershipId);
    assert.deepEqual(snapshot.data.handoffTarget?.membership?.topics, ['api']);
    assert.deepEqual(new Set(snapshot.data.handoffTarget?.receivedSeqs), new Set([1, 2]));
    assert.deepEqual(snapshot.data.revisions.map(r => [r.status, r.body]), [['active', 'one'], ['active', 'two']]);
    const next = assertResult(reader.getRestoreBundle('session-a', 'session-b'));
    assert.equal(next.stateRevision, before + 3);
    assert.equal(next.data.handoffTarget?.membership?.membershipId, 'member-new');
    assert.deepEqual(next.data.handoffTarget?.receivedSeqs, []);
    // A cleared revision is excluded from handoff but retained as a personal restore reminder.
    assert.deepEqual(next.data.revisions.map(r => [r.seq, r.status, r.body]), [[1, 'withdrawn', '']]);
    const personal = assertResult(reader.getRestoreBundle('session-a'));
    assert.equal(personal.stateRevision, next.stateRevision);
    assert.deepEqual(personal.data.revisions.map(r => [r.seq, r.status, r.subject, r.body]),
      [[1, 'withdrawn', 'api.one', ''], [2, 'withdrawn', '', '']]);
  } finally {
    reader.close();
    writer.close();
  }
});

test('F07 an overview holds one WAL snapshot through concurrent membership and group edits', async t => {
  const root = await temporaryRoot(t);
  const writer = requireOpen(await openCollaborationStore({ dataRoot: root, projectId: PROJECT_ID }));
  const db = new DatabaseSync(writer.databasePath);
  const reader = new CollaborationStore(db, PROJECT_ID, writer.databasePath);
  try {
    seedGroupAndMember(writer);
    const before = assertResult(writer.createSession({
      requestId: 'create-c', id: 'session-c', agent: 'codex', name: 'C', role: 'dev'
    })).stateRevision;
    let injected = false;
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
      if (!injected && sql.includes('SELECT id, name FROM groups WHERE id')) {
        injected = true;
        assertResult(writer.renameGroup({ requestId: 'rename', groupId: 'group-main', name: 'New' }));
        assertResult(writer.joinGroup({ requestId: 'join-c', groupId: 'group-main', sessionId: 'session-c',
          membershipId: 'member-c', topics: ['api'], joinedAtMs: 2 }));
      }
      return prepare(sql);
    };
    const first = assertResult(reader.getOverviewPage({ limit: 100 }));
    assert.ok(injected);
    assert.equal(first.stateRevision, before);
    assert.equal(first.data.groups[0].name, 'Main');
    assert.equal(first.data.activeGroup?.group.name, 'Main');
    assert.deepEqual(first.data.independentSessions.map(s => s.id), ['session-c']);
    assert.deepEqual(first.data.activeGroup?.members.map(m => m.sessionId), ['session-a']);
    const next = assertResult(reader.getOverviewPage({ limit: 100 }));
    assert.equal(next.stateRevision, before + 2);
    assert.equal(next.data.activeGroup?.group.name, 'New');
    assert.deepEqual(next.data.independentSessions, []);
    assert.deepEqual(next.data.activeGroup?.members.map(m => m.sessionId), ['session-a', 'session-c']);
  } finally {
    reader.close();
    writer.close();
  }
});

test('F07 maximum pages use a single lookahead and stale cursors reset together', t => {
  const { store } = memoryStore(t);
  for (let i = 0; i < 101; i++) {
    const id = 's' + String(i).padStart(3, '0');
    assertResult(store.createSession({ requestId: id, id, agent: 'codex', name: id, role: 'dev' }));
  }
  const first = assertResult(store.getOverviewPage({ limit: 100 }));
  assert.equal(first.data.independentSessions.length, 100);
  assert.deepEqual(first.data.nextIndependentCursor, { name: 's099', id: 's099' });
  const after = { limit: 100, groupId: 'group-main', independentAfter: first.data.nextIndependentCursor,
    memberAfter: { name: 'Author', id: 'member-a' }, groupAfter: { name: 'Main', id: 'group-main' } };
  const last = assertResult(store.getOverviewPage(after, first.stateRevision));
  assert.deepEqual(last.data.independentSessions.map(s => s.id), ['s100']);
  assert.equal(last.data.nextIndependentCursor, undefined);
  assert.deepEqual(last.data.activeGroup?.members, []);
  assert.deepEqual(last.data.groups, []);
  assertResult(store.deleteSession({ sessionId: 's100', requestId: 'delete-last' }));
  const reset = assertResult(store.getOverviewPage(after, first.stateRevision));
  assert.equal(reset.data.independentSessions.length, 100);
  assert.equal(reset.data.nextIndependentCursor, undefined);
  assert.deepEqual(reset.data.activeGroup?.members.map(m => m.sessionId), ['session-a']);
  assert.deepEqual(reset.data.groups, first.data.groups);
  const fallback = assertResult(store.getOverviewPage({ groupId: 'deleted', memberAfter: after.memberAfter }));
  assert.equal(fallback.data.activeGroup?.members[0].sessionId, 'session-a');
  assert.equal(store.getOverviewPage({ limit: 101 }).ok, false);
  assert.equal(store.getOverviewPage({ memberAfter: { name: '', id: 'm' } }, 0).ok, false);
});

test('M04-R1 session page keeps the original WAL revision during concurrent edits', async t => {
  const root = await temporaryRoot(t);
  const writer = requireOpen(await openCollaborationStore({ dataRoot: root, projectId: PROJECT_ID }));
  const db = new DatabaseSync(writer.databasePath);
  const reader = new CollaborationStore(db, PROJECT_ID, writer.databasePath);
  try {
    seedGroupAndMember(writer);
    const before = assertResult(writer.publishRevision(revision)).stateRevision;
    const prepare = db.prepare.bind(db);
    let injected = false;
    db.prepare = sql => {
      if (!injected && sql.includes('FROM memberships m')) {
        injected = true;
        assertResult(writer.saveProfile({
          id: 'session-a', requestId: 'other-window', workNote: 'preserve me',
          subscriptions: { groupId: 'group-main', membershipId: 'member-a', topics: [] }
        }));
        assertResult(writer.recordCompactionEvent({
          sessionId: 'session-a', requestId: 'compact', eventId: 'one', source: 'manual',
          outcome: 'completed', occurredAtMs: 10
        }));
      }
      return prepare(sql);
    };
    const snapshot = assertResult(reader.getSessionPage('session-a'));
    assert.ok(injected);
    assert.equal(snapshot.stateRevision, before);
    assert.deepEqual(snapshot.data.detail.membership?.topics, ['api']);
    assert.equal(snapshot.data.inbox?.counts.total, 1);
    assert.equal(snapshot.data.contextState.epoch, 0);
    const stale = reader.saveProfile({
      id: 'session-a', requestId: 'stale', expectedStateRevision: snapshot.stateRevision,
      role: 'Changed', workNote: snapshot.data.detail.session.workNote
    });
    assert.ok(!stale.ok && stale.code === 'CONFLICT');
    const next = assertResult(reader.getSessionPage('session-a'));
    assert.equal(next.stateRevision, before + 2);
    assert.equal(next.data.detail.session.workNote, 'preserve me');
    assert.equal(next.data.inbox?.counts.total, 0);
    assert.equal(next.data.contextState.epoch, 1);
  } finally {
    reader.close();
    writer.close();
  }
});

test('M04-R1 session pages respect cursors, independent sessions and read failures', t => {
  const { db, store } = memoryStore(t);
  assertResult(store.publishRevision(revision));
  assertResult(store.publishRevision({ ...revision, requestId: 'second', subject: 'two' }));
  const page = assertResult(store.getSessionPage('session-a', undefined, 1)).data;
  assert.equal(page.inbox?.nextCursor, 2);
  const next = assertResult(store.getSessionPage('session-a', page.inbox?.nextCursor, 1)).data;
  assert.equal(next.inbox?.items[0].seq, 1);
  assert.equal(store.getSessionPage('session-a', undefined, 0).ok, false);
  assertResult(store.createSession({ requestId: 'ind', id: 'ind', name: 'solo', role: 'dev', agent: 'Codex' }));
  const independent = assertResult(store.getSessionPage('ind')).data;
  assert.equal(independent.inbox, undefined);
  assert.equal(independent.contextState.epoch, 0);
  db.exec('DROP TABLE restore_records');
  assert.equal(store.getSessionPage('ind').ok, false);
  // A dangling read transaction would reject a new BEGIN, including on
  // Node 22 releases that do not yet expose DatabaseSync.isTransaction.
  assert.doesNotThrow(() => db.exec('BEGIN; ROLLBACK'));
});

test('R2 initializes a shared storage directory concurrently without EEXIST', async t => {
  const dataRoot = await temporaryRoot(t);
  const paths = await Promise.all(Array.from({ length: 8 }, () =>
    ensureCollaborationStorage({ dataRoot, projectId: PROJECT_ID })));
  for (const path of paths) assert.deepEqual(path, paths[0]);
  assert.ok(paths[0].ok);
});

test('R2 blocks wrong projects before backup, migration or changing journal mode', async t => {
  const dataRoot = await temporaryRoot(t);
  const path = await ensureCollaborationStorage({ dataRoot, projectId: PROJECT_ID });
  if (!path.ok) assert.fail(path.message);
  const db = new DatabaseSync(path.databasePath);
  try {
    assert.ok(runMigrations(db, 'b'.repeat(64)).ok);
    const journal = () => db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    const before = journal();
    let touches = 0;
    const result = runMigrations(db, PROJECT_ID, {
      migrations: [...MIGRATIONS, { version: SCHEMA_VERSION + 1, schema: {}, up() { touches++; } }],
      backup() { touches++; }
    });
    assert.equal(result.ok ? null : result.code, 'PROJECT_MISMATCH');
    assert.equal(touches, 0);
    assert.equal(readUserVersion(db), SCHEMA_VERSION);
    const opened = await openCollaborationStore({ dataRoot, projectId: PROJECT_ID });
    if (opened.ok) opened.store.close();
    assert.equal(opened.ok ? null : opened.code, 'PROJECT_MISMATCH');
    assert.equal(journal(), before);
  } finally {
    db.close();
  }
});

test('F10 rejects a missing migration declaration before backup or execution', t => {
  const { db } = memoryStore(t);
  let touched = false;
  const step = { version: SCHEMA_VERSION + 1, up() { touched = true; } };
  const result = runMigrations(db, PROJECT_ID, {
    migrations: [...MIGRATIONS, /** @type {any} */ (step)], backup() { touched = true; }
  });
  assert.equal(result.ok ? null : result.code, 'SCHEMA_UNSUPPORTED');
  assert.equal(touched, false);
  assert.equal(readUserVersion(db), SCHEMA_VERSION);
});

test('F10 undeclared tables, columns, indexes and triggers roll back the entire upgrade', t => {
  const { db } = memoryStore(t);
  for (const sql of [
    'CREATE TABLE unlisted(id INTEGER PRIMARY KEY)',
    'ALTER TABLE groups ADD COLUMN extra TEXT',
    'CREATE INDEX extra_index ON groups(name)',
    'CREATE TRIGGER extra_trigger AFTER INSERT ON groups BEGIN SELECT 1; END',
    'CREATE TRIGGER groups AFTER INSERT ON groups BEGIN SELECT 1; END',
    'CREATE VIEW extra_view AS SELECT id FROM groups'
  ]) {
    const result = runMigrations(db, PROJECT_ID, { migrations: [...MIGRATIONS, {
      version: SCHEMA_VERSION + 1, schema: {}, up(database) { database.exec(sql); }
    }] });
    assert.equal(result.ok ? null : result.code, 'SCHEMA_UNKNOWN', sql);
    assert.equal(readUserVersion(db), SCHEMA_VERSION);
    assert.ok(runMigrations(db, PROJECT_ID).ok);
  }
});

test('F10 reopens every historical schema and detects missing and unexpected objects', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (let i = 1; i <= SCHEMA_VERSION; i++) {
    const migrations = MIGRATIONS.slice(0, i);
    assert.ok(runMigrations(db, PROJECT_ID, { migrations }).ok);
    const reopened = runMigrations(db, PROJECT_ID, { migrations });
    assert.ok(reopened.ok && !reopened.upgraded);
  }
  const index = 'CREATE INDEX test_idx ON test_only(value)';
  const migrations = [...MIGRATIONS, {
    version: SCHEMA_VERSION + 1,
    schema: { tables: { test_only: 'id, value' }, indexes: { test_idx: index } },
    up(/** @type {DatabaseSync} */ database) {
      database.exec('CREATE TABLE test_only(id INTEGER PRIMARY KEY, value TEXT);' + index);
    }
  }];
  assert.ok(runMigrations(db, PROJECT_ID, { migrations }).ok);
  assert.ok(runMigrations(db, PROJECT_ID, { migrations }).ok);
  for (const sql of [
    'DROP TABLE test_only', 'DROP INDEX test_idx', 'CREATE TABLE extra(id INTEGER)',
    'ALTER TABLE test_only ADD COLUMN extra TEXT GENERATED ALWAYS AS (value) VIRTUAL',
    'ALTER TABLE test_only RENAME COLUMN value TO other',
    'CREATE INDEX another ON test_only(value)',
    'DROP INDEX test_idx; CREATE INDEX test_idx ON test_only(id)'
  ]) {
    db.exec(sql);
    const result = runMigrations(db, PROJECT_ID, { migrations });
    assert.equal(result.ok ? null : result.code, 'SCHEMA_UNKNOWN', sql);
    db.exec('DROP TABLE IF EXISTS extra; DROP TABLE IF EXISTS test_only');
    migrations.at(-1)?.up(db, PROJECT_ID);
  }
});

test('R2 rejects an incomplete v1 and avoids scanning history on a normal reopen', t => {
  const { db } = memoryStore(t);
  const prepare = db.prepare.bind(db);
  /** @type {string[]} */
  const scans = [];
  db.prepare = sql => {
    if (/foreign_key_check|integrity_check|quick_check|count\(\*\)/i.test(sql)) scans.push(sql);
    return prepare(sql);
  };
  assert.ok(runMigrations(db, PROJECT_ID).ok);
  assert.deepEqual(scans, []);
  db.exec('DROP TABLE commands');
  const broken = runMigrations(db, PROJECT_ID);
  assert.equal(broken.ok ? null : broken.code, 'SCHEMA_UNKNOWN');
});

test('R2 rejects a non-unique substitute for a mandatory partial index', t => {
  const { db } = memoryStore(t);
  db.exec('DROP INDEX one_current_subject; CREATE INDEX one_current_subject ON revisions(subject)');
  const broken = runMigrations(db, PROJECT_ID);
  assert.equal(broken.ok ? null : broken.code, 'SCHEMA_UNKNOWN');
});

test('R2 refuses linked backup directories and aliases to other plugin roots', async t => {
  const dataRoot = await temporaryRoot(t);
  const path = await ensureCollaborationStorage({ dataRoot, projectId: PROJECT_ID });
  if (!path.ok) assert.fail(path.message);
  const foreign = join(dataRoot, 'plugin_data', 'other-plugin');
  const alias = join(dataRoot, 'alias');
  await mkdir(foreign);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    await symlink(foreign, alias, kind);
    await symlink(foreign, join(path.projectDirectory, 'backups'), kind);
  } catch (error) {
    t.skip('Symlink creation unavailable: ' + String(error));
    return;
  }
  const result = await ensureCollaborationStorage({ dataRoot: alias, projectId: PROJECT_ID });
  assert.equal(result.ok ? null : result.code, 'INVALID_DATA_ROOT');
  assert.throws(() => backupProject(DatabaseSync, path, 1), /Unsafe backup directory/);
  assert.deepEqual(await readdir(foreign), []);
});

test('R2 normalizes labels without truncation and only accepts explicit valid subscriptions', t => {
  const { store } = memoryStore(t);
  const create = { requestId: 'different', id: 'different' };
  assert.equal(store.createGroup({ ...create, name: 'g'.repeat(33) }).ok, false);
  assertResult(store.createGroup({ ...create, name: ' Cafe\u0301 ' }));
  assert.equal(assertResult(store.createGroup({ ...create, name: 'Café' })).replayed, true);
  const pair = { groupId: 'group-main', membershipId: 'member-a' };
  const command = { ...pair, requestId: 'settings', topics: ['model', 'api'] };
  assertResult(store.setSubscriptions(command));
  assert.equal(assertResult(store.setSubscriptions({ ...command, topics: ['api', 'model'] })).replayed, true);
  const malformed = { ...command, requestId: 'bad-settings' };
  Reflect.set(malformed, 'topics', [null]);
  const result = store.setSubscriptions(malformed);
  assert.equal(result.ok ? null : result.code, 'INVALID_INPUT');
  assertResult(store.publishRevision(revision));
  assert.equal(assertResult(store.projectInbox(pair.groupId, pair.membershipId)).data.counts.total, 1);
});

test('R2 rolls back failed migration postconditions and preserves the original version', t => {
  const { db } = memoryStore(t);
  for (const sql of [
    'DELETE FROM meta', 'DROP INDEX one_current_subject', 'DELETE FROM subscriptions',
    "PRAGMA defer_foreign_keys = ON; UPDATE subscriptions SET member_id = 'missing'"
  ]) {
    const result = runMigrations(db, PROJECT_ID, {
      migrations: [...MIGRATIONS, { version: SCHEMA_VERSION + 1, schema: {}, up(d) { d.exec(sql); } }]
    });
    assert.equal(result.ok, false, sql);
    assert.equal(readUserVersion(db), SCHEMA_VERSION);
    assert.ok(runMigrations(db, PROJECT_ID).ok);
    assert.equal(db.prepare('SELECT member_id FROM subscriptions').get()?.member_id, 'member-a');
  }
});

test('R2 rejects partial batches and preserves subscriptions, receipts and command ids', t => {
  const { store } = memoryStore(t);
  const pair = { groupId: 'group-main', membershipId: 'member-a' };
  assertResult(store.publishRevision(revision));
  const before = assertResult(store.projectInbox(pair.groupId, pair.membershipId));
  for (const seqs of [[1, 0], [1, 1], [1, -1], [1, 1.5], [1, Number.NaN]]) {
    const result = store.confirmReceipts({ ...pair, seqs, requestId: 'receipt', receivedAtMs: 0 });
    assert.equal(result.ok ? null : result.code, 'INVALID_INPUT');
  }
  for (const topics of [[''], ['api', '  '], ['api', 'api'], ['unknown']]) {
    const result = store.setSubscriptions({ ...pair, topics, requestId: 'subs' });
    assert.equal(result.ok ? null : result.code, 'INVALID_INPUT');
  }
  assert.deepEqual(store.projectInbox(pair.groupId, pair.membershipId), before);
  assert.equal(assertResult(store.hasCommand('receipt')).data, false);
  assert.equal(assertResult(store.hasCommand('subs')).data, false);
  assertResult(store.confirmReceipts({ ...pair, seqs: [1], requestId: 'receipt', receivedAtMs: 0 }));
  assertResult(store.setSubscriptions({ ...pair, topics: [], requestId: 'subs' }));
  assert.equal(assertResult(store.projectInbox(pair.groupId, pair.membershipId)).data.counts.total, 0);
});

test('a subscription insert failure rolls back the profile, previous topics and request across reopen', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'extensor-profile-'));
  const open = async () => requireOpen(await openCollaborationStore({ dataRoot, projectId: PROJECT_ID }));
  let store = await open();
  t.after(async () => {
    store.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  seedGroupAndMember(store);
  const before = assertResult(store.getSessionDetail('session-a'));
  const command = {
    requestId: 'edit', id: 'session-a', name: 'Editor', expectedStateRevision: before.stateRevision,
    subscriptions: { groupId: 'group-main', membershipId: 'member-a', topics: ['model', 'data'] }
  };
  const db = new DatabaseSync(store.databasePath);
  try {
    db.exec(`CREATE TRIGGER fail_topic BEFORE INSERT ON subscriptions
      WHEN NEW.topic = 'model' BEGIN SELECT RAISE(ABORT, 'simulated insert failure'); END`);
    const failed = store.saveProfile(command);
    assert.ok(!failed.ok && failed.code === 'STORAGE_IO');
    db.exec('DROP TRIGGER fail_topic');
  } finally {
    db.close();
  }
  store.close();
  store = await open();
  assert.deepEqual(store.getSessionDetail(command.id), before);
  assert.equal(assertResult(store.hasCommand(command.requestId)).data, false);

  const saved = assertResult(store.saveProfile(command));
  assert.equal(saved.replayed, false);
  assert.equal(saved.stateRevision, before.stateRevision + 1);
  store.close();
  store = await open();
  const after = assertResult(store.getSessionDetail(command.id));
  assert.equal(after.data.session.name, 'Editor');
  assert.deepEqual(after.data.membership?.topics, ['data', 'model']);
  const replay = assertResult(store.saveProfile({
    ...command, subscriptions: { ...command.subscriptions, topics: ['data', 'model'] }
  }));
  assert.equal(replay.replayed, true);
  assert.equal(replay.stateRevision, saved.stateRevision);
  const mismatch = store.saveProfile({ ...command, subscriptions: { ...command.subscriptions, topics: [] } });
  assert.ok(!mismatch.ok && mismatch.code === 'IDEMPOTENCY_MISMATCH');
  const stale = store.saveProfile({ ...command, requestId: 'stale', role: 'Other' });
  assert.ok(!stale.ok && stale.code === 'CONFLICT');
  assert.deepEqual(store.getSessionDetail(command.id), after);
});

test('explicit command time remains part of the hash and generated time is persisted once', t => {
  const { store, db } = memoryStore(t);
  const first = assertResult(store.publishRevision(revision));
  assert.equal(assertResult(store.publishRevision(revision)).replayed, true);
  const mismatch = store.publishRevision({ ...revision, publishedAtMs: 99 });
  assert.ok(!mismatch.ok && mismatch.code === 'IDEMPOTENCY_MISMATCH');
  const request = { ...revision, requestId: 'auto-time', subject: 'api.two', publishedAtMs: /** @type {const} */ ('now') };
  const clock = t.mock.method(Date, 'now', () => 123);
  const second = assertResult(store.publishRevision(request));
  clock.mock.mockImplementation(() => 456);
  const replay = assertResult(store.publishRevision(request));
  assert.equal(second.stateRevision, first.stateRevision + 1);
  assert.equal(replay.stateRevision, second.stateRevision);
  assert.equal(replay.replayed, true);
  assert.equal(db.prepare('SELECT published_ms FROM revisions WHERE seq = 2').get()?.published_ms, 123);
});

test('legacy split saves require a fresh request instead of overwriting later edits', t => {
  const { store } = memoryStore(t);
  const id = 'session-a';
  const subscriptions = { groupId: 'group-main', membershipId: 'member-a', topics: ['model'] };
  assertResult(store.saveProfile({ id, requestId: 'partial:p', name: 'First' }));
  assertResult(store.saveProfile({ id, requestId: 'complete:p', name: 'Second' }));
  assertResult(store.setSubscriptions({ ...subscriptions, requestId: 'complete:s' }));
  assertResult(store.saveProfile({ id, requestId: 'newer', name: 'Latest' }));
  const before = assertResult(store.getSessionDetail(id));
  for (const [requestId, name] of [['partial', 'First'], ['complete', 'Second']]) {
    const retry = store.saveProfile({ id, requestId, name, subscriptions });
    assert.ok(!retry.ok && retry.code === 'CONFLICT');
    assert.equal(assertResult(store.hasCommand(requestId)).data, false);
  }
  assert.deepEqual(store.getSessionDetail(id), before);
});

test('profile saves reject invalid subscriptions and never advance the version for unchanged data', t => {
  const { store } = memoryStore(t);
  const before = assertResult(store.getSessionDetail('session-a'));
  const profile = { id: 'session-a', name: ' Author ', fileLabel: null };
  const subscriptions = { groupId: 'group-main', membershipId: 'member-a', topics: ['api'] };
  const noChange = assertResult(store.saveProfile({ ...profile, subscriptions, requestId: 'same' }));
  assert.equal(noChange.stateRevision, before.stateRevision);
  assert.equal(assertResult(store.saveProfile({ ...profile, requestId: 'same-profile' })).stateRevision,
    before.stateRevision);
  for (const invalid of [{ topics: ['api', 'api'] }, { topics: ['bad'] }, { groupId: 'other' }]) {
    const result = store.saveProfile({
      ...profile, name: 'Rejected', requestId: 'invalid', subscriptions: { ...subscriptions, ...invalid }
    });
    assert.equal(result.ok, false);
  }
  assert.deepEqual(store.getSessionDetail(profile.id), before);
});

test('R2 rejects lossy writes before hashing and preserves exact Markdown whitespace', t => {
  const { store } = memoryStore(t);
  const profile = { requestId: 'profile', id: 'session-a' };
  const before = assertResult(store.getSession(profile.id));
  for (const patch of [
    { name: '  ' }, { role: 'a'.repeat(29) }, { rules: 'x'.repeat(1201) },
    { workNote: 'x'.repeat(8001) }, { fileLabel: '../rule.md' }, { fileLabel: '.md' },
    { fileLabel: 'rule.txt' }, { fileLabel: 'a\nb.md' }
  ]) {
    const result = store.saveProfile({ ...profile, ...patch });
    assert.equal(result.ok ? null : result.code, 'INVALID_INPUT');
  }
  assert.deepEqual(store.getSession(profile.id), before);
  assertResult(store.saveProfile({ ...profile, rules: 'x'.repeat(1200), fileLabel: 'role.md' }));
  const updated = assertResult(store.getSession(profile.id)).data;
  assert.equal(updated.role, before.data.role);
  assert.equal(updated.rules.length, 1200);
  for (const patch of [
    { body: 'x'.repeat(801) }, { title: 'x'.repeat(65) }, { subject: 'x'.repeat(129) },
    { topic: 'unsupported' }, { body: ' \n' }, { sourceMemberId: '' }, { baseSeq: 0 }
  ]) {
    const result = store.publishRevision({ ...revision, ...patch });
    assert.equal(result.ok ? null : result.code, 'INVALID_INPUT');
  }
  const body = '    indented code\n\n';
  assertResult(store.publishRevision({ ...revision, body }));
  assert.equal(assertResult(store.getRevision(revision.groupId, 1)).data.body, body);
  const mismatch = store.publishRevision({ ...revision, body: body.trim() });
  assert.equal(mismatch.ok ? null : mismatch.code, 'IDEMPOTENCY_MISMATCH');
});

test('R2 reports stale business baselines before stale views and preserves valid retries', t => {
  const { store } = memoryStore(t);
  const created = assertResult(store.publishRevision(revision));
  const replacement = {
    ...revision, baseSeq: 1, requestId: 'next', expectedStateRevision: created.stateRevision
  };
  assertResult(store.publishRevision(replacement));
  const race = store.publishRevision({ ...replacement, requestId: 'other' });
  assert.equal(race.ok ? null : race.code, 'REVISION_CONFLICT');
  const stale = store.publishRevision({ ...replacement, baseSeq: 2, requestId: 'other' });
  assert.equal(stale.ok ? null : stale.code, 'CONFLICT');
  assert.equal(assertResult(store.publishRevision(replacement)).replayed, true);
  assert.equal(assertResult(store.hasCommand('other')).data, false);
});

test('creates an isolated project storage path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-path-'));
  try {
    const realRoot = await realpath(root);
    const result = await ensureCollaborationStorage({
      dataRoot: root,
      projectId: PROJECT_ID
    });
    if (!result.ok) assert.fail(result.message);

    assert.equal(result.databasePath, join(
      realRoot,
      'plugin_data',
      'extensor',
      'collaboration',
      'v1',
      PROJECT_ID,
      'state.sqlite'
    ));
    assert.equal(existsSync(result.databasePath), false);
    assert.equal(existsSync(result.projectDirectory), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects invalid roots and symlink escapes', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-path-symlink-'));
  try {
    const relative = await ensureCollaborationStorage({
      dataRoot: 'relative',
      projectId: PROJECT_ID
    });
    assert.deepEqual(relative.ok ? null : relative.code, 'INVALID_DATA_ROOT');
    const foreignPlugin = await ensureCollaborationStorage({
      dataRoot: join(root, 'plugin_data', 'agy-powertools'),
      projectId: PROJECT_ID
    });
    assert.deepEqual(
      foreignPlugin.ok ? null : foreignPlugin.code,
      'INVALID_DATA_ROOT'
    );

    const data = join(root, 'data');
    const outside = join(root, 'outside');
    await mkdir(data);
    await mkdir(outside);
    try {
      await symlink(
        outside,
        join(data, 'plugin_data'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch (error) {
      context.skip(`symlinks unavailable: ${String(error)}`);
      return;
    }
    const escaped = await ensureCollaborationStorage({
      dataRoot: data,
      projectId: PROJECT_ID
    });
    assert.deepEqual(escaped.ok ? null : escaped.code, 'INVALID_DATA_ROOT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runs the same migration against an in-memory database', () => {
  const database = new DatabaseSync(':memory:');
  const migrated = runMigrations(database, PROJECT_ID);
  if (!migrated.ok) assert.fail(migrated.message);
  assert.equal(readUserVersion(database), SCHEMA_VERSION);
  const meta = database.prepare(
    'SELECT project_id FROM meta WHERE singleton = 1'
  ).get();
  assert.ok(meta);
  assert.equal(meta.project_id, PROJECT_ID);
  database.close();
});

test('opens, persists, and reopens a project database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-store-'));
  /** @type {CollaborationStore | undefined} */
  let reopened;
  try {
    const first = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    assertResult(first.createGroup({
      requestId: 'create-group',
      id: 'group-main',
      name: 'Main'
    }));
    first.close();

    reopened = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    const groups = assertResult(reopened.listGroups());
    assert.deepEqual(groups.data, [{ id: 'group-main', name: 'Main' }]);
  } finally {
    reopened?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('deduplicates commands and advances the state revision once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-idempotency-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    const input = {
      requestId: 'create-group',
      id: 'group-main',
      name: 'Main'
    };
    const first = assertResult(store.createGroup(input));
    assert.equal(first.stateRevision, 1);
    const replay = assertResult(store.createGroup(input));
    assert.equal(replay.replayed, true);
    assert.equal(replay.stateRevision, 1);

    const mismatch = store.createGroup({
      requestId: 'create-group',
      id: 'group-other',
      name: 'Other'
    });
    assert.deepEqual(mismatch.ok ? null : mismatch.code, 'IDEMPOTENCY_MISMATCH');
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publishes, replaces, and conflicts on stale revision baselines', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-revisions-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(store);

    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.output',
      topic: 'api',
      title: 'v1',
      body: 'first',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 1
    })));
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.review',
      topic: 'api',
      title: 'review',
      body: 'review',
      risk: 'normal',
      status: 'review',
      publishedAtMs: 5
    })));
    const duplicateReview = store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.review',
      topic: 'api',
      title: 'review duplicate',
      body: 'review duplicate',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 6
    }));
    assert.deepEqual(
      duplicateReview.ok ? null : duplicateReview.code,
      'REVISION_CONFLICT'
    );
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.output',
      baseSeq: 1,
      topic: 'api',
      title: 'v2',
      body: 'second',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 2
    })));
    const stale = store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.output',
      baseSeq: 1,
      topic: 'api',
      title: 'stale',
      body: 'stale',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 3
    }));
    assert.deepEqual(stale.ok ? null : stale.code, 'REVISION_CONFLICT');

    const revisions = assertResult(store.listRevisions('group-main'));
    assert.deepEqual(
      revisions.data.map(revision => [revision.seq, revision.status]),
      [[3, 'active'], [2, 'review'], [1, 'replaced']]
    );

    assertResult(store.withdrawRevision({
      requestId: 'withdraw-sequence',
      groupId: 'group-main',
      seq: 3
    }));
    const afterWithdrawal = assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.output',
      topic: 'api',
      title: 'v3',
      body: 'third',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 4
    })));
    assert.equal(afterWithdrawal.data, '["group-main",4]');
    assertResult(store.deleteRevisionContent({
      requestId: 'delete-content',
      groupId: 'group-main',
      seq: 4
    }));
    const deleted = assertResult(store.getRevision('group-main', 4));
    assert.equal(deleted.data.body, '');
    assert.equal(deleted.data.title, '[deleted]');
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('projects the inbox and rolls back an invalid receipt batch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-inbox-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(store);
    assertResult(store.createSession({
      requestId: 'create-reader',
      id: 'session-b',
      agent: 'claude-code',
      name: 'Reader',
      role: 'Testing',
      mode: 'auto'
    }));
    assertResult(store.joinGroup({
      requestId: 'join-reader',
      groupId: 'group-main',
      sessionId: 'session-b',
      membershipId: 'member-b',
      topics: ['api'],
      joinedAtMs: 1
    }));
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.one',
      topic: 'api',
      title: 'One',
      body: 'one',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 1
    })));
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.two',
      topic: 'api',
      title: 'Two',
      body: 'two',
      risk: 'critical',
      status: 'active',
      publishedAtMs: 2
    })));

    const inbox = assertResult(store.projectInbox('group-main', 'member-b'));
    assert.deepEqual(inbox.data.counts, {
      total: 2,
      received: 0,
      paused: 0,
      approval: 1,
      ready: 1
    });
    assert.equal('body' in inbox.data.items[0], false);

    assertResult(store.withdrawRevision(command('withdrawRevision', {
      groupId: 'group-main',
      seq: 2
    })));
    const rejected = store.confirmReceipts(command('confirmReceipts', {
      groupId: 'group-main',
      membershipId: 'member-b',
      seqs: [1, 2],
      receivedAtMs: 3
    }));
    assert.equal(rejected.ok, false);
    const after = assertResult(store.projectInbox('group-main', 'member-b'));
    assert.equal(after.data.counts.received, 0);
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('R02 upgrades a long Windows path and publishes a readable pre-upgrade snapshot', async t => {
  const root = await realpath(await temporaryRoot(t));
  const dataRoot = join(root, 'x'.repeat(Math.max(1, 108 - root.length)));
  await mkdir(dataRoot);
  const options = { dataRoot, projectId: PROJECT_ID };
  const path = await ensureCollaborationStorage(options);
  if (!path.ok) assert.fail(path.message);
  assert.ok(path.databasePath.length >= 225);
  const old = new DatabaseSync(path.databasePath);
  try {
    assert.ok(runMigrations(old, PROJECT_ID, { migrations: MIGRATIONS.slice(0, 8) }).ok);
    old.exec("INSERT INTO groups VALUES ('g', 'Before'); UPDATE meta SET state_rev = 17");
  } finally {
    old.close();
  }
  const store = requireOpen(await openCollaborationStore(options));
  try {
    assert.equal(assertResult(store.getStateRevision()).data, 17);
    assert.deepEqual(assertResult(store.listGroups()).data, [{ id: 'g', name: 'Before' }]);
  } finally {
    store.close();
  }
  assert.deepEqual((await readdir(path.projectDirectory)).sort(), ['backups', 'state.sqlite']);
  const directory = join(path.projectDirectory, 'backups');
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^v8-[\w-]+\.sqlite$/);
  const backup = new DatabaseSync(join(directory, files[0]), { readOnly: true });
  try {
    assert.equal(readUserVersion(backup), 8);
    assert.equal(backup.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.equal(backup.prepare('SELECT state_rev FROM meta').get()?.state_rev, 17);
    assert.equal(backup.prepare('SELECT name FROM groups').get()?.name, 'Before');
  } finally {
    backup.close();
  }
});

test('R02 a failed snapshot check leaves the old database and prior backups untouched', async t => {
  const path = await ensureCollaborationStorage({ dataRoot: await temporaryRoot(t), projectId: PROJECT_ID });
  if (!path.ok) assert.fail(path.message);
  const db = new DatabaseSync(path.databasePath);
  try {
    assert.ok(runMigrations(db, PROJECT_ID, { migrations: MIGRATIONS.slice(0, 8) }).ok);
    const directory = join(path.projectDirectory, 'backups');
    backupProject(DatabaseSync, path, 8);
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const previous = await readFile(join(directory, files[0]));
    db.exec("INSERT INTO groups VALUES ('g', 'Still here')");
    // Simulate a snapshot that does not match the requested schema version.
    const failed = runMigrations(db, PROJECT_ID, { backup: version => backupProject(DatabaseSync, path, version + 1) });
    assert.ok(!failed.ok && failed.code === 'STORAGE_IO' && failed.migrationPhase === 'backup');
    assert.match(failed.message, /verification failed/);
    assert.equal(readUserVersion(db), 8);
    assert.equal(db.prepare('SELECT name FROM groups').get()?.name, 'Still here');
    assert.deepEqual(await readdir(directory), files);
    assert.deepEqual(await readFile(join(directory, files[0])), previous);
    assert.deepEqual((await readdir(path.projectDirectory)).sort(), ['backups', 'state.sqlite']);
  } finally {
    db.close();
  }
});

test('R07 upgrades v9 once and preserves committed revisions and claims in the v9 backup', async t => {
  const options = { dataRoot: await temporaryRoot(t), projectId: PROJECT_ID };
  const path = await ensureCollaborationStorage(options);
  if (!path.ok) assert.fail(path.message);
  const db = new DatabaseSync(path.databasePath);
  const directory = join(path.projectDirectory, 'backups');
  const query = `SELECT r.base_seq, c.member_id, c.outcome FROM revisions r
    JOIN context_claims c USING (group_id, seq) WHERE r.seq = 2`;
  try {
    assert.ok(runMigrations(db, PROJECT_ID, { migrations: MIGRATIONS.slice(0, 9) }).ok);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      INSERT INTO groups VALUES ('g', 'Group');
      INSERT INTO sessions (id, agent, name, role) VALUES ('s', 'codex', 'Reader', 'Review');
      INSERT INTO memberships VALUES ('g', 'm', 's', 1, NULL);
      INSERT INTO revisions (group_id, seq, subject, base_seq, topic, title, body, critical, status, published_ms)
      VALUES ('g', 1, 'one', NULL, 'api', 'first', 'old', 0, 'replaced', 1),
        ('g', 2, 'one', 1, 'api', 'second', 'new', 0, 'active', 2);
      INSERT INTO context_claims VALUES ('g', 'm', 2, 'b', 'p', 'owner', hex(zeroblob(32)), NULL, 'handedOff');
      UPDATE meta SET state_rev = 7;
    `);
    for (let i = 0; i < 2; i++) {
      const store = requireOpen(await openCollaborationStore(options));
      try {
        assert.equal(assertResult(store.getStateRevision()).data, 7);
        assert.equal(assertResult(store.getRevision('g', 2)).data.baseSeq, 1);
      } finally {
        store.close();
      }
    }
    assert.equal(readUserVersion(db), SCHEMA_VERSION);
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    assert.match(files[0], /^v9-/);
    const backup = new DatabaseSync(join(directory, files[0]), { readOnly: true });
    try {
      assert.equal(readUserVersion(backup), 9);
      assert.equal(backup.prepare('SELECT state_rev FROM meta').get()?.state_rev, 7);
      assert.deepEqual(db.prepare(query).all().map(row => [row.base_seq, row.member_id, row.outcome]),
        [[1, 'm', 'handedOff']]);
      assert.deepEqual(backup.prepare(query).all(), db.prepare(query).all());
      assert.deepEqual(backup.prepare(`SELECT name FROM sqlite_schema
        WHERE name IN ('revisions_by_base', 'claims_by_revision')`).all(), []);
    } finally {
      backup.close();
    }
  } finally {
    db.close();
  }
});

test('backs up WAL data under lock and rolls back an interrupted file migration', async t => {
  const dataRoot = await temporaryRoot(t);
  const path = await ensureCollaborationStorage({ dataRoot, projectId: PROJECT_ID });
  if (!path.ok) assert.fail(path.message);
  const database = new DatabaseSync(path.databasePath);
  const other = new DatabaseSync(path.databasePath);
  try {
    const migrated = runMigrations(database, PROJECT_ID);
    if (!migrated.ok) assert.fail(migrated.message);
    database.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    database.prepare('INSERT INTO groups (id, name) VALUES (?, ?)')
      .run('group-main', 'Main');
    let started = false;
    const failed = runMigrations(database, PROJECT_ID, {
      backup(version) {
        assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked|busy/i);
        backupProject(DatabaseSync, path, version);
      },
      migrations: [...MIGRATIONS, {
        version: SCHEMA_VERSION + 1,
        schema: {},
        up(db) {
          started = true;
          db.exec("UPDATE groups SET name = 'Corrupted'");
          throw new Error('interrupted');
        }
      }]
    });
    assert.equal(started, true);
    assert.equal(failed.ok ? null : failed.message, 'interrupted');
    assert.equal(readUserVersion(database), SCHEMA_VERSION);
    const directory = join(path.projectDirectory, 'backups');
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const backup = new DatabaseSync(join(directory, files[0]), { readOnly: true });
    try {
      assert.equal(readUserVersion(backup), SCHEMA_VERSION);
      assert.equal(backup.prepare('SELECT name FROM groups').get()?.name, 'Main');
    } finally {
      backup.close();
    }
  } finally {
    other.close();
    database.close();
  }
  const reopened = requireOpen(await openCollaborationStore({ dataRoot, projectId: PROJECT_ID }));
  try {
    assert.deepEqual(assertResult(reopened.listGroups()).data, [{ id: 'group-main', name: 'Main' }]);
  } finally {
    reopened.close();
  }
});

test('R2 stops before applying changes if the backup fails, then upgrades only once', t => {
  const { db, store } = memoryStore(t);
  let calls = 0;
  /** @type {import('../src/collaboration/storage/migrations').Migration[]} */
  const migrations = [...MIGRATIONS, {
    version: SCHEMA_VERSION + 1,
    schema: { tables: { test_only: 'id' } },
    up(database) {
      calls++;
      database.exec('CREATE TABLE test_only(id INTEGER PRIMARY KEY)');
    }
  }];
  const failure = runMigrations(db, PROJECT_ID, {
    migrations, backup() { throw new Error('ENOSPC'); }
  });
  assert.equal(failure.ok ? null : failure.code, 'STORAGE_IO');
  assert.equal(calls, 0);
  assert.equal(readUserVersion(db), SCHEMA_VERSION);
  assert.ok(runMigrations(db, PROJECT_ID, { migrations }).ok);
  assert.ok(runMigrations(db, PROJECT_ID, { migrations }).ok);
  assert.equal(calls, 1);
  assert.equal(readUserVersion(db), SCHEMA_VERSION + 1);
  const stale = store.createGroup({ id: 'stale', name: 'Stale', requestId: 'stale' });
  assert.equal(stale.ok ? null : stale.code, 'SCHEMA_UNSUPPORTED');
  assert.equal(store.listGroups().ok, false);
});

test('R2 rechecks schema version after another opener initializes the database', async t => {
  const root = await temporaryRoot(t);
  const file = join(root, 'race.sqlite');
  const first = new DatabaseSync(file);
  const second = new DatabaseSync(file);
  try {
    const exec = second.exec.bind(second);
    let initialized = false;
    second.exec = sql => {
      if (!initialized && sql === 'BEGIN IMMEDIATE') {
        initialized = true;
        assert.ok(runMigrations(first, PROJECT_ID).ok);
      }
      exec(sql);
    };
    const result = runMigrations(second, PROJECT_ID);
    if (!result.ok) assert.fail(result.message);
    assert.ok(initialized);
    assert.equal(result.upgraded, false);
    assert.equal(result.version, SCHEMA_VERSION);
  } finally {
    second.close();
    first.close();
  }
});

test('R2 rolls back replacement, version and receipt on command-log failure', t => {
  const { db, store } = memoryStore(t);
  assertResult(store.publishRevision(revision));
  const before = assertResult(store.getRevision(revision.groupId, 1));
  db.exec(`CREATE TRIGGER fail_command BEFORE INSERT ON commands
    BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
  const replacement = { ...revision, requestId: 'replace', baseSeq: 1 };
  const receipt = {
    requestId: 'receive', groupId: revision.groupId, membershipId: 'member-a',
    seqs: [1], receivedAtMs: 1
  };
  assert.equal(store.publishRevision(replacement).ok, false);
  assert.equal(store.confirmReceipts(receipt).ok, false);
  assert.deepEqual(store.getRevision(revision.groupId, 1), before);
  assert.equal(assertResult(store.hasCommand('replace')).data, false);
  assert.equal(assertResult(store.hasCommand('receive')).data, false);
  assert.equal(assertResult(store.projectInbox(revision.groupId, 'member-a')).data.counts.received, 0);
  db.exec('DROP TRIGGER fail_command');
  assertResult(store.confirmReceipts(receipt));
  assert.equal(assertResult(store.publishRevision(replacement)).data, '["group-main",2]');
});

test('R2 isolates group sequence numbers and refuses invalid query bounds', t => {
  const { store } = memoryStore(t);
  assertResult(store.createGroup({ id: 'other', requestId: 'other', name: 'Other' }));
  assertResult(store.publishRevision(revision));
  const other = { ...revision, groupId: 'other', requestId: 'second', title: 'Second' };
  const foreign = store.publishRevision({ ...other, sourceMemberId: 'member-a' });
  assert.equal(foreign.ok ? null : foreign.code, 'NOT_AUTHORIZED');
  assert.equal(assertResult(store.publishRevision(other)).data, '["other",1]');
  assert.equal(assertResult(store.getRevision('other', 1)).data.title, 'Second');
  assert.equal(assertResult(store.getRevision('group-main', 1)).data.title, 'One');
  for (const result of [
    store.listRevisions('group-main', 0), store.listRevisions('group-main', 2, 101),
    store.projectInbox('group-main', 'member-a', -1), store.getRevision('group-main', 1.1)
  ]) assert.equal(result.ok ? null : result.code, 'INVALID_INPUT');
});

test('returns storage busy without replacing the database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-busy-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID,
      busyTimeoutMs: 20
    }));
    const lock = new DatabaseSync(store.databasePath, {
      enableForeignKeyConstraints: true
    });
    lock.exec('BEGIN IMMEDIATE');
    const result = store.createGroup({
      requestId: 'create-group',
      id: 'group-main',
      name: 'Main'
    });
    assert.deepEqual(result.ok ? null : result.code, 'STORAGE_BUSY');
    lock.exec('ROLLBACK');
    lock.close();
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reports a missing SQLite runtime without breaking the host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-no-sqlite-'));
  try {
    const result = await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID,
      sqliteLoader: async () => {
        throw new Error('node:sqlite is unavailable');
      }
    });
    assert.deepEqual(result.ok ? null : result.code, 'STORAGE_UNAVAILABLE');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects unknown, mismatched, and newer schemas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-schema-'));
  try {
    const unknown = new DatabaseSync(join(root, 'unknown.sqlite'));
    unknown.exec('CREATE TABLE unrelated (value TEXT) STRICT');
    const unknownResult = runMigrations(unknown, PROJECT_ID);
    assert.deepEqual(unknownResult.ok ? null : unknownResult.code, 'SCHEMA_UNKNOWN');
    unknown.close();

    const mismatch = new DatabaseSync(join(root, 'mismatch.sqlite'));
    const first = runMigrations(mismatch, PROJECT_ID);
    if (!first.ok) assert.fail(first.message);
    const mismatchResult = runMigrations(mismatch, 'b'.repeat(64));
    assert.deepEqual(
      mismatchResult.ok ? null : mismatchResult.code,
      'PROJECT_MISMATCH'
    );
    mismatch.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    const newer = runMigrations(mismatch, PROJECT_ID);
    assert.deepEqual(newer.ok ? null : newer.code, 'SCHEMA_UNSUPPORTED');
    mismatch.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejected switches preserve identity, subscriptions and state revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-rejected-switch-'));
  const store = requireOpen(await openCollaborationStore({ dataRoot: root, projectId: PROJECT_ID }));
  try {
    seedGroupAndMember(store);
    assertResult(store.createGroup({ requestId: 'other', id: 'other', name: 'Other' }));
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main', subject: 'api.one', topic: 'api', title: 'One',
      body: 'one', risk: 'normal', status: 'active', publishedAtMs: 1
    })));
    const before = assertResult(store.projectInbox('group-main', 'member-a'));
    assert.equal(before.data.counts.total, 1);
    const input = {
      groupId: 'group-main', membershipId: 'member-a', newMembershipId: 'member-b',
      topics: [], leftAtMs: 3, joinedAtMs: 3
    };
    const same = store.switchGroup({ ...input, requestId: 'same', targetGroupId: 'group-main' });
    const overlap = store.switchGroup({
      ...input, requestId: 'overlap', targetGroupId: 'other', joinedAtMs: 2
    });
    assert.equal(same.ok ? null : same.code, 'INVALID_STATE');
    assert.equal(overlap.ok ? null : overlap.code, 'INVALID_INPUT');
    assert.deepEqual(store.projectInbox('group-main', 'member-a'), before);
    assert.deepEqual(assertResult(store.listMembers('other')).data, []);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('updates profiles and switches membership atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-profile-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(store);
    assertResult(store.createGroup({
      requestId: 'create-other-group',
      id: 'group-other',
      name: 'Other'
    }));
    assertResult(store.saveProfile({
      requestId: 'save-profile',
      id: 'session-a',
      name: 'Author updated',
      role: 'Research',
      rules: 'Keep private.',
      fileLabel: 'agent.md',
      workNote: 'Next: test.',
      mode: 'paused'
    }));
    const profile = assertResult(store.getSession('session-a'));
    assert.deepEqual(profile.data, {
      id: 'session-a',
      agent: 'codex',
      name: 'Author updated',
      role: 'Research',
      rules: 'Keep private.',
      fileLabel: 'agent.md',
      workNote: 'Next: test.',
      mode: 'paused'
    });

    const switched = assertResult(store.switchGroup({
      requestId: 'switch-group',
      groupId: 'group-main',
      membershipId: 'member-a',
      targetGroupId: 'group-other',
      newMembershipId: 'member-a2',
      topics: ['api', 'test'],
      leftAtMs: 2,
      joinedAtMs: 2
    }));
    assert.equal(switched.data, '["group-other","member-a2"]');
    const members = assertResult(store.listMembers('group-other'));
    assert.deepEqual(members.data.map(member => member.membershipId), ['member-a2']);
    assert.equal('rules' in members.data[0], false);
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('serializes competing writes across two store connections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-race-'));
  try {
    const first = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(first);
    const second = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));

    assertResult(first.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.race',
      topic: 'api',
      title: 'first',
      body: 'first',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 1
    })));
    const stale = second.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.race',
      topic: 'api',
      title: 'second',
      body: 'second',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 2
    }));
    assert.deepEqual(stale.ok ? null : stale.code, 'REVISION_CONFLICT');

    second.close();
    first.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pages revision summaries and inbox rows with sequence cursors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-pagination-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(store);
    assertResult(store.createSession({
      requestId: 'create-reader',
      id: 'session-b',
      agent: 'claude-code',
      name: 'Reader',
      role: 'Testing',
      mode: 'auto'
    }));
    assertResult(store.joinGroup({
      requestId: 'join-reader',
      groupId: 'group-main',
      sessionId: 'session-b',
      membershipId: 'member-b',
      topics: ['api'],
      joinedAtMs: 1
    }));

    for (let seq = 1; seq <= 35; seq += 1) {
      assertResult(store.publishRevision(publishCommand({
        groupId: 'group-main',
        sourceMemberId: 'member-a',
        subject: `api.item-${seq}`,
        topic: 'api',
        title: `Item ${seq}`,
        body: `body ${seq}`,
        risk: 'normal',
        status: 'active',
        publishedAtMs: seq
      })));
    }

    const firstPage = assertResult(store.listRevisions('group-main', undefined, 10));
    assert.deepEqual(
      firstPage.data.map(revision => revision.seq),
      [35, 34, 33, 32, 31, 30, 29, 28, 27, 26]
    );
    const secondPage = assertResult(store.listRevisions('group-main', 26, 10));
    assert.deepEqual(
      secondPage.data.map(revision => revision.seq),
      [25, 24, 23, 22, 21, 20, 19, 18, 17, 16]
    );
    assert.equal('body' in firstPage.data[0], false);

    const inbox = assertResult(store.projectInbox('group-main', 'member-b', undefined, 10));
    assert.equal(inbox.data.counts.total, 35);
    assert.equal(inbox.data.items.length, 10);
    assert.equal(inbox.data.nextCursor, 26);
    const nextInbox = assertResult(store.projectInbox(
      'group-main',
      'member-b',
      inbox.data.nextCursor,
      10
    ));
    assert.deepEqual(
      nextInbox.data.items.map(item => item.seq),
      [25, 24, 23, 22, 21, 20, 19, 18, 17, 16]
    );
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * @param {{ok: true; store: CollaborationStore} | {ok: false; message: string}} opened
 * @returns {CollaborationStore}
 */
function requireOpen(opened) {
  if (!opened.ok) assert.fail(opened.message);
  return opened.store;
}

/**
 * @template T
 * @param {import('../src/collaboration/storage/types').StorageResult<T>} result
 */
function assertResult(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/**
 * @param {Omit<import('../src/collaboration/storage/store').PublishRevisionInput, 'requestId'>} payload
 * @returns {import('../src/collaboration/storage/store').PublishRevisionInput}
 */
function publishCommand(payload) {
  return {
    requestId: `publish-${Math.random().toString(36).slice(2)}`,
    ...payload
  };
}

/**
 * @template {Record<string, unknown>} T
 * @param {string} operation
 * @param {T} payload
 * @returns {T & {requestId: string}}
 */
function command(operation, payload) {
  return {
    requestId: `${operation}-${Math.random().toString(36).slice(2)}`,
    ...payload
  };
}

/**
 * @param {CollaborationStore} store
 */
function seedGroupAndMember(store) {
  assertResult(store.createGroup({
    requestId: 'create-group-main',
    id: 'group-main',
    name: 'Main'
  }));
  assertResult(store.createSession({
    requestId: 'create-session-a',
    id: 'session-a',
    agent: 'codex',
    name: 'Author',
    role: 'Engineering',
    mode: 'auto'
  }));
  assertResult(store.joinGroup({
    requestId: 'join-session-a',
    groupId: 'group-main',
    sessionId: 'session-a',
    membershipId: 'member-a',
    topics: ['api'],
    joinedAtMs: 1
  }));
}
