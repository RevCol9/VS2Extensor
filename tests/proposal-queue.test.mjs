import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

/** @template T @param {import('../src/collaboration/storage/worker-protocol').WorkerQueryResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

test('M12 disconnect cancels only unsent proposals owned by the closing channel', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-proposal-queue-'));
  const client = new CollaborationWorkerClient(join(process.cwd(), 'dist', 'collaboration-worker.cjs'));
  t.after(async () => {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const connection = ok(await client.open(root, 'b'.repeat(64))).data;
  const source = { adapterId: 'claude-code', environmentId: 'local:' + process.platform,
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
  assert.equal(ok(await connection.mutate('pull', { action: 'connect', adapterId: 'claude-code',
    ...channel, proposalGrant: grant })).data, true);
  const proposal = /** @type {const} */ ({ decision: 'confirmed', topic: 'model', subject: 'model.box',
    title: 'Box format', before: 'xywh', after: 'xyxy', evidence: 'Decision 1', risk: 'critical' });
  ok(await connection.mutate('publishRevision', { groupId: 'g', subject: proposal.subject, topic: proposal.topic,
    title: 'Box', body: proposal.before, status: 'active', publishedAtMs: 1, risk: 'normal' }));

  // One synchronous turn. The first write was posted; the rest have not crossed the Worker boundary.
  const event = { ...channel, membershipId: 'm', eventId: 'toolu_1', expiresAtMs, proposal };
  const active = connection.mutate('submitProposal', event);
  const otherOwner = connection.mutate('submitProposal', { ...event, owner: 'other' });
  const otherBinding = connection.mutate('submitProposal', { ...event, bindingId: 'other' });
  const queued = [2, 3].map(index => connection.mutate('submitProposal', {
    ...event, eventId: 'toolu_' + index, proposal: { ...proposal, after: 'queued-' + index }
  }));
  const stop = connection.mutate('pull', { action: 'disconnect', ...channel });

  for (const result of await Promise.all(queued)) {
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
