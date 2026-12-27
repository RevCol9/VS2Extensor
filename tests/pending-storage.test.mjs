import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { projectId, samples, seed, traceStatements } from './fixtures/collaboration-scale.mjs';

const query = { groupId: 'main', expectedStateRevision: 0 };
const empty = { approval: 0, verify: 0, blocked: 0 };

/** @param {import('node:test').TestContext} t */
function setup(t, members = 1, revisions = 1, active = revisions) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  seed(db, { name: 'pending', members, revisions, active });
  return { db, store: new CollaborationStore(db, projectId, ':memory:') };
}

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function success(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

test('M08-04 isolates current groups, subscriptions, authors and membership identities', t => {
  const { db, store } = setup(t, 5, 7);
  db.exec(`
    UPDATE sessions SET mode = 'confirm' WHERE id IN ('s0','s3');
    UPDATE sessions SET mode = 'paused' WHERE id = 's2';
    UPDATE memberships SET left_ms = 2 WHERE id = 'm3';
    DELETE FROM subscriptions WHERE member_id = 'm4';
    UPDATE revisions SET author_member = 'm0' WHERE seq = 1;
    UPDATE revisions SET topic = 'model' WHERE seq = 3;
    UPDATE revisions SET status = 'withdrawn' WHERE seq = 4;
    UPDATE revisions SET status = 'replaced' WHERE seq = 5;
    UPDATE revisions SET status = 'review' WHERE seq = 6;
    INSERT INTO memberships VALUES ('other','m0','s3',3,NULL);
    INSERT INTO subscriptions VALUES ('other','m0','api');
    INSERT INTO revisions(group_id,seq,subject,topic,title,body,critical,status,published_ms)
      SELECT 'other',seq,subject,topic,'Foreign',body,critical,status,1 FROM revisions WHERE seq IN (2,7);
    INSERT INTO receipts VALUES ('other','m0',7,1,'agent');
    INSERT INTO context_claims VALUES ('other','m0',2,'binding','plan','owner',hex(zeroblob(32)),NULL,'failed');
  `);
  const main = success(store.getPendingPage(query)).data;
  assert.deepEqual(main.counts, { ...empty, approval: 4 });
  assert.deepEqual(main.items.map(i => [i.seq, i.membershipId]), [[7,'m0'], [7,'m1'], [2,'m0'], [1,'m1']]);
  assert.deepEqual(main.items[0], { seq: 7, title: 'Revision 7', membershipId: 'm0', sessionId: 's0',
    name: 'Session 0', agent: 'codex', kind: 'approval' });
  const other = success(store.getPendingPage({ ...query, groupId: 'other' })).data;
  assert.deepEqual(other.items, [{ seq: 2, title: 'Foreign', membershipId: 'm0', sessionId: 's3',
    name: 'Session 3', agent: 'codex', kind: 'verify', reason: 'failed' }]);
  for (const membershipId of ['m0', 'm1', 'm2', 'm4']) {
    const member = success(store.getPendingPage({ ...query, membershipId })).data;
    assert.deepEqual(member.items, main.items.filter(i => i.membershipId === membershipId));
    assert.deepEqual(member.counts, { ...empty, approval: member.items.length });
    assert.deepEqual(success(store.getSessionPage('s' + membershipId.slice(1))).data.inbox?.pendingCounts, member.counts);
  }
  for (const scope of [{ groupId: 'missing' }, { membershipId: 'm3' }, { groupId: 'other', membershipId: 'm1' }]) {
    const result = store.getPendingPage({ ...query, ...scope });
    assert.ok(!result.ok && result.code === 'NOT_FOUND');
  }

  const target = { groupId: 'main', membershipId: 'm0' };
  success(store.confirmReceipts({ ...target, requestId: 'ack', seqs: [7], receivedAtMs: 10 }));
  success(store.leaveGroup({ ...target, requestId: 'leave', leftAtMs: 11 }));
  assert.equal(success(store.getSessionPage('s0')).data.inbox, undefined);
  const version = success(store.joinGroup({ groupId: 'main', requestId: 'return', membershipId: 'back',
    sessionId: 's0', topics: ['api'], joinedAtMs: 12 })).stateRevision;
  const stale = store.getPendingPage({ ...query, after: { seq: 7, membershipId: 'm0' } });
  assert.ok(!stale.ok && stale.code === 'CONFLICT');
  const back = success(store.getPendingPage({ ...query, expectedStateRevision: version, membershipId: 'back' }));
  assert.equal(back.stateRevision, version);
  assert.deepEqual(back.data.items.map(i => i.seq), [7, 2, 1]);
});

test('M08-04 separates grants, leases and send outcomes, rechecking expiry without a revision change', t => {
  const { db, store } = setup(t, 1, 12);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  db.exec(`
    INSERT INTO bindings VALUES ('s0','binding','env','adapter','install','native','agent','owner');
    INSERT INTO approvals
      SELECT 'main','m0',seq,'binding',hex(zeroblob(32)),CASE WHEN seq IN (3,12) THEN 1000 ELSE 1001 END
      FROM revisions WHERE seq IN (3,4,5,10,11,12);
    INSERT INTO context_claims
      SELECT 'main','m0',seq,'binding','private-plan','owner',hex(zeroblob(32)),
        CASE WHEN seq IN (1,2,4) THEN 2000 END,
        CASE seq WHEN 5 THEN 'failed' WHEN 6 THEN 'handedOff' WHEN 8 THEN 'unknown' WHEN 9 THEN 'failed' END
      FROM revisions WHERE seq IN (1,2,4,5,6,7,8,9);
    INSERT INTO receipts VALUES ('main','m0',9,0,'agent'), ('main','m0',10,1,'manual');
  `);
  const all = success(store.getPendingPage(query)).data;
  assert.deepEqual(all.counts, { approval: 2, verify: 6, blocked: 0 });
  assert.deepEqual(all.items.map(i => [i.seq, i.kind, i.reason]), [
    [11,'verify','authorized'], [8,'verify','unknown'], [7,'verify','unknown'], [6,'verify','handedOff'],
    [5,'verify','failed'], [4,'verify','authorized'], [3,'approval',undefined], [1,'approval',undefined]
  ]);
  assert.ok(all.items.every(i => !('received' in i)));
  const { calls } = traceStatements(db);
  const inbox = success(store.getSessionPage('s0', 5, 1)).data.inbox;
  assert.deepEqual(inbox?.counts, { total: 12, received: 2, approval: 5, ready: 5, paused: 0 });
  assert.deepEqual(inbox?.pendingCounts, all.counts);
  assert.equal(calls.filter(sql => /FROM meta/.test(sql)).length, 1);
  const reads = calls.length;
  calls.length = 0;
  const sync = success(store.getSessionPage('s0', 5, 1, true)).data.inbox;
  assert.equal(sync?.pendingCounts, undefined);
  assert.deepEqual(sync?.counts, inbox?.counts);
  assert.equal(calls.length, reads - 1);

  const first = success(store.getPendingPage({ ...query, kind: 'verify', limit: 2 })).data;
  assert.deepEqual(first.counts, all.counts);
  assert.deepEqual(first.nextCursor, { seq: 8, membershipId: 'm0' });
  now++;
  db.exec("UPDATE context_claims SET outcome = 'handedOff' WHERE seq = 7");
  const next = success(store.getPendingPage({ ...query, kind: 'verify', after: first.nextCursor })).data;
  assert.deepEqual(next.counts, { approval: 3, verify: 4, blocked: 0 });
  assert.deepEqual(next.items.map(i => [i.seq, i.reason]), [[7,'handedOff'], [6,'handedOff'], [5,'failed']]);
  assert.equal(next.nextCursor, undefined);
  assert.deepEqual(success(store.getSessionPage('s0')).data.inbox?.pendingCounts, next.counts);
});

for (const change of ['withdraw', 'erase', 'replace']) {
  test(`an invalid prerequisite cannot be claimed in any projection after ${change}`, t => {
    const { db, store } = setup(t, 1, 2);
    db.exec(`
      UPDATE revisions SET critical = 0;
      INSERT INTO revision_dependencies VALUES ('main',2,1);
      INSERT INTO revisions(group_id,seq,subject,topic,title,body,critical,status,published_ms)
        VALUES ('other',1,'item.1','api','Other','Other',0,'active',1);
    `);
    const target = { groupId: 'main', membershipId: 'm0' };
    const base = { requestId: change, groupId: 'main', seq: 1 };
    const initial = { total: 2, received: 0, approval: 0, ready: 2, paused: 0 };
    assert.deepEqual(success(store.projectInbox('main', 'm0')).data.counts, initial);
    success(store.getDeliverableRevisions('main', 'm0', [1, 2]));
    const { stateRevision } = success(change === 'withdraw' ? store.withdrawRevision(base)
      : change === 'erase' ? store.deleteRevisionContent(base)
        : store.publishRevision({ groupId: 'main', requestId: change, subject: 'item.1', baseSeq: 1,
          title: 'Replacement', topic: 'api', body: 'Replacement', risk: 'normal', status: 'active', publishedAtMs: 3 }));
    const ready = change === 'replace' ? 1 : 0;
    const counts = { ...initial, total: ready + 1, ready, blocked: 1 };
    const overview = success(store.getOverviewPage({ groupId: 'main' }, stateRevision));
    const inbox = success(store.projectInbox('main', 'm0', 3, 1));
    const session = success(store.getSessionPage('s0', 3, 1));
    const pending = success(store.getPendingPage({ ...target, expectedStateRevision: stateRevision }));
    const detail = success(store.getRevision('main', 2));
    for (const page of [overview, inbox, session, pending, detail]) assert.equal(page.stateRevision, stateRevision);
    assert.deepEqual(overview.data.activeGroup?.counts, counts);
    assert.deepEqual(overview.data.activeGroup?.members[0].counts, counts);
    assert.deepEqual(inbox.data.counts, counts);
    assert.deepEqual(inbox.data.items.map(i => [i.seq, i.state, i.prerequisiteCheck]), [[2, 'blocked', 'unavailable']]);
    assert.deepEqual(pending.data.counts, { ...empty, blocked: 1 });
    assert.deepEqual(session.data.inbox, { ...inbox.data, pendingCounts: pending.data.counts });
    assert.deepEqual(detail.data.deliveryCounts, { total: 1, received: 0, blocked: 1 });
    assert.equal(detail.data.deliveries?.[0].state, 'blocked');
    for (const selection of [[2], [1, 2]]) {
      const denied = store.getDeliverableRevisions('main', 'm0', selection);
      assert.ok(!denied.ok && denied.code === 'NOT_AUTHORIZED');
    }
  });
}

test('blocked counts are per subscriber and preserve paused, received and self-authored prerequisites', t => {
  const { db, store } = setup(t, 4, 2);
  db.exec(`
    UPDATE revisions SET topic = 'model', author_member = 'm0' WHERE seq = 1;
    INSERT INTO revision_dependencies VALUES ('main',2,1);
    INSERT INTO subscriptions VALUES ('main','m0','model');
    UPDATE sessions SET mode = 'confirm' WHERE id = 's1';
    UPDATE sessions SET mode = 'paused' WHERE id = 's2';
    INSERT INTO receipts VALUES ('main','m3',2,0,'agent');
  `);
  const target = { groupId: 'main', membershipId: 'm0' };
  const normal = { total: 1, received: 0, approval: 0, ready: 0, paused: 0 };
  const blocked = { ...normal, blocked: 1 };
  const counts = { total: 4, received: 1, approval: 0, ready: 0, paused: 1, blocked: 2 };
  assert.deepEqual(success(store.getDeliverableRevisions('main', 'm0', [2])).data.knownPrerequisiteSeqs, [1]);
  const version = success(store.setSubscriptions({ ...target, requestId: 'hide', topics: ['api'] })).stateRevision;
  const overview = success(store.projectGroupOverview('main')).data;
  assert.deepEqual(overview.counts, counts);
  assert.deepEqual(overview.members.map(m => m.counts),
    [blocked, blocked, { ...normal, paused: 1 }, { ...normal, received: 1 }]);
  const pending = success(store.getPendingPage({ ...query, expectedStateRevision: version })).data;
  assert.deepEqual(pending.counts, { ...empty, blocked: 3 });
  assert.deepEqual(pending.items.map(i => [i.membershipId, i.received]), [['m0', undefined], ['m1', undefined], ['m3', true]]);
  const first = success(store.getRevision('main', 2, undefined, 1)).data;
  const rest = success(store.getRevision('main', 2, first.nextDeliveryCursor)).data;
  assert.deepEqual(first.deliveryCounts, { total: 4, received: 1, blocked: 2 });
  assert.deepEqual(rest.deliveryCounts, first.deliveryCounts);
  assert.ok(first.deliveries && rest.deliveries);
  const deliveries = [...first.deliveries, ...rest.deliveries];
  assert.deepEqual(deliveries.map(d => d.state), ['blocked', 'blocked', 'paused', 'received']);
  assert.equal(deliveries[3].receivedAtMs, 0);
  for (const [i, member] of overview.members.entries()) {
    const inbox = success(store.getSessionPage(member.sessionId)).data.inbox;
    assert.deepEqual(inbox?.counts, member.counts);
    assert.equal(inbox?.items[0].state, deliveries[i].state);
    assert.equal(inbox?.items[0].prerequisiteCheck, 'unavailable');
  }
  success(store.setSubscriptions({ ...target, requestId: 'restore', topics: ['api', 'model'] }));
  const fresh = success(store.projectGroupOverview('main', undefined, 1)).data;
  assert.deepEqual(fresh.counts, { ...counts, blocked: 1, ready: 1 });
  assert.deepEqual(fresh.members[0].counts, { ...normal, ready: 1 });
  assert.equal(success(store.getRevision('main', 2)).data.deliveries?.[0].state, 'ready');
  const sync = success(store.getSessionPage('s0', undefined, 1, true)).data.inbox;
  assert.deepEqual(sync?.counts, fresh.members[0].counts);
  assert.equal(sync?.items[0].state, 'ready');
  assert.deepEqual(sync?.items[0].prerequisiteCheck, { knownSeqs: [1], selectSeqs: [] });
  success(store.getDeliverableRevisions('main', 'm0', [2]));
  success(store.saveProfile({ id: 's2', requestId: 'resume', mode: 'auto' }));
  const resumed = success(store.getSessionPage('s2')).data.inbox;
  assert.deepEqual(resumed?.counts, blocked);
  assert.equal(resumed?.items[0].state, 'blocked');
  assert.deepEqual(resumed?.pendingCounts, { ...empty, blocked: 1 });
});

test('M08-04 checks the whole chain, keeps receipts and hides unavailable prerequisites and replacements', t => {
  const { db, store } = setup(t, 1, 8);
  db.exec(`
    INSERT INTO subscriptions VALUES ('main','m0','model');
    UPDATE revisions SET author_member = 'm0', title = 'Private' WHERE seq IN (1,2);
    UPDATE revisions SET topic = 'model' WHERE seq = 1;
    INSERT INTO revision_dependencies VALUES ('main',2,1), ('main',3,2), ('main',4,3), ('main',6,5), ('main',8,7);
    INSERT INTO receipts VALUES ('main','m0',3,0,'manual');
    INSERT INTO context_claims VALUES ('main','m0',4,'binding','plan','owner',hex(zeroblob(32)),NULL,'handedOff');
  `);
  success(store.withdrawRevision({ requestId: 'withdraw', groupId: 'main', seq: 5 }));
  const before = success(store.deleteRevisionContent({ requestId: 'erase', groupId: 'main', seq: 7 })).stateRevision;
  const initial = success(store.getPendingPage({ ...query, expectedStateRevision: before })).data;
  assert.deepEqual(initial.counts, { approval: 0, verify: 1, blocked: 2 });
  assert.deepEqual(initial.items.map(i => [i.seq, i.reason]), [[8,'unavailable'], [6,'unavailable'], [4,'handedOff']]);
  const target = { groupId: 'main', membershipId: 'm0' };
  const hidden = success(store.setSubscriptions({ ...target, requestId: 'hide', topics: ['api'] })).stateRevision;
  const blocked = success(store.getPendingPage({ ...query, expectedStateRevision: hidden, kind: 'blocked' })).data;
  assert.deepEqual(blocked.counts, { ...empty, blocked: 4 });
  assert.deepEqual(blocked.items, [8,6,4,3].map(seq => ({
    seq, title: 'Revision ' + seq, membershipId: 'm0', sessionId: 's0', name: 'Session 0', agent: 'codex',
    kind: 'blocked', reason: 'unavailable', ...(seq === 3 && { received: true })
  })));
  const inbox = success(store.getSessionPage('s0')).data.inbox;
  assert.deepEqual(inbox?.pendingCounts, blocked.counts);
  assert.deepEqual(inbox?.counts, { total: 4, received: 1, paused: 0, ready: 0, approval: 0, blocked: 3 });
  assert.deepEqual(inbox?.items.map(i => i.state), ['blocked', 'blocked', 'blocked', 'received']);
  assert.equal(inbox?.items[2].evidence, 'handedOff');
  assert.ok(inbox?.items.every(i => i.prerequisiteCheck === 'unavailable'));
  const restored = success(store.setSubscriptions({ ...target, requestId: 'show', topics: ['api','model'] }));
  assert.deepEqual(success(store.getPendingPage({ ...query, expectedStateRevision: restored.stateRevision })).data, initial);
  const replaced = success(store.publishRevision({ groupId: 'main', requestId: 'replace', sourceMemberId: 'm0',
    subject: 'item.1', topic: 'model', baseSeq: 1, title: 'New private value', body: 'Private body',
    risk: 'normal', status: 'active', publishedAtMs: 20 }));
  assert.deepEqual(success(store.getPendingPage({ ...query, expectedStateRevision: replaced.stateRevision })).data, blocked);
});

test('M08-04 a shared dependency graph still checks every recipient against the inbox', t => {
  const { db, store } = setup(t, 4, 7);
  db.exec(`
    UPDATE sessions SET mode = 'confirm';
    UPDATE revisions SET topic = 'model', author_member = 'm0' WHERE seq = 1;
    UPDATE revisions SET topic = 'data' WHERE seq = 2;
    INSERT INTO subscriptions VALUES ('main','m0','model'), ('main','m0','data'),
      ('main','m1','model'), ('main','m2','data');
    INSERT INTO revision_dependencies VALUES ('main',3,1), ('main',4,2), ('main',5,3),
      ('main',5,4), ('main',6,5), ('main',7,6), ('main',7,3);
    INSERT INTO receipts VALUES ('main','m1',7,1,'manual');
  `);
  const group = success(store.getPendingPage({ ...query, kind: 'blocked', limit: 100 })).data;
  assert.deepEqual(group.items.filter(i => i.seq === 7).map(i => [i.membershipId, !!i.received]),
    [['m1', true], ['m2', false], ['m3', false]]);
  const overview = success(store.projectGroupOverview('main')).data;
  assert.equal(overview.counts.blocked, group.items.filter(i => !i.received).length);
  assert.deepEqual(success(store.getRevision('main', 7)).data.deliveries?.map(d => d.state),
    ['approval', 'received', 'blocked', 'blocked']);
  for (const membershipId of ['m0', 'm1', 'm2', 'm3']) {
    const inbox = success(store.projectInbox(query.groupId, membershipId)).data;
    assert.deepEqual(inbox.counts, overview.members.find(m => m.membershipId === membershipId)?.counts);
    assert.deepEqual(inbox.items.map(i => i.state), inbox.items.map(i =>
      i.evidence === 'manual' ? 'received' : i.prerequisiteCheck === 'unavailable' ? 'blocked' : 'approval'));
    assert.deepEqual(group.items.filter(i => i.membershipId === membershipId).map(i => i.seq),
      inbox.items.filter(i => i.prerequisiteCheck === 'unavailable').map(i => i.seq));
  }
});

test('M08-04 counts shared ancestors once and bounds a legacy chain at the inbox limit', t => {
  const { db, store } = setup(t, 1, 101);
  db.exec(`
    UPDATE revisions SET critical = 0;
    INSERT INTO revision_dependencies SELECT group_id,seq,seq-1 FROM revisions WHERE seq > 1;
    INSERT INTO revision_dependencies VALUES ('main',100,1);
    INSERT INTO receipts VALUES ('main','m0',101,1,'agent');
  `);
  const page = success(store.getPendingPage(query)).data;
  assert.deepEqual(page.counts, { ...empty, blocked: 1 });
  assert.deepEqual(page.items.map(i => [i.seq, i.reason, i.received]), [[101, 'overflow', true]]);
  const inbox = success(store.getSessionPage('s0', undefined, 2)).data.inbox;
  assert.deepEqual(inbox?.pendingCounts, page.counts);
  assert.deepEqual(inbox?.items.map(i => i.prerequisiteCheck), ['overflow', undefined]);
  assert.deepEqual(inbox?.counts, { total: 101, received: 1, approval: 0, ready: 100, paused: 0 });
  db.exec("DELETE FROM receipts WHERE member_id = 'm0'");
  const pending = success(store.getSessionPage('s0', undefined, 2, true)).data.inbox;
  assert.deepEqual(pending?.items.map(i => i.state), ['blocked', 'ready']);
  assert.deepEqual(pending?.counts, { total: 101, received: 0, approval: 0, ready: 100, paused: 0, blocked: 1 });
  assert.deepEqual(success(store.projectGroupOverview('main')).data.counts, pending?.counts);
  const detail = success(store.getRevision('main', 101)).data;
  assert.equal(detail.handoffOverflow, true);
  assert.equal(detail.deliveries?.[0].state, 'blocked');
  assert.deepEqual(detail.deliveryCounts, { total: 1, received: 0, blocked: 1 });
});

test('M08-04 rejects malformed queries before starting a read', t => {
  const { db, store } = setup(t);
  const { calls } = traceStatements(db);
  for (const input of [null, { groupId: 'main' }, { ...query, expectedStateRevision: -1 },
    { ...query, groupId: '' }, { ...query, kind: 'other' }, { ...query, limit: 101 }, { ...query, limit: 0 },
    { ...query, extra: true }, { ...query, after: { seq: 1 } },
    { ...query, membershipId: 'm0', after: { seq: 1, membershipId: 'm1' } }]) {
    const result = store.getPendingPage(/** @type {import('../src/collaboration/storage/validation').PendingQuery} */ (input));
    assert.ok(!result.ok && result.code === 'INVALID_INPUT');
  }
  assert.equal(calls.length, 0);
});

test('M08-04 bounds reads and pages across 50k pairs, skipping empty categories and scopes', t => {
  const { members, revisions, active } = samples[1];
  const { db, store } = setup(t, members, revisions, active);
  db.exec('PRAGMA query_only = ON');
  const { calls, plans } = traceStatements(db);
  const first = success(store.getPendingPage(query)).data;
  const ids = Array.from({ length: members }, (_, i) => 'm' + i).sort();
  assert.deepEqual(first.counts, { ...empty, approval: 25_000 });
  assert.deepEqual(first.items.map(i => i.membershipId), ids.slice(0, 20));
  assert.deepEqual(first.nextCursor, { seq: 9999, membershipId: ids[19] });
  const next = success(store.getPendingPage({ ...query, kind: 'approval', after: first.nextCursor, limit: 100 })).data;
  assert.deepEqual(next.counts, first.counts);
  assert.deepEqual(next.items.map(i => [i.seq, i.membershipId]), [
    ...ids.slice(20).map(id => [9999, id]), ...ids.slice(0, 20).map(id => [9997, id])
  ]);
  assert.equal(calls.length, 6); // One metadata read, one aggregate and one limited page per request.
  assert.match(plans().flat().join('\n'), /revisions_summary/);
  assert.doesNotMatch(calls.join(' '), /\b(body|rules|work_note|digest|owner|offset)\b|SELECT\s+\*/i);
  assert.ok(Buffer.byteLength(JSON.stringify(next)) < 64 * 1024);
  calls.length = 0;
  assert.deepEqual(success(store.getPendingPage({ ...query, kind: 'verify' })).data, { counts: first.counts, items: [] });
  assert.deepEqual(success(store.getPendingPage({ ...query, groupId: 'other' })).data, { counts: empty, items: [] });
  assert.equal(calls.length, 4);
  db.exec(`
    PRAGMA query_only = OFF;
    INSERT INTO revision_dependencies VALUES ('main',10000,9500), ('main',9998,9501);
    PRAGMA query_only = ON;
  `);
  const sparse = success(store.getPendingPage({ ...query, kind: 'blocked', limit: 100 })).data;
  assert.deepEqual(sparse.counts, { ...first.counts, blocked: 100 });
  assert.deepEqual(sparse.items.map(i => [i.seq, i.membershipId]), ids.map(id => [10000, id]));
  assert.equal(sparse.nextCursor, undefined);
  assert.equal(calls.length, 7);

  calls.length = 0;
  const overview = success(store.projectGroupOverview('main')).data;
  assert.deepEqual(overview.counts, { total: 50_000, received: 0, paused: 0, approval: 25_000, ready: 24_900, blocked: 100 });
  assert.equal(overview.members.length, 30);
  assert.ok(overview.members.every(m => m.counts.blocked === 1 && m.counts.ready === 249));
  assert.ok(calls.length <= 8);
  assert.doesNotMatch(calls.join(' '), /\b(body|rules|work_note)\b|SELECT\s+\*/i);
  assert.match(plans().flat().join('\n'), /MATERIALIZE requirements/);
});
