import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CollaborationStore } from '../src/collaboration/storage/store';
import {
  isImportMemoryInput, isMemoryTransfer, isMemoryTransferQuery, maxTransferBytes
} from '../src/collaboration/storage/store-transfer';
import { projectId, seed, traceStatements } from './fixtures/collaboration-scale.mjs';

/** @typedef {import('../src/collaboration/storage/store-transfer').MemoryTransfer} MemoryTransfer */
/** @typedef {MemoryTransfer['items'][number]} Item */

/** @param {string} subject @param {string[]} [requires] @returns {Item} */
function item(subject, requires = []) {
  return { subject, topic: 'api', title: '接口协议', body: '共享约定', risk: 'normal', requires };
}

/** @param {...Item} items @returns {MemoryTransfer} */
function doc(...items) {
  return { format: 'extensor-memory-v1', items };
}

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/** @param {import('node:test').TestContext} t @param {number} [active] */
function setup(t, active = 0) {
  const db = new DatabaseSync(':memory:');
  const store = new CollaborationStore(db, projectId, ':memory:');
  t.after(() => store.close());
  seed(db, { name: 'transfer', members: 2, revisions: active, active });
  const revision = () => ok(store.getStateRevision()).data;
  let id = 0;
  /** @param {string} subject @param {Partial<import('../src/collaboration/storage/store').PublishRevisionInput>} [extra] */
  function publish(subject, extra = {}) {
    const { topic, title, body, risk } = item(subject);
    return ok(store.publishRevision({ groupId: 'main', requestId: 'pub-' + ++id,
      subject, topic, title, body, risk, status: 'active', publishedAtMs: 1, ...extra })).stateRevision;
  }
  /** @param {string} groupId @param {MemoryTransfer} [document] */
  function preview(groupId, document) {
    return ok(store.previewMemoryTransfer({ groupId, expectedStateRevision: revision(),
      ...(document && { document }) })).data;
  }
  return { db, store, revision, publish, preview };
}

test('M09-06 v1 allows only bounded, canonical shared fields and separate command identity', () => {
  const record = item('model.input');
  const document = doc(record);
  const scope = { groupId: 'main', expectedStateRevision: 0 };
  const query = { ...scope, document };
  const input = { ...query, requestId: 'import' };
  assert.ok(isMemoryTransfer(document) && isMemoryTransferQuery(scope) && isMemoryTransferQuery(query));
  assert.ok(isImportMemoryInput(input));
  assert.ok(!isMemoryTransferQuery({ ...input }) && !isImportMemoryInput({ ...query }));
  for (const extra of [{ actor: 'manager' }, { projectId }, { groupId: '' }, { expectedStateRevision: -1 },
    { expectedStateRevision: undefined }, { document: undefined }, { document: null }, { bindingId: 'b' }]) {
    assert.equal(isMemoryTransferQuery({ ...query, ...extra }), false);
    assert.equal(isImportMemoryInput({ ...input, ...extra }), false);
  }
  for (const requestId of [null, '', 'bad id', undefined]) assert.ok(!isImportMemoryInput({ ...input, requestId }));
  const badFields = [
    { seq: 1 }, { groupId: 'main' }, { requiresSeqs: [] }, { authorMembershipId: 'm0' }, { sessionId: 's0' },
    { status: 'active' }, { workNote: 'private' }, { rules: 'private' }, { path: '/tmp/data' },
    { approvals: [] }, { bindings: [] }, { receipts: [] }, { labels: [] }, { risk: 'high' }, { topic: 'other' },
    { subject: ' x ' }, { subject: 'e\u0301' }, { subject: 'x'.repeat(129) }, { title: ' ' }, { title: 'x'.repeat(65) },
    { body: '\0' }, { body: '  ' }, { body: 'x'.repeat(801) }, { requires: [2] }, { requires: [''] },
    { requires: Array(2) }, { requires: undefined }, { requires: Object.assign([], { secret: 'x' }) }
  ];
  for (const bad of [null, {}, { ...document, format: 'v2' }, { ...document, groupId: 'other' },
    { ...document, items: Array(2) }, Object.create(document),
    ...badFields.map(fields => ({ ...document, items: [{ ...record, ...fields }] }))]) {
    assert.ok(!isMemoryTransfer(bad));
    assert.ok(!isMemoryTransferQuery({ ...query, document: bad }));
    assert.ok(!isImportMemoryInput({ ...input, document: bad }));
  }
});

