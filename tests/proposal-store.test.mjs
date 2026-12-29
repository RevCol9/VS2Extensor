import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, readUserVersion, runMigrations } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { proposalLifetimeMs } from '../src/collaboration/domain/proposal';

const projectId = 'b'.repeat(64);
const source = {
  adapterId: 'claude-code', environmentId: 'local:' + process.platform, installationId: 'synthetic',
  nativeSessionId: 'local-root', nativeAgentId: null
};
const scope = { sessionId: 's', membershipId: 'm' };
const group = { groupId: 'g', membershipId: 'm' };
const connect = /** @type {const} */ ({ action: 'connect', adapterId: 'claude-code' });
/** @param {number} expectedStateRevision */
function grant(expectedStateRevision) {
  return { membershipId: 'm', expectedStateRevision, expiresAtMs: Date.now() + 60_000 };
}
const proposal = /** @type {const} */ ({
  decision: 'confirmed', topic: 'model', subject: 'model.box', title: 'Switch box coordinates',
  before: 'xywh', after: 'xyxy', evidence: 'Confirmed at turn 5, 30 x 40', risk: 'critical'
});
const original = /** @type {const} */ ({
  groupId: 'g', subject: proposal.subject, topic: 'model', title: 'Box', body: 'Use xywh',
  status: 'active', risk: 'normal', publishedAtMs: 1
});

/** @template T @param {import('../src/collaboration/storage/worker-protocol').WorkerQueryResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/** @param {import('node:test').TestContext} t */
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.ok(runMigrations(db, projectId).ok);
  const store = new CollaborationStore(db, projectId, ':memory:');
  const revision = () => ok(store.getStateRevision()).data;
  ok(store.createGroup({ requestId: 'group', id: 'g', name: 'Vision' }));
  ok(store.createSession({ requestId: 'session', id: 's', name: 'Tester', agent: 'Claude Code', role: 'Test' }));
  ok(store.joinGroup({ requestId: 'join', ...group, sessionId: 's', topics: ['model', 'api'], joinedAtMs: 1 }));
  ok(store.bindSession({ requestId: 'bind', sessionId: 's', source, expectedStateRevision: revision() }));
  const binding = ok(store.getBinding('s')).data;
  assert.ok(binding);
  const channel = { owner: 'verified-owner', bindingId: binding.id };
  const approve = () => ok(store.pull({ ...connect, ...channel, proposalGrant: grant(revision()) })).data;
  assert.equal(approve(), true);
  ok(store.publishRevision({ ...original, requestId: 'v1', topic: 'api', subject: 'api.shape', body: 'Shape' }));
  ok(store.publishRevision({ ...original, requestId: 'v2', subject: 'model.pre', requiresSeqs: [1] }));
  ok(store.publishRevision({ ...original, requestId: 'v3', requiresSeqs: [2] }));
  const event = { ...channel, membershipId: 'm', eventId: 'toolu_first', expiresAtMs: Date.now() + 60_000, proposal };
  const list = () => ok(store.listProposals('s', 'm')).data;
  return { db, store, channel, event, list, revision, approve };
}

test('v13 adds empty private tables without changing v12 bindings or shared revisions and rolls back as one unit', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const old = MIGRATIONS.slice(0, 12);
  assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
  db.exec(`
    INSERT INTO sessions(id, agent, name, role) VALUES ('s', 'Claude Code', 'Tester', 'Test');
    INSERT INTO bindings VALUES ('s', 'b', 'local', 'claude-code', 'install', 'thread', '', NULL);
    UPDATE meta SET state_rev = 18;
  `);
  const next = MIGRATIONS[12];
  const broken = { ...next, up(/** @type {DatabaseSync} */ database) {
    next.up(database, projectId);
    database.exec('DROP TABLE proposal_events');
  } };
  const failed = runMigrations(db, projectId, { migrations: [...old, broken] });
  assert.ok(!failed.ok && failed.migrationPhase === 'verify');
  assert.equal(readUserVersion(db), 12);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'private_proposals'").get(), undefined);
  assert.ok(runMigrations(db, projectId).ok);
  assert.equal(db.prepare('SELECT id FROM bindings').get()?.id, 'b');
  assert.equal(db.prepare('SELECT state_rev FROM meta').get()?.state_rev, 18);
  assert.equal(db.prepare('SELECT 1 FROM proposal_grants').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM private_proposals').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM proposal_events').get(), undefined);
});

