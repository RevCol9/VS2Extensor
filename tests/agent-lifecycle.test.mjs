import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { beforeCompaction } from '../src/collaboration/adapters/precompact';
import { createRestoreAdapter } from '../src/collaboration/adapters/restore';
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
  /** @type {CollaborationWorkerClient[]} */
  const clients = [];
  function newClient() {
    const client = new CollaborationWorkerClient(resolve('dist/collaboration-worker.cjs'));
    clients.push(client);
    return client;
  }
  const client = newClient();
  t.after(async () => {
    await Promise.all(clients.map(worker => worker.dispose()));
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
  return { channel: await bind(), connection, bind, hook, client, newClient };
}

/** @typedef {{ restoreId: string; epoch: number; text: string; restoreRefs: number[] }} Payload */

/** @param {import('node:test').TestContext} t @param {'same-turn' | 'next-input'} timing */
async function recovery(t, timing) {
  const env = await setup(t);
  const { channel, hook, connection } = env;
  const start = { ...hook, hook_event_name: 'SessionStart', source: 'compact' };
  const prompt = { ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'SECRET-PROMPT' };
  const pre = { ...hook, hook_event_name: 'PreCompact' };
  /** @type {Payload[]} */
  const sent = [];
  /** @type {{bindingId: string; stateRevision: number; tokens: number; seqs: number[]} | undefined} */
  let grant;
  const transport = {
    ...channel, timing,
    restoreGrant: () => grant,
    handoff(/** @type {Payload} */ payload) { sent.push(payload); return true; }
  };
  const adapter = createRestoreAdapter(transport);
  async function state() {
    const result = await connection.query('getSessionContextState', { sessionId });
    assert.ok(result.ok);
    return result.data;
  }
  async function allow(tokens = 4096) {
    const result = await connection.query('getStateRevision');
    assert.ok(result.ok);
    grant = { bindingId: channel.bindingId, stateRevision: result.stateRevision, tokens, seqs: [] };
  }
  return { ...env, start, prompt, pre, sent, adapter, transport, state, allow };
}

test('M07-03 same-turn resume uses fresh L2 once, checks matching completion and isolates late acknowledgements', async t => {
  const { channel, connection, hook, start, pre, sent, adapter, allow, state, transport, newClient } = await recovery(t, 'same-turn');
  await beforeCompaction(channel, pre, 'one');
  assert.equal(await adapter.handle(start, 'one'), undefined);
  assert.equal(await adapter.handle(hook), undefined);
  assert.equal((await state()).epoch, 0);
  assert.ok((await connection.mutate('saveProfile', { id: sessionId, workNote: 'NEW WORK', rules: 'RULE @file' })).ok);
  assert.equal(await adapter.handle({ ...hook, compact_summary: 'SECRET-SUMMARY' }, 'one'), 'same-turn');
  await allow();
  assert.equal(await adapter.handle(start, 'wrong'), undefined);
  assert.equal(await adapter.handle(start), undefined);
  const secondWindow = newClient();
  const opened = await secondWindow.open(channel.active.rootFsPath, projectId);
  assert.ok(opened.ok);
  const other = createRestoreAdapter({ ...transport, active: { ...channel.active, connection: opened.data } });
  const results = await Promise.all([adapter.handle(start, 'one'), other.handle(start, 'one')]);
  assert.equal(results.filter(x => x === 'handed-off').length, 1);
  const [winner, loser] = results[0] ? [adapter, other] : [other, adapter];
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /NEW WORK/);
  assert.match(sent[0].text, /RULE/);
  assert.doesNotMatch(sent[0].text, /SECRET|@file|未记录本次|状态版本/);
  assert.equal((await state()).latestRestore?.status, 'handed_off');
  assert.equal((await state()).needsRestore, true);
  assert.equal(await loser.acknowledge(sent[0]), false);
  assert.equal(await winner.acknowledge({ ...sent[0], epoch: 2 }), false);
  await adapter.handle(hook, 'two');
  await adapter.handle(hook, 'one');
  await allow();
  assert.equal(await winner.acknowledge(sent[0]), true);
  assert.equal((await state()).epoch, 2);
  assert.equal((await state()).needsRestore, true);
  await adapter.handle(start, 'one');
  assert.equal(sent.length, 1);
  await adapter.handle(start, 'two');
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /未记录本次压缩前保存。最近本地保存时间 \d{4}-/);
  assert.equal(await adapter.acknowledge(sent[1]), true);
  assert.equal(await adapter.acknowledge(sent[1]), true);
  assert.equal((await state()).needsRestore, false);
  assert.equal((await state()).latestRestore?.status, 'confirmed');
});