test('M09-06 export selects active shared data only and import remaps an unordered dependency graph once', t => {
  const { db, store, revision, publish, preview } = setup(t);
  ok(store.saveProfile({ id: 's0', requestId: 'profile', rules: 'private-rules', workNote: 'private-note' }));
  publish('base', { risk: 'critical', sourceMemberId: 'm0' });
  ok(store.confirmReceipts({ requestId: 'received', groupId: 'main', membershipId: 'm1', seqs: [1], receivedAtMs: 2 }));
  publish('draft', { status: 'review', body: 'draft-only' });
  publish('branch', { requiresSeqs: [1], topic: 'model' });
  publish('final', { requiresSeqs: [3, 1] });
  publish('old', { groupId: 'other', body: 'other-only' });
  ok(store.withdrawRevision({ requestId: 'withdraw', groupId: 'other', seq: 1 }));
  const current = revision();
  const exported = preview('main');
  const base = { ...item('base'), risk: /** @type {const} */ ('critical') };
  const branch = { ...item('branch', ['base']), topic: 'model' };
  const leaf = item('final', ['base', 'branch']);
  assert.deepEqual(exported, { document: doc(base, branch, leaf), conflicts: [] });
  const document = doc(leaf, branch, base);
  assert.deepEqual(preview('other', document), exported);
  assert.equal(revision(), current);
  const input = { requestId: 'load', groupId: 'other', expectedStateRevision: current, document };
  const saved = ok(store.importMemory(input));
  assert.equal(saved.stateRevision, current + 1);
  assert.equal(saved.replayed, false);
  assert.deepEqual(preview('other'), exported);
  const first = ok(store.getRevision('other', 2)).data;
  assert.equal(first.subject, 'base');
  assert.equal(first.risk, 'critical');
  assert.ok(!first.authorMembershipId && !first.baseSeq);
  assert.deepEqual(ok(store.getRevision('other', 3)).data.requiresSeqs, [2]);
  assert.deepEqual(ok(store.getRevision('other', 4)).data.requiresSeqs, [2, 3]);
  assert.deepEqual(ok(store.importMemory(input)), { ...saved, replayed: true });
  const mismatch = store.importMemory({ ...input, document: doc(item('different')) });
  assert.ok(!mismatch.ok && mismatch.code === 'IDEMPOTENCY_MISMATCH');
  assert.equal(revision(), current + 1);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM commands WHERE request_id = 'load'").get()),
    /base|branch|final|共享约定|private/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM receipts WHERE group_id = 'other'").get()?.n, 0);
});

test('M09-06 exports never drop a broken edge or silently bind it to a newer subject', t => {
  for (const change of ['replace', 'withdraw', 'clear']) {
    const { store, publish, preview } = setup(t);
    const target = { requestId: 'cut', groupId: 'main', seq: 1 };
    publish('old', { body: 'hidden' });
    publish('child', { requiresSeqs: [1] });
    if (change === 'replace') publish('old', { baseSeq: 1 });
    if (change === 'withdraw') ok(store.withdrawRevision(target));
    if (change === 'clear') ok(store.deleteRevisionContent(target));
    const result = preview('main');
    assert.match(result.invalid ?? '', /前置/);
    assert.deepEqual(result.document.items, []);
    assert.doesNotMatch(JSON.stringify(result), /hidden|child|old/);
  }
});

