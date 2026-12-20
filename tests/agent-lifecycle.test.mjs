import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { normalizeLifecycleEvent } from '../src/collaboration/adapters/lifecycle';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

const projectId = 'a'.repeat(64);
const sessionId = 'profile-a';
const source = {
  adapterId: 'codex', environmentId: 'local:' + process.platform, installationId: 'install',
  nativeSessionId: 'private-thread', nativeAgentId: null
};

/** @param {import('node:test').TestContext} t */
async function setup(t) {
  const rootFsPath = await mkdtemp(join(tmpdir(), 'extensor-lifecycle-'));
  const client = new CollaborationWorkerClient(resolve('dist/collaboration-worker.cjs'));
  t.after(async () => {
    await client.dispose();
    await rm(rootFsPath, { recursive: true, force: true, maxRetries: 5 });
  });
  const opened = await client.open(rootFsPath, projectId);
  assert.ok(opened.ok);
  const connection = opened.data;
  const active = { projectId, rootFsPath, connection };
  const created = await connection.mutate('createSession', {
    id: sessionId, agent: 'Codex', name: 'A', role: 'Dev'
  });
  assert.ok(created.ok);
  const bind = async (/** @type {string | null} */ nativeAgentId = null) => {
    const revision = await connection.query('getStateRevision');
    assert.ok(revision.ok);
    const result = await connection.mutate('bindSession', {
      sessionId, source: { ...source, nativeAgentId }, expectedStateRevision: revision.stateRevision
    });
    assert.ok(result.ok);
    const binding = await connection.query('getBinding', { sessionId });
    assert.ok(binding.ok && binding.data && typeof binding.data === 'object' &&
      'id' in binding.data && typeof binding.data.id === 'string');
    return { active, sessionId, bindingId: binding.data.id, isCurrent: () => true };
  };
  const hook = { cwd: rootFsPath, session_id: source.nativeSessionId, agent_id: null, hook_event_name: 'PostCompact' };
  return { channel: await bind(), connection, bind, hook, client };
}

test('M07-01 only a correlated PostCompact counts, even with reversed callbacks and retries', async t => {
  const { channel, connection, hook } = await setup(t);
  const scope = { projectId, sessionId, bindingId: channel.bindingId };
  const id = 'private-compaction-id';
  const completed = await normalizeLifecycleEvent(channel, { ...hook, compact_summary: 'private summary' }, id);
  assert.ok(completed?.phase === 'completed');
  const { correlationKey } = completed;
  assert.match(correlationKey, /^[a-f0-9]{64}$/);
  assert.deepEqual(completed, { ...scope, phase: 'completed', correlationKey });
  const start = { ...hook, hook_event_name: 'SessionStart', source: 'compact' };
  for (const [raw, phase] of /** @type {const} */ ([
    [start, 'check'],
    [{ ...hook, hook_event_name: 'PreCompact' }, 'started'],
    [{ ...hook, hook_event_name: 'CompactCancelled' }, 'cancelled'],
    [{ ...hook, hook_event_name: 'CompactFailed' }, 'failed'],
    [{ ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'private prompt' }, 'continue']
  ])) {
    assert.deepEqual(await normalizeLifecycleEvent(channel, raw, id), { ...scope, phase, correlationKey });
  }
  for (const raw of [start, hook]) {
    assert.deepEqual(await normalizeLifecycleEvent(channel, raw), { ...scope, phase: 'check' });
  }
  const state = () => connection.query('getSessionContextState', { sessionId });
  const before = await state();
  assert.ok(before.ok);
  assert.deepEqual(before.data, { sessionId, epoch: 0, needsRestore: false, openBlockers: [] });
  // Exercise M05 as a test consumer. M07-01 itself is read-only.
  for (const raw of [start, hook, hook, start]) {
    const event = await normalizeLifecycleEvent(channel, raw, id);
    if (event?.phase !== 'completed') continue;
    const result = await connection.mutate('recordCompactionEvent', {
      sessionId: event.sessionId, eventId: event.correlationKey, source: 'PostCompact',
      outcome: event.phase, occurredAtMs: 'now'
    });
    assert.ok(result.ok);
  }
  const after = await state();
  assert.ok(after.ok);
  assert.equal(after.stateRevision, before.stateRevision + 1);
  assert.deepEqual(after.data, { sessionId, epoch: 1, needsRestore: true, openBlockers: [] });
  const next = await normalizeLifecycleEvent(channel, hook, 'next');
  assert.ok(next?.phase === 'completed' && next.correlationKey !== correlationKey);
});

