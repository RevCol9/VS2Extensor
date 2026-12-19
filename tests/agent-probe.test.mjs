import test from 'node:test';
import assert from 'node:assert/strict';
import { probeSessionSeparation } from '../src/collaboration/adapters/probe';
import { decideDelivery } from '../src/collaboration/domain/access';

const a = '45739f23-f353-4a1f-8b8a-5cb9b9798119';
const b = 'bbc164b8-3772-47cf-a72e-68b70dfbe3a3';
const root = 'D:\\probe';
const workspace = { root, platform: /** @type {const} */ ('win32') };

/** @param {string} id @param {object} [change] */
function google(id, change = {}) {
  return { sessionId: id, event: {
    hookEventName: 'PreInvocation', conversationId: id, rootConversationId: id,
    workspacePaths: ['d:/probe'], cwd: 'D:\\unrelated', invocationNum: 0, ...change
  } };
}

for (const surface of /** @type {const} */ (['antigravity-app', 'agy'])) {
  const target = { surface, ...workspace };
  test('M06-01 ' + surface + ' uses the mounted root and native IDs across counter resets', () => {
    const first = google(a, { invocationNum: 7 });
    assert.equal(probeSessionSeparation(target, [first, google(b), google(a)]), 'supported');
    const child = { ...google(a, { conversationId: b }), agentId: b };
    assert.equal(probeSessionSeparation(target, [first, child, google(a)]), 'supported');
    assert.equal(probeSessionSeparation(target, [first, google(b, { rootConversationId: a }), first]), 'unsupported');
  });

  test('M06-01 ' + surface + ' does not guess root or parent from cwd, title, logs or old builds', () => {
    for (const change of [
      { rootConversationId: undefined }, { conversationId: '' }, { workspacePaths: [root, 'D:/else'] },
      { workspacePaths: ['D:/probe-copy'], cwd: root }, { workspacePaths: undefined, WorkspacePaths: [root] },
      { hookEventName: 'Stop' }, { workspacePaths: [] }
    ]) {
      assert.equal(probeSessionSeparation(target, [google(a), google(b, change), google(a)]), 'unknown');
    }
  });
}

test('M06-01 Claude separates sidechains of one session and refuses incomplete or conflicting evidence', () => {
  const target = { surface: /** @type {const} */ ('claude-code'), ...workspace };
  const main = { sessionId: a, event: { hook_event_name: 'PreToolUse', session_id: a, cwd: root } };
  const child = {
    sessionId: a, agentId: 'worker', event: { ...main.event, agent_id: 'worker' },
    transcript: { isSidechain: true, sessionId: a, agentId: 'worker' }
  };
  assert.equal(probeSessionSeparation(target, [main, child, main]), 'supported');
  const sibling = { ...child, agentId: 'other', event: { ...main.event, agent_id: 'other' },
    transcript: { ...child.transcript, agentId: 'other' } };
  assert.equal(probeSessionSeparation(target, [child, sibling, child]), 'supported');
  assert.equal(probeSessionSeparation(target, [main, { ...child, event: main.event }, main]), 'unknown');
  for (const change of [{ agentId: '' }, { agentId: 'other' }, { isSidechain: false }, { sessionId: b }]) {
    const invalid = { ...child, transcript: { ...child.transcript, ...change } };
    assert.equal(probeSessionSeparation(target, [main, invalid, main]), 'unknown');
  }
  const ambiguous = { ...main, event: { ...main.event, isSidechain: true, agentId: 'child' } };
  assert.equal(probeSessionSeparation(target, [ambiguous, child, main]), 'unknown');
  const logsOnly = { ...child, event: child.transcript };
  assert.equal(probeSessionSeparation(target, [main, logsOnly, main]), 'unknown');
});

test('M06-01 Codex compares all three MCP calls against independent thread/start results', () => {
  const target = { surface: /** @type {const} */ ('codex-app-server'), ...workspace };
  const first = { sessionId: a, event: { _meta: { threadId: a } } };
  const second = { sessionId: b, event: { _meta: { threadId: b } } };
  assert.equal(probeSessionSeparation(target, [first, second, first]), 'supported');
  assert.equal(probeSessionSeparation(target, [first, first, first]), 'unknown');
  assert.equal(probeSessionSeparation(target, [first, second, second]), 'unknown');
  assert.equal(probeSessionSeparation(target, [first, second, { ...first, event: second.event }]), 'unsupported');
  for (const event of [null, [], { arguments: { threadId: b } }, { session_id: b }, { _meta: { threadId: ' ' } }]) {
    assert.equal(probeSessionSeparation(target, [first, { ...second, event }, first]), 'unknown');
  }
  // Session correlation alone provides neither a binding nor an automatic channel.
  assert.equal(decideDelivery({ mode: 'auto', risk: 'normal', approval: 'approved', hasAutoChannel: false }), 'manual');
});
