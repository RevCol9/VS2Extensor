import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { formatHandoffPayload } from '../src/collaboration/host/sanitize';
import { runMigrations } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { isPullCommand } from '../src/collaboration/storage/store-pull';

const projectId = 'a'.repeat(64);
const source = {
  adapterId: 'claude-code', environmentId: 'local:' + process.platform, installationId: 'synthetic-install',
  nativeSessionId: 'synthetic-root-12345678', nativeAgentId: null
};
const target = { groupId: 'g', membershipId: 'ma' };
const connect = /** @type {const} */ ({ action: 'connect', adapterId: 'claude-code' });

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.code);
  return result;
}

/** @param {import('node:test').TestContext} t */
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.ok(runMigrations(db, projectId).ok);
  const store = new CollaborationStore(db, projectId, ':memory:');
  const revision = () => ok(store.getStateRevision()).data;
  ok(store.createGroup({ id: 'g', name: 'team', requestId: 'group' }));
  /** @param {string} id @param {import('../src/collaboration/storage/store-bindings').NativeSource} identity */
  function bind(id, identity) {
    ok(store.bindSession({ requestId: 'bind-' + revision(), sessionId: id, source: identity, expectedStateRevision: revision() }));
    const binding = ok(store.getBinding(id)).data;
    assert.ok(binding);
    return { bindingId: binding.id, owner: 'owner-' + id };
  }
  for (const id of ['a', 'b', 'c']) {
    ok(store.createSession({ id, name: 'same', agent: id === 'c' ? 'Codex' : 'Claude Code', role: 'private-role', requestId: id }));
    ok(store.joinGroup({ groupId: 'g', sessionId: id, membershipId: 'm' + id, topics: ['api'], joinedAtMs: 1, requestId: 'join-' + id }));
  }
  const a = bind('a', source);
  const b = bind('b', { ...source, nativeSessionId: 'second-root-12345678' });
  for (const seq of [1, 2, 3]) {
    ok(store.publishRevision({ groupId: 'g', requestId: 'pub-' + seq, subject: 'api-' + seq, topic: 'api',
      title: 'title-' + seq, body: 'shared-' + seq, status: 'active', risk: seq === 2 ? 'critical' : 'normal', publishedAtMs: seq }));
  }
  const batch = ok(store.getDeliverableRevisions('g', 'ma', [1, 2]));
  const approval = { ...target, bindingId: a.bindingId, requestId: 'grant', seqs: [1, 2], criticalSeqs: [2],
    deadlineMs: Date.now() + 30000, expectedStateRevision: batch.stateRevision,
    digest: formatHandoffPayload(batch.data, batch.stateRevision).digest };
  /** @type {import('../src/collaboration/storage/store-approvals').VerifiedTarget} */
  const actor = { ...target, sessionId: 'a', bindingId: a.bindingId, projectId, environmentId: source.environmentId,
    trusted: true, purpose: 'target-context', permissions: { global: ['target-context'] } };
  const request = { ...a, tokens: 4096, deadline: Date.now() + 30000 };
  function claim() {
    const data = ok(store.pull({ action: 'claim', ...request })).data;
    assert.ok(data && typeof data === 'object');
    assert.deepEqual(Object.keys(data), ['planId']);
    return data.planId;
  }
  return { db, store, revision, bind, a, b, actor, approval, request, claim };
}

