import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { formatHandoffPayload } from '../src/collaboration/host/sanitize';
import { runMigrations } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { isNativeSource } from '../src/collaboration/storage/store-bindings';

const projectId = 'd'.repeat(64);
const member = { groupId: 'group', membershipId: 'member' };
const sessionId = 'session';
const source = {
  adapterId: 'codex', environmentId: 'local:' + process.platform, installationId: 'test-install',
  nativeSessionId: 'shared-thread-12345678', nativeAgentId: null
};

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.code);
  return result.data;
}

/** @param {import('node:test').TestContext} t */
function setup(t, agent = 'Codex', adapterId = 'codex') {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.ok(runMigrations(db, projectId).ok);
  const store = new CollaborationStore(db, projectId, ':memory:');
  const revision = () => ok(store.getStateRevision());
  ok(store.createGroup({ id: member.groupId, name: 'team', requestId: 'group' }));
  ok(store.createSession({ id: sessionId, agent, name: 'same', role: 'private-role', requestId: 'session' }));
  ok(store.joinGroup({ ...member, sessionId, topics: ['api'], joinedAtMs: 1, requestId: 'join' }));
  ok(store.bindSession({ sessionId, source: { ...source, adapterId }, requestId: 'bind', expectedStateRevision: revision() }));
  const binding = ok(store.getBinding(sessionId));
  assert.ok(binding);
  const bindingId = binding.id;
  for (const seq of [1, 2]) {
    ok(store.publishRevision({ groupId: member.groupId, requestId: 'publish-' + seq, subject: 'rule-' + seq,
      topic: 'api', title: 'title-' + seq, body: 'shared-' + seq, status: 'active', risk: 'critical', publishedAtMs: seq }));
  }
  const preview = (seq = 1) => ok(store.getDeliverableRevisions(member.groupId, member.membershipId, [seq]));
  const approve = (seq = 1) => store.approveContext({
    ...member, bindingId, requestId: 'grant-' + revision(), seqs: [seq], criticalSeqs: [seq],
    expectedStateRevision: revision(), digest: formatHandoffPayload(preview(seq), revision()).digest,
    deadlineMs: Date.now() + 30_000
  });
  /** @type {import('../src/collaboration/storage/store-approvals').VerifiedTarget} */
  const actor = { ...member, sessionId, bindingId, projectId, environmentId: source.environmentId,
    trusted: true, purpose: 'target-context', permissions: { global: ['target-context'] } };
  const channel = { bindingId, owner: 'owner' };
  const request = { ...channel, deadline: Date.now() + 30_000, tokens: 4096 };
  function claim() {
    const data = ok(store.pull({ ...request, action: 'claim' }));
    assert.ok(data && typeof data === 'object');
    return data.planId;
  }
  /** @param {string} profile @param {string} adapter */
  function simulateLegacyBinding(profile, adapter) {
    db.prepare('UPDATE bindings SET adapter_id = ?').run(adapter);
    db.prepare('UPDATE sessions SET agent = ?').run(profile);
  }
  return { db, store, revision, preview, approve, actor, channel, request, claim, simulateLegacyBinding };
}

