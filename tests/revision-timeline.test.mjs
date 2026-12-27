import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { formatHandoffPayload } from '../src/collaboration/host/sanitize';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { projectId, seed, traceStatements } from './fixtures/collaboration-scale.mjs';

const revision = /** @type {const} */ ({
  groupId: 'main', requestId: 'publish', subject: 'item.1', topic: 'api', title: 'Boxes',
  body: 'Private payload', risk: 'normal', status: 'active', publishedAtMs: 20
});

/** @param {import('node:test').TestContext} t */
function setup(t, members = 3, revisions = 0) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  seed(db, { name: 'timeline', members, revisions, active: 0 });
  return { db, store: new CollaborationStore(db, projectId, ':memory:') };
}

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function success(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

test('M08-03 tracks one group and subject, with explicit replacements and unknown legacy withdrawal times', t => {
  const { store } = setup(t, 3, 1);
  success(store.publishRevision({ ...revision, groupId: 'other', requestId: 'other', title: 'Foreign' }));
  success(store.switchGroup({ requestId: 'switch', groupId: 'main', membershipId: 'm2',
    targetGroupId: 'other', newMembershipId: 'foreign', topics: ['api'], leftAtMs: 2, joinedAtMs: 2 }));
  success(store.confirmReceipts({ requestId: 'foreign-ack', groupId: 'other', membershipId: 'foreign',
    seqs: [1], receivedAtMs: 30 }));
  success(store.publishRevision({ ...revision, subject: 'unrelated', requestId: 'same-title' }));
  success(store.publishRevision({ ...revision, sourceMemberId: 'm0' }));
  success(store.publishRevision({ ...revision, requestId: 'replace', baseSeq: 3, title: 'Format' }));
  success(store.confirmReceipts({ groupId: 'main', requestId: 'ack', membershipId: 'm1',
    seqs: [4], receivedAtMs: 30 }));
  t.mock.method(Date, 'now', () => 40);
  success(store.withdrawRevision({ groupId: 'main', requestId: 'withdraw', seq: 4 }));
  success(store.publishRevision({ ...revision, requestId: 'restart', status: 'review', publishedAtMs: 10 }));
  const version = success(store.saveProfile({ requestId: 'rename', id: 's0', name: 'Updated',
    rules: 'Private rules', workNote: 'Private note' })).stateRevision;

  const first = success(store.getRevisionTimeline('main', 1, version, undefined, 2));
  assert.equal(first.stateRevision, version);
  assert.deepEqual(first.data, { items: [
    { seq: 5, title: 'Boxes', status: 'review', publishedAtMs: 10, receiptCount: 0 },
    { seq: 4, title: 'Format', status: 'withdrawn', publishedAtMs: 20, baseSeq: 3,
      withdrawnAtMs: 40, receiptCount: 1 }
  ], nextBeforeSeq: 4 });
  assert.deepEqual(success(store.getRevisionTimeline('main', 1, version, first.data.nextBeforeSeq, 2)).data, {
    items: [
      { seq: 3, title: 'Boxes', status: 'replaced', publishedAtMs: 20, receiptCount: 0,
        source: { sessionId: 's0', name: 'Updated', agent: 'codex' } },
      { seq: 1, title: 'Revision 1', status: 'withdrawn', publishedAtMs: 1, receiptCount: 0 }
    ]
  });
  assert.deepEqual(success(store.getRevisionReceipts('main', 1, version)).data, { items: [] });
  assert.equal(success(store.getRevisionReceipts('main', 4, version)).data.items[0].membershipId, 'm1');
  assert.equal(success(store.getRevisionReceipts('other', 1, version)).data.items[0].membershipId, 'foreign');
});

test('M08-03 counts only exact receipts and pages ties by descending membership ID', t => {
  const { db, store } = setup(t, 6);
  success(store.publishRevision({ ...revision, sourceMemberId: 'm0' }));
  const ack = { groupId: 'main', requestId: 'ack', membershipId: 'm1', seqs: [1], receivedAtMs: 20 };
  const firstAck = success(store.confirmReceipts(ack));
  assert.equal(success(store.confirmReceipts({ ...ack, requestId: 'again', receivedAtMs: 50 })).stateRevision,
    firstAck.stateRevision);
  db.exec(`
    UPDATE memberships SET left_ms = 40 WHERE id = 'm5';
    INSERT INTO receipts(group_id, member_id, seq, received_ms, source) VALUES
      ('main','m0',1,30,'manual'), ('main','m5',1,30,'manual'),
      ('main','m2',1,10,'agent'), ('main','m3',1,10,'manual');
    INSERT INTO context_claims(group_id, member_id, seq, binding_id, plan_id, owner, digest, outcome)
      VALUES ('main','m4',1,'private-binding','private-plan','private-token',hex(zeroblob(32)),'handedOff');
  `);
  const version = success(store.publishRevision({ ...revision, requestId: 'replace', baseSeq: 1 })).stateRevision;
  assert.deepEqual(success(store.getRevisionTimeline('main', 2, version)).data.items.map(r => r.receiptCount), [0, 3]);
  assert.deepEqual(success(store.getRevisionReceipts('main', 2, version)).data, { items: [] });
  const page = success(store.getRevisionReceipts('main', 1, version, undefined, 2));
  assert.equal(page.stateRevision, version);
  assert.deepEqual(page.data, { items: [
    { membershipId: 'm1', sessionId: 's1', name: 'Session 1', agent: 'codex', source: 'manual', receivedAtMs: 20 },
    { membershipId: 'm3', sessionId: 's3', name: 'Session 3', agent: 'codex', source: 'manual', receivedAtMs: 10 }
  ], nextCursor: { receivedAtMs: 10, membershipId: 'm3' } });
  assert.deepEqual(success(store.getRevisionReceipts('main', 1, version, page.data.nextCursor, 2)).data, {
    items: [{ membershipId: 'm2', sessionId: 's2', name: 'Session 2', agent: 'codex', source: 'agent', receivedAtMs: 10 }]
  });
});

test('M08-03 applies current topic and membership to both source and receipts, rejecting stale pages', t => {
  const { store } = setup(t);
  success(store.publishRevision({ ...revision, sourceMemberId: 'm0' }));
  const target = { groupId: 'main', membershipId: 'm1' };
  success(store.confirmReceipts({ ...target, requestId: 'ack', seqs: [1], receivedAtMs: 30 }));
  const old = success(store.publishRevision({ ...revision, requestId: 'model', sourceMemberId: 'm0',
    baseSeq: 1, topic: 'model' })).stateRevision;
  const first = success(store.getRevisionTimeline('main', 2, old, undefined, 1)).data;
  assert.equal(first.items[0].source, undefined);
  success(store.setSubscriptions({ ...target, requestId: 'unsubscribe', topics: ['model'] }));
  const version = success(store.setSubscriptions({ groupId: 'main', membershipId: 'm0',
    requestId: 'change-source', topics: ['model'] })).stateRevision;
  for (const stale of [store.getRevisionTimeline('main', 2, old, first.nextBeforeSeq),
    store.getRevisionReceipts('main', 1, old, { receivedAtMs: 31, membershipId: 'm1' })]) {
    assert.ok(!stale.ok && stale.code === 'CONFLICT');
  }
  const filtered = success(store.getRevisionTimeline('main', 2, version)).data.items;
  assert.deepEqual(filtered.map(r => [r.source?.sessionId, r.receiptCount]), [['s0', 0], [undefined, 0]]);
  assert.deepEqual(success(store.getRevisionReceipts('main', 1, version)).data, { items: [] });

  const restored = success(store.setSubscriptions({ ...target, requestId: 'restore', topics: ['api'] }));
  assert.equal(success(store.getRevisionReceipts('main', 1, restored.stateRevision)).data.items.length, 1);
  success(store.switchGroup({ ...target, requestId: 'switch', targetGroupId: 'other',
    newMembershipId: 'away', topics: ['api'], leftAtMs: 40, joinedAtMs: 40 }));
  success(store.switchGroup({ groupId: 'other', membershipId: 'away', requestId: 'back', targetGroupId: 'main',
    newMembershipId: 'back', topics: ['api'], leftAtMs: 50, joinedAtMs: 50 }));
  success(store.leaveGroup({ groupId: 'main', membershipId: 'm0', requestId: 'leave', leftAtMs: 60 }));
  const current = success(store.joinGroup({ groupId: 'main', membershipId: 'new', sessionId: 's0',
    requestId: 'rejoin', topics: ['api', 'model'], joinedAtMs: 70 })).stateRevision;
  const history = success(store.getRevisionTimeline('main', 1, current)).data.items;
  assert.ok(history.every(r => !r.source && r.receiptCount === 0));
  assert.deepEqual(success(store.getRevisionReceipts('main', 1, current)).data, { items: [] });
});

test('handoff text follows timeline source visibility through topic, group and profile changes', t => {
  const { db, store } = setup(t);
  const author = { groupId: 'main', membershipId: 'm0' };
  success(store.publishRevision({ ...revision, sourceMemberId: 'm0' }));
  success(store.publishRevision({ ...revision, subject: 'item.2', requestId: 'second', sourceMemberId: 'm2' }));
  success(store.confirmReceipts({ groupId: 'main', membershipId: 'm1', requestId: 'ack', seqs: [1, 2], receivedAtMs: 30 }));

  /** @param {string} [name] */
  function checkSource(name) {
    const batch = success(store.getDeliverableRevisions('main', 'm1', [1, 2]));
    const timeline = success(store.getRevisionTimeline('main', 1, batch.stateRevision));
    assert.equal(timeline.data.items[0].source?.name, name);
    assert.equal('authorName' in batch.data.revisions[0], name !== undefined);
    assert.deepEqual(batch.data.revisions.map(r => r.authorName), [name, 'Session 2']);
    const restore = success(store.getRestoreBundle('s1'));
    assert.deepEqual(restore.data.revisions.map(r => r.authorName), [name, 'Session 2']);
    const { text } = formatHandoffPayload(batch.data, batch.stateRevision);
    assert.match(text, /来源: Session 2/);
    assert.ok(text.includes(revision.body));
    if (name) assert.ok(text.includes('来源: ' + name));
    else {
      assert.match(text, /来源未标注/);
      assert.doesNotMatch(text, /Session 0|TeamB-name|项目管理者/);
    }
  }

  checkSource('Session 0');
  success(store.setSubscriptions({ ...author, requestId: 'hide', topics: ['model'] }));
  checkSource();
  success(store.setSubscriptions({ ...author, requestId: 'restore', topics: ['api'] }));
  checkSource('Session 0');
  success(store.switchGroup({ ...author, requestId: 'switch', targetGroupId: 'other',
    newMembershipId: 'away', topics: ['api'], leftAtMs: 30, joinedAtMs: 30 }));
  success(store.saveProfile({ requestId: 'rename', id: 's0', name: 'TeamB-name' }));
  checkSource();
  // Even a stale subscription must not re-enable the old membership.
  db.exec("INSERT INTO subscriptions VALUES ('main','m0','api')");
  success(store.leaveGroup({ groupId: 'other', membershipId: 'away', requestId: 'leave', leftAtMs: 40 }));
  success(store.joinGroup({ groupId: 'main', membershipId: 'back', sessionId: 's0',
    requestId: 'rejoin', topics: ['api'], joinedAtMs: 50 }));
  checkSource();
  success(store.leaveGroup({ groupId: 'main', membershipId: 'back', requestId: 'exit', leftAtMs: 60 }));
  success(store.deleteSession({ requestId: 'delete', sessionId: 's0' }));
  checkSource();
});

test('M08-03 erased anchors, receipts and bases stay hidden even when a real subject matches the tombstone', t => {
  const { store } = setup(t);
  const same = { ...revision, subject: 'deleted:main:2', title: '[deleted]' };
  success(store.publishRevision(same));
  success(store.publishRevision({ ...same, requestId: 'second', baseSeq: 1, title: 'Private' }));
  success(store.confirmReceipts({ groupId: 'main', membershipId: 'm1', requestId: 'ack',
    seqs: [2], receivedAtMs: 30 }));
  success(store.publishRevision({ ...same, requestId: 'third', baseSeq: 2 }));
  const version = success(store.deleteRevisionContent({ groupId: 'main', seq: 2, requestId: 'erase' })).stateRevision;
  for (const seq of [2, 999]) {
    for (const page of [store.getRevisionTimeline('main', seq, version), store.getRevisionReceipts('main', seq, version)]) {
      assert.ok(!page.ok && page.code === 'NOT_FOUND');
    }
  }
  assert.deepEqual(success(store.getRevisionTimeline('main', 3, version, undefined, 2)).data, { items: [
    { seq: 3, title: '[deleted]', status: 'active', publishedAtMs: 20, receiptCount: 0 },
    { seq: 1, title: '[deleted]', status: 'replaced', publishedAtMs: 20, receiptCount: 0 }
  ] });
});

test('M08-03 rejects invalid identifiers, versions, cursors and limits before reading', t => {
  const { store, db } = setup(t);
  const { calls } = traceStatements(db);
  const extra = { receivedAtMs: 0, membershipId: 'm1', other: true };
  for (const result of [
    store.getRevisionTimeline('', 1, 0), store.getRevisionReceipts('other group', 1, 0),
    store.getRevisionTimeline('main', 0, 0), store.getRevisionReceipts('main', 1.5, 0),
    store.getRevisionTimeline('main', 1, -1), store.getRevisionReceipts('main', 1, Number.MAX_SAFE_INTEGER + 1),
    store.getRevisionTimeline('main', 1, 0, 0), store.getRevisionTimeline('main', 1, 0, undefined, 101),
    store.getRevisionReceipts('main', 1, 0, undefined, 0), store.getRevisionReceipts('main', 1, 0, extra),
    store.getRevisionReceipts('main', 1, 0, { receivedAtMs: NaN, membershipId: 'm1' }),
    store.getRevisionReceipts('main', 1, 0, { receivedAtMs: 0, membershipId: '' })
  ]) assert.ok(!result.ok && result.code === 'INVALID_INPUT');
  assert.equal(calls.length, 0);
});

test('M08-03 bounds read-only pages and statement counts across 10k revisions and 120 tied receipts', t => {
  const { store, db } = setup(t, 120, 10_000);
  db.exec(`
    UPDATE revisions SET subject = 'series' WHERE seq % 50 = 0;
    INSERT INTO receipts(group_id, member_id, seq, received_ms)
      SELECT group_id, id, 10000, 0 FROM memberships;
    PRAGMA query_only = ON;
  `);
  const { calls, plans } = traceStatements(db);
  const first = success(store.getRevisionTimeline('main', 50, 0)).data;
  assert.equal(first.items.length, 20);
  assert.equal(first.items[0].receiptCount, 120);
  assert.equal(first.nextBeforeSeq, 9050);
  const next = success(store.getRevisionTimeline('main', 50, 0, first.nextBeforeSeq, 100)).data;
  assert.equal(next.items.length, 100);
  assert.equal(next.items[0].seq, 9000);
  const receipts = success(store.getRevisionReceipts('main', 10_000, 0)).data;
  assert.equal(receipts.items.length, 20);
  const rest = success(store.getRevisionReceipts('main', 10_000, 0, receipts.nextCursor, 100)).data;
  assert.equal(rest.nextCursor, undefined);
  assert.equal(new Set([...receipts.items, ...rest.items].map(r => r.membershipId)).size, 120);
  assert.ok(calls.length <= 12);
  const plan = plans().flat().join('\n');
  assert.match(plan, /revisions_by_subject/);
  assert.match(plan, /receipts_by_revision/);
  assert.doesNotMatch(plan, /USE TEMP B-TREE/);
});
