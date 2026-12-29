import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { addSharedPrerequisite, projectId, recipient, receiptBatch, samples, seed, traceStatements }
  from './fixtures/collaboration-scale.mjs';

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function success(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/** @param {import('node:test').TestContext} t @param {typeof samples[number]} sample */
function setup(t, sample) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  seed(db, sample);
  return { db, store: new CollaborationStore(db, projectId, ':memory:') };
}

test('group overview resolves shared prerequisites before expanding 50k deliveries', t => {
  const sample = samples[1];
  const { db, store } = setup(t, sample);
  const first = addSharedPrerequisite(db, sample);
  const { calls, plans } = traceStatements(db);
  const overview = success(store.getOverviewPage({ groupId: 'main' })).data.activeGroup;
  assert.deepEqual(overview?.counts, { total: 50_000, received: 0, paused: 0, approval: 25_000, ready: 25_000 });
  assert.deepEqual(overview?.recentRevisions.map(r => r.requiresSeqs), Array(5).fill([first]));
  assert.ok(calls.length <= 10);
  assert.doesNotMatch(calls.join(' '), /\b(body|rules|work_note)\b|SELECT\s+\*/i);
  assert.doesNotMatch(plans().flat().join('\n'), /SCAN req LEFT-JOIN/);

  // One recipient can see the new prerequisite topic. Receipts and paused members
  // must still take precedence over a blocker for everyone else.
  db.prepare("UPDATE revisions SET topic = 'model' WHERE group_id = 'main' AND seq = ?").run(first);
  db.exec(`
    INSERT INTO subscriptions VALUES ('main','m0','model');
    UPDATE sessions SET mode = 'paused' WHERE id = 's1';
    INSERT INTO receipts VALUES ('main','m2',10000,1,'manual');
  `);
  const refreshed = success(store.projectGroupOverview('main', undefined, 100)).data;
  assert.deepEqual(refreshed.counts, {
    total: 49_901, received: 1, paused: 499, approval: 250, ready: 250, blocked: 48_901
  });
  for (const id of ['m0', 'm1', 'm2', 'm3']) {
    const member = refreshed.members.find(m => m.membershipId === id);
    assert.deepEqual(member?.counts, success(store.projectInbox('main', id)).data.counts);
  }
  success(store.getDeliverableRevisions('main', 'm0', [first, sample.revisions]));
  const denied = store.getDeliverableRevisions('main', 'm2', [sample.revisions]);
  assert.ok(!denied.ok && denied.code === 'NOT_AUTHORIZED');
});