test('M08-06 only an explicit Claude connect can own a Claude binding, and only the Host sees the owner', t => {
  const { store, bind, a, revision } = setup(t);
  const c = bind('c', { ...source, adapterId: 'codex' });
  const before = revision();
  const legacy = /** @type {const} */ ({ action: 'connect' });
  assert.ok(isPullCommand({ ...connect, ...a }));
  for (const invalid of [{ adapterId: 'codex' }, { adapterId: undefined }, { adapterId: 'other' },
    { ...connect, nativeAgentId: null }, { ...connect, action: 'disconnect' },
    { ...connect, action: 'claim', tokens: 4096, deadline: 1 }, { ...connect, action: 'ack', planId: 'x', seqs: [1] }]) {
    assert.equal(isPullCommand({ ...legacy, ...a, ...invalid }), false);
  }
  assert.equal(ok(store.pull({ ...legacy, ...a })).data, null);
  assert.equal(ok(store.pull({ ...connect, ...c })).data, null);
  assert.deepEqual(ok(store.getSessionPage('a')).data.pullBinding, { id: a.bindingId });
  assert.equal(ok(store.pull({ ...legacy, ...c })).data, true);
  assert.equal(ok(store.pull({ ...connect, ...a })).data, true);
  assert.equal(ok(store.pull({ ...legacy, ...a, owner: 'wrong' })).data, null);
  const { pullBinding, ...page } = ok(store.getSessionPage('a', undefined, 1)).data;
  assert.deepEqual(pullBinding, { id: a.bindingId, owner: a.owner });
  assert.equal(page.bindingSuffix, '12345678');
  assert.doesNotMatch(JSON.stringify(page), /synthetic-|owner-|bindingId|nativeSessionId/);
  assert.ok(!JSON.stringify(page).includes(a.bindingId));
  assert.ok(page.inbox?.nextCursor);
  for (const data of [ok(store.getSessionPage('a', page.inbox.nextCursor, 1)).data,
    ok(store.getSessionPage('a', undefined, 1, true)).data]) {
    assert.equal(data.bindingSuffix, page.bindingSuffix);
    assert.ok(!('pullBinding' in data));
  }
  assert.equal(revision(), before);
});

test('M08-06 two roots sharing a suffix cannot read or acknowledge each other’s grants', t => {
  const { store, a, b, actor, approval, request, claim, revision } = setup(t);
  for (const channel of [a, b]) assert.equal(ok(store.pull({ ...connect, ...channel })).data, true);
  assert.equal(ok(store.pull({ action: 'claim', ...request })).data, null);
  assert.equal(store.approveContext({ ...approval, criticalSeqs: [] }).ok, false);
  assert.equal(store.approveContext({ ...approval, bindingId: b.bindingId }).ok, false);
  ok(store.approveContext(approval));
  assert.deepEqual(store.authorizedContext(actor, { kind: 'list' }).map(item => item.seq), [2, 1]);
  for (const wrong of [{ trusted: false }, { environmentId: 'remote:other' }, { sessionId: 'b' },
    { membershipId: 'mb' }, { bindingId: b.bindingId }]) {
    assert.deepEqual(store.authorizedContext({ ...actor, ...wrong }, { kind: 'id', seq: 1 }), []);
  }
  const wrongOwner = { ...a, owner: b.owner };
  for (const caller of [b, wrongOwner]) assert.equal(ok(store.pull({ action: 'claim', ...request, ...caller })).data, null);
  const planId = claim();
  const ack = { ...a, action: /** @type {const} */ ('ack'), planId, seqs: [2] };
  assert.equal(ok(store.pull(ack)).data, null);
  for (const caller of [b, wrongOwner]) assert.equal(ok(store.pull({ action: 'send', ...request, ...caller, planId })).data, null);
  const sent = ok(store.pull({ action: 'send', ...request, planId })).data;
  assert.ok(sent && typeof sent === 'object' && 'text' in sent);
  assert.deepEqual(sent.seqs, [1, 2]);
  assert.match(sent.text, /shared-1/);
  assert.match(sent.text, /shared-2/);
  assert.doesNotMatch(sent.text, /shared-3|private-role|synthetic-|owner-/);
  assert.equal(ok(store.pull({ action: 'send', ...request, planId })).data, null);
  const before = revision();
  for (const wrong of [b, wrongOwner, { planId: 'wrong' }, { seqs: [1, 3] }]) {
    assert.equal(ok(store.pull({ ...ack, ...wrong })).data, null);
    assert.equal(ok(store.pull({ ...ack, ...wrong, action: 'settle', outcome: 'failed' })).data, null);
  }
  assert.equal(ok(store.pull({ ...ack, action: 'settle', outcome: 'handedOff' })).data, true);
  assert.equal(ok(store.projectInbox('g', 'ma')).data.counts.received, 0);
  for (const [seq, delta] of [[2, 1], [2, 1], [1, 2]]) {
    const result = ok(store.pull({ ...ack, seqs: [seq] }));
    assert.equal(result.data, true);
    assert.equal(result.stateRevision, before + delta);
    assert.equal(ok(store.projectInbox('g', 'ma')).data.counts.received, delta);
  }
  assert.deepEqual(ok(store.projectInbox('g', 'ma')).data.items.map(item => item.evidence), [undefined, 'agent', 'agent']);
  assert.equal(ok(store.projectInbox('g', 'mb')).data.counts.received, 0);
});

