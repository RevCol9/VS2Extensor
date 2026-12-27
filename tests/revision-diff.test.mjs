import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { getRevisionDiff, isRevisionDiffQuery } from '../src/collaboration/storage/store-diff';
import { projectId, seed, traceStatements } from './fixtures/collaboration-scale.mjs';

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function success(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/** @param {import('node:test').TestContext} t */
function setup(t, revisions = 3) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  seed(db, { name: 'diff', members: 1, revisions, active: revisions });
  const store = new CollaborationStore(db, projectId, ':memory:');
  const ctx = store['ctx'];
  let expectedStateRevision = 0;
  /** @param {number} seq @param {number} [baseSeq] @param {number[]} [requiresSeqs] */
  function publish(seq, baseSeq, requiresSeqs) {
    const entry = { seq, title: '格式 ' + seq, body: 'line 1\n坐标 ' + seq + '\n' };
    expectedStateRevision = success(store.publishRevision({
      groupId: 'main', sourceMemberId: 'm0', requestId: 'publish-' + seq, subject: 'boxes', topic: 'api',
      title: entry.title, body: entry.body, risk: 'normal', status: 'active', publishedAtMs: seq, baseSeq, requiresSeqs
    })).stateRevision;
    return entry;
  }
  /** @param {number} seq @param {number} [compareSeq] */
  function diff(seq, compareSeq) {
    return getRevisionDiff(ctx, { groupId: 'main', expectedStateRevision, seq, compareSeq });
  }
  /** @param {number} seq */
  function erase(seq) {
    expectedStateRevision = success(store.deleteRevisionContent({
      groupId: 'main', seq, requestId: 'erase-' + seq
    })).stateRevision;
  }
  return { db, store, ctx, publish, diff, erase };
}

test('M09-02 compares visible history and only direct prerequisites in one read-only snapshot', t => {
  const { db, publish, diff } = setup(t);
  db.exec(`
    INSERT INTO revision_dependencies VALUES ('main', 2, 1);
    INSERT INTO revisions(group_id,seq,subject,topic,title,body,critical,status,published_ms)
      SELECT 'other',seq,subject,topic,'foreign','secret',critical,status,published_ms FROM revisions;
    INSERT INTO revision_dependencies VALUES ('other', 3, 1);
    UPDATE sessions SET work_note = 'private note', rules = 'private rules';
  `);
  const before = publish(4, undefined, [3, 1]);
  const after = publish(5, 4, [2, 3]);
  const newest = publish(6, 5);
  db.exec('PRAGMA query_only = ON');
  const { calls } = traceStatements(db);
  const change = { added: [{ seq: 2, title: 'Revision 2' }], removed: [{ seq: 1, title: 'Revision 1' }] };
  assert.deepEqual(success(diff(5)), { ok: true, stateRevision: 3, replayed: false, data: { before, after, ...change } });
  assert.equal(calls.filter(sql => /\bmeta\b/.test(sql)).length, 1);
  assert.doesNotMatch(calls.join(' '), /sessions|memberships|receipts|approvals|bindings/);
  assert.deepEqual(success(diff(6)).data, { before: after, after: newest, added: [], removed: [] });
  assert.deepEqual(success(diff(6, 4)).data, { before, after: newest, ...change });
  assert.deepEqual(success(diff(4)).data, {
    after: before, added: [{ seq: 1, title: 'Revision 1' }, { seq: 3, title: 'Revision 3' }], removed: []
  });
});

test('M09-02 both lookups seek by revision sequence across a long replacement history', t => {
  const { db, diff } = setup(t, 1800);
  db.exec(`
    UPDATE revisions SET status = 'replaced' WHERE seq < 1800;
    UPDATE revisions SET subject = 'boxes', base_seq = NULLIF(seq - 1, 0);
    PRAGMA query_only = ON;
  `);
  const { plans } = traceStatements(db);
  const { before, after } = success(diff(1800, 1)).data;
  assert.equal(before?.seq, 1);
  assert.equal(after.seq, 1800);
  const history = plans().find(plan => plan.includes('RECURSIVE STEP'));
  assert.equal(history?.filter(step => /^SEARCH r .*\bseq=\?/.test(String(step))).length, 2, history?.join('\n'));
});