test('R07 deleting 10k revisions and 50k claims uses both foreign key indexes and keeps sessions', t => {
  const { db, store } = setup(t, samples[1]);
  // Fail before running the large delete if either lookup regresses to a per-group scan.
  const plan = db.prepare('EXPLAIN QUERY PLAN DELETE FROM revisions WHERE group_id = ?')
    .all('main').map(row => row.detail).join('\n');
  assert.match(plan, /revisions_by_base \(group_id=\? AND base_seq=\?\)/);
  assert.match(plan, /claims_by_revision \(group_id=\? AND seq=\?\)/);
  db.exec(`
    UPDATE revisions SET status = 'replaced' WHERE seq = 1;
    UPDATE revisions SET subject = 'item.1', base_seq = 1 WHERE seq = 10000;
    INSERT INTO context_claims (group_id, member_id, seq, binding_id, plan_id, owner, digest, outcome)
    SELECT r.group_id, m.id, r.seq, 'b-' || m.id, 'p-' || m.id, 'owner', hex(zeroblob(32)), 'handedOff'
    FROM revisions r JOIN memberships m ON m.group_id = r.group_id WHERE r.status = 'active';
  `);
  assert.equal(db.prepare('SELECT count(*) AS n FROM context_claims').get()?.n, 50_000);
  assert.equal(db.prepare('SELECT count(*) AS n FROM revisions').get()?.n, 10_000);
  assert.deepEqual(success(store.listIndependentSessions()).data, []);
  const started = performance.now();
  const result = success(store.deleteGroup({ groupId: 'main', requestId: 'delete-large' }));
  const elapsed = performance.now() - started;
  t.diagnostic(`100 members, 10k revisions, 50k claims deleted in ${elapsed.toFixed(1)} ms`);
  assert.ok(elapsed < 5_000, `deleteGroup took ${elapsed} ms`);
  assert.equal(result.stateRevision, 1);
  assert.deepEqual(success(store.listGroups()).data, [{ id: 'other', name: 'Other' }]);
  for (const table of ['context_claims', 'revisions', 'memberships', 'subscriptions']) {
    assert.equal(db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get(), undefined, table);
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const sessions = success(store.listIndependentSessions(undefined, 100)).data;
  assert.deepEqual(sessions.map(row => row.id).sort(), Array.from({ length: 100 }, (_, i) => 's' + i).sort());
});

test('M04-R3 delivery pages keep global counts and disambiguate duplicate member names', t => {
  const { store, db } = setup(t, { name: 'deliveries', members: 105, revisions: 2, active: 2 });
  db.exec(`
    UPDATE revisions SET author_member = 'm1' WHERE seq = 2;
    UPDATE memberships SET left_ms = 5 WHERE id = 'm2';
    DELETE FROM subscriptions WHERE member_id = 'm3';
    UPDATE sessions SET mode = 'paused' WHERE id = 's4';
    INSERT INTO subscriptions VALUES ('main', 'm103', 'model');
  `);
  success(store.confirmReceipts({ ...recipient, requestId: 'one', receivedAtMs: 20, seqs: [2] }));
  const overview = success(store.projectGroupOverview('main')).data;
  assert.equal(overview.memberCount, 104);
  assert.equal(overview.members.length, 30);
  assert.deepEqual(overview.subscribersByTopic, { api: 103, model: 1 });
  assert.ok(overview.members.every(m => !m.topics.includes('model')));
  const ids = new Set();
  /** @type {import('../src/collaboration/storage/validation').NameCursor | undefined} */
  let cursor;
  do {
    const detail = success(store.getRevision('main', 2, cursor)).data;
    assert.deepEqual(detail.deliveryCounts, { total: 102, received: 1 });
    assert.ok(detail.deliveries && detail.deliveries.length > 0 && detail.deliveries.length <= 30);
    for (const delivery of detail.deliveries) {
      assert.equal(ids.has(delivery.membershipId), false);
      ids.add(delivery.membershipId);
      if (delivery.membershipId === 'm4') assert.equal(delivery.state, 'paused');
      if (delivery.membershipId === 'm0') assert.equal(delivery.state, 'received');
    }
    cursor = detail.nextDeliveryCursor;
  } while (cursor);
  assert.equal(ids.size, 102);
  assert.ok(['m1', 'm2', 'm3'].every(id => !ids.has(id)));
  const max = success(store.getRevision('main', 2, undefined, 100)).data;
  assert.equal(max.deliveries?.length, 100);
  assert.equal(success(store.getRevision('main', 2, max.nextDeliveryCursor, 100)).data.deliveries?.length, 2);
  assert.equal(store.getRevision('main', 2, undefined, 101).ok, false);
});

test('M04-R3 pending filtering precedes the limit even when the latest 30 are received', t => {
  const { store } = setup(t, { name: 'gap', members: 2, revisions: 31, active: 31 });
  success(store.confirmReceipts({ ...recipient, requestId: 'latest', receivedAtMs: 20,
    seqs: Array.from({ length: 30 }, (_, i) => i + 2) }));
  const history = success(store.getSessionPage('s0')).data.inbox;
  assert.equal(history?.nextCursor, 2);
  assert.ok(history?.items.every(item => item.state === 'received'));
  const gap = success(store.getSessionPage('s0', undefined, 30, true)).data.inbox;
  assert.deepEqual(gap?.counts, { total: 31, received: 30, approval: 1, ready: 0, paused: 0 });
  assert.deepEqual(gap?.items.map(item => item.seq), [1]);
  assert.equal(gap?.nextCursor, undefined);
  success(store.confirmReceipts({ ...recipient, requestId: 'gap', receivedAtMs: 21, seqs: [1] }));
  assert.deepEqual(success(store.getSessionPage('s0', undefined, 30, true)).data.inbox?.items, []);
  assert.equal(success(store.getSessionPage('s1', undefined, 30, true)).data.inbox?.counts.received, 0);
});

test('M04-R3 scans 10k history in bounded pending pages with sparse receipts and no gaps', t => {
  const sample = samples[1];
  const { store } = setup(t, sample);
  const active = Array.from({ length: sample.active }, (_, i) => sample.revisions - i);
  const received = active.filter(seq => seq % 5 === 0);
  success(store.confirmReceipts({ ...recipient, requestId: 'sparse', receivedAtMs: 30, seqs: received }));
  const seen = [];
  /** @type {number | undefined} */
  let cursor;
  do {
    const page = success(store.getSessionPage('s0', cursor, 30, true)).data.inbox;
    assert.ok(page && page.items.length <= 30 && page.items.every(item => item.state !== 'received'));
    assert.equal(page.counts.received, received.length);
    assert.equal(page.counts.total, active.length);
    seen.push(...page.items.map(item => item.seq));
    assert.ok(seen.length <= active.length);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, active.filter(seq => seq % 5 !== 0));
});

for (const sample of samples) {
  test(`R3 ${sample.name} bounds first pages, query counts and messages without fetching bodies`, t => {
    const { store, db } = setup(t, sample);
    const { calls } = traceStatements(db);
    const members = success(store.listMembers('main'));
    assert.equal(members.data.length, Math.min(sample.members, 30));
    assert.equal(calls.length, 2);
    const history = success(store.listRevisions('main'));
    assert.equal(history.data.length, 30);
    assert.equal(calls.length, 4);
    const inbox = success(store.projectInbox('main', 'm0'));
    assert.equal(inbox.data.counts.total, sample.active);
    assert.equal(inbox.data.items.length, 30);
    assert.ok(calls.length <= 8);
    assert.doesNotMatch(calls.join(' '), /\b(body|rules|work_note)\b|SELECT\s+\*/i);
    for (const result of [members, history, inbox]) {
      assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024);
    }
    assert.equal(success(store.getRevision('main', sample.revisions)).data.body.length, 800);
  });

  test(`R3 ${sample.name} uses a bounded number of statements for 1 and 100 receipts`, t => {
    const { db, store } = setup(t, sample);
    const { calls } = traceStatements(db);
    const payload = receiptBatch(sample, 0);
    const first = success(store.confirmReceipts({ ...payload, requestId: 'one',
      seqs: [sample.revisions], receivedAtMs: 1 }));
    const single = calls.length;
    calls.length = 0;
    const batch = success(store.confirmReceipts({ ...payload, requestId: 'many' }));
    assert.equal(calls.length, single);
    assert.ok(single <= 7);
    assert.equal(batch.stateRevision, first.stateRevision + 1);
    const replay = success(store.confirmReceipts({ ...payload, requestId: 'many',
      seqs: [...payload.seqs].reverse() }));
    assert.equal(replay.replayed, true);
    assert.equal(replay.data, batch.data);
    const repeated = success(store.confirmReceipts({ ...payload, requestId: 'again' }));
    assert.equal(repeated.stateRevision, batch.stateRevision);
    assert.equal(success(store.projectInbox('main', 'm0')).data.counts.received, 100);
    assert.equal(db.prepare('SELECT received_ms FROM receipts WHERE seq = ?')
      .get(sample.revisions)?.received_ms, 1);
  });
}

