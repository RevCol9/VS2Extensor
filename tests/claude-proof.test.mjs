import test from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeProofs, projectClaudeHook } from '../src/collaboration/adapters/claude-proof';

const session = 'root-a';
const root = 'D:\\Probe\\案例';
const id = 'toolu_Ab-12_X';
const server = { name: 'extensor', source: 'dynamic' };
const minimal = {
  hook_event_name: 'PreToolUse', session_id: session, cwd: 'd:/Probe/案例',
  tool_use_id: id, tool_name: 'mcp__extensor__get_context', tool_input: {}, mcp_server: server
};
const hook = {
  ...minimal, permission_mode: 'default', transcript_path: 'synthetic-private-path',
  prompt_id: 'synthetic-prompt', effort: 'medium', model: 'synthetic-model', context_window: { used: 12 }
};
const meta = { 'claudecode/toolUseId': id, progressToken: 2 };
const request = { name: 'get_context', arguments: {}, _meta: meta };
const receipt = { planId: 'private-plan', seqs: [9, 2] };
const ack = { ...hook, tool_name: 'mcp__extensor__acknowledge', tool_input: receipt };

/** @param {object} [event] */
function project(event = hook) {
  return projectClaudeHook(event, session, root);
}

/** @param {unknown} [proof] */
function ready(proof = project()) {
  const proofs = createClaudeProofs(session, root);
  proofs.remember(proof);
  return proofs;
}

test('M08-06 accepts the 2.1.358 root fields without using optional metadata as identity', () => {
  const proof = project(minimal);
  assert.ok(proof?.digest);
  assert.deepEqual(project(hook), proof);
  assert.equal(ready().consume(request), true);
  for (const key of Object.keys(minimal)) {
    const partial = Object.fromEntries(Object.entries(hook).filter(([name]) => name !== key));
    assert.deepEqual(project(partial), key === 'tool_use_id' ? undefined : { id });
  }
  for (const change of [{ agent_id: 'child', agent_type: 'probe' }, { agent_type: null }, { unknown: 1 }]) {
    assert.deepEqual(project({ ...hook, ...change }), { id });
  }
});