test('M08-06 a child or foreign binding cannot be approved or connected even with the root session ID', t => {
  const { store, bind, approval } = setup(t);
  for (const change of [{ nativeAgentId: 'child' }, { environmentId: 'remote:other' }, { environmentId: 'local:other' }]) {
    const channel = bind('b', { ...source, ...change });
    const page = ok(store.getSessionPage('b')).data;
    assert.ok(!('pullBinding' in page) && !('bindingSuffix' in page));
    const batch = ok(store.getDeliverableRevisions('g', 'mb', [1, 2]));
    assert.equal(batch.data.binding, undefined);
    assert.equal(store.approveContext({ ...approval, membershipId: 'mb', bindingId: channel.bindingId,
      expectedStateRevision: batch.stateRevision, digest: formatHandoffPayload(batch.data, batch.stateRevision).digest }).ok, false);
    assert.equal(ok(store.pull({ ...connect, ...channel })).data, null);
  }
});

test('M08-06 existing grants and owners cannot bypass a mismatched root, environment or agent', t => {
  for (const change of [
    "UPDATE bindings SET native_agent_id = 'child' WHERE session_id = 'a'",
    "UPDATE bindings SET environment_id = 'remote:other' WHERE session_id = 'a'",
    "UPDATE sessions SET agent = 'Codex' WHERE id = 'a'"
  ]) {
    const { db, store, a, actor, approval, request } = setup(t);
    ok(store.approveContext(approval));
    assert.equal(ok(store.pull({ ...connect, ...a })).data, true);
    // Simulate a pre-existing grant without rotating the binding or clearing its owner.
    db.exec(change);
    const binding = ok(store.getBinding('a')).data;
    assert.ok(binding && binding.id === a.bindingId);
    assert.deepEqual(store.authorizedContext({ ...actor, environmentId: binding.environmentId }, { kind: 'list' }), []);
    assert.equal(ok(store.getSessionPage('a')).data.pullBinding, undefined);
    assert.equal(ok(store.pull({ ...connect, ...a })).data, null);
    assert.equal(ok(store.pull({ ...request, action: 'claim' })).data, null);
  }
});

test('M08-06 revocation, pause and identical re-pair invalidate a pending send and its grants', t => {
  for (const change of ['revoke', 'pause', 'rebind', 'leave']) {
    const { store, bind, a, actor, approval, request, claim, revision } = setup(t);
    ok(store.approveContext(approval));
    ok(store.pull({ ...connect, ...a }));
    const planId = claim();
    const command = { expectedStateRevision: revision(), requestId: change };
    if (change === 'revoke') ok(store.revokeApproval({ ...target, ...command, seq: 2 }));
    if (change === 'pause') {
      ok(store.saveProfile({ ...command, id: 'a', mode: 'paused' }));
      assert.equal(ok(store.pull({ ...connect, ...a })).data, null);
      ok(store.saveProfile({ requestId: 'resume', id: 'a', mode: 'confirm' }));
    }
    if (change === 'leave') ok(store.leaveGroup({ ...target, ...command, leftAtMs: 2 }));
    if (change === 'rebind') {
      ok(store.revokeBinding({ ...command, sessionId: 'a', bindingId: a.bindingId }));
      assert.equal(ok(store.getSessionPage('a')).data.bindingSuffix, undefined);
      const next = bind('a', source);
      assert.notEqual(next.bindingId, a.bindingId);
      assert.equal(ok(store.pull({ ...connect, ...next })).data, true);
      assert.equal(ok(store.pull({ ...request, ...next, action: 'send', planId })).data, null);
      assert.equal(ok(store.pull({ ...request, ...next, action: 'claim' })).data, null);
    }
    assert.equal(ok(store.pull({ action: 'send', ...request, planId })).data, null, change);
    assert.ok(ok(store.approveContext(approval)).replayed);
    assert.deepEqual(store.authorizedContext(actor, { kind: 'id', seq: 2 }), []);
  }
});