test('private proposals never replace a head, revoke approvals or alter a receipt, even after dismissal or retry', t => {
  const { db, store, event, list, revision } = setup(t);
  ok(store.confirmReceipts({ ...group, requestId: 'receipt', seqs: [1], receivedAtMs: 3 }));
  db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?)')
    .run('g', 'm', 3, event.bindingId, 'a'.repeat(64), Date.now() + 60_000);
  const shared = () => ['meta', 'commands', 'receipts', 'approvals', 'revision_dependencies', 'revisions']
    .map(table => db.prepare('SELECT * FROM ' + table).all());
  const before = shared();
  const initial = revision();
  assert.equal(ok(store.submitProposal(event)).data, true);
  assert.equal(ok(store.submitProposal(event)).data, true);
  const retry = { ...event, eventId: 'toolu_again' };
  assert.equal(ok(store.submitProposal(retry)).data, true);
  const [item] = list();
  assert.deepEqual(list(), [{ ...proposal, baseSeq: 3, createdAtMs: item.createdAtMs,
    requiresSeqs: [2], stale: false, id: item.id }]);
  assert.doesNotMatch(JSON.stringify(ok(store.getSessionPage('s')).data), /xyxy|toolu_first/);
  assert.equal(ok(store.submitProposal({ ...retry, proposal: { ...proposal, after: 'changed' } })).data, false);
  assert.deepEqual(ok(store.listProposals('other', 'm')).data, []);
  assert.deepEqual(ok(store.listProposals('s', 'other')).data, []);
  const dismiss = { ...scope, id: item.id, expectedStateRevision: initial };
  const stale = store.dismissProposal({ ...dismiss, expectedStateRevision: initial - 1 });
  assert.ok(!stale.ok && stale.code === 'CONFLICT');
  assert.equal(ok(store.dismissProposal({ ...dismiss, membershipId: 'other' })).data, false);
  assert.equal(ok(store.dismissProposal({ ...dismiss, sessionId: 'other' })).data, false);
  assert.equal(ok(store.dismissProposal(dismiss)).data, true);
  assert.equal(ok(store.dismissProposal(dismiss)).data, true);
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(ok(store.submitProposal({ ...event, eventId: 'toolu_duplicate' })).data, false);
  assert.deepEqual(list(), []);
  assert.equal(db.prepare('SELECT payload FROM private_proposals').get()?.payload, null);
  assert.equal(revision(), initial);
  assert.deepEqual(shared(), before);
});