test('M09-06 conflicts, duplicates, cycles, missing edges and stale previews block the entire import', t => {
  const { store, revision, publish, preview } = setup(t);
  publish('existing');
  const before = revision();
  const current = publish('review', { status: 'review' });
  const scope = { requestId: 'import', groupId: 'main', expectedStateRevision: current };
  const good = doc(item('new'));
  const stale = store.previewMemoryTransfer({ groupId: 'main', expectedStateRevision: before, document: good });
  assert.ok(!stale.ok && stale.code === 'CONFLICT');
  const late = store.importMemory({ ...scope, expectedStateRevision: before, document: good });
  assert.ok(!late.ok && late.code === 'CONFLICT');
  const foreign = store.importMemory({ ...scope, groupId: 'missing', document: good });
  assert.ok(!foreign.ok && foreign.code === 'NOT_FOUND');
  const forged = { ...scope, document: good, actor: 'manager' };
  const invalid = store.importMemory(forged);
  assert.ok(!invalid.ok && invalid.code === 'INVALID_INPUT');
  const tampered = store.importMemory({ ...scope, document: doc(item('new'), { ...item('b'), body: '  ' }) });
  assert.ok(!tampered.ok && tampered.code === 'INVALID_INPUT');
  const conflicts = doc(item('new'), item('existing'), item('review'));
  assert.deepEqual(preview('main', conflicts).conflicts, ['existing', 'review']);
  const duplicate = store.importMemory({ ...scope, document: conflicts });
  assert.ok(!duplicate.ok && duplicate.code === 'REVISION_CONFLICT');
  for (const document of [doc(), doc(item('a'), item('a')), doc(item('a', ['a'])),
    doc(item('a'), item('b', ['a', 'a'])), doc(item('a', ['existing'])),
    doc(item('independent'), item('a', ['b']), item('b', ['a']))]) {
    assert.ok(preview('main', document).invalid);
    const failed = store.importMemory({ ...scope, document });
    assert.ok(!failed.ok && failed.code === 'INVALID_INPUT');
  }
  assert.equal(revision(), current);
  assert.equal(ok(store.hasCommand(scope.requestId)).data, false);
  assert.equal(ok(store.listRevisions('main')).data.length, 2);
});

test('M09-06 batches exact historical conflicts in dependency order for both preview and commit', t => {
  const { db, store, publish, revision } = setup(t);
  publish('a');
  publish('z');
  publish('z', { baseSeq: 2 });
  ok(store.withdrawRevision({ requestId: 'withdraw', groupId: 'main', seq: 3 }));
  publish('foreign', { groupId: 'other' });
  const document = doc(item('a', ['z']), item('Z'), item('foreign'), item('z'),
    ...Array.from({ length: 96 }, (_, i) => item('key.' + i)));
  const input = { groupId: 'main', expectedStateRevision: revision(), document };
  const { calls, plans } = traceStatements(db);
  const reads = () => calls.filter(sql => /\brevisions\b/i.test(sql)).length;
  assert.deepEqual(ok(store.previewMemoryTransfer(input)).data.conflicts, ['z', 'a']);
  const previewReads = reads();
  const result = store.importMemory({ ...input, requestId: 'conflict' });
  assert.ok(!result.ok && result.code === 'REVISION_CONFLICT');
  assert.deepEqual([previewReads, reads() - previewReads], [1, 1]);
  assert.match(plans().flat().join('\n'), /revisions_by_subject .*group_id=\? AND subject=\?/);
});

test('M09-06 rejects sensitive content without reflecting it', t => {
  const { store, publish, preview, revision } = setup(t);
  for (const secret of ['sk-' + 'X'.repeat(30), 'Bearer ' + 'Y'.repeat(25), 'C:\\Users\\private\\repo',
    '/home/private/repo', 'file:///tmp/path', 'hidden\u202econtent']) {
    const document = doc({ ...item('x'), title: secret });
    const blocked = preview('other', document);
    assert.ok(blocked.invalid && !JSON.stringify(blocked).includes(secret));
    const rejected = store.importMemory({
      requestId: 'unsafe', groupId: 'other', expectedStateRevision: revision(), document
    });
    assert.ok(!rejected.ok && !JSON.stringify(rejected).includes(secret));
  }
  publish('credential', { body: 'api_key=syntheticSecretValue12345' });
  const result = preview('main');
  assert.ok(result.invalid && !JSON.stringify(result).includes('syntheticSecret'));
});

