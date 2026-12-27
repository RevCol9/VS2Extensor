import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CollaborationStore } from '../src/collaboration/storage/store';
import {
  getRevisionGraph, getRevisionImpact, isRevisionGraphQuery, isRevisionImpactQuery
} from '../src/collaboration/storage/store-graph';
import { projectId, seed, traceStatements } from './fixtures/collaboration-scale.mjs';

const anchor = { groupId: 'main', seq: 1, expectedStateRevision: 0 };

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/** @param {import('node:test').TestContext} t */
function setup(t, members = 4, revisions = 0) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  seed(db, { name: 'graph', members, revisions, active: revisions });
  const store = new CollaborationStore(db, projectId, ':memory:');
  const ctx = store['ctx'];
  let request = 0;
  /** @param {string} title @param {number[]} [requiresSeqs] @param {Partial<import('../src/collaboration/storage/store').PublishRevisionInput>} [extra] */
  function publish(title, requiresSeqs = [], extra = {}) {
    return ok(store.publishRevision({ groupId: 'main', requestId: 'p' + ++request, subject: title, topic: 'api',
      title, body: 'private body', risk: 'normal', status: 'active', publishedAtMs: 10, requiresSeqs, ...extra })).stateRevision;
  }
  return { db, store, ctx, publish };
}

test('M09-03 shows only direct visible edges in this group, including historical status', t => {
  const { db, store, ctx, publish } = setup(t);
  publish('格式');
  publish('阈值');
  publish('转换', [1, 2]);
  publish('校验', [3]);
  publish('回归', [4]);
  publish('待审', [3], { status: 'review' });
  publish('新格式', [], { subject: '格式', baseSeq: 1 });
  ok(store.withdrawRevision({ groupId: 'main', requestId: 'withdraw', seq: 2 }));
  publish('other-1', [], { groupId: 'other' });
  publish('other-2', [], { groupId: 'other' });
  publish('other-3', [1], { groupId: 'other' });
  const expectedStateRevision = publish('other-4', [3], { groupId: 'other' });
  const query = { ...anchor, seq: 3, expectedStateRevision };
  db.exec('PRAGMA query_only = ON');
  const up = ok(getRevisionGraph(ctx, { ...query, direction: 'up' }));
  assert.equal(up.stateRevision, expectedStateRevision);
  assert.deepEqual(up.data, { items: [
    { seq: 1, title: '格式', topic: 'api', status: 'replaced' },
    { seq: 2, title: '阈值', topic: 'api', status: 'withdrawn' }
  ] });
  const down = ok(getRevisionGraph(ctx, { ...query, direction: 'down', limit: 1 })).data;
  assert.deepEqual(down, { items: [{ seq: 4, title: '校验', topic: 'api', status: 'active', blocked: true }], nextSeq: 4 });
  assert.deepEqual(ok(getRevisionGraph(ctx, { ...query, direction: 'down', afterSeq: down.nextSeq })).data,
    { items: [{ seq: 6, title: '待审', topic: 'api', status: 'review' }] });
  assert.deepEqual(ok(getRevisionGraph(ctx, { ...query, seq: 7, direction: 'down' })).data, { items: [] });
  assert.deepEqual(ok(getRevisionImpact(ctx, query)).data.items.map(r => r.seq), [4, 5]);
});

test('M09-03 checks active ancestors through a diamond, stopping at erased links and the legacy handoff limit', t => {
  const { db, ctx, store } = setup(t, 0, 102);
  db.exec(`
    INSERT INTO revision_dependencies SELECT group_id, seq, seq - 1 FROM revisions WHERE seq > 1;
    INSERT INTO revision_dependencies VALUES ('main', 100, 1);
  `);
  const up = { ...anchor, direction: /** @type {const} */ ('up') };
  assert.equal(ok(getRevisionGraph(ctx, { ...up, seq: 101 })).data.items[0].blocked, undefined);
  assert.equal(ok(getRevisionGraph(ctx, { ...up, seq: 102 })).data.items[0].blocked, true);
  const { stateRevision } = ok(store.deleteRevisionContent({ groupId: 'main', requestId: 'erase', seq: 1 }));
  const current = { ...up, expectedStateRevision: stateRevision };
  assert.deepEqual(ok(getRevisionGraph(ctx, { ...current, seq: 4 })).data, {
    items: [{ seq: 3, title: 'Revision 3', topic: 'api', status: 'active', blocked: true }]
  });
  assert.deepEqual(ok(getRevisionGraph(ctx, { ...current, seq: 2 })).data, { items: [], unavailable: true });
});