test('M07-01 rejects project, generation, thread and child mismatches, including identical re-pair', async t => {
  const { channel, bind, hook, client } = await setup(t);
  const old = await normalizeLifecycleEvent(channel, hook, 'same');
  assert.ok(old?.phase === 'completed');
  const foreign = { ...channel.active, projectId: 'b'.repeat(64) };
  assert.equal(await normalizeLifecycleEvent({ ...channel, active: foreign }, hook, 'same'), undefined);
  assert.equal(await normalizeLifecycleEvent(channel, { ...hook, cwd: join(hook.cwd, 'other') }, 'same'), undefined);
  assert.equal(await normalizeLifecycleEvent(channel, { ...hook, session_id: 'other' }, 'same'), undefined);
  assert.equal(await normalizeLifecycleEvent(channel, { ...hook, agent_id: 'child' }, 'same'), undefined);
  const next = await bind();
  assert.equal(await normalizeLifecycleEvent(channel, hook, 'same'), undefined);
  const rebound = await normalizeLifecycleEvent(next, hook, 'same');
  assert.ok(rebound?.phase === 'completed' && rebound.correlationKey !== old.correlationKey);
  const child = await bind('child');
  const { agent_id, ...ambiguous } = hook;
  assert.equal(await normalizeLifecycleEvent(child, ambiguous, 'same'), undefined);
  assert.equal(await normalizeLifecycleEvent(child, hook, 'same'), undefined);
  const tagged = { ...hook, agent_id: 'child' };
  assert.equal((await normalizeLifecycleEvent(child, tagged, 'same'))?.phase, 'completed');
  await client.close();
  assert.equal(await normalizeLifecycleEvent(child, tagged, 'same'), undefined);
});

test('M07-01 malformed or forged signals do not reach storage, losing trust during lookup drops the result', async t => {
  const { channel, connection, hook } = await setup(t);
  const query = connection.query;
  let reads = 0;
  connection.query = (operation, payload) => {
    reads++;
    assert.equal(operation, 'getBinding');
    assert.deepEqual(payload, { sessionId });
    return query(operation, payload);
  };
  const { agent_id, ...ambiguous } = hook;
  for (const raw of [
    null, [], ambiguous, { ...hook, agent_id: '' }, { ...hook, agent_id: 1 },
    { ...hook, agentId: 'child' }, { ...hook, isSidechain: true }, { ...hook, source: 'compact' },
    { ...hook, event_id: 'untrusted' }, { ...hook, projectId }, { ...hook, bindingId: channel.bindingId },
    { ...hook, hook_event_name: 'SessionStart', source: 'resume' }, { ...hook, hook_event_name: 'PostCompactV2' },
    { ...hook, hook_event_name: 'constructor' }, { ...hook, compact_summary: {} }, { ...hook, token: 'secret' }
  ]) assert.equal(await normalizeLifecycleEvent(channel, raw, 'attempt'), undefined);
  for (const id of ['', 'x'.repeat(129), 'bad\nkey']) {
    assert.equal(await normalizeLifecycleEvent(channel, hook, id), undefined);
  }
  assert.equal(reads, 0);
  const result = normalizeLifecycleEvent({ ...channel, isCurrent: () => reads === 0 }, hook, 'attempt');
  assert.equal(await result, undefined);
  assert.equal(reads, 1);
  connection.query = async () => { throw Error('offline'); };
  assert.equal(await normalizeLifecycleEvent(channel, hook, 'attempt'), undefined);
});

test('M07-01 tool policy follows the binding only, unverified checkpoint sources cannot count', async t => {
  const { channel, connection, hook } = await setup(t);
  for (const adapterId of ['codex', 'claude-code', 'antigravity-app', 'agy']) {
    connection.query = async () => ({ ok: true, stateRevision: 1, replayed: false,
      data: { ...source, adapterId, id: channel.bindingId } });
    const compact = adapterId === 'codex' || adapterId === 'claude-code';
    const post = await normalizeLifecycleEvent(channel, hook, 'attempt');
    assert.equal(post?.phase, compact ? 'completed' : undefined);
    const invocation = await normalizeLifecycleEvent(channel, { ...hook, hook_event_name: 'PreInvocation' });
    assert.equal(invocation?.phase, compact ? undefined : 'continue');
    const start = await normalizeLifecycleEvent(channel, { ...hook, hook_event_name: 'SessionStart', source: 'compact' }, 'attempt');
    assert.equal(start?.phase, compact ? 'check' : undefined);
  }
});
