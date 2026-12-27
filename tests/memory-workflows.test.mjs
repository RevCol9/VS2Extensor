import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { CollaborationHostController } from '../src/collaboration/host/controller';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

/** @param {import('node:test').TestContext} t */
async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-memory-'));
  const workspace = { trusted: true, environmentId: 'local:test',
    roots: [{ id: 'one', label: 'one', scheme: 'file', fsPath: root }] };
  const file = join(root, 'memory.json');
  const picker = {
    /** @returns {Promise<string | undefined>} */
    async pick() { return file; }
  };
  let revision = 0, id = 0, now = 100;
  const host = new CollaborationHostController({
    workerClient: new CollaborationWorkerClient(resolve('dist/collaboration-worker.cjs')),
    getWorkspaceState: () => workspace, getDataRoot: () => root,
    pickMemoryFile: () => picker.pick(), now: () => now,
    async writeClipboard() { assert.fail('Memory operations must not change the clipboard'); }
  });
  t.after(async () => {
    await host.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  host.bindView('view');
  /** @param {string} type @param {object} payload @param {number} [version] @param {string} [requestId] */
  async function send(type, payload, version = revision, requestId = 'req-' + (++id)) {
    const res = await host.handleRawMessage({ protocol: 1, type: 'collab.' + type, viewId: 'view',
      requestId, expectedStateRevision: version, payload });
    assert.ok(res);
    if (res.ok && type !== 'cancelMemoryTransfer') revision = res.stateRevision;
    return res;
  }
  /** @param {string} type @param {object} payload */
  async function run(type, payload) {
    const res = await send(type, payload);
    if (!res.ok) assert.fail(type + ': ' + res.error.code + ' ' + res.error.message);
    assert.ok(res.data);
    return res.data;
  }
  /** @param {string} name */
  async function group(name) {
    const data = await run('createGroup', { name });
    assert.ok('groupId' in data);
    return data.groupId;
  }
  const groupId = await group('source');
  const base = { groupId, title: '参数', body: 'nms_iou_threshold = 0.45', risk: 'normal', topic: 'api', subject: 'nms' };
  await run('publish', base);
  await run('publish', { ...base, title: '回归测试', subject: 'boxes', body: '检查输出', topic: 'test', requiresSeqs: [1] });
  return { file, picker, send, run, groupId, group, base, expire() { now += 600_000; } };
}

test('M09 Host combines label filters, compares revisions and navigates downstream without changing receipts', async t => {
  const { run, send, groupId, base } = await project(t);
  const target = { groupId, seq: 2 };
  const labels = { category: '检测', favorite: true, tags: ['API', 'Edge'] };
  await run('saveRevisionLabels', { ...target, ...labels });
  assert.deepEqual(await run('getRevisionLabels', target), { labels });
  for (const query of ['', '检查输出']) {
    const page = await run('searchRevisions', { groupId, status: 'active', query,
      labels: { ...labels, tags: ['api', 'edge'] } });
    assert.ok('search' in page);
    assert.deepEqual(page.search.items.map(hit => hit.seq), [2]);
  }
  const misses = await run('searchRevisions', { groupId, status: 'all', query: '参数', labels });
  assert.deepEqual(misses, { search: { items: [] } });
  const up = await run('getRevisionGraph', { ...target, direction: 'up' });
  assert.ok('graph' in up);
  assert.deepEqual(up.graph.items.map(row => row.seq), [1]);
  await run('publish', { ...base, baseSeq: 1, body: 'nms_iou_threshold = 0.50' });
  const diff = await run('getRevisionDiff', { groupId, seq: 3 });
  assert.ok('diff' in diff && diff.diff.before?.seq === 1 && diff.diff.after.seq === 3);
  const impact = await run('getRevisionImpact', { groupId, seq: 3 });
  assert.ok('impact' in impact);
  assert.deepEqual(impact.impact.items.map(row => row.seq), [2]);
  const stale = await send('getRevisionDiff', { groupId, seq: 3 }, 0);
  assert.ok(!stale.ok && stale.error.code === 'CONFLICT');
  for (const op of ['getRevisionDiff', 'getRevisionLabels', 'getRevisionGraph', 'getRevisionImpact']) {
    const invalid = await send(op, { ...target, expectedStateRevision: 0, memberId: 'spoof' });
    assert.ok(!invalid.ok && invalid.error.code === 'INVALID_INPUT');
  }
});

test('M09 Host exports only an approved snapshot and imports the preview, not a changed file', async t => {
  const { file, groupId, run, send, group } = await project(t);
  const out = { groupId, direction: 'export' };
  const page = await run('previewMemoryTransfer', out);
  assert.ok('transfer' in page && page.transfer.previewId);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const confirm = { ...out, previewId: page.transfer.previewId };
  assert.deepEqual(await run('confirmMemoryTransfer', confirm), { transferred: 2 });
  assert.ok(!(await send('confirmMemoryTransfer', confirm)).ok);
  const bytes = await readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(bytes), page.transfer.document);
  const dest = await group('dest');
  const into = { groupId: dest, direction: 'import' };
  const preview = await run('previewMemoryTransfer', into);
  assert.ok('transfer' in preview && preview.transfer.previewId);
  assert.deepEqual(await run('listRevisions', { groupId: dest }), { revisions: [] });
  await writeFile(file, bytes.replace('0.45', '0.99'));
  assert.deepEqual(await run('confirmMemoryTransfer', { ...into, previewId: preview.transfer.previewId }), { transferred: 2 });
  const hit = await run('searchRevisions', { groupId: dest, query: '0.45', status: 'active' });
  assert.ok('search' in hit && hit.search.items.length === 1);
  const graph = await run('getRevisionGraph', { groupId: dest, seq: 2, direction: 'up' });
  assert.ok('graph' in graph && graph.graph.items[0].seq === 1);
  const conflict = await run('previewMemoryTransfer', into);
  assert.ok('transfer' in conflict && conflict.transfer.conflicts.length && !conflict.transfer.previewId);
});