test('M09-03 keeps one hidden warning across visible cursors and invalidates it after a clear', t => {
  const { db, ctx, store } = setup(t, 0, 8);
  db.exec('INSERT INTO revision_dependencies SELECT group_id, seq, 1 FROM revisions WHERE seq > 1');
  const query = { ...anchor, direction: /** @type {const} */ ('down'), limit: 2 };
  assert.equal(ok(getRevisionGraph(ctx, query)).data.unavailable, undefined);
  for (const seq of [2, 5, 8]) {
    query.expectedStateRevision = ok(store.deleteRevisionContent({ groupId: 'main', requestId: 'e' + seq, seq })).stateRevision;
  }
  const { calls } = traceStatements(db);
  const first = ok(getRevisionGraph(ctx, query)).data;
  assert.deepEqual(first.items.map(item => item.seq), [3, 4]);
  assert.equal(first.nextSeq, 4);
  assert.equal(first.unavailable, true);
  const last = ok(getRevisionGraph(ctx, { ...query, afterSeq: first.nextSeq })).data;
  assert.deepEqual(last.items.map(item => item.seq), [6, 7]);
  assert.equal(last.nextSeq, undefined);
  assert.equal(last.unavailable, true);
  assert.deepEqual(ok(getRevisionGraph(ctx, { ...query, afterSeq: 7 })).data, { items: [], unavailable: true });
  assert.equal(calls.filter(sql => sql.includes('r.seq IS NULL')).length, 1);
});

test('M09-04 merges the anchor and direct base branches, deduplicates diamonds and uses current subscribers', t => {
  const { store, ctx, publish, db } = setup(t);
  publish('协议');
  publish('契约测试', [1], { sourceMemberId: 'm0' });
  publish('实现', [1]);
  publish('整合', [2, 3], { topic: 'model' });
  publish('第二版', [], { subject: '协议', baseSeq: 1 });
  publish('新测试', [5]);
  publish('待审', [5], { status: 'review' });
  ok(store.confirmReceipts({ requestId: 'receipt', groupId: 'main', membershipId: 'm1', seqs: [2], receivedAtMs: 20 }));
  ok(store.setSubscriptions({ requestId: 'topics', groupId: 'main', membershipId: 'm2', topics: ['model'] }));
  ok(store.leaveGroup({ requestId: 'leave', groupId: 'main', membershipId: 'm3', leftAtMs: 20 }));
  const expectedStateRevision = publish('第三版', [], { subject: '协议', baseSeq: 5 });
  db.exec(`
    INSERT INTO subscriptions VALUES ('main', 'm3', 'api');
    UPDATE sessions SET work_note = 'private', rules = 'private';
    PRAGMA query_only = ON;
  `);
  const query = { ...anchor, seq: 5, expectedStateRevision };
  const [a, b, c] = [0, 1, 2].map(i => ({ name: 'Session ' + i, sessionId: 's' + i }));
  const result = ok(getRevisionImpact(ctx, query));
  assert.equal(result.stateRevision, expectedStateRevision);
  assert.deepEqual(result.data, { items: [
    { seq: 2, title: '契约测试', topic: 'api', memberCount: 1, members: [b] },
    { seq: 3, title: '实现', topic: 'api', memberCount: 2, members: [a, b] },
    { seq: 4, title: '整合', topic: 'model', memberCount: 1, members: [c] },
    { seq: 6, title: '新测试', topic: 'api', memberCount: 2, members: [a, b] }
  ] });
  assert.deepEqual(ok(getRevisionImpact(ctx, { ...query, seq: 8 })).data.items.map(i => i.seq), [6]);
  assert.deepEqual(ok(store.getRevision('main', 2)).data.requiresSeqs, [1]);
  assert.equal(ok(store.getRevisionReceipts('main', 2, expectedStateRevision)).data.items.length, 1);
});