for (const [agent, adapterId, other] of [
  ['Antigravity', 'antigravity-app', 'agy'],
  ['agy CLI', 'agy', 'antigravity-app']
]) {
  test('M08-07 ' + agent + ' keeps a distinct internal identity and manual handoff only', t => {
    const { store, revision, preview, approve, channel } = setup(t, agent, adapterId);
    assert.ok(isNativeSource({ ...source, adapterId }));
    const before = revision();
    const swapped = store.bindSession({ sessionId, source: { ...source, adapterId: other },
      requestId: 'swap', expectedStateRevision: before });
    assert.ok(!swapped.ok && swapped.code === 'INVALID_STATE');
    assert.equal(ok(store.getBinding(sessionId))?.id, channel.bindingId);
    const batch = preview();
    assert.equal(batch.targetAgent, agent);
    assert.equal(batch.binding, undefined);
    assert.match(formatHandoffPayload(batch, before).text, /shared-1/);
    const denied = approve();
    assert.ok(!denied.ok && denied.code === 'NOT_AUTHORIZED');
    assert.equal(ok(store.pull({ ...channel, action: 'connect' })), null);
    assert.equal(revision(), before);
    ok(store.confirmReceipts({ ...member, seqs: [1], requestId: 'manual', receivedAtMs: 2 }));
    ok(store.revokeBinding({ sessionId, bindingId: channel.bindingId, requestId: 'remove', expectedStateRevision: revision() }));
    assert.equal(ok(store.getBinding(sessionId)), undefined);
    assert.equal(ok(store.projectInbox(member.groupId, member.membershipId)).items.find(i => i.seq === 1)?.evidence, 'manual');
    assert.deepEqual(ok(store.getRestoreBundle(sessionId)).revisions.map(r => r.body), ['shared-1']);
  });
}

/** @type {import('../src/collaboration/storage/store-approvals').TargetQuery[]} */
const queries = [
  { kind: 'list' }, { kind: 'id', seq: 1 }, { kind: 'search', term: 'shared' }, { kind: 'request', seqs: [1, 2] }
];

const legacyBindings = [
  ['Antigravity', 'antigravity-app'], ['agy CLI', 'agy'], ['Antigravity', 'agy'],
  ['Codex', 'agy'], ['Codex', 'antigravity-app'], ['Antigravity', 'codex'], ['agy CLI', 'codex'],
  ['agy CLI', 'claude-code']
];

