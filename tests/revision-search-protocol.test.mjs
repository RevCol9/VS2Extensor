import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { CollaborationHostController } from '../src/collaboration/host/controller';
import { decodeCollabRequest } from '../src/collaboration/host/protocol';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { createLineDiagnosticsSink } from '../src/shared/diagnostics';

const payload = { groupId: 'g', query: 'needle_x7', status: 'active' };
const request = { protocol: 1, type: 'collab.searchRevisions', viewId: 'view', requestId: 'find',
  expectedStateRevision: 0, payload };
const after = { rank: 4, seq: 2 };
const privateText = /needle_x7|snippet_x7/;
const malformed = [
  { groupId: '' }, { query: '' }, { query: ' 　' }, { query: 'a\tb' }, { query: 'a\0b' },
  { query: '😀'.repeat(65) }, { query: 'a b c d e f g h i' }, { query: { match: '*' } },
  { status: undefined }, { status: 'withdrawn' }, { topic: '' }, { topic: 'all' },
  { limit: 0 }, { limit: 101 }, { offset: 1 }, { beforeSeq: 1 }, { after: null },
  { after: { seq: 1 } }, { after: { ...after, rank: -1 } }, { after: { ...after, rank: 5 } },
  { after: { ...after, rank: 1.5 } }, { after: { ...after, seq: 0 } }, { after: { ...after, seq: 1.5 } },
  { after: { ...after, groupId: 'other' } }, { after: { seq: 1, membershipId: 'm' } },
  { membershipId: 'm' }, { sessionId: 's' }, { actor: 'manager' }, { projectId: 'other' },
  { requestId: 'id' }, { bindingId: 'b' }, { generation: 1 }, { callId: 1 }, { snippet: 'snippet_x7' }
];

test('M09-01 search only accepts literal queries and the envelope revision', () => {
  for (const extra of [{}, { query: '😀'.repeat(64), status: 'all', topic: 'api', after, limit: 100 },
    { query: '  接口 "OR"* %_  ', after: { rank: 0, seq: 1 } }]) {
    const message = { ...request, payload: { ...payload, ...extra } };
    assert.deepEqual(decodeCollabRequest(message, 'view'), { ok: true, request: message });
  }
  for (const extra of [{ expectedStateRevision: undefined }, { expectedStateRevision: -1 }, { projectId: 'other' },
    ...[...malformed, { expectedStateRevision: 0 }, { expectedStateRevision: undefined }]
      .map(fields => ({ payload: { ...payload, ...fields } }))]) {
    const result = decodeCollabRequest({ ...request, ...extra }, 'view');
    assert.ok(!result.ok && result.error.code === 'INVALID_INPUT');
    assert.doesNotMatch(JSON.stringify(result), privateText);
  }
  const old = decodeCollabRequest(request, 'new');
  assert.ok(!old.ok && old.error.code === 'INVALID_VIEW');
});

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-search-'));
  const entry = join(root, 'worker.cjs');
  const loader = createRequire(import.meta.url).resolve('tsx/cjs');
  await writeFile(entry, 'require(' + JSON.stringify(loader) + ');require(' +
    JSON.stringify(resolve('src/worker/collaboration-worker.ts')) + ');');
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, entry };
}

test('M09-01 raw Worker rejects forged envelopes, identities, payloads and writes', async t => {
  const { root, entry } = await fixture(t);
  const worker = new Worker(entry);
  let callId = 0;
  /** @param {object} message */
  async function send(message) {
    worker.postMessage({ generation: 1, callId: ++callId, ...message });
    const [reply] = await once(worker, 'message');
    assert.equal(reply.callId, callId);
    return reply.result;
  }
  try {
    assert.ok((await send({ type: 'open', dataRoot: root, projectId: 'a'.repeat(64) })).ok);
    const created = await send({ type: 'mutate', operation: 'createGroup', requestId: 'create',
      payload: { id: 'g', name: 'group' } });
    assert.ok(created.ok);
    const query = { ...payload, expectedStateRevision: created.stateRevision };
    const command = { type: 'query', operation: 'searchRevisions', payload: query };
    assert.deepEqual((await send(command)).data, { items: [] });
    for (const extra of [{ requestId: 'id' }, { actor: 'manager' }, { generation: 2 }, { projectId: 'other' },
      { expectedStateRevision: 1 }, { type: 'mutate', requestId: 'write' },
      ...[...malformed, { expectedStateRevision: undefined }, { expectedStateRevision: -1 }]
        .map(fields => ({ payload: { ...query, ...fields } }))]) {
      const result = await send({ ...command, ...extra });
      assert.ok(!result.ok && result.code === 'INVALID_INPUT' && !('data' in result));
      assert.doesNotMatch(JSON.stringify(result), privateText);
    }
    await send({ type: 'close', generation: 2 });
  } finally {
    await worker.terminate();
  }
});

