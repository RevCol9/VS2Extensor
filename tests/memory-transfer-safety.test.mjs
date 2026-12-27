import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isLocalJsonPath, MemoryTransfers } from '../src/collaboration/host/memory-transfers';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { projectId, seed } from './fixtures/collaboration-scale.mjs';

/** @param {import('node:test').TestContext} t */
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-transfer-'));
  const file = join(root, 'memory.json');
  const db = new DatabaseSync(':memory:');
  const store = new CollaborationStore(db, projectId, ':memory:');
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  seed(db, { name: 'transfer', members: 1, revisions: 1, active: 1 });
  const hooks = { path: file, now: 0, connected: true, current: async () => true, afterRead() {}, afterPreview() {} };
  const transfers = new MemoryTransfers(() => hooks.now, randomUUID, async () => hooks.path);
  const connection = {
    projectId, databasePath: store.databasePath, invalidated: new AbortController().signal, isActive: () => hooks.connected,
    /** @param {import('../src/collaboration/storage/worker-protocol').QueryArgs} args */
    async query(...args) {
      const [op, input] = args;
      if (op === 'previewMemoryTransfer') {
        const preview = store.previewMemoryTransfer(input);
        hooks.afterPreview();
        return preview;
      }
      assert.equal(op, 'getStateRevision');
      const latest = store.getStateRevision();
      hooks.afterRead();
      return latest;
    },
    /** @param {import('../src/collaboration/storage/worker-protocol').MutationArgs} args */
    async mutate(...args) {
      const [op, input, requestId] = args;
      assert.equal(op, 'importMemory');
      assert.ok(requestId);
      return store.importMemory({ ...input, requestId });
    }
  };
  const active = { projectId, rootId: 'root', rootLabel: 'Root', rootFsPath: root, dataRoot: root,
    connection: /** @type {import('../src/collaboration/storage/worker-client').ProjectConnection} */ (connection) };
  /** @param {'import'|'export'} direction @param {string} requestId @param {string} [previewId] */
  function send(direction, requestId, previewId, binding = active) {
    const scope = { protocol: /** @type {const} */ (1), viewId: 'view', requestId, expectedStateRevision: 0 };
    const target = { direction, groupId: direction === 'import' ? 'other' : 'main' };
    return transfers.handle(previewId
      ? { ...scope, type: 'collab.confirmMemoryTransfer', payload: { ...target, previewId } }
      : { ...scope, type: 'collab.previewMemoryTransfer', payload: target }, binding, {
        sameProject: () => hooks.current(), isCurrent: () => true
      });
  }
  /** @param {'import'|'export'} direction @param {string} requestId */
  async function approve(direction, requestId) {
    const reply = await send(direction, requestId);
    assert.ok(reply.ok && reply.data && 'transfer' in reply.data && reply.data.transfer.previewId);
    return reply.data.transfer.previewId;
  }
  const clearBody = () => assert.ok(store.deleteRevisionContent({ requestId: 'clear', groupId: 'main', seq: 1 }).ok);
  return { root, file, hooks, active, transfers, store, send, approve, clearBody };
}

/** @param {import('../src/collaboration/host/types').CollabResponseMessage} response */
function stale(response) {
  assert.ok(!response.ok && response.error.code === 'PREVIEW_STALE');
  assert.ok(!JSON.stringify(response).includes('detail-1'));
}

test('M09-06 clearing a body during the final project check invalidates the preview', async t => {
  const { hooks, send, clearBody } = await setup(t);
  hooks.afterPreview = () => { hooks.current = async () => { clearBody(); return true; }; };
  stale(await send('export', 'preview'));
});