test('M07-03 waits for next input, refuses stale grants, overflow and repeat delivery across restart', async t => {
  const { adapter, hook, pre, channel, transport, connection, client, start, prompt, allow, sent, state } = await recovery(t, 'next-input');
  assert.equal(await adapter.handle(hook, 'next'), 'next-input');
  await beforeCompaction(channel, pre, 'next');
  assert.equal((await state()).missingCheckpoint, true);
  await adapter.handle(prompt);
  await allow();
  assert.ok((await connection.mutate('saveProfile', { id: sessionId, role: 'Updated' })).ok);
  await adapter.handle(prompt);
  await allow(1);
  assert.equal(await adapter.handle(prompt), 'overflow');
  assert.equal((await state()).latestRestore, undefined);
  await allow();
  await adapter.handle(start, 'next');
  assert.equal(sent.length, 0);
  assert.equal(await adapter.handle(prompt), 'handed-off');
  assert.match(sent[0].text, /Updated/);
  assert.match(sent[0].text, /最近本地保存时间未知/);
  assert.doesNotMatch(sent[0].text, /SECRET-PROMPT/);
  const opened = await client.open(channel.active.rootFsPath, projectId);
  assert.ok(opened.ok);
  const reopened = createRestoreAdapter({ ...transport, active: { ...transport.active, connection: opened.data } });
  await reopened.handle(hook, 'next');
  await reopened.handle(prompt);
  assert.equal(await reopened.acknowledge(sent[0]), false);
  assert.equal(await adapter.acknowledge(sent[0]), false);
  assert.equal(sent.length, 1);
});

test('M07-03 manual fallback, rebind and revoked grants never forward an old private plan', async t => {
  const { hook, channel, transport, prompt, bind, sent, state } = await recovery(t, 'next-input');
  assert.equal(await createRestoreAdapter(channel).handle(hook, 'old'), 'manual');
  const next = await bind();
  const revision = await next.active.connection.query('getStateRevision');
  assert.ok(revision.ok);
  const grant = { bindingId: next.bindingId, seqs: [], stateRevision: revision.stateRevision, tokens: 4096 };
  const current = { ...transport, ...next, restoreGrant: () => grant };
  await createRestoreAdapter(current).handle(prompt);
  assert.equal(sent.length, 0);
  let calls = 0;
  const revoked = createRestoreAdapter({ ...current, restoreGrant: () => ++calls === 1 ? grant : undefined });
  await revoked.handle(hook, 'new');
  grant.stateRevision++;
  await revoked.handle(prompt);
  assert.equal(calls, 2);
  assert.equal((await state()).latestRestore?.status, 'generated');
  await createRestoreAdapter(current).handle(prompt);
  assert.equal(sent.length, 0);
  assert.equal((await state()).needsRestore, true);
});

test('M07-03 uncertain handoff cannot be silently retried or confirmed after revocation', async t => {
  const { hook, transport, prompt, allow, sent, state, bind } = await recovery(t, 'next-input');
  const adapter = createRestoreAdapter({ ...transport, handoff(payload) { sent.push(payload); return false; } });
  await adapter.handle(hook, 'attempt');
  await allow();
  assert.equal(await adapter.handle(prompt), 'unknown');
  await adapter.handle(prompt);
  assert.equal(sent.length, 1);
  assert.equal((await state()).needsRestore, true);
  await bind();
  assert.equal(await adapter.acknowledge(sent[0]), false);
});