test('M09-01 Host pages locators, reopens details and suppresses stale snippets and diagnostics', async t => {
  const { root, entry } = await fixture(t);
  const lines = /** @type {string[]} */ ([]);
  const diagnostics = createLineDiagnosticsSink(line => lines.push(line));
  const client = new CollaborationWorkerClient(entry, { diagnostics });
  const workspace = { trusted: false, environmentId: 'local:test',
    roots: [{ id: 'one', label: 'one', scheme: 'file', fsPath: root }] };
  const host = new CollaborationHostController({
    diagnostics, workerClient: client, getWorkspaceState: () => workspace, getDataRoot: () => root,
    async writeClipboard() { assert.fail('Search is read-only'); }
  });
  let id = 0;
  /** @param {string} type @param {object} data @param {number} [expectedStateRevision] */
  async function send(type, data, expectedStateRevision) {
    const reply = await host.handleRawMessage({ ...request, type, requestId: 'r' + ++id,
      payload: data, expectedStateRevision });
    assert.ok(reply);
    return reply;
  }
  const open = client.open.bind(client);
  let onResult = async () => {};
  client.open = async (...args) => {
    const result = await open(...args);
    if (!result.ok) return result;
    const { query } = result.data;
    result.data.query = async (...args) => {
      const reply = await query(...args);
      if (args[0] === 'searchRevisions' && reply.ok) await onResult();
      return reply;
    };
    return result;
  };
  try {
    host.bindView('view');
    const denied = await send(request.type, payload, 0);
    assert.ok(!denied.ok && denied.error.code === 'UNTRUSTED');
    workspace.trusted = true;
    host.bindView('view');
    const group = await send('collab.createGroup', { name: 'group' });
    assert.ok(group.ok && group.data && 'groupId' in group.data);
    const { groupId } = group.data;
    const item = { groupId, title: '接口', topic: 'api', risk: 'normal', body: 'needle_x7 snippet_x7' };
    assert.ok((await send('collab.publish', { ...item, subject: 'first' })).ok);
    const saved = await send('collab.publish', { ...item, subject: 'second', requiresSeqs: [1] });
    assert.ok(saved.ok);
    const version = saved.stateRevision;
    const filter = { ...payload, groupId, topic: 'api', limit: 1 };
    const page = await send(request.type, filter, version);
    assert.ok(page.ok && page.data && 'search' in page.data && page.data.search.nextCursor);
    const hit = page.data.search.items[0];
    assert.equal(hit.seq, 2);
    assert.equal(hit.groupId, groupId);
    assert.match(hit.snippet ?? '', /needle_x7/);
    assert.ok(!('body' in hit) && !('requiresSeqs' in hit) && !('authorMembershipId' in hit));
    const next = await send(request.type, { ...filter, after: page.data.search.nextCursor }, version);
    assert.ok(next.ok && next.data && 'search' in next.data);
    assert.deepEqual(next.data.search.items.map(row => row.seq), [1]);
    const target = { groupId, seq: hit.seq };
    const detail = await send('collab.getRevision', target, version);
    assert.ok(detail.ok && detail.stateRevision === version && detail.data && 'revision' in detail.data);
    assert.equal(detail.data.revision.body, item.body);
    assert.deepEqual(detail.data.revision.requiresSeqs, [1]);

    let current = version;
    onResult = async () => {
      const cleared = await send('collab.deleteContent', target, version);
      assert.ok(cleared.ok);
      current = cleared.stateRevision;
    };
    for (const stale of [await send(request.type, filter, version), await send(request.type, filter, version)]) {
      assert.ok(!stale.ok && stale.error.code === 'CONFLICT' && !('data' in stale));
      assert.doesNotMatch(JSON.stringify(stale), privateText);
    }
    onResult = async () => {
      workspace.roots[0].id = 'two';
      host.invalidateEnvironment();
    };
    const late = await send(request.type, filter, current);
    assert.ok(!late.ok && late.error.code === 'INVALID_VIEW' && !('data' in late));
    assert.ok(lines.length);
    assert.doesNotMatch(JSON.stringify([late, lines]), privateText);
  } finally {
    await host.dispose();
  }
});