test('M09-06 revoke in-flight and issued approvals without disturbing a newer preview', async t => {
  const { transfers, send, approve, store, active, hooks } = await setup(t);
  assert.ok((await send('export', 'save', await approve('export', 'out'))).ok);
  const pending = send('import', 'selecting');
  transfers.cancel('view', 'selecting');
  stale(await pending);
  const old = await approve('import', 'old');
  transfers.cancel('view', 'old');
  stale(await send('import', 'replay', old));
  const current = await approve('import', 'new');
  transfers.cancel('view', 'old');
  transfers.cancel('another-view', 'new');
  stale(await send('import', 'old-again', old));
  stale(await send('import', 'rebound', current, { ...active, connection: { ...active.connection } }));
  hooks.afterRead = () => transfers.cancel('view', 'new');
  stale(await send('import', 'late', current));
  const before = store.getStateRevision();
  assert.ok(before.ok && before.data === 0);
  const fresh = await approve('import', 'fresh');
  transfers.cancel('view', 'new');
  transfers.cancel('another-view', 'fresh');
  assert.ok((await send('import', 'apply', fresh)).ok);
  const after = store.getStateRevision();
  assert.ok(after.ok && after.data === 1);
});

test('M09-06 revalidate after staging and discard unpublished data on every invalidation', async t => {
  for (const change of ['clear', 'cancel', 'expire', 'disconnect', 'switch']) {
    const { root, hooks, transfers, send, approve, clearBody } = await setup(t);
    const ticket = await approve('export', 'out');
    let staged = false;
    hooks.current = async () => {
      const [temp] = await readdir(root);
      if (!temp) return true;
      assert.match(temp, /\.tmp$/);
      assert.match(await readFile(join(root, temp), 'utf8'), /detail-1/);
      staged = true;
      if (change === 'clear') clearBody();
      if (change === 'cancel') hooks.afterRead = () => transfers.cancel('view', 'out');
      if (change === 'expire') hooks.afterRead = () => { hooks.now = 300_000; };
      if (change === 'disconnect') hooks.afterRead = () => { hooks.connected = false; };
      return change !== 'switch';
    };
    stale(await send('export', 'save', ticket));
    assert.ok(staged, change);
    assert.deepEqual(await readdir(root), []);
  }
});

test('M09-06 publication cannot replace a file created during export or leave staging files', async t => {
  const { root, file, hooks, send, approve } = await setup(t);
  const ticket = await approve('export', 'out');
  hooks.current = async () => {
    if ((await readdir(root)).some(name => name.endsWith('.tmp'))) await writeFile(file, 'original', { flag: 'wx' });
    return true;
  };
  const result = await send('export', 'save', ticket);
  assert.ok(!result.ok && result.error.code === 'STORAGE_IO');
  assert.deepEqual(await readdir(root), ['memory.json']);
  assert.equal(await readFile(file, 'utf8'), 'original');
});

test('M09-06 unsupported hard links fail closed and remove the staged file', async t => {
  const { root, send, approve } = await setup(t);
  const ticket = await approve('export', 'out');
  const link = t.mock.method(fs, 'link', async () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }); });
  syncBuiltinESMExports();
  try {
    const result = await send('export', 'save', ticket);
    assert.equal(link.mock.callCount(), 1);
    assert.ok(!result.ok && result.error.code === 'STORAGE_IO');
    assert.deepEqual(await readdir(root), []);
  } finally {
    link.mock.restore();
    syncBuiltinESMExports();
  }
});

test('M09-06 reject shares, devices and alternate streams before file operations', async t => {
  const { root, file, hooks, send, approve } = await setup(t);
  assert.ok(isLocalJsonPath(file));
  for (const path of ['relative.json', '//server/share/out.json', '\\\\server\\share\\out.json',
    '\\\\?\\C:\\out.json', '\\\\.\\C:\\out.json', 'C:\\nul.json', 'C:\\source:transfer.json']) {
    assert.equal(isLocalJsonPath(path), false);
  }
  await writeFile(file, 'original', { flag: 'wx' });
  hooks.path = process.platform === 'win32' ? file + ':transfer.json' : join(root, 'bad.txt');
  const result = await send('export', 'save', await approve('export', 'out'));
  assert.ok(!result.ok && result.error.code === 'INVALID_INPUT');
  await assert.rejects(readFile(hooks.path), { code: 'ENOENT' });
  const read = await send('import', 'in');
  assert.ok(!read.ok && read.error.code === 'INVALID_INPUT');
  assert.equal(await readFile(file, 'utf8'), 'original');
});
