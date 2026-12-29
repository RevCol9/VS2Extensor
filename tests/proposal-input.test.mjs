import assert from 'node:assert/strict';
import test from 'node:test';
import { isProposalInput, proposalSchema } from '../src/collaboration/domain/proposal';
import { decodeCollabRequest } from '../src/collaboration/host/protocol';
import { dispatchCollabCommand } from '../src/collaboration/host/handlers';

const proposal = {
  decision: 'confirmed', topic: 'model', subject: 'model.box', risk: 'critical',
  title: '检测框坐标', before: 'xywh', after: 'xyxy', evidence: '第 7 轮明确确认修改输出格式'
};

test('M12 only a structured decision can enter review, with no agent-provided provenance or permissions', () => {
  const events = ['suggestion', 'rejected', 'unknown', 'confirmed'].map(decision => ({ ...proposal, decision }));
  assert.deepEqual(events.filter(isProposalInput), [proposal]);
  assert.equal(proposalSchema.additionalProperties, false);
  for (const key of proposalSchema.required) {
    assert.equal(isProposalInput({ ...proposal, [key]: undefined }), false);
    assert.equal(isProposalInput(Object.defineProperty({ ...proposal }, key, { get() { assert.fail(); } })), false);
  }
  for (const key of ['bindingId', 'eventId', 'groupId', 'sessionId', 'author', 'tool', 'expiresAtMs',
    'baselinePassed', 'approved', 'status', 'payload', 'verified', 'requiresSeqs', 'baseSeq']) {
    assert.equal(isProposalInput({ ...proposal, [key]: 'invented' }), false);
  }
  for (const difference of [{ before: 'xyxy' }, { topic: 'other' }, { risk: 'safe' },
    { after: 'x'.repeat(241) }, { evidence: ' ' }, { evidence: 'a\nb' }, { subject: 'model.\u200BBox' }]) {
    assert.equal(isProposalInput({ ...proposal, ...difference }), false);
  }
});

test('M12 rejects private credentials, conversation framing and local paths before storage', () => {
  for (const field of ['subject', 'title', 'before', 'after', 'evidence']) {
    for (const text of ['--password example', '密码：示例', 'api_key=fictional',
      'https://example.org/path', 'C:\\Users\\sample', '/home/example/project',
      '<extensor-context>', 'authorization: Bearer sample', '{{nested}}', '\u202Etest']) {
      assert.equal(isProposalInput({ ...proposal, [field]: text }), false, field);
    }
  }
});

test('M12 sidebar can only request a scoped launch, review or dismissal', () => {
  const scope = { sessionId: 'test', membershipId: 'member' };
  const envelope = { protocol: 1, viewId: 'view', requestId: 'req' };
  for (const type of ['collab.openProposalPull', 'collab.listProposals', 'collab.dismissProposal']) {
    const payload = type === 'collab.dismissProposal' ? { ...scope, id: 'proposal' } : scope;
    const message = { ...envelope, type, payload };
    assert.equal(decodeCollabRequest(message).ok, false);
    assert.ok(decodeCollabRequest({ ...message, expectedStateRevision: 1 }).ok);
    for (const extra of [{ membershipId: '' }, { sessionId: '' }, { proposal }, { owner: 'X' }, { approved: true }]) {
      assert.equal(decodeCollabRequest({ ...message, expectedStateRevision: 1, payload: { ...payload, ...extra } }).ok, false);
    }
  }
  assert.equal(decodeCollabRequest({ ...envelope, type: 'collab.submitProposal', payload: proposal }).ok, false);
});

test('M12 a proposal cleared while resolving the project cannot reappear through an earlier read', async () => {
  let present = true;
  const runtime = /** @type {import('../src/collaboration/host/handlers').CommandRuntime} */ (/** @type {unknown} */ ({
    active: { connection: {
      isActive: () => true, query: async () => ({ ok: true, stateRevision: 4, data: present ? [proposal] : [] })
    } },
    memoryScope: { sameProject: async () => { present = false; return true; }, isCurrent: () => true }
  }));
  const result = await dispatchCollabCommand({ protocol: 1, type: 'collab.listProposals', expectedStateRevision: 4,
    viewId: 'view', requestId: 'req', payload: { sessionId: 's', membershipId: 'm' } }, runtime);
  assert.ok(result.ok);
  assert.deepEqual(result.data, { proposals: [] });
});