test('M09 rejects forged, cancelled, expired and stale file operations without overwriting files', async t => {
  const { file, groupId, run, send, picker, expire } = await project(t);
  const out = { groupId, direction: 'export' };
  const into = { ...out, direction: 'import' };
  for (const extra of [{ path: file }, { document: {} }, { previewId: 'x' }, { direction: 'save' }]) {
    const res = await send('previewMemoryTransfer', { ...out, ...extra });
    assert.ok(!res.ok && res.error.code === 'INVALID_INPUT');
  }
  await writeFile(file, 'private-malformed');
  const bad = await send('previewMemoryTransfer', into);
  assert.ok(!bad.ok && !JSON.stringify(bad).includes('private-malformed'));
  const approve = async () => {
    const data = await run('previewMemoryTransfer', out);
    assert.ok('transfer' in data && data.transfer.previewId);
    return { ...out, previewId: data.transfer.previewId };
  };
  const expired = await approve();
  expire();
  assert.ok(!(await send('confirmMemoryTransfer', expired)).ok);
  const collision = await send('confirmMemoryTransfer', await approve());
  assert.ok(!collision.ok);
  assert.equal(await readFile(file, 'utf8'), 'private-malformed');
  picker.pick = async () => undefined;
  assert.deepEqual(await run('previewMemoryTransfer', into), { cancelled: true });
  const next = file + '.json';
  picker.pick = async () => {
    await run('deleteContent', { groupId, seq: 2 });
    return next;
  };
  const stale = await send('confirmMemoryTransfer', await approve());
  assert.ok(!stale.ok);
  await assert.rejects(readFile(next), { code: 'ENOENT' });
});

test('M09 Host revokes only the specified export or import preview', async t => {
  const { send, run, groupId, group, file } = await project(t);
  const out = { groupId, direction: 'export' };
  const first = await send('previewMemoryTransfer', out);
  assert.ok(first.ok && first.data && 'transfer' in first.data && first.data.transfer.previewId);
  const cancel = { previewRequestId: first.requestId };
  for (const payload of [{}, { ...cancel, groupId }, { previewRequestId: '' }]) {
    const bad = await send('cancelMemoryTransfer', payload);
    assert.ok(!bad.ok && bad.error.code === 'INVALID_INPUT');
  }
  assert.ok((await send('cancelMemoryTransfer', cancel)).ok);
  const replay = await send('confirmMemoryTransfer', { ...out, previewId: first.data.transfer.previewId });
  assert.ok(!replay.ok && replay.error.code === 'PREVIEW_STALE');
  await assert.rejects(readFile(file), { code: 'ENOENT' });

  const next = await run('previewMemoryTransfer', out);
  assert.ok('transfer' in next && next.transfer.previewId);
  assert.ok((await send('cancelMemoryTransfer', cancel)).ok);
  assert.deepEqual(await run('confirmMemoryTransfer', { ...out, previewId: next.transfer.previewId }), { transferred: 2 });

  const into = { groupId: await group('destination'), direction: 'import' };
  const preview = await send('previewMemoryTransfer', into);
  assert.ok(preview.ok && preview.data && 'transfer' in preview.data && preview.data.transfer.previewId);
  assert.ok((await send('cancelMemoryTransfer', { previewRequestId: preview.requestId })).ok);
  const retry = await send('confirmMemoryTransfer', { ...into, previewId: preview.data.transfer.previewId });
  assert.ok(!retry.ok && retry.error.code === 'PREVIEW_STALE');
  assert.deepEqual(await run('listRevisions', { groupId: into.groupId }), { revisions: [] });
});

test('M09 Host handles cancellation before resolving the project without opening the picker', async t => {
  const { send, groupId, picker } = await project(t);
  let picks = 0;
  picker.pick = async () => { picks++; return undefined; };
  const pending = send('previewMemoryTransfer', { groupId, direction: 'import' }, undefined, 'pending-preview');
  const stop = await send('cancelMemoryTransfer', { previewRequestId: 'pending-preview' });
  const preview = await pending;
  assert.ok(stop.ok && preview.ok && preview.requestId === 'pending-preview');
  assert.deepEqual(preview.data, { cancelled: true });
  assert.equal(picks, 0);
});