test('R3 a missing, foreign, authored, unapproved or unsubscribed item rejects the entire batch', t => {
  const { store, db } = setup(t, samples[0]);
  db.exec(`
    UPDATE revisions SET author_member = 'm0' WHERE seq = 497;
    UPDATE revisions SET topic = 'model' WHERE seq = 498;
    UPDATE revisions SET status = 'review' WHERE seq = 499;
    INSERT INTO revisions(group_id, seq, subject, topic, title, body, critical, status, published_ms)
      VALUES ('other', 501, 'other', 'api', 'Other', 'body', 0, 'active', 501);
  `);
  for (const seq of [1, 497, 498, 499, 501, 502]) {
    const input = { ...recipient, seqs: [500, seq], receivedAtMs: 1, requestId: 'retry' };
    const result = store.confirmReceipts(input);
    assert.equal(result.ok ? null : result.code, 'NOT_AUTHORIZED');
    assert.equal(success(store.hasCommand(input.requestId)).data, false);
    assert.equal(success(store.getStateRevision()).data, 0);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get()?.n, 0);
});

test('R3 a new revision between pages cannot duplicate a prior row or shrink the inbox total', t => {
  const { store } = setup(t, samples[0]);
  const first = success(store.projectInbox('main', 'm0', undefined, 100)).data;
  const history = success(store.listRevisions('main')).data;
  success(store.publishRevision({
    groupId: 'main', subject: 'new', title: 'New', body: 'detail', topic: 'api',
    risk: 'normal', status: 'active', requestId: 'add', publishedAtMs: 501
  }));
  const next = success(store.projectInbox('main', 'm0', first.nextCursor, 100)).data;
  assert.equal(next.counts.total, 201);
  assert.equal(next.items[0].seq, 400);
  assert.equal(next.nextCursor, undefined);
  assert.equal(success(store.listRevisions('main', history.at(-1)?.seq)).data[0].seq, 470);
});

