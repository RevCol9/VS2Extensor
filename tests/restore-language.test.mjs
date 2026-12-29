import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RestorePreviewStore } from '../src/collaboration/host/restore-previews';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

const message = { protocol: /** @type {const} */ (1), viewId: 'view', requestId: 'prepare' };

/** @param {import('node:test').TestContext} t */
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'extensor-language-'));
  const projectId = 'a'.repeat(64);
  const client = new CollaborationWorkerClient(resolve('dist/collaboration-worker.cjs'));
  t.after(async () => { await client.dispose(); await rm(dir, { recursive: true, force: true }); });
  const result = await client.open(dir, projectId);
  assert.ok(result.ok);
  const connection = result.data;
  assert.ok((await connection.mutate('createGroup', { id: 'g', name: 'Team' })).ok);
  assert.ok((await connection.mutate('createSession', {
    id: 'source', name: 'Source', agent: 'Codex', role: '数据核对'
  })).ok);
  assert.ok((await connection.mutate('saveProfile', {
    id: 'source', rules: 'Private rule', workNote: 'Private draft'
  })).ok);
  assert.ok((await connection.mutate('joinGroup', {
    groupId: 'g', membershipId: 'm', sessionId: 'source', topics: ['api'], joinedAtMs: 1
  })).ok);
  assert.ok((await connection.mutate('saveSessionBlockers', {
    sessionId: 'source', savedAtMs: 2,
    blockers: [{ id: 'item', text: 'Check the units', createdEpoch: 0, lastTouchedEpoch: 0, status: 'open' }]
  })).ok);
  const writes = /** @type {string[]} */ ([]);
  let id = 0;
  const store = new RestorePreviewStore(Date.now, () => String(++id), async text => { writes.push(text); }, 'en');
  return { store, ctx: { connection, projectId }, writes };
}

test('English restore localizes the measured text, keeps user content and copies the verified preview exactly', async t => {
  const { store, ctx, writes } = await setup(t);
  const { connection } = ctx;
  const secret = 'sk-proj-' + 'x'.repeat(32);
  for (const seq of [1, 2, 3]) {
    assert.ok((await connection.mutate('publishRevision', {
      groupId: 'g', sourceMemberId: 'm', topic: 'api', subject: 'choice-' + seq, title: 'Title ' + seq,
      body: 'Body ' + seq + ' ' + secret, risk: 'normal', status: 'active', publishedAtMs: 3 + seq,
      ...(seq === 2 ? { requiresSeqs: [1] } : {})
    })).ok);
  }
  assert.ok((await connection.mutate('withdrawRevision', { groupId: 'g', seq: 3 })).ok);
  const request = { ...message, type: /** @type {const} */ ('collab.restorePreview'), payload: { sessionId: 'source' } };
  const first = await store.createRestorePreview(request, ctx);
  assert.ok(first.ok && first.data && 'includedRestoreSeqs' in first.data);
  const preview = first.data;
  assert.deepEqual(preview.includedRestoreSeqs, [1, 2]);
  assert.match(preview.text, /Target session.*Source.*数据核对/);
  assert.match(preview.text, /Private rule[\s\S]*Private draft[\s\S]*Check the units/);
  assert.match(preview.text, /withdrawn/i);
  assert.doesNotMatch(preview.text.replaceAll('数据核对', ''), /\p{Script=Han}|Body 3|sk-proj-/u);
  assert.doesNotMatch(JSON.stringify([preview.omissions, preview.warnings]), /\p{Script=Han}|Body 3/u);
  assert.equal(preview.byteLength, Buffer.byteLength(preview.text));
  assert.equal(preview.breakdown?.reduce((n, part) => n + part.byteLength, 0), preview.byteLength);
  const copied = await store.copyRestorePreview({
    ...message, requestId: 'copy', type: 'collab.copyRestore', payload: { previewId: preview.previewId }
  }, ctx);
  assert.ok(copied.ok && copied.data && 'digest' in copied.data);
  assert.equal(copied.data.digest, preview.digest);
  assert.deepEqual(writes, [preview.text]);
});

test('English handoff keeps private fields out, verifies the translated budget and creates the previewed target', async t => {
  const { store, ctx, writes } = await setup(t);
  const payload = { sourceSessionId: 'source', targetMode: /** @type {const} */ ('new'),
    targetAgent: 'Claude Code', targetRole: 'Reviewer' };
  const request = { ...message, type: /** @type {const} */ ('collab.handoffPreview'), payload };
  const first = await store.createHandoffPreview(request, ctx);
  assert.ok(first.ok && first.data && 'reviewableRevisions' in first.data);
  const preview = first.data;
  assert.equal(preview.targetName, 'Source (continuation)');
  assert.match(preview.text, /Source.*数据核对/);
  assert.match(preview.text, /Open blockers.*3 generations without an update/);
  assert.doesNotMatch(preview.text.replaceAll('数据核对', ''), /\p{Script=Han}|Private rule|Private draft/u);
  assert.equal(preview.omissions[0].reason, 'PRIVATE_NOT_SELECTED');
  assert.match(preview.omissions[0].message, /private work note/i);
  const limited = await store.createHandoffPreview({
    ...request, payload: { ...payload, budgetTokens: (preview.requiredTokens ?? 0) - 1 }
  }, ctx);
  assert.ok(limited.ok && limited.data && 'reviewableRevisions' in limited.data);
  assert.equal(limited.data.status, 'CONTEXT_REQUIRED_OVERFLOW');
  assert.equal(limited.data.text, '');
  const execute = (/** @type {string} */ previewId) => store.executeHandoff({
    ...message, type: 'collab.executeHandoff', requestId: 'new-target', payload: { previewId }
  }, ctx);
  const blocked = await execute(limited.data.previewId);
  assert.ok(!blocked.ok && blocked.error.code === 'PREVIEW_STALE');
  assert.match(blocked.error.message, /preview/i);
  assert.deepEqual(writes, []);
  const handedOff = await execute(preview.previewId);
  assert.ok(handedOff.ok && handedOff.data && 'createdNewSession' in handedOff.data);
  assert.equal(handedOff.data.targetName, preview.targetName);
  assert.equal(handedOff.data.digest, preview.digest);
  assert.deepEqual(writes, [preview.text]);
});
