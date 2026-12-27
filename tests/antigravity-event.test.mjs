import test from 'node:test';
import assert from 'node:assert/strict';
import { probeAntigravityEvent, probeAntigravityMcp } from '../src/collaboration/adapters/probe';

const a = 'ef3d1db6-ed93-4095-8f3b-7b13037f6fca';
const b = '16cfa738-65b1-4f3f-9615-6fa0f6c1228a';
const c = 'b8c0eaec-8daa-4534-bae4-c59e795c2eaf';
const root = '/fixture/project';
const agy = /** @type {const} */ ({ surface: 'agy', root, platform: 'posix' });
const app = /** @type {const} */ ({ ...agy, surface: 'antigravity-app' });
const unknown = { status: 'unknown', compaction: 'unknown' };
const start = { hookEventName: 'SessionStart', rootConversationId: a, conversationId: a, workspacePaths: [root] };
const invoke = { ...start, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 2 };
const toolCall = { id: 'toolu_01', name: 'mcp_fixture_diagnose' };
const pre = { ...start, hookEventName: 'PreToolUse', stepIdx: 0, toolCall };

for (const target of [app, agy]) {
  const { surface } = target;
  const dir = '/fixture/.gemini/' + (surface === 'agy' ? 'antigravity-cli' : 'antigravity');
  const observed = /** @type {const} */ ({ status: 'observed', surface, sessionId: a, compaction: 'unknown' });

  test('M08-07 ' + surface + ' projects only native header IDs, independent of counters and payloads', () => {
    const artifactDirectoryPath = dir + '/brain/' + a;
    const common = {
      cwd: '/fixture/commands', lastUserInput: '/compact', modelName: 'fixture',
      artifactDirectoryPath, transcriptPath: artifactDirectoryPath + '/.system_generated/logs/transcript.jsonl'
    };
    for (const hook of [start, invoke, { ...invoke, hookEventName: 'PostInvocation' }]) {
      const result = probeAntigravityEvent(target, { ...hook, ...common });
      assert.deepEqual(result, { ...observed, hookEventName: hook.hookEventName });
      assert.equal(result.status === 'observed' && result.toolCall, undefined);
    }
    for (const hookEventName of ['PreToolUse', 'PostToolUse']) {
      const event = { ...common, ...pre, hookEventName, toolCall: { ...toolCall, args: { conversationId: b } },
        ...(hookEventName === 'PostToolUse' && { result: 'CHECKPOINT', error: '' }) };
      const result = probeAntigravityEvent(target, event);
      assert.deepEqual(result, { ...observed, hookEventName, toolCall });
      if (result.status === 'observed' && result.hookEventName === 'PreToolUse') {
        assert.equal(result.toolCall.id, toolCall.id);
        assert.equal(result.toolCall.name, toolCall.name);
        assert.notEqual(result.toolCall, event.toolCall);
      }
    }
    assert.deepEqual(probeAntigravityEvent(target, { ...pre, conversationId: b, artifactDirectoryPath: dir + '/brain/' + b }),
      { ...observed, hookEventName: 'PreToolUse', agentId: b, toolCall });
  });

  test('M08-07 ' + surface + ' rejects mixed schemas, ambiguous checkpoints and incomplete tool calls', () => {
    for (const raw of [
      null, [], Object.create(start), { ...start, get conversationId() { throw Error('unread'); } },
      { ...start, rootConversationId: undefined }, { ...start, conversationId: 'worker' },
      { ...start, conversationId: a.toUpperCase() }, { ...start, session_id: a },
      { ...start, root_conversation_id: a }, { ...start, parentConversationId: b },
      { ...start, agentId: b }, { ...start, _meta: { threadId: b } }, { ...start, cwd: [root] },
      { ...start, hookEventName: 'PostCompact' }, { ...invoke, source: 'compact' },
      { ...invoke, checkpoint: 'DONE' }, { ...invoke, initialNumSteps: -1 },
      { ...invoke, invocationNum: '0' }, { ...invoke, toolCall }, { ...pre, stepIdx: 0.5 },
      ...[null, {}, { id: 'tool' }, { name: 'tool' }, { ...toolCall, id: ' ' }, { ...toolCall, name: '' },
        { ...toolCall, args: [] }, { ...toolCall, sessionId: a }].map(toolCall => ({ ...pre, toolCall }))
    ]) assert.deepEqual(probeAntigravityEvent(target, raw), unknown);
  });

  test('M08-07 ' + surface + ' requires one matching mount and checks optional artifact and log paths', () => {
    for (const workspacePaths of [[], [root, root], [root, '/other'], ['/fixture/Project'], [root + '/sub'],
      ['project'], [root + '/.'], [root + '/x/..'], [root + '\0'], [null], root]) {
      assert.deepEqual(probeAntigravityEvent(target, { ...start, cwd: root, workspacePaths }), unknown);
    }
    for (const extra of [
      { artifactDirectoryPath: dir + '/brain/' + b },
      { artifactDirectoryPath: '/fixture/antigravity-ide/brain/' + a },
      { transcriptPath: dir + '/brain/' + a + '/transcript.jsonl' },
      { transcriptPath: dir + '/brain/' + b + '/.system_generated/logs/transcript.jsonl' },
      { artifactDirectoryPath: dir + '/brain/' + a,
        transcriptPath: '/other' + dir + '/brain/' + a + '/.system_generated/logs/transcript.jsonl' }
    ]) assert.deepEqual(probeAntigravityEvent(target, { ...start, ...extra }), unknown);
    const full = dir + '/brain/' + a + '/.system_generated/logs/transcript_full.jsonl';
    assert.equal(probeAntigravityEvent(target, { ...pre, transcriptPath: full }).status,
      target === agy ? 'observed' : 'unknown');
    for (const path of [full + '.bak', full.replace('/logs/', '/'), full.replace(a, b)]) {
      assert.deepEqual(probeAntigravityEvent(target, { ...pre, transcriptPath: path }), unknown);
    }
    const other = target === agy ? app : agy;
    assert.deepEqual(probeAntigravityEvent(other, { ...start, artifactDirectoryPath: dir + '/brain/' + a }), unknown);
    assert.deepEqual(probeAntigravityEvent({ ...other, dataDir: dir }, start), unknown);
  });
}