test('M09-02 erasure hides prerequisite identities, blocks traversal and invalidates prior results', t => {
  const { ctx, publish, diff, erase } = setup(t);
  const before = publish(4, undefined, [1, 2]);
  const after = publish(5, 4, [2, 3]);
  const newest = publish(6, 5, []);
  erase(1);
  erase(2);
  assert.deepEqual(success(diff(5)).data, {
    before, after, added: [{ seq: 3, title: 'Revision 3' }], removed: [], hiddenPrerequisites: true
  });
  erase(5);
  assert.deepEqual(success(diff(6)).data, { after: newest, unavailable: true, added: [], removed: [] });
  const absent = diff(999);
  assert.ok(!absent.ok && absent.code === 'NOT_FOUND');
  for (const result of [diff(5), diff(6, 5), diff(6, 4), diff(6, 999)]) assert.deepEqual(result, absent);
  const stale = getRevisionDiff(ctx, { groupId: 'main', seq: 5, expectedStateRevision: 5 });
  assert.ok(!stale.ok && stale.code === 'CONFLICT');
});

test('M09-02 rejects disconnected subjects, restarts, self, future and cross-group targets uniformly', t => {
  const { db, store, ctx, publish, diff } = setup(t);
  const before = publish(4);
  const after = publish(5, 4);
  success(store.withdrawRevision({ groupId: 'main', seq: 5, requestId: 'withdraw' }));
  const restart = publish(6);
  db.exec(`
    INSERT INTO revisions(group_id,seq,subject,topic,title,body,critical,status,published_ms)
      VALUES ('other', 7, 'boxes', 'api', 'other title', 'foreign', 0, 'active', 1);
  `);
  assert.deepEqual(success(diff(5, 4)).data, { before, after, added: [], removed: [] });
  assert.deepEqual(success(diff(6)).data, { after: restart, added: [], removed: [] });
  const absent = diff(999);
  assert.ok(!absent.ok && absent.code === 'NOT_FOUND');
  for (const result of [diff(6, 5), diff(5, 1), diff(5, 5), diff(4, 5), diff(5, 7), diff(7),
    getRevisionDiff(ctx, { groupId: 'other', seq: 5, expectedStateRevision: 4 })]) {
    assert.deepEqual(result, absent);
  }
});

test('M09-02 rejects malformed queries and caller identities before opening a snapshot', t => {
  const { db, ctx } = setup(t);
  const { calls } = traceStatements(db);
  const query = { groupId: 'main', seq: 3, expectedStateRevision: 0 };
  assert.ok(isRevisionDiffQuery(query) && isRevisionDiffQuery({ ...query, compareSeq: 2 }));
  for (const value of [null, [], {}, Object.create(query), { ...query, groupId: 'bad group' },
    { ...query, seq: 0 }, { ...query, seq: 1.1 }, { ...query, expectedStateRevision: -1 },
    { ...query, expectedStateRevision: Number.MAX_SAFE_INTEGER + 1 }, { ...query, compareSeq: null },
    { ...query, compareSeq: 0 }, { ...query, compareSeq: '2' }, { ...query, compareSeq: NaN },
    { ...query, [Symbol()]: true }, { ...query, get seq() { throw new Error('accessor'); } }]) {
    assert.equal(isRevisionDiffQuery(value), false);
  }
  const extra = { ...query, membershipId: 'm0' };
  const result = getRevisionDiff(ctx, extra);
  assert.ok(!result.ok && result.code === 'INVALID_INPUT');
  assert.equal(calls.length, 0);
});