test('R04 Claude reports retain valid siblings after partial revocation without accepting a mixed receipt', t => {
  for (const outcome of /** @type {const} */ (['handedOff', 'failed', 'unknown'])) {
    const { store, a, approval, request, claim, revision } = setup(t);
    ok(store.approveContext(approval));
    ok(store.pull({ ...connect, ...a }));
    const planId = claim();
    assert.ok(ok(store.pull({ action: 'send', ...request, planId })).data);
    ok(store.revokeApproval({ ...target, seq: 1, requestId: 'revoke', expectedStateRevision: revision() }));
    const report = { ...a, action: /** @type {const} */ ('settle'), planId, seqs: [1, 2], outcome };
    assert.equal(ok(store.pull({ ...report, seqs: [2, 3] })).data, null);
    assert.equal(ok(store.pull({ ...a, action: 'ack', planId, seqs: [1, 2] })).data, null);
    assert.equal(ok(store.pull(report)).data, true);
    assert.equal(ok(store.pull({ ...report, outcome: 'failed' })).data, true);
    const inbox = ok(store.projectInbox('g', 'ma')).data;
    assert.equal(inbox.counts.received, 0);
    assert.deepEqual(inbox.items.map(item => item.evidence), [undefined, outcome, 'unknown']);
  }
});

test('R01 approved pull never includes password-only URL credentials', t => {
  const { store, a, approval, request, claim } = setup(t);
  ok(store.publishRevision({ requestId: 'url', groupId: 'g', subject: 'cache', topic: 'api',
    title: 'Cache', body: 'rediss://:example-only@cache.invalid:6379/0',
    status: 'active', risk: 'normal', publishedAtMs: 4 }));
  const batch = ok(store.getDeliverableRevisions('g', 'ma', [4]));
  const preview = formatHandoffPayload(batch.data, batch.stateRevision);
  assert.doesNotMatch(preview.text, /example-only/);
  ok(store.approveContext({ ...approval, seqs: [4], criticalSeqs: [], digest: preview.digest,
    expectedStateRevision: batch.stateRevision }));
  ok(store.pull({ ...connect, ...a }));
  const sent = ok(store.pull({ action: 'send', ...request, planId: claim() })).data;
  assert.ok(sent && typeof sent === 'object' && 'text' in sent);
  assert.match(sent.text, /rediss:\/\/:\[redacted:url-password\]@cache\.invalid/);
  assert.doesNotMatch(sent.text, /example-only/);
});

test('M08-06 a revoked item or a new connection cannot settle a sent plan', t => {
  const { store, a, approval, request, claim, revision } = setup(t);
  ok(store.approveContext(approval));
  ok(store.pull({ ...connect, ...a }));
  const planId = claim();
  assert.ok(ok(store.pull({ ...request, action: 'send', planId })).data);
  const ack = { ...a, action: /** @type {const} */ ('ack'), planId, seqs: [1] };
  ok(store.revokeApproval({ ...target, seq: 1, requestId: 'revoke', expectedStateRevision: revision() }));
  assert.equal(ok(store.pull({ ...ack, seqs: [1, 2] })).data, null);
  assert.equal(ok(store.pull({ ...ack, action: 'settle', outcome: 'handedOff' })).data, null);
  const next = { ...a, owner: 'new-owner' };
  assert.equal(ok(store.pull({ ...connect, ...next })).data, true);
  ok(store.pull({ ...a, action: 'disconnect' }));
  assert.deepEqual(ok(store.getPullOwners([a.bindingId])).data, [{ id: a.bindingId, owner: next.owner }]);
  for (const caller of [a, next]) assert.equal(ok(store.pull({ ...ack, ...caller, seqs: [2] })).data, null);
  assert.equal(ok(store.projectInbox('g', 'ma')).data.counts.received, 0);
});