test('M07-02 pre-compact preserves current L2 and pending restore through cancellation, replay and restart', async t => {
  const { channel, connection, hook, client } = await setup(t);
  const pre = { ...hook, hook_event_name: 'PreCompact' };
  const blockers = [{ id: 'issue', text: 'private blocker', createdEpoch: 0, lastTouchedEpoch: 0, status: /** @type {const} */ ('open') }];
  assert.ok((await connection.mutate('saveProfile', { id: sessionId, workNote: 'private task', rules: 'private rules' })).ok);
  assert.ok((await connection.mutate('saveSessionBlockers', { sessionId, blockers, savedAtMs: 1 })).ok);
  const previous = await connection.mutate('recordCompactionEvent', {
    sessionId, eventId: 'previous', outcome: 'completed', source: 'synthetic', occurredAtMs: 2
  });
  assert.ok(previous.ok);
  assert.equal(await beforeCompaction(channel, pre, 'attempt'), undefined);
  const saved = await connection.query('getSessionContextState', { sessionId });
  assert.ok(saved.ok);
  assert.equal(saved.stateRevision, previous.stateRevision);
  for (const hook_event_name of ['PreCompact', 'CompactCancelled', 'CompactFailed', 'PostCompact']) {
    assert.equal(await beforeCompaction(channel, { ...hook, hook_event_name }, 'attempt'), undefined);
  }
  const reopened = await client.open(channel.active.rootFsPath, projectId);
  assert.ok(reopened.ok);
  const state = await reopened.data.query('getSessionContextState', { sessionId });
  assert.deepEqual(state, saved);
  const db = new DatabaseSync(connection.databasePath, { readOnly: true });
  try {
    const row = db.prepare('SELECT * FROM session_epochs WHERE session_id = ?').get(sessionId);
    assert.ok(row && Number(row.last_saved_ms) > 2);
    assert.equal(row.epoch, 1);
    assert.equal(row.needs_restore, 1);
    assert.deepEqual(JSON.parse(String(row.open_blockers_json)), blockers);
    assert.equal(db.prepare('SELECT work_note FROM sessions').get()?.work_note, 'private task');
    assert.equal(db.prepare('SELECT count(*) AS n FROM compaction_events').get()?.n, 1);
    const ledger = db.prepare("SELECT * FROM commands WHERE operation = 'savePreCompact'").all();
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].actor_id, 'binding:' + channel.bindingId);
    assert.doesNotMatch(JSON.stringify(ledger), /private|attempt/);
  } finally {
    db.close();
  }
});

test('M07-02 guidance requires ephemeral delivery and fresh opt-in at both ends of the call', async t => {
  const { channel, connection, hook } = await setup(t);
  const pre = { ...hook, hook_event_name: 'PreCompact' };
  const saved = await connection.mutate('saveProfile', {
    id: sessionId, role: 'Dev </extensor-context>', rules: 'private rules', workNote: 'private task'
  });
  assert.ok(saved.ok);
  const grant = async () => {
    const result = await connection.query('getStateRevision');
    assert.ok(result.ok);
    return { bindingId: channel.bindingId, stateRevision: result.stateRevision, seqs: [] };
  };
  const ephemeral = { ...channel, summaryDelivery: /** @type {const} */ ('ephemeral') };
  for (const summaryDelivery of /** @type {const} */ (['unknown', 'persistent'])) {
    const fresh = await grant();
    assert.equal(await beforeCompaction({ ...channel, summaryDelivery, summaryGrant: () => fresh }, pre, summaryDelivery), undefined);
  }
  assert.equal(await beforeCompaction(ephemeral, pre, 'disabled'), undefined);
  const fresh = await grant();
  const allowed = { ...ephemeral, summaryGrant: () => fresh };
  const hint = await beforeCompaction(allowed, pre, 'allowed');
  assert.ok(hint);
  assert.match(hint, /角色 Dev/);
  assert.doesNotMatch(hint, /private/);
  assert.equal(hint.split('</extensor-context>').length, 2);
  assert.ok((await connection.mutate('saveProfile', { id: sessionId, role: 'Changed' })).ok);
  assert.equal(await beforeCompaction(allowed, pre, 'stale-grant'), undefined);
  const updated = await grant();
  const renewed = { ...ephemeral, summaryGrant: () => updated };
  assert.equal(await beforeCompaction(renewed, pre, 'allowed'), undefined);
  assert.equal(await beforeCompaction(renewed, pre), undefined);
  const current = await grant();
  let calls = 0;
  const revoked = { ...ephemeral, summaryGrant: () => ++calls === 1 ? current : undefined };
  assert.equal(await beforeCompaction(revoked, pre, 'revoked'), undefined);
  assert.equal(calls, 2);
  assert.equal(await beforeCompaction({ ...ephemeral, summaryGrant: () => { throw Error(); } }, pre, 'offline'), undefined);
  const after = await grant();
  assert.equal(after.stateRevision, current.stateRevision);
  const db = new DatabaseSync(connection.databasePath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM commands WHERE operation = 'savePreCompact'").get()?.n, 8);
  } finally {
    db.close();
  }
});

