import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { draftReference } from '../src/collaboration/domain/proposal';

/** @template T @param {import('../src/collaboration/storage/worker-protocol').WorkerQueryResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/** @param {import('node:test').TestContext} t */
async function openBound(t, codex = false) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-proposal-queue-'));
  const client = new CollaborationWorkerClient(join(process.cwd(), 'dist', 'collaboration-worker.cjs'));
  t.after(async () => {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const connection = ok(await client.open(root, 'b'.repeat(64))).data;
  const source = { adapterId: codex ? 'codex' : 'claude-code', environmentId: 'local:' + process.platform,
    installationId: 'test', nativeSessionId: 'root', nativeAgentId: null };
  const scope = { membershipId: 'm', sessionId: 's' };
  const joined = ok(await connection.mutate('joinHistory', { ...scope, source, name: 'Tester', role: 'Test',
    groupId: 'g', newGroupName: 'Vision', topics: ['model'], expectedStateRevision: 0 }));
  const bound = ok(await connection.mutate('bindSession', {
    sessionId: 's', source, expectedStateRevision: joined.stateRevision
  }));
  const binding = ok(await connection.query('getBinding', { sessionId: 's' })).data;
  assert.ok(binding);
  const channel = { bindingId: binding.id, owner: 'first' };
  const expiresAtMs = Date.now() + 60_000;
  const grant = { membershipId: 'm', expectedStateRevision: bound.stateRevision, expiresAtMs };
  assert.equal(ok(await connection.mutate('pull', codex ?
    { action: 'connect', ...channel, proposalGrant: { ...grant, autoDetect: true } } :
    { action: 'connect', adapterId: 'claude-code', ...channel, proposalGrant: grant })).data, true);
  const proposal = /** @type {const} */ ({ decision: 'confirmed', topic: 'model', subject: 'model.box',
    title: 'Box format', before: 'xywh', after: 'xyxy', evidence: 'Decision 1', risk: 'critical' });
  ok(await connection.mutate('publishRevision', { groupId: 'g', subject: proposal.subject, topic: proposal.topic,
    title: 'Box', body: proposal.before, status: 'active', publishedAtMs: 1, risk: 'normal' }));
  return { connection, channel, expiresAtMs, proposal, scope, client, root };
}

test('two queued editors cannot both replace the same version', async t => {
  const { connection, scope, channel, expiresAtMs, proposal } = await openBound(t);
  const event = { ...channel, expiresAtMs, membershipId: scope.membershipId, eventId: 'first' };
  assert.ok(ok(await connection.mutate('submitProposal', { ...event, proposal })).data);
  const { before, ...fields } = proposal;
  const draftRef = draftReference(channel.owner, event.eventId);
  const results = await Promise.all(['left', 'right'].map(after => connection.mutate('submitProposal',
    { ...event, eventId: after, proposal: { ...fields, operation: 'revise', after, draftRef } })));
  assert.deepEqual(results.map(result => ok(result).data), [true, false]);
  assert.deepEqual(ok(await connection.query('listProposals', scope)).data.map(p => p.after), ['left']);
});

test('M12 only a trusted decision event can set local detection provenance and the grant does not survive reopen', async t => {
  const { connection, channel, expiresAtMs, scope, client, root } = await openBound(t, true);
  const event = { ...channel, membershipId: 'm', expiresAtMs, eventId: 'decision.' + 'a'.repeat(64),
    decision: { subject: 'model.box', after: 'xyxy' } };
  for (const invalid of [{ ...event, actor: 'mock' }, { ...event, decision: { ...event.decision, title: 'mock' } },
    { ...event, detected: true }, { ...event, eventId: 'toolu_fake' }]) {
    const result = await connection.mutate('submitDecision', invalid);
    assert.ok(!result.ok && result.code === 'INVALID_INPUT');
  }
  assert.equal(ok(await connection.mutate('submitDecision', event)).data, true);
  await client.close();
  const reopened = ok(await client.open(root, 'b'.repeat(64))).data;
  assert.equal(ok(await reopened.mutate('submitDecision', event)).data, false);
  const pending = ok(await reopened.query('listProposals', scope));
  assert.equal(pending.data.length, 1);
  assert.equal(pending.data[0].detected, true);
  assert.equal(pending.data[0].before, 'xywh');
  assert.equal(pending.data[0].after, 'xyxy');
  assert.equal(ok(await reopened.mutate('pull', { action: 'connect', ...channel,
    proposalGrant: { membershipId: 'm', expiresAtMs, expectedStateRevision: pending.stateRevision, autoDetect: true }
  })).data, true);
  assert.equal(ok(await reopened.mutate('submitDecision', event)).data, true);
  assert.deepEqual(ok(await reopened.query('listProposals', scope)).data, pending.data);
});

test('M12 disconnect cancels only unsent proposals owned by the closing channel', async t => {
  const { connection, channel, expiresAtMs, proposal, scope } = await openBound(t);
  // One synchronous turn. The first write was posted; the rest have not crossed the Worker boundary.
  const event = { ...channel, membershipId: 'm', eventId: 'toolu_1', expiresAtMs, proposal };
  const active = connection.mutate('submitProposal', event);
  const otherOwner = connection.mutate('submitProposal', { ...event, owner: 'other' });
  const otherBinding = connection.mutate('submitProposal', { ...event, bindingId: 'other' });
  const queued = [2, 3].map(index => connection.mutate('submitProposal', {
    ...event, eventId: 'toolu_' + index, proposal: { ...proposal, after: 'queued-' + index }
  }));
  const decision = connection.mutate('submitDecision', { ...channel, membershipId: 'm', eventId: 'decision.' + 'd'.repeat(64),
    expiresAtMs, decision: { subject: 'model.box', before: 'xywh', after: 'xyxy' } });
  const stop = connection.mutate('pull', { action: 'disconnect', ...channel });

  for (const result of await Promise.all([...queued, decision])) {
    if (result.ok || result.code !== 'WORKER_CANCELLED') assert.fail('Expected cancellation before dispatch');
    assert.equal(result.outcome, undefined);
  }
  assert.equal(ok(await active).data, true);
  // These reach the Worker and fail authorization there, not at queue cancellation.
  for (const result of await Promise.all([otherOwner, otherBinding])) assert.equal(ok(result).data, false);
  ok(await stop);
  assert.equal(ok(await connection.mutate('submitProposal', event)).data, false);
  const items = ok(await connection.query('listProposals', scope)).data;
  assert.deepEqual(items.map(item => item.after), ['xyxy']);
});