test('only the live local Claude root can submit against a subscribed active base and all its prerequisites', t => {
  const { store, db, channel, event, list, approve } = setup(t);
  for (const change of [
    { membershipId: 'other' }, { bindingId: 'other' }, { owner: 'other' }, { expiresAtMs: Date.now() },
    { expiresAtMs: Date.now() + proposalLifetimeMs * 2 },
    { proposal: { ...proposal, topic: 'api' } }, { proposal: { ...proposal, subject: 'missing' } }
  ]) assert.equal(ok(store.submitProposal({ ...event, ...change })).data, false);
  for (const change of [{ decision: 'considering' }, { decision: 'rejected' }, { verified: true },
    { authorMember: 'other' }, { evidence: '' }, { baseSeq: 42 }]) {
    const invalid = { ...event, proposal: { ...proposal, ...change } };
    // @ts-expect-error exercise malformed input at the storage boundary
    assert.equal(store.submitProposal(invalid).ok, false);
  }
  for (const column of ['environment_id', 'native_agent_id', 'adapter_id']) {
    db.exec(`UPDATE bindings SET ${column} = 'foreign'`);
    assert.equal(ok(store.submitProposal(event)).data, false);
    db.prepare("UPDATE bindings SET environment_id = ?, native_agent_id = '', adapter_id = 'claude-code'").run(source.environmentId);
  }
  ok(store.saveProfile({ requestId: 'pause', id: 's', mode: 'paused' }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  ok(store.saveProfile({ requestId: 'resume', id: 's', mode: 'confirm' }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(ok(store.getPullOwners([channel.bindingId])).data[0].owner, '');
  assert.equal(approve(), true);
  ok(store.setSubscriptions({ ...group, requestId: 'skip', topics: ['model'] }));
  assert.equal(ok(store.getPullOwners([channel.bindingId])).data[0].owner, '');
  assert.equal(approve(), true);
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.deepEqual(list(), []);
  ok(store.setSubscriptions({ ...group, requestId: 'all', topics: ['api', 'model'] }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(approve(), true);
  assert.equal(ok(store.submitProposal(event)).data, true);
  ok(store.pull({ action: 'disconnect', ...channel }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(list().length, 1);
  ok(store.saveProfile({ requestId: 'pause2', id: 's', mode: 'paused' }));
  assert.deepEqual(list(), []);
  ok(store.saveProfile({ requestId: 'resume2', id: 's', mode: 'confirm' }));
  assert.equal(list().length, 1);
  ok(store.setSubscriptions({ ...group, requestId: 'remove', topics: ['model'] }));
  assert.deepEqual(list(), []);
});

test('plain pull, malformed grants and expired launches never confer proposal rights', t => {
  const { store, channel, revision, event, approve, db } = setup(t);
  const launch = { ...connect, ...channel };
  const current = grant(revision());
  assert.equal(ok(store.pull(launch)).data, true);
  assert.equal(ok(store.submitProposal(event)).data, false);
  for (const bad of [
    { membershipId: 'another' }, { expectedStateRevision: revision() - 1 },
    { expiresAtMs: Date.now() }, { expiresAtMs: Date.now() + proposalLifetimeMs * 2 }
  ]) {
    assert.equal(ok(store.pull({ ...launch, proposalGrant: { ...current, ...bad } })).data, null);
  }
  const extra = { ...launch, proposalGrant: { ...current, role: 'root' } };
  assert.equal(store.pull(extra).ok, false);
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(approve(), true);
  db.exec('UPDATE proposal_grants SET expires_ms = 1');
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(approve(), true);
  ok(store.pull({ ...channel, action: 'disconnect', owner: 'obsolete' }));
  assert.equal(ok(store.submitProposal(event)).data, true);
  ok(store.pull({ ...channel, action: 'disconnect' }));
  assert.equal(db.prepare('SELECT 1 FROM proposal_grants').get(), undefined);
});

test('replacing a base or transitive prerequisite marks the original stale and replay cannot silently rebase it', t => {
  for (const seq of [1, 3]) {
    const { store, event, list } = setup(t);
    ok(store.submitProposal(event));
    const [initial] = list();
    ok(store.publishRevision({ ...original, requestId: 'replace', baseSeq: seq,
      ...(seq === 1 && { topic: 'api', subject: 'api.shape' }), body: 'Changed' }));
    ok(store.submitProposal(event));
    assert.deepEqual(list(), [{ ...initial, stale: true }]);
  }
});

test('withdrawal, deletion and loss of membership or binding erase related private text', t => {
  for (const change of ['withdraw', 'delete', 'leave', 'unbind', 'rebind', 'group']) {
    const { store, db, event, list, revision } = setup(t);
    ok(store.submitProposal(event));
    assert.equal(list().length, 1);
    const command = { requestId: 'remove', groupId: 'g', expectedStateRevision: revision() };
    if (change === 'withdraw') ok(store.withdrawRevision({ ...command, seq: 1 }));
    if (change === 'delete') ok(store.deleteRevisionContent({ ...command, seq: 3 }));
    if (change === 'leave') ok(store.leaveGroup({ ...command, membershipId: 'm', leftAtMs: 2 }));
    if (change === 'unbind') ok(store.revokeBinding({ ...command, sessionId: 's', bindingId: event.bindingId }));
    if (change === 'rebind') ok(store.bindSession({ ...command, sessionId: 's', source }));
    if (change === 'group') ok(store.deleteGroup(command));
    assert.deepEqual(list(), [], change);
    assert.equal(ok(store.submitProposal(event)).data, false, change);
    assert.equal(db.prepare('SELECT 1 FROM private_proposals WHERE payload IS NOT NULL').get(), undefined, change);
    if (change !== 'delete' && change !== 'withdraw') {
      assert.equal(db.prepare('SELECT 1 FROM proposal_events').get(), undefined, change);
    }
  }
});

test('a failed event insert rolls back the draft and full queues reject without evicting or consuming the event', t => {
  const { store, db, event, list, revision } = setup(t);
  db.exec("CREATE TEMP TRIGGER fail_event BEFORE INSERT ON proposal_events BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  assert.equal(store.submitProposal(event).ok, false);
  assert.deepEqual(list(), []);
  db.exec('DROP TRIGGER fail_event');
  for (let i = 0; i < 20; i++) {
    const input = { ...event, eventId: 'toolu_' + i, proposal: { ...proposal, after: 'change-' + i } };
    assert.equal(ok(store.submitProposal(input)).data, true);
  }
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(list().length, 20);
  ok(store.dismissProposal({ ...scope, id: list()[0].id, expectedStateRevision: revision() }));
  assert.equal(ok(store.submitProposal(event)).data, true);
  assert.equal(list().length, 20);
});

test('hidden items retain their place without consuming visible queue slots after a subscription change', t => {
  const { store, db, event, list, approve, revision } = setup(t);
  ok(store.publishRevision({ ...original, requestId: 'independent', subject: 'model.other' }));
  for (let i = 0; i < 20; i++) {
    const input = { ...event, eventId: 'toolu_' + i, proposal: { ...proposal, after: 'old-' + i } };
    assert.equal(ok(store.submitProposal(input)).data, true);
  }
  const originalIds = list().map(item => item.id);
  ok(store.setSubscriptions({ ...group, requestId: 'hide-api', topics: ['model'] }));
  assert.deepEqual(list(), []);
  assert.equal(approve(), true);
  const independent = { ...event, proposal: { ...proposal, subject: 'model.other' } };
  assert.equal(ok(store.submitProposal(independent)).data, true);
  const [visible] = list();
  assert.equal(visible.subject, 'model.other');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM private_proposals WHERE payload IS NOT NULL').get()?.n, 21);
  ok(store.setSubscriptions({ ...group, requestId: 'restore-api', topics: ['api', 'model'] }));
  assert.deepEqual(list().map(item => item.id), originalIds);
  ok(store.dismissProposal({ ...scope, id: originalIds[0], expectedStateRevision: revision() }));
  assert.deepEqual(list().map(item => item.id), [...originalIds.slice(1), visible.id]);
});

test('an agent cannot downgrade the risk of a critical base revision', t => {
  const { store, event, list } = setup(t);
  ok(store.publishRevision({ ...original, requestId: 'critical', baseSeq: 3, risk: 'critical' }));
  assert.equal(ok(store.submitProposal({ ...event, proposal: { ...proposal, risk: 'normal' } })).data, true);
  assert.equal(list()[0].risk, 'critical');
});

test('only the owning worker can submit and re-opening requires fresh consent without losing event markers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-private-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worker = join(process.cwd(), 'dist', 'collaboration-worker.cjs');
  const first = new CollaborationWorkerClient(worker);
  const second = new CollaborationWorkerClient(worker);
  try {
    const a = ok(await first.open(root, projectId)).data;
    const b = ok(await second.open(root, projectId)).data;
    const joined = ok(await a.mutate('joinHistory', { ...scope, source, groupId: 'g', newGroupName: 'Vision',
      name: 'Tester', role: 'Test', topics: ['model'], expectedStateRevision: 0 }));
    const bound = ok(await a.mutate('bindSession', { sessionId: 's', source, expectedStateRevision: joined.stateRevision }));
    const binding = ok(await a.query('getBinding', { sessionId: 's' })).data;
    assert.ok(binding);
    const channel = { bindingId: binding.id, owner: 'first' };
    ok(await a.mutate('pull', { ...connect, ...channel, proposalGrant: grant(bound.stateRevision) }));
    const head = ok(await a.mutate('publishRevision', { ...original, expectedStateRevision: bound.stateRevision }));
    const event = { ...channel, membershipId: 'm', eventId: 'toolu_event', expiresAtMs: Date.now() + 60_000, proposal };
    const extra = { ...event, actor: 'do-not-echo' };
    const denied = await a.mutate('submitProposal', extra);
    assert.ok(!denied.ok && denied.code === 'INVALID_INPUT' && !denied.message.includes(extra.actor));
    const [owner, other] = await Promise.all([a.mutate('submitProposal', event), b.mutate('submitProposal', event)]);
    assert.equal(ok(owner).data, true);
    assert.equal(ok(other).data, false);
    assert.equal(ok(owner).stateRevision, head.stateRevision);
    assert.equal(ok(other).stateRevision, head.stateRevision);
    await first.close();
    const next = ok(await first.open(root, projectId)).data;
    assert.equal(ok(await next.mutate('submitProposal', event)).data, false);
    const fresh = { ...event, eventId: 'toolu_fresh', proposal: { ...proposal, after: 'new text' } };
    assert.equal(ok(await next.mutate('submitProposal', fresh)).data, false);
    const successor = { ...channel, owner: 'next' };
    ok(await next.mutate('pull', { ...connect, ...successor, proposalGrant: grant(head.stateRevision) }));
    assert.equal(ok(await b.mutate('submitProposal', event)).data, false);
    const replay = { ...event, ...successor };
    assert.equal(ok(await next.mutate('submitProposal', replay)).data, true);
    const pending = ok(await next.query('listProposals', scope));
    assert.equal(pending.data.length, 1);
    assert.equal(pending.data[0].baseSeq, 1);
    const dismiss = { ...scope, id: pending.data[0].id, expectedStateRevision: pending.stateRevision };
    assert.equal(ok(await next.mutate('dismissProposal', dismiss)).data, true);
    await first.close();
    const restored = ok(await first.open(root, projectId)).data;
    ok(await restored.mutate('pull', { ...connect, ...successor, proposalGrant: grant(head.stateRevision) }));
    assert.equal(ok(await restored.mutate('submitProposal', replay)).data, false);
    assert.deepEqual(ok(await restored.query('listProposals', scope)).data, []);
  } finally {
    await Promise.all([first.dispose(), second.dispose()]);
  }
});
