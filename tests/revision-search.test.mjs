import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatHandoffPayload } from '../src/collaboration/host/sanitize';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { projectId, seed, traceStatements } from './fixtures/collaboration-scale.mjs';

/** @typedef {import('../src/collaboration/storage/store-search').RevisionSearchQuery} SearchQuery */

const revision = /** @type {const} */ ({
  groupId: 'main', topic: 'api', title: '约定', risk: 'normal', status: 'active', publishedAtMs: 10
});

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/** @param {import('node:test').TestContext} t */
function setup(t, twoWindows = false) {
  const dir = twoWindows ? mkdtempSync(join(tmpdir(), 'extensor-search-')) : undefined;
  const path = dir ? join(dir, 'state.sqlite') : ':memory:';
  const db = new DatabaseSync(path);
  const store = new CollaborationStore(db, projectId, path);
  const writer = dir ? new CollaborationStore(new DatabaseSync(path), projectId, path) : store;
  t.after(() => {
    if (dir) writer.close();
    store.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  seed(db, { name: 'search', members: 1, revisions: 0, active: 0 });

  let id = 0;
  /** @param {string} subject @param {string} body @param {Partial<import('../src/collaboration/storage/store').PublishRevisionInput>} [extra] */
  function publish(subject, body, extra = {}) {
    return ok(writer.publishRevision({ ...revision, requestId: 'pub-' + ++id, subject, body, ...extra })).stateRevision;
  }

  /** @param {string} query @param {Partial<SearchQuery>} [options] */
  function search(query, options = {}) {
    const expectedStateRevision = ok(store.getStateRevision()).data;
    const page = ok(store.searchRevisions({ groupId: 'main', status: 'active', query, ...options, expectedStateRevision }));
    assert.equal(page.stateRevision, expectedStateRevision);
    return page.data;
  }
  return { db, store, writer, publish, search };
}

test('M09-01 matches literal Chinese, identifiers and punctuation, ANDing words across fields', t => {
  const { publish, search } = setup(t);
  const body = '前'.repeat(350) + '重叠阈值 nms_iou_threshold >= 0.45 src/nms.ts "fast" OR 50%' + '后'.repeat(300);
  publish('nms', body, { title: '后处理' });
  publish('control', 'nmsXiouYthreshold > 0.045 src-nms.ts fast 500', { title: '对照' });
  for (const term of ['阈值', 'nms_iou_threshold', 'src/nms.ts', '0.45', '>=', '"fast"', 'OR', '50%', '  后处理　 阈值  ']) {
    assert.deepEqual(search(term).items.map(r => r.seq), [1], term);
  }
  assert.deepEqual(search('对照  阈值').items, []);
  const { snippet } = search('阈值').items[0];
  assert.ok(snippet && snippet.includes('阈值') && snippet.length < body.length);
  assert.doesNotMatch(snippet, /<[^>]+>/);
});

test('M09-01 prioritizes exact subjects, pages ties by descending seq and resolves v3 separately from v30', t => {
  const { publish, search } = setup(t);
  const term = 'nms_iou_threshold';
  publish(term, '基线');
  for (let i = 2; i <= 30; i++) publish('item.' + i, term);
  assert.deepEqual(search('v3').items.map(r => r.seq), [3]);
  const first = search(term, { limit: 1 });
  assert.deepEqual(first.items.map(r => r.seq), [1]);
  assert.ok(first.nextCursor);
  const middle = search(term, { after: first.nextCursor });
  assert.equal(middle.items.length, 20);
  assert.ok(middle.nextCursor);
  const last = search(term, { after: middle.nextCursor, limit: 100 });
  assert.equal(last.nextCursor, undefined);
  assert.deepEqual([...middle.items, ...last.items].map(r => r.seq), Array.from({ length: 29 }, (_, i) => 30 - i));
});

test('M09-01 a version precedes its namesake subject without losing literal hits across pages', t => {
  const { publish, search } = setup(t);
  publish('first', 'original');
  publish('v1', 'namesake');
  publish('title', 'other', { title: 'V1' });
  publish('body', 'v10');
  const first = search(' V1 ', { limit: 1 });
  assert.deepEqual(first.items.map(r => r.seq), [1]);
  assert.ok(first.nextCursor);
  const rest = search(' V1 ', { after: first.nextCursor });
  assert.deepEqual(rest.items.map(r => r.seq), [2, 3, 4]);
  assert.equal(rest.nextCursor, undefined);
});

test('M09-05 label-only pages exceed the text scan cap and retain all filters', t => {
  const { db, search } = setup(t);
  db.exec(`
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 50004)
    INSERT INTO revisions(group_id, seq, subject, topic, title, body, critical, status, published_ms)
      SELECT 'main', i, 'key.' || i, CASE WHEN i = 50003 THEN 'test' ELSE 'api' END,
        'title', 'body', 0, 'active', i FROM ids;
    INSERT INTO revision_labels SELECT group_id, seq, 'Design', 1 FROM revisions;
    INSERT INTO revision_tags SELECT group_id, seq, 0, 'DB' FROM revisions WHERE seq <> 50002;
  `);
  /** @type {Partial<SearchQuery>} */
  const options = { topic: 'api', limit: 2, labels: { category: 'design', tags: ['db'], favorite: true } };
  const first = search('  ', options);
  assert.deepEqual(first.items.map(r => r.seq), [50004, 50001]);
  assert.ok(first.nextCursor && first.items.every(r => !('snippet' in r)));
  const next = search('', { ...options, after: first.nextCursor });
  assert.deepEqual(next.items.map(r => r.seq), [50000, 49999]);
  const last = search('', { ...options, after: { ...first.nextCursor, seq: 3 } });
  assert.deepEqual(last.items.map(r => r.seq), [2, 1]);
  assert.equal(last.nextCursor, undefined);
});

test('M09-01 refreshes active and historical hits after replacement and withdrawal, respecting topics', t => {
  const { store, publish, search } = setup(t);
  publish('boxes', '坐标 xyxy', { topic: 'model' });
  assert.equal(search('xyxy').items.length, 1);
  publish('boxes', '坐标 cxcywh', { topic: 'model', baseSeq: 1 });
  assert.deepEqual(search('xyxy').items, []);
  assert.deepEqual(search('模型设计').items.map(r => r.seq), [2]);
  publish('draft', '坐标待审', { status: 'review' });
  publish('shape', '坐标维度');
  ok(store.withdrawRevision({ groupId: 'main', requestId: 'withdraw', seq: 2 }));
  assert.deepEqual(search('坐标').items.map(r => r.seq), [4]);
  assert.deepEqual(search('坐标', { status: 'all', topic: 'model' }).items.map(r => r.status).sort(),
    ['replaced', 'withdrawn']);
  assert.equal(search('v3', { status: 'all' }).items[0].status, 'review');
});

test('M09-01 returns only matching summaries in the chosen group, without prerequisites or private data', t => {
  const { store, publish, search } = setup(t);
  ok(store.saveProfile({ id: 's0', requestId: 'profile', name: '作者甲', rules: '私有规则', workNote: '私有笔记' }));
  publish('boxes', 'xyxy');
  publish('convert', '本组正文', { title: '转换', requiresSeqs: [1], sourceMemberId: 'm0' });
  publish('boxes', 'xyxy', { groupId: 'other' });
  publish('convert', '外组正文', { groupId: 'other', title: '转换' });
  const page = search('转换', { limit: 1 });
  assert.deepEqual(page.items, [{ ...revision, seq: 2, subject: 'convert', title: '转换' }]);
  assert.equal(page.nextCursor, undefined);
  const { groupId, seq } = page.items[0];
  assert.equal(ok(store.getRevision(groupId, seq)).data.body, '本组正文');
  for (const term of ['外组正文', '作者甲', '私有规则', '私有笔记']) assert.deepEqual(search(term).items, [], term);
});

test('M09-01 manager searches never extend target approval or override missing permission', t => {
  const { store, publish, search } = setup(t);
  const target = { groupId: 'main', membershipId: 'recipient' };
  const sessionId = 'target';
  const environmentId = 'local:' + process.platform;
  ok(store.createSession({ requestId: 'create', id: sessionId, name: 'B', role: 'dev', agent: 'Codex' }));
  const joined = ok(store.joinGroup({ ...target, requestId: 'join', sessionId, topics: ['api'], joinedAtMs: 1 }));
  ok(store.bindSession({ requestId: 'bind', sessionId, expectedStateRevision: joined.stateRevision,
    source: { environmentId, adapterId: 'codex', installationId: 'local', nativeSessionId: 'thread-b', nativeAgentId: null } }));
  publish('first', '校验已批准');
  publish('second', '校验未批准');
  const batch = ok(store.getDeliverableRevisions('main', target.membershipId, [1]));
  const bindingId = batch.data.binding?.id;
  assert.ok(bindingId);
  ok(store.approveContext({ ...target, requestId: 'approve', bindingId, seqs: [1], criticalSeqs: [],
    expectedStateRevision: batch.stateRevision, deadlineMs: Date.now() + 60_000,
    digest: formatHandoffPayload(batch.data, batch.stateRevision).digest }));
  /** @type {import('../src/collaboration/storage/store-approvals').VerifiedTarget} */
  const actor = { ...target, projectId, sessionId, bindingId, environmentId, trusted: true,
    purpose: 'target-context', permissions: { global: ['target-context'] } };
  const query = /** @type {const} */ ({ kind: 'search', term: '校验' });
  assert.deepEqual(search(query.term).items.map(r => r.seq), [2, 1]);
  assert.deepEqual(search(bindingId).items, []);
  assert.deepEqual(store.authorizedContext(actor, query).map(r => r.seq), [1]);
  assert.deepEqual(store.authorizedContext({ ...actor, permissions: { global: [] } }, query), []);
});

test('M09-01 a second window invalidates only affected group content, including imports and group reuse', t => {
  const { db, writer, publish, search } = setup(t, true);
  const { calls } = traceStatements(db);
  const builds = () => calls.filter(sql => sql.includes('INSERT INTO memory_search.scope')).length;
  publish('first', 'old-body');
  assert.equal(search('old-body').items.length, 1);
  const version = publish('other', 'foreign-body', { groupId: 'other' });
  assert.deepEqual(search('foreign-body').items, []);
  assert.equal(builds(), 1);
  ok(writer.importMemory({ requestId: 'import', groupId: 'main', expectedStateRevision: version,
    document: { format: 'extensor-memory-v1', items: [
      { subject: 'second', title: 'import', topic: 'api', body: 'new-body', risk: 'normal', requires: [] }
    ] } }));
  assert.deepEqual(search('new-body').items.map(r => r.seq), [2]);
  ok(writer.deleteRevisionContent({ requestId: 'clear', groupId: 'main', seq: 2 }));
  assert.deepEqual(search('new-body', { status: 'all' }).items, []);
  assert.equal(builds(), 3);
  ok(writer.deleteGroup({ requestId: 'delete', groupId: 'main' }));
  ok(writer.createGroup({ requestId: 'recreate', id: 'main', name: 'Main' }));
  assert.deepEqual(search('old-body').items, []);
  assert.equal(builds(), 4);
  publish('first', 'replacement-body');
  assert.deepEqual(search('replacement-body').items.map(r => r.seq), [1]);
});

test('M09-01 another window erasing a hit invalidates the old query and cursor without publishing a new seq', t => {
  const { store, writer, publish, search } = setup(t, true);
  publish('keep', '共享保留');
  const expectedStateRevision = publish('erase', '共享敏感片段', { title: '旧标题' });
  const query = /** @type {const} */ ({ groupId: 'main', query: '共享', status: 'all', limit: 1, expectedStateRevision });
  const first = ok(store.searchRevisions(query)).data;
  assert.ok(first.nextCursor && first.items[0].snippet?.includes('敏感片段'));
  const erased = ok(writer.deleteRevisionContent({ requestId: 'erase', groupId: 'main', seq: 2 }));
  for (const input of [query, { ...query, after: first.nextCursor }]) {
    const stale = store.searchRevisions(input);
    assert.ok(!stale.ok && stale.code === 'CONFLICT');
  }
  const fresh = ok(store.searchRevisions({ ...query, expectedStateRevision: erased.stateRevision }));
  assert.equal(fresh.stateRevision, erased.stateRevision);
  assert.deepEqual(fresh.data.items.map(r => r.seq), [1]);
  assert.equal(fresh.data.nextCursor, undefined);
  for (const term of ['敏感片段', '旧标题', 'erase', 'v2']) assert.deepEqual(search(term, { status: 'all' }).items, [], term);
});

test('M09-01 validates UTF-16 length, word count, scope, state revision and cursor bounds', t => {
  const { store, publish, search } = setup(t);
  const full = '🔎'.repeat(64);
  const words = 'a b c d e f g h';
  const expectedStateRevision = publish('boundary', full + ' ' + words);
  for (const term of [full, words]) assert.equal(search(term).items.length, 1);
  const valid = { groupId: 'main', status: 'active', query: 'a', expectedStateRevision };
  for (const invalid of [
    { groupId: 'bad id' }, { status: 'review' }, { topic: 'unknown' }, { membershipId: 'm0' },
    { query: '' }, { query: '  ' }, { query: 'a\nb' }, { query: 'a\0b' }, { query: full + 'x' }, { query: words + ' i' },
    { expectedStateRevision: undefined }, { expectedStateRevision: -1 }, { expectedStateRevision: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 }, { limit: 101 }, { after: null }, { after: { rank: 1 } }, { after: { rank: 0, seq: 0 } },
    { after: { rank: -1, seq: 1 } }, { after: { rank: 5, seq: 1 } }, { after: { rank: 0.5, seq: 1 } },
    { after: { rank: 0, seq: 1.5 } }, { after: { rank: 0, seq: 1, extra: true } }
  ]) {
    const result = store.searchRevisions(/** @type {SearchQuery} */ ({ ...valid, ...invalid }));
    assert.ok(!result.ok && result.code === 'INVALID_INPUT', JSON.stringify(invalid));
  }
  assert.equal(search(' ' + full + ' ').items.length, 1);
});