for (const [agent, adapterId] of legacyBindings) {
  test('M08-07 existing grants and claims cannot authorize ' + adapterId + ' on ' + agent, t => {
    const { db, store, revision, preview, approve, actor, channel, request, claim, simulateLegacyBinding } = setup(t);
    ok(approve());
    assert.equal(ok(store.pull({ ...channel, action: 'connect' })), true);
    const planId = claim();
    const sent = ok(store.pull({ ...request, action: 'send', planId }));
    assert.ok(sent && typeof sent === 'object' && 'text' in sent);
    ok(approve(2));
    const leased = claim();
    for (const query of queries) assert.ok(store.authorizedContext(actor, query).length);
    const before = revision();
    // Preserve real digests, generation, owner, lease and delivery evidence.
    simulateLegacyBinding(agent, adapterId);
    assert.equal(ok(store.getBinding(sessionId))?.adapterId, adapterId);
    const page = ok(store.getSessionPage(sessionId));
    assert.equal(page.bindingSuffix, undefined);
    assert.equal(page.pullBinding, undefined);
    assert.deepEqual(ok(store.getPullOwners([channel.bindingId])), []);
    assert.equal(preview(2).binding, undefined);
    const denied = approve(2);
    assert.ok(!denied.ok && denied.code === 'NOT_AUTHORIZED');
    assert.ok(page.inbox);
    assert.ok(page.inbox.items.every(i => i.approvalExpiresAtMs === undefined));
    assert.deepEqual(page.inbox.pendingCounts, { approval: 1, verify: 1, blocked: 0 });
    assert.deepEqual(ok(store.getPendingPage({ ...member, expectedStateRevision: before })).items.map(i => i.reason),
      [undefined, 'unknown']);
    for (const query of queries) assert.deepEqual(store.authorizedContext(actor, query), []);
    assert.equal(ok(store.pull({ ...channel, action: 'connect' })), null);
    assert.equal(ok(store.pull({ ...channel, action: 'connect', adapterId: 'claude-code' })), null);
    assert.equal(ok(store.pull({ ...request, action: 'send', planId: leased })), null);
    db.prepare('UPDATE context_claims SET lease_until_ms = 1 WHERE plan_id = ?').run(leased);
    assert.equal(ok(store.pull({ ...request, action: 'claim' })), null);
    const receipt = { ...channel, planId, seqs: [1] };
    assert.equal(ok(store.pull({ ...receipt, action: 'settle', outcome: 'handedOff' })), null);
    assert.equal(ok(store.pull({ ...receipt, action: 'ack' })), null);
    assert.equal(revision(), before);
    ok(store.revokeApproval({ ...member, seq: 2, requestId: 'revoke', expectedStateRevision: before }));
    ok(store.revokeBinding({ sessionId, bindingId: channel.bindingId, requestId: 'remove',
      expectedStateRevision: revision() }, channel.bindingId));
    assert.equal(ok(store.getBinding(sessionId)), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM approvals').get()?.n, 0);
    assert.equal(ok(store.projectInbox(member.groupId, member.membershipId)).items.find(i => i.seq === 1)?.evidence, 'unknown');
  });
}

test('M08-07 a grant for another session cannot follow a membership to a different binding', t => {
  const { db, store, revision, approve, actor } = setup(t);
  ok(approve());
  ok(store.createSession({ id: 'other', agent: 'Codex', name: 'same', role: 'other', requestId: 'other' }));
  // Both profiles are valid individually. The approval and its member must also point to the same one.
  db.prepare('UPDATE bindings SET session_id = ?').run('other');
  assert.deepEqual(store.authorizedContext({ ...actor, sessionId: 'other' }, { kind: 'list' }), []);
  assert.equal(ok(store.projectInbox(member.groupId, member.membershipId)).items.find(i => i.seq === 1)?.approvalExpiresAtMs,
    undefined);
  assert.deepEqual(ok(store.getPendingPage({ ...member, expectedStateRevision: revision() })).counts,
    { approval: 2, verify: 0, blocked: 0 });
});

test('M08-07 unsupported bindings cannot checkpoint, count, replay or prepare a native restore', t => {
  const { store, channel, request, revision, simulateLegacyBinding } = setup(t);
  const target = { sessionId, bindingId: channel.bindingId };
  const key = 'a'.repeat(64);
  ok(store.nativeRestore({ ...target, action: 'complete', key }));
  const before = revision();
  for (const [agent, adapter] of legacyBindings) {
    simulateLegacyBinding(agent, adapter);
    const pre = store.savePreCompact({ ...target, requestId: 'pre', deadline: request.deadline,
      guide: { stateRevision: before, seqs: [] } });
    assert.ok(!pre.ok && pre.code === 'NOT_AUTHORIZED');
    for (const id of [key, 'b'.repeat(64)]) {
      const post = store.nativeRestore({ ...target, action: 'complete', key: id });
      assert.ok(!post.ok && post.code === 'NOT_AUTHORIZED');
    }
    assert.equal(ok(store.nativeRestore({ ...request, sessionId, action: 'prepare', stateRevision: before, seqs: [] })), null);
    assert.equal(ok(store.getSessionContextState(sessionId)).latestRestore, undefined);
  }
  assert.equal(revision(), before);
});

test('M08-07 a pending native restore cannot be handed off or confirmed after an identity mismatch', t => {
  const { store, channel, request, revision, simulateLegacyBinding } = setup(t);
  ok(store.nativeRestore({ sessionId, bindingId: channel.bindingId, action: 'complete', key: 'c'.repeat(64) }));
  const before = revision();
  const payload = ok(store.nativeRestore({ ...request, sessionId, action: 'prepare', seqs: [], stateRevision: before }));
  assert.ok(payload && typeof payload === 'object');
  assert.match(payload.text, /private-role/);
  const { restoreId, epoch } = payload;
  for (const [agent, adapter] of legacyBindings) {
    simulateLegacyBinding(agent, adapter);
    const report = { ...channel, sessionId, restoreId, epoch };
    assert.equal(ok(store.nativeRestore({ ...report, action: 'handoff' })), null);
    assert.equal(ok(store.nativeRestore({ ...report, action: 'ack' })), null);
  }
  const state = ok(store.getSessionContextState(sessionId));
  assert.equal(state.latestRestore?.status, 'generated');
  assert.equal(state.needsRestore, true);
  assert.equal(revision(), before);
});