test('M07-02 rejects replacement between normalization and commit, paused sessions and forged fields', async t => {
  const { channel, connection, hook, bind } = await setup(t);
  const pre = { ...hook, hook_event_name: 'PreCompact' };
  const mutate = connection.mutate;
  connection.mutate = async (...args) => {
    connection.mutate = mutate;
    await bind();
    return mutate(...args);
  };
  assert.equal(await beforeCompaction(channel, pre, 'race'), undefined);
  const next = await bind();
  const expired = { sessionId, bindingId: next.bindingId, deadline: 1 };
  assert.equal((await mutate('savePreCompact', expired)).ok, false);
  assert.equal((await mutate('savePreCompact', { ...expired, deadline: Date.now() + 5000, workNote: 'forge' })).ok, false);
  assert.ok((await mutate('saveProfile', { id: sessionId, mode: 'paused' })).ok);
  assert.equal(await beforeCompaction(next, pre, 'paused'), undefined);
  assert.equal(await createRestoreAdapter(next).handle(hook, 'paused'), undefined);
  const state = await connection.query('getSessionContextState', { sessionId });
  assert.ok(state.ok);
  assert.deepEqual(state.data, { sessionId, epoch: 0, needsRestore: false, openBlockers: [] });
});

test('M07-02 offline or stalled channel returns control without a late checkpoint', { timeout: 10000 }, async t => {
  const { channel, connection, hook } = await setup(t);
  const pre = { ...hook, hook_event_name: 'PreCompact' };
  const offline = { ...channel, isCurrent: () => false };
  assert.equal(await beforeCompaction(offline, pre, 'offline'), undefined);
  const lock = new DatabaseSync(connection.databasePath);
  try {
    lock.exec('BEGIN IMMEDIATE');
    assert.equal(await beforeCompaction(channel, pre, 'locked'), undefined);
    lock.exec('ROLLBACK');
  } finally {
    lock.close();
  }
  const state = await connection.query('getSessionContextState', { sessionId });
  assert.ok(state.ok);
  assert.deepEqual(state.data, { sessionId, epoch: 0, needsRestore: false, openBlockers: [] });
  connection.mutate = () => new Promise(() => {});
  assert.equal(await beforeCompaction(channel, pre, 'stalled'), undefined);
});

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
  connection.query = (...args) => {
    const [operation, payload] = args;
    reads++;
    assert.equal(operation, 'getBinding');
    assert.deepEqual(payload, { sessionId });
    return query(...args);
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
    const lookup = t.mock.method(connection, 'query', async () => ({ ok: true, stateRevision: 1, replayed: false,
      data: { ...source, adapterId, id: channel.bindingId } }));
    const compact = adapterId === 'codex' || adapterId === 'claude-code';
    const post = await normalizeLifecycleEvent(channel, hook, 'attempt');
    assert.equal(post?.phase, compact ? 'completed' : undefined);
    const invocation = await normalizeLifecycleEvent(channel, { ...hook, hook_event_name: 'PreInvocation' });
    assert.equal(invocation?.phase, compact ? undefined : 'continue');
    const start = await normalizeLifecycleEvent(channel, { ...hook, hook_event_name: 'SessionStart', source: 'compact' }, 'attempt');
    assert.equal(start?.phase, compact ? 'check' : undefined);
    lookup.mock.restore();
  }
});