test('M08-06 projects only an ID and a stable digest, preserving exact arguments', () => {
  const proof = project(ack);
  assert.ok(proof?.digest);
  assert.match(proof.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(proof, { id, digest: proof.digest });
  const args = { seqs: [9, 2], planId: receipt.planId };
  assert.deepEqual(project({ ...ack, cwd: root, transcript_path: 'elsewhere', tool_input: args }), proof);
  const params = { ...request, name: 'acknowledge', arguments: args };
  assert.equal(ready(proof).consume(params), true);
  for (const change of [{ seqs: [2, 9] }, { seqs: [9] }, { planId: 'other' }]) {
    assert.equal(ready(proof).consume({ ...params, arguments: { ...args, ...change } }), false);
  }
  assert.equal(ready(proof).consume(request), false);
  for (const input of [{}, { tokens: 1536 }, { tokens: 4096 }]) {
    const proofs = ready(project({ ...hook, tool_input: input }));
    assert.equal(proofs.consume({ ...request, arguments: input }), true);
  }
  assert.equal(ready().consume({ ...request, arguments: { tokens: 4096 } }), false);
});

test('M08-06 missing IDs are ignored and ambiguous Hook identities veto the ID', () => {
  for (const value of [null, [], {}, 2, 'toolu_', 'call_1', 'toolu_a b', 'toolu_a\n', 'toolu_' + 'x'.repeat(123)]) {
    assert.equal(project({ ...hook, tool_use_id: value }), undefined);
  }
  for (const change of [
    { session_id: 'root-b' }, { hook_event_name: 'PostToolUse' }, { cwd: 'D:/probe/案例' },
    { cwd: 'D:/Probe/案例/child' }, { agent_id: null }, { agent_type: undefined }, { agent_id: 'child' },
    { agent_type: 'explore' }, { agentId: 'child' }, { isSidechain: false }, { sessionId: session },
    { parent_session_id: session }, { tool_name: 'get_context' }, { tool_name: 'mcp__other__get_context' },
    { tool_name: 'mcp__extensor__unknown' }, { mcp_server: null }, { mcp_server: { ...server, name: 'other' } },
    { mcp_server: { ...server, source: 'project' } }, { mcp_server: { ...server, agent: 'child' } },
    { tool_input: undefined }, { tool_input: [] }, { tool_input: { session_id: session } }
  ]) assert.deepEqual(project({ ...hook, ...change }), { id });
  for (const cwd of ['', 'relative', 'D:Probe', '//host/share', 'D:/Probe/../Probe', 'D:/Probe\0']) {
    assert.deepEqual(projectClaudeHook({ ...hook, cwd }, session, cwd), { id });
  }
  assert.deepEqual(projectClaudeHook({ ...hook, session_id: '' }, '', root), { id });
  assert.deepEqual(project(Object.assign(Object.create({ agent_id: 'child' }), hook)), { id });
});

test('M08-06 binds each proof to the connection session, directory and tool use ID', () => {
  for (const [thread, cwd] of [['root-b', root], [session, 'd:/probe/案例'], [session, 'D:/other'], ['', '']]) {
    const proofs = createClaudeProofs(thread, cwd);
    proofs.remember(project());
    assert.equal(proofs.consume(request), false);
  }
  const other = { ...project(), id: 'toolu_other' };
  assert.equal(ready(other).consume({ ...request, _meta: { ...meta, 'claudecode/toolUseId': other.id } }), false);
  assert.equal(createClaudeProofs(session, root).consume(request), false);
});

test('M08-06 rejects invalid reads and receipts on both sides of the pipe', () => {
  for (const tokens of [undefined, null, '2048', 1535, 4097, 2000.5, Infinity]) {
    assert.deepEqual(project({ ...hook, tool_input: { tokens } }), { id });
    assert.equal(ready().consume({ ...request, arguments: { tokens } }), false);
  }
  const seqs = Array.from({ length: 100 }, (_, i) => i + 1);
  const full = { ...receipt, seqs };
  const params = { ...request, name: 'acknowledge', arguments: full };
  assert.equal(ready(project({ ...ack, tool_input: full })).consume(params), true);
  for (const change of [
    { planId: '' }, { planId: 'x'.repeat(129) }, { seqs: [] }, { seqs: [9, 9] }, { seqs: [0] },
    { seqs: [1.1] }, { seqs: ['2'] }, { seqs: [2 ** 53] }, { seqs: [...seqs, 101] }, { seqs: Array(1) },
    { seqs: Object.assign([9, 2], { extra: true }) }, { agent_id: 'child' }
  ]) {
    const input = { ...receipt, ...change };
    assert.deepEqual(project({ ...ack, tool_input: input }), { id });
    assert.equal(ready(project(ack)).consume({ ...params, arguments: input }), false);
  }
});

test('M08-06 malformed MCP calls and malformed projections cannot be repaired or replayed', () => {
  for (const change of [
    { name: 'other' }, { extra: true }, { arguments: undefined }, { arguments: null }, { arguments: [] },
    { arguments: { _meta: meta } }, { arguments: Object.create({ tokens: 1536 }) }, { _meta: undefined },
    { _meta: { 'claudecode/toolUseId': id } }, { _meta: { ...meta, threadId: session } },
    { _meta: { ...meta, agentId: null } }, { _meta: { ...meta, progressToken: '2' } },
    { _meta: { ...meta, progressToken: -1 } }, { _meta: { ...meta, progressToken: 1.5 } }
  ]) {
    const proofs = ready();
    assert.equal(proofs.consume({ ...request, ...change }), false);
    proofs.remember(project());
    assert.equal(proofs.consume(request), false);
  }
  for (const proof of [{ id }, { id, digest: null }, { id, digest: 'bad' }, { ...project(), extra: 1 }]) {
    const proofs = ready(proof);
    proofs.remember(project());
    assert.equal(proofs.consume(request), false);
  }
});

test('M08-06 duplicate, vetoed and late proofs fail closed', () => {
  for (const second of [project(), { id }]) {
    const proofs = ready();
    proofs.remember(second);
    assert.equal(proofs.consume(request), false);
    proofs.remember(project());
    assert.equal(proofs.consume(request), false);
  }
  for (const first of [true, false]) {
    const proofs = createClaudeProofs(session, root);
    if (first) proofs.remember(project());
    assert.equal(proofs.consume(request), first);
    assert.equal(proofs.consume(request), false);
    proofs.remember(project());
    assert.equal(proofs.consume(request), false);
  }
});

test('M08-06 overlapping calls cannot be consumed in reverse order or registered again', () => {
  for (const ids of [[id, 'toolu_B'], [id, 'toolu_B', 'toolu_C']]) {
    const proofs = createClaudeProofs(session, root);
    for (const next of ids) proofs.remember(project({ ...hook, tool_use_id: next }));
    for (const next of ids.reverse()) {
      const params = { ...request, _meta: { ...meta, 'claudecode/toolUseId': next } };
      assert.equal(proofs.consume(params), false);
      proofs.remember(project({ ...hook, tool_use_id: next }));
      assert.equal(proofs.consume(params), false);
    }
  }
});

test('M08-06 proofs expire at 90 seconds and a clock rollback cannot revive one', () => {
  for (const elapsed of [-1, 89_999, 90_000, NaN]) {
    let time = 100;
    const proofs = createClaudeProofs(session, root, () => time);
    proofs.remember(project());
    time += elapsed;
    assert.equal(proofs.consume(request), elapsed === 89_999);
    time = 101;
    proofs.remember(project());
    assert.equal(proofs.consume(request), false);
  }
  let time = 0;
  const proofs = createClaudeProofs(session, root, () => time);
  proofs.remember(project({ ...hook, tool_use_id: 'toolu_stale' }));
  time = 90_000;
  proofs.remember(project());
  assert.equal(proofs.consume(request), true);
});

test('M08-06 the connection stops accepting new IDs at capacity without evicting old denials', () => {
  const proofs = createClaudeProofs(session, root);
  proofs.remember({ id });
  for (let i = 0; i < 4094; i++) {
    assert.equal(proofs.consume({ ...request, _meta: { ...meta, 'claudecode/toolUseId': 'toolu_' + i } }), false);
  }
  proofs.remember(project());
  assert.equal(proofs.consume(request), false);
  for (const suffix of ['last', 'over', 'still_over']) {
    const next = 'toolu_' + suffix;
    proofs.remember(project({ ...hook, tool_use_id: next }));
    assert.equal(proofs.consume({ ...request, _meta: { ...meta, 'claudecode/toolUseId': next } }), suffix === 'last');
  }
});