test('M09-03/04 block erased and missing paths, hide their identities and reject stale cursors', t => {
  const { db, store, ctx, publish } = setup(t, 0);
  publish('协议');
  publish('桥接', [1]);
  publish('下游', [2]);
  publish('独立分支', [1]);
  ok(store.withdrawRevision({ groupId: 'main', requestId: 'withdraw', seq: 2 }));
  const before = publish('替代', [], { subject: '协议', baseSeq: 1 });
  const query = { ...anchor, expectedStateRevision: before, limit: 1 };
  const graph = ok(getRevisionGraph(ctx, { ...query, direction: 'down' })).data;
  const impact = ok(getRevisionImpact(ctx, query)).data;
  assert.equal(graph.nextSeq, 2);
  assert.equal(impact.nextSeq, 3); // A visible historical link still leads to an active dependent.
  const expectedStateRevision = ok(store.deleteRevisionContent({ groupId: 'main', requestId: 'erase', seq: 2 })).stateRevision;
  for (const stale of [getRevisionGraph(ctx, { ...query, direction: 'down', afterSeq: graph.nextSeq }),
    getRevisionImpact(ctx, { ...query, afterSeq: impact.nextSeq })]) {
    assert.ok(!stale.ok && stale.code === 'CONFLICT');
  }
  db.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO revision_dependencies VALUES ('main', 6, 1), ('main', 6, 4), ('main', 7, 6);
    PRAGMA foreign_keys = ON;
  `);
  const current = { ...query, expectedStateRevision };
  assert.deepEqual(ok(getRevisionGraph(ctx, { ...current, direction: 'down' })).data, {
    items: [{ seq: 4, title: '独立分支', topic: 'api', status: 'active', blocked: true }], unavailable: true
  });
  assert.deepEqual(ok(getRevisionImpact(ctx, current)).data, {
    items: [{ seq: 4, title: '独立分支', topic: 'api', memberCount: 0, members: [] }], unavailable: true
  });
  const hidden = { items: [], unavailable: true };
  assert.deepEqual(ok(getRevisionGraph(ctx, { ...current, seq: 3, direction: 'up' })).data, hidden);
  assert.deepEqual(ok(getRevisionGraph(ctx, { ...current, seq: 4, direction: 'down' })).data, hidden);
  assert.deepEqual(ok(getRevisionImpact(ctx, { ...current, seq: 4 })).data, hidden);
  for (const seq of [2, 6]) {
    for (const result of [getRevisionGraph(ctx, { ...current, seq, direction: 'down' }), getRevisionImpact(ctx, { ...current, seq })]) {
      assert.ok(!result.ok && result.code === 'NOT_FOUND');
    }
  }
  const erased = ok(store.deleteRevisionContent({ groupId: 'main', requestId: 'erase-base', seq: 1 }));
  assert.deepEqual(ok(getRevisionImpact(ctx, { ...current, seq: 5, expectedStateRevision: erased.stateRevision })).data, hidden);
});

test('M09-03/04 reject invalid scope, version, cursors, direction and additional fields before reading', t => {
  const { db, ctx } = setup(t);
  const { calls } = traceStatements(db);
  const graph = { ...anchor, direction: 'up' };
  assert.ok(isRevisionImpactQuery(anchor) && isRevisionGraphQuery(graph));
  assert.equal(isRevisionImpactQuery(graph), false);
  assert.equal(isRevisionGraphQuery(anchor), false);
  assert.ok(!isRevisionGraphQuery({ ...graph, direction: 'both' }));
  for (const patch of [{ groupId: 'bad id' }, { seq: 0 }, { seq: 1.5 }, { expectedStateRevision: -1 },
    { expectedStateRevision: undefined }, { afterSeq: 0 }, { afterSeq: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 }, { limit: 101 }, { membershipId: 'm0' }]) {
    /** @type {object} */
    const input = { ...anchor, ...patch };
    assert.equal(isRevisionImpactQuery(input), false);
    assert.equal(isRevisionGraphQuery({ ...input, direction: 'down' }), false);
    const invalid = /** @type {import('../src/collaboration/storage/store-graph').RevisionImpactQuery} */ (input);
    for (const result of [getRevisionImpact(ctx, invalid), getRevisionGraph(ctx, { ...invalid, direction: 'up' })]) {
      assert.ok(!result.ok && result.code === 'INVALID_INPUT');
    }
  }
  assert.equal(calls.length, 0);
});

test('M09-03/04 page large fan-outs with bounded reads and at most five distinct session previews', t => {
  const { db, ctx } = setup(t, 100, 10_000);
  db.exec(`
    INSERT INTO revision_dependencies SELECT group_id, seq, 1 FROM revisions WHERE seq > 1;
    UPDATE revisions SET author_member = 'm0' WHERE seq = 2;
    PRAGMA query_only = ON;
  `);
  const { calls, plans } = traceStatements(db);
  const down = ok(getRevisionGraph(ctx, { ...anchor, direction: 'down' })).data;
  const first = ok(getRevisionImpact(ctx, anchor)).data;
  assert.equal(down.items.length, 20);
  assert.equal(down.nextSeq, 21);
  assert.equal(first.nextSeq, down.nextSeq);
  assert.equal(first.items[0].memberCount, 99);
  assert.ok(first.items[0].members.every(m => m.sessionId !== 's0'));
  const next = ok(getRevisionImpact(ctx, { ...anchor, afterSeq: first.nextSeq, limit: 100 })).data;
  assert.equal(next.items.length, 100);
  assert.equal(next.items[0].seq, 22);
  assert.equal(next.nextSeq, 121);
  for (const item of next.items) {
    assert.equal(item.memberCount, 100);
    assert.equal(item.members.length, 5);
    assert.equal(new Set(item.members.map(m => m.sessionId)).size, 5);
  }
  assert.ok(calls.length <= 12);
  const queries = plans();
  const graph = queries.find(plan => plan.includes('SCAN needed'))?.join('\n') ?? '';
  assert.match(graph, /dependencies_by_required .*required_seq=\? AND seq>\?/);
  assert.doesNotMatch(graph, /USE TEMP B-TREE FOR (DISTINCT|ORDER BY)/);
  const recursive = queries.find(plan => plan.includes('SCAN parent'));
  assert.match(recursive?.join('\n') ?? '', /dependencies_by_required .*required_seq=\?/);
});