test('M09-06 HTTP routes transfer, while local paths and credentials block the exact input item', t => {
  const { publish, preview } = setup(t);
  const route = { ...item('routes'), body: 'GET /users/{id}\nPOST /data/v1\nDELETE /users/:id\nGET /data/users/all' };
  publish(route.subject, { body: route.body });
  assert.deepEqual(preview('main').document, doc(route));
  assert.deepEqual(preview('other', doc(route)).document, doc(route));
  for (const path of ['/usr/local/private/config', '/projects/private/.env', '/workspaces/customer/repo',
    '//server/team/file', '%APPDATA%\\private', '$env:USERPROFILE\\private', 'GET /Users/alice/private',
    'GET /home/private/repo', 'GET /users/1?dir=/tmp/private', 'GET /data/v1 Bearer ' + 'X'.repeat(30)]) {
    const result = preview('other', doc(route, { ...item('hidden'), body: path }));
    assert.match(result.invalid ?? '', /第 2 条/);
    assert.deepEqual(result.document.items, []);
    assert.ok(!JSON.stringify(result).includes(path));
  }
  publish('hidden', { body: 'GET /users/1\nC:\\Users\\private\\file' });
  assert.match(preview('main').invalid ?? '', /第 2 条/);
});

test('M09-06 accepts 100 items and caps compact UTF-8 JSON independently of the item count', t => {
  assert.equal(maxTransferBytes, 512 * 1024);
  const full = setup(t, 100);
  const hundred = full.preview('main').document;
  assert.equal(hundred.items.length, 100);
  assert.ok(isMemoryTransfer(hundred) && !isMemoryTransfer(doc(...hundred.items, item('overflow'))));
  full.publish('overflow');
  assert.ok(full.preview('main').invalid);
  const large = setup(t);
  const document = doc();
  for (let i = 0; i < 60; i++) {
    const key = '约'.repeat(120) + i;
    large.publish(key, { requiresSeqs: document.items.map((_, index) => index + 1) });
    document.items.push(item(key, document.items.map(row => row.subject)));
    if (i === 49) {
      assert.ok(Buffer.byteLength(JSON.stringify(document)) > 64 * 1024);
      assert.ok(isMemoryTransfer(document));
      assert.deepEqual(large.preview('main').document, document);
    }
  }
  assert.ok(Buffer.byteLength(JSON.stringify(document)) > maxTransferBytes);
  assert.ok(!isMemoryTransfer(document));
  const overflow = large.preview('main');
  assert.match(overflow.invalid ?? '', /512 KiB/);
  assert.deepEqual(overflow.document.items, []);
});

test('M09-06 a failed dependency insert rolls back data, revision and idempotency ledger together', t => {
  const { db, store, revision } = setup(t);
  const input = { requestId: 'atomic', groupId: 'main', expectedStateRevision: revision(),
    document: doc(item('base'), item('next', ['base'])) };
  db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON revision_dependencies BEGIN SELECT RAISE(ABORT, 'stop'); END");
  assert.ok(!store.importMemory(input).ok);
  assert.equal(revision(), input.expectedStateRevision);
  assert.deepEqual(ok(store.listRevisions('main')).data, []);
  assert.equal(ok(store.hasCommand(input.requestId)).data, false);
  db.exec('DROP TRIGGER stop');
  assert.ok(!ok(store.importMemory(input)).replayed);
  assert.deepEqual(ok(store.getRevision('main', 2)).data.requiresSeqs, [1]);
});