const current = 'antigravity.google/conversation_id';
const parent = 'antigravity.google/parent_conversation_id';
const session = 'antigravity.google/root_conversation_id';
const artifacts = 'antigravity.google/artifacts_dir';
const init = { event: 'init', conversation_id: a, init: { cwd: root, tools: ['diagnose'], permission_mode: 'request-review' } };
const params = { name: 'diagnose', arguments: { conversationId: c }, _meta: {
  [session]: a, [current]: a, [artifacts]: '/fixture/antigravity-cli/brain/' + a, progressToken: 1
} };

test('M08-07 agy 1.6.4 compares only conversation identity without an MCP tool call ID', () => {
  for (const evidence of [{ init }, { hook: start }, { hook: invoke }, { hook: pre, init }]) {
    assert.equal(probeAntigravityMcp(agy, params, evidence), 'matched');
    assert.equal(probeAntigravityMcp(app, params, evidence), 'unknown');
  }
  const other = { _meta: { [session]: b, [current]: b } };
  assert.equal(probeAntigravityMcp(agy, other, { hook: pre }), 'mismatch');
  assert.equal(probeAntigravityMcp(agy, other, { init }), 'mismatch');
  const checkpoint = { event: 'step_update', step_update: { conversation_id: a, state: 'DONE', step_type: 'checkpoint' } };
  for (const evidence of [
    {}, { hook: { ...invoke, conversationId: null }, init }, { init: { ...init, conversation_id: b }, hook: pre },
    { init: { ...init, init: { cwd: root + '-copy' } } }, { init: checkpoint }, { hook: checkpoint },
    { init: { event: 'result', result: { conversation_id: a, status: 'SUCCESS' } } }
  ]) assert.equal(probeAntigravityMcp(agy, params, evidence), 'unknown');
  for (const _meta of [
    null, {}, { [session]: a }, { [current]: a }, { [session]: a, [current]: a, [parent]: a },
    { ...params._meta, session_id: b }, { ...params._meta, [artifacts]: '/fixture/antigravity/brain/' + a }
  ]) assert.equal(probeAntigravityMcp(agy, { ...params, _meta }, { hook: pre }), 'unknown');
  for (const call of [
    { arguments: params }, { ...params, name: true }, { ...params, arguments: 'diagnose' },
    { ...params, conversation_id: a }, { ...params, toolCall }
  ]) assert.equal(probeAntigravityMcp(agy, call, { init }), 'unknown');
  const hook = { ...pre, artifactDirectoryPath: '/different/antigravity-cli/brain/' + a };
  assert.equal(probeAntigravityMcp(agy, params, { hook }), 'unknown');
});

test('M08-07 agy checks the active child as well as its root and direct parent', () => {
  const hook = { ...pre, conversationId: b };
  const child = { _meta: { [current]: b, [session]: a, [parent]: a } };
  assert.equal(probeAntigravityMcp(agy, child, { hook, init }), 'matched');
  const projected = { _meta: { [current]: b, [session]: a } };
  assert.equal(probeAntigravityMcp(agy, projected, { hook }), 'unknown');
  assert.equal(probeAntigravityMcp(agy, child, { init }), 'unknown');
  assert.equal(probeAntigravityMcp(agy, child, { hook: pre }), 'mismatch');
  assert.equal(probeAntigravityMcp(agy, params, { hook }), 'mismatch');
  assert.equal(probeAntigravityMcp(agy, child, { hook: { ...hook, conversationId: c } }), 'mismatch');
  for (const id of [b, c, null]) {
    assert.equal(probeAntigravityMcp(agy, { _meta: { ...child._meta, [parent]: id } }, { hook }), 'unknown');
  }
});

test('M08-07 agy accepts a pinned Windows data directory for isolated headless replay', () => {
  const target = /** @type {const} */ ({ ...agy, root: 'D:\\probe', dataDir: 'D:\\fixtures\\cli', platform: 'win32' });
  const artifactDirectoryPath = 'd:/fixtures/cli/brain/' + a;
  const hook = { ...pre, workspacePaths: ['d:/probe/'], artifactDirectoryPath };
  const call = { ...params, _meta: { ...params._meta, [artifacts]: artifactDirectoryPath } };
  assert.equal(probeAntigravityMcp(target, call, { hook }), 'matched');
  assert.equal(probeAntigravityMcp({ ...target, dataDir: 'D:\\other' }, call, { hook }), 'unknown');
  assert.equal(probeAntigravityMcp(target, params, { hook }), 'unknown');
});
