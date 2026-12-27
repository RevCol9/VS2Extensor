import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { CollaborationHostController } from '../src/collaboration/host/controller';
import { openCollaborationStore } from '../src/collaboration/storage/store';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

/** @param {import('node:test').TestContext} t */
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-memory-host-'));
  const entry = join(root, 'worker.cjs');
  const loader = createRequire(import.meta.url).resolve('tsx/cjs');
  await writeFile(entry, 'require(' + JSON.stringify(loader) + ');require(' +
    JSON.stringify(resolve('src/worker/collaboration-worker.ts')) + ');');
  const client = new CollaborationWorkerClient(entry);
  const workspace = { trusted: true, environmentId: 'local:test',
    roots: [{ id: 'root', label: 'root', scheme: 'file', fsPath: root }] };
  /** @type {{ afterQuery?: (op: string, projectId: string) => void | Promise<void>, onResolve?: () => Promise<void> }} */
  const hooks = {};
  const open = client.open.bind(client);
  client.open = async (...args) => {
    const result = await open(...args);
    if (!result.ok) return result;
    const { query, projectId } = result.data;
    result.data.query = async (...args) => {
      const reply = await query(...args);
      if (reply.ok) await hooks.afterQuery?.(args[0], projectId);
      return reply;
    };
    return result;
  };
  const host = new CollaborationHostController({
    workerClient: client, getWorkspaceState: () => workspace, getDataRoot: () => root,
    async pickMemoryFile() { return join(root, 'memory.json'); },
    async resolveRealPath(path) { await hooks.onResolve?.(); return path; },
    async writeClipboard() { assert.fail('Unexpected copy'); }
  });
  t.after(async () => {
    await host.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  host.bindView('view');
  let id = 0;
  /** @param {string} type @param {object} payload @param {number} [version] */
  async function send(type, payload, version, requestId = 'req-' + ++id) {
    const res = await host.handleRawMessage({ type: 'collab.' + type, protocol: 1, viewId: 'view', requestId,
      payload, ...(version === undefined ? {} : { expectedStateRevision: version }) });
    assert.ok(res);
    return res;
  }
  const created = await send('createGroup', { name: 'source' });
  assert.ok(created.ok && created.data && 'groupId' in created.data);
  const { groupId } = created.data;
  assert.ok(groupId);
  const published = await send('publish', { groupId, topic: 'api', subject: 'api', risk: 'normal',
    title: 'test', body: 'synthetic-needle' });
  assert.ok(published.ok);
  return { send, target: { groupId, seq: 1 }, version: published.stateRevision, workspace, hooks, client, host };
}

/** @param {import('../src/collaboration/host/types').CollabResponseMessage} reply @param {string} code */
function rejected(reply, code) {
  assert.ok(!reply.ok);
  assert.equal(reply.error.code, code);
  assert.ok(!('data' in reply));
}

test('M09 detail checks the optional version on every page and rechecks unversioned reads after realpath', async t => {
  const { send, target, version, hooks } = await setup(t);
  const next = { ...target, after: { name: 'Dev', id: 'm' }, limit: 1 };
  for (const payload of [target, next]) {
    assert.ok((await send('getRevision', payload)).ok);
    assert.ok((await send('getRevision', payload, version)).ok);
    rejected(await send('getRevision', payload, version - 1), 'CONFLICT');
  }
  hooks.afterQuery = op => {
    if (op === 'getRevision') hooks.onResolve = async () => {
      delete hooks.onResolve;
      assert.ok((await send('deleteContent', target, version)).ok);
    };
  };
  rejected(await send('getRevision', next), 'CONFLICT');
});

test('M09 opening a search hit drops a detail snapshot cleared by another window in transit', async t => {
  const { send, target, version, hooks, workspace } = await setup(t);
  hooks.afterQuery = async (op, projectId) => {
    if (op !== 'getRevision') return;
    const peer = await openCollaborationStore({ dataRoot: workspace.roots[0].fsPath, projectId });
    assert.ok(peer.ok);
    try {
      assert.ok(peer.store.deleteRevisionContent({ ...target, requestId: 'clear', expectedStateRevision: version }).ok);
    } finally {
      peer.store.close();
    }
  };
  rejected(await send('getRevision', target, version), 'CONFLICT');
});

test('M09 rejects a changed trust boundary without waiting for a workspace event', async t => {
  const { send, target, version, hooks, workspace } = await setup(t);
  hooks.afterQuery = op => {
    if (op === 'searchRevisions') workspace.trusted = false;
  };
  rejected(await send('searchRevisions', { groupId: target.groupId, query: 'needle', status: 'active' }, version),
    'INVALID_VIEW');
});

test('M09 discards an export preview when trust changes during the final version read', async t => {
  const { send, target, version, hooks, workspace } = await setup(t);
  hooks.afterQuery = op => {
    if (op === 'getStateRevision') workspace.trusted = false;
  };
  rejected(await send('previewMemoryTransfer', { groupId: target.groupId, direction: 'export' }, version),
    'INVALID_VIEW');
});

for (const change of ['view', 'connection', 'root']) {
  test('M09 rejects a changed ' + change + ' while the final state check is in flight', async t => {
    const { send, target, version, hooks, host, client, workspace } = await setup(t);
    hooks.afterQuery = async op => {
      if (op !== 'getStateRevision') return;
      if (change === 'view') host.bindView('other');
      if (change === 'connection') await client.close();
      if (change === 'root') workspace.roots[0].id = 'other';
    };
    rejected(await send('getRevisionDiff', target, version), 'INVALID_VIEW');
  });
}

test('M09 a lost label reply can be replayed only while the normalized labels still match', async t => {
  const { send, target, version } = await setup(t);
  const labels = { ...target, category: ' Cafe\u0301 ', favorite: true, tags: [' API ', 'api', 'Edge'] };
  const retry = () => send('saveRevisionLabels', labels, version, 'retry');
  assert.ok((await retry()).ok);
  const unrelated = await send('createGroup', { name: 'other' });
  assert.ok(unrelated.ok);
  const replay = await retry();
  assert.ok(replay.ok);
  assert.deepEqual(replay.data, target);
  assert.equal(replay.stateRevision, unrelated.stateRevision);
  const changed = await send('saveRevisionLabels', { ...labels, tags: ['Edge', 'API'] }, replay.stateRevision);
  assert.ok(changed.ok);
  rejected(await retry(), 'CONFLICT');
  assert.ok((await send('deleteContent', target, changed.stateRevision)).ok);
  rejected(await retry(), 'NOT_FOUND');
});