test('R3 pages groups and same-name members without skipping ties or including departed members', t => {
  const { db, store } = setup(t, samples[1]);
  db.exec("UPDATE memberships SET left_ms = 2 WHERE id = 'm0'");
  const create = db.prepare('INSERT INTO groups VALUES (?, ?)');
  for (let i = 0; i < 35; i++) create.run('g' + i, 'Group ' + i);
  const groups = success(store.listGroups()).data;
  assert.equal(groups.length, 30);
  const rest = success(store.listGroups(groups.at(-1))).data;
  assert.equal(rest.length, 7);
  assert.equal(new Set([...groups, ...rest].map(g => g.id)).size, 37);

  const ids = [];
  /** @type {import('../src/collaboration/storage/validation').NameCursor | undefined} */
  let after;
  for (const size of [30, 30, 30, 9]) {
    const page = success(store.listMembers('main', after)).data;
    assert.equal(page.length, size);
    ids.push(...page.map(m => m.membershipId));
    const last = page.at(-1);
    assert.ok(last);
    after = { name: last.name, id: last.membershipId };
  }
  assert.equal(new Set(ids).size, 99);
  assert.ok(!ids.includes('m0'));
  assert.deepEqual(success(store.listMembers('main', after)).data, []);
  for (const page of [store.listMembers('main', undefined, 101), store.listGroups(undefined, 0),
    store.listMembers('main', { name: '', id: 'm0' }), store.listGroups({ name: 'Main', id: '' })]) {
    assert.equal(page.ok ? null : page.code, 'INVALID_INPUT');
  }
});

test('R3 a rejected insert rolls back the batch and permits the same command to retry', t => {
  const { db, store } = setup(t, samples[0]);
  const payload = { ...receiptBatch(samples[0], 0), requestId: 'retry' };
  db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON receipts WHEN NEW.seq = 450
    BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
  assert.equal(store.confirmReceipts(payload).ok, false);
  assert.equal(success(store.hasCommand('retry')).data, false);
  assert.equal(success(store.projectInbox('main', 'm0')).data.counts.received, 0);
  db.exec('DROP TRIGGER reject_receipt');
  assert.equal(success(store.confirmReceipts(payload)).stateRevision, 1);
  assert.equal(success(store.projectInbox('main', 'm0')).data.counts.received, 100);
});
