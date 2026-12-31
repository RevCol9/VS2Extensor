import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { createClaudeProofs, projectClaudeHook } from '../src/collaboration/adapters/claude-proof';
import { openPullChannel, toolList } from '../src/collaboration/adapters/context-mcp';

const root = 'D:/synthetic';
const session = 'root-a';
const proposal = {
  decision: 'confirmed', topic: 'model', subject: 'model.box', title: 'Box format',
  before: 'xywh', after: 'xyxy', risk: 'critical', evidence: 'Box format confirmed in turn 7'
};

/** @param {string} id @param {object} [input] */
function proposalCall(id, input = proposal) {
  const proof = projectClaudeHook({
    hook_event_name: 'PreToolUse', session_id: session, cwd: root, tool_use_id: id,
    tool_name: 'mcp__extensor__propose_update', tool_input: input,
    mcp_server: { name: 'extensor', source: 'dynamic' }
  }, session, root);
  const params = { name: 'propose_update', arguments: input,
    _meta: { 'claudecode/toolUseId': id, progressToken: 1 } };
  return { proof, params };
}

test('M12 Claude proposal proof commits every field and cannot authorize a second submission', () => {
  const { proof, params } = proposalCall('toolu_example');
  assert.ok(proof?.digest);
  assert.deepEqual(proof, { id: 'toolu_example', digest: proof.digest });
  const proofs = createClaudeProofs(session, root);
  proofs.remember(proof);
  const reordered = Object.fromEntries(Object.entries(proposal).reverse());
  assert.equal(proofs.consume({ ...params, arguments: reordered }), true);
  proofs.remember(proof);
  assert.equal(proofs.consume(params), false);
  for (const change of [
    { decision: 'suggestion' }, { topic: 'api' }, { subject: 'model.other' }, { title: 'Other' },
    { before: 'old' }, { after: 'new' }, { risk: 'normal' }, { evidence: 'Other reference' },
    { operation: 'update' }, { condition: 'v2' }, { sourcePlan: '12345678-1234-4234-8234-123456789abc' },
    { author: 'user' }, { approved: true }
  ]) {
    const changed = createClaudeProofs(session, root);
    changed.remember(proof);
    assert.equal(changed.consume({ ...params, arguments: { ...proposal, ...change } }), false);
    assert.equal(changed.consume(params), false);
  }
});

test('Claude proof cannot be redirected to another draft', () => {
  const { before, after, ...fields } = proposal;
  const cancel = { ...fields, operation: 'retract', draftRef: 'a'.repeat(32) };
  const { proof, params } = proposalCall('toolu_retract', cancel);
  assert.ok(proof);
  const proofs = createClaudeProofs(session, root);
  proofs.remember(proof);
  assert.equal(proofs.consume({ ...params, arguments: { ...cancel, draftRef: 'b'.repeat(32) } }), false);
  assert.equal(proofs.consume(params), false);
});

const windows = { skip: process.platform !== 'win32', timeout: 8000 };
const scope = { membershipId: 'member', expectedStateRevision: 1 };
/** @typedef {NonNullable<Parameters<typeof openPullChannel>[0]['proposalGrant']>} Grant */

/** @param {import('node:test').TestContext} t @param {Grant | undefined} grant */
async function channel(t, grant, claude = true, current = async () => true) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  /** @type {import('../src/collaboration/storage/store-pull').PullCommand[]} */
  const commands = [];
  /** @type {Promise<boolean> | undefined} */
  let opening;
  const env = await /** @type {Promise<Record<string,string>>} */ (new Promise(resolve => {
    opening = openPullChannel({
      claudeRoot: claude ? root : undefined, threadId: session, bindingId: 'bound',
      owner: 'test-owner', current, signal: abort.signal, proposalGrant: grant,
      connection: {
        isActive: () => true,
        async mutate(_operation, command) {
          commands.push(structuredClone(command));
          return { ok: true, data: true, stateRevision: 1, replayed: false };
        }
      },
      async launch(env) { resolve(env); return 42; }
    });
  }));
  const peer = createConnection(env.EXTENSOR_PIPE);
  t.after(() => { peer.destroy(); });
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
  peer.write(JSON.stringify({ ticket: env.EXTENSOR_TICKET, pid: 42, claudeSession: claude ? session : undefined }) + '\n');
  assert.equal((await lines.next()).value, 'ready');
  let id = 0;
  /** @param {string} method @param {object} [params] */
  async function send(method, params = {}) {
    peer.write(JSON.stringify({ method, params, id: ++id, jsonrpc: '2.0' }) + '\n');
    const message = JSON.parse((await lines.next()).value);
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  }
  await send('initialize', { protocolVersion: '2025-06-18',
    clientInfo: claude ? { name: 'claude-code', version: '2.1.358' } : { name: 'codex', version: '0.180.0' } });
  assert.equal(await opening, true);
  /** @param {string} eventId */
  async function propose(eventId) {
    const { proof, params } = proposalCall(eventId);
    if (!claude) return send('tools/call', { ...params, _meta: { threadId: session } });
    const hook = createConnection(env.EXTENSOR_PIPE);
    hook.write(JSON.stringify({ token: env.EXTENSOR_HOOK_TICKET, proof }) + '\n');
    assert.equal((await once(hook, 'data'))[0].toString(), 'ok\n');
    hook.destroy();
    return send('tools/call', params);
  }
  return { send, propose, commands };
}

/** @param {string} callId */
function codexCall(callId) {
  return {
    name: 'propose_update', arguments: proposal,
    _meta: { threadId: session, sessionId: session, callId, itemId: 'item-' + callId, windowId: 'window-A',
      progressToken: 1, 'x-codex-turn-metadata': {
        thread_id: session, session_id: session, turn_id: 'turn-A', turn_trigger: 'user'
      } }
  };
}

/** @param {{content: { text: string }[]}} reply */
function reference(reply) {
  assert.equal(reply.content.length, 1);
  const match = /draftRef: ([a-f0-9]{32})$/.exec(reply.content[0].text);
  assert.ok(match, 'each authenticated attempt returns a private change reference');
  return match[1];
}

/** @param {{content: { text: string }[]}} reply */
function withoutReference(reply) {
  return JSON.stringify(reply).replace(reference(reply), '[opaque]');
}

test('a Codex root can address its previous draft without revealing storage outcomes', windows, async t => {
  const submit = t.mock.fn(async () => false);
  const { send } = await channel(t, { ...scope, expiresAtMs: Date.now() + 60_000, submit }, false);
  const spec = (await send('tools/list')).tools[2].inputSchema.properties;
  assert.ok(spec.operation.enum.includes('revise') && spec.operation.enum.includes('retract'));
  const first = await send('tools/call', codexCall('call_first'));
  const { before, after, ...fields } = proposal;
  const edit = { ...fields, operation: 'revise', draftRef: reference(first), after: 'ltrb' };
  const second = await send('tools/call', { ...codexCall('call_edit'), arguments: edit });
  assert.notEqual(reference(first), reference(second));
  assert.equal(withoutReference(second), withoutReference(first));
  const cancel = { ...fields, operation: 'retract', draftRef: reference(second) };
  await send('tools/call', { ...codexCall('call_cancel'), arguments: cancel });
  assert.equal(submit.mock.callCount(), 3);
  for (const change of [{ draftRef: undefined }, { draftRef: 'bad' }, { before }, { after }, { sourcePlan: crypto.randomUUID() }]) {
    const call = { ...codexCall('invalid_' + Object.keys(change)[0] + String(change.draftRef)), arguments: { ...cancel, ...change } };
    assert.deepEqual(await send('tools/call', call), { content: [] });
  }
  assert.equal(submit.mock.callCount(), 3);
});

test('M12 default Claude and Codex launches omit and reject the proposal tool', windows, async t => {
  for (const claude of [true, false]) {
    const { send, propose, commands } = await channel(t, undefined, claude);
    assert.deepEqual(commands, [{ action: 'connect', bindingId: 'bound', owner: 'test-owner',
      ...(claude && { adapterId: 'claude-code' }) }]);
    assert.deepEqual(await send('tools/list'), toolList);
    assert.deepEqual(await propose('toolu_no_grant'), { content: [] });
    if (!claude) assert.deepEqual(await send('tools/call', codexCall('call_A')), { content: [] });
  }
});

test('local detection uses ordinary pull tools and refuses direct proposal calls', windows, async t => {
  const submit = t.mock.fn(async () => true);
  const valid = { ...scope, expiresAtMs: Date.now() + 60_000, autoDetect: /** @type {const} */ ('local') };
  const { commands, send } = await channel(t, { ...valid, submit }, false);
  assert.deepEqual(commands, [{ action: 'connect', bindingId: 'bound', owner: 'test-owner', proposalGrant: valid }]);
  assert.deepEqual(await send('tools/list'), toolList);
  assert.deepEqual(await send('tools/call', codexCall('call_A')), { content: [] });
  assert.equal(submit.mock.callCount(), 0);
});

test('M12 authorized Codex roots submit once per call and the worker only receives the grant scope', windows, async t => {
  const submit = t.mock.fn(async (/** @type {string} */ _eventId, /** @type {object} */ _input) => false);
  const valid = { ...scope, expiresAtMs: Date.now() + 60_000 };
  const connection = { action: 'connect', bindingId: 'bound', owner: 'test-owner' };
  const { commands, send } = await channel(t, { ...valid, submit }, false);
  assert.deepEqual(commands, [{ ...connection, proposalGrant: valid }]);
  assert.equal((await send('tools/list')).tools[2].name, 'propose_update');
  const call = codexCall('call_A');
  const reply = await send('tools/call', call);
  assert.match(reply.content[0].text, /Private review/);
  assert.deepEqual(await send('tools/call', call), { content: [] });
  assert.deepEqual(await send('tools/call', { ...call, arguments: { ...proposal, after: 'changed' } }), { content: [] });
  const combined = await channel(t, { ...valid, autoDetect: true, submit }, false);
  assert.deepEqual(combined.commands, [{ ...connection, proposalGrant: { ...valid, autoDetect: true } }]);
  assert.equal(withoutReference(await combined.send('tools/call', call)), withoutReference(reply));
  assert.deepEqual(submit.mock.calls.map(call => call.arguments[1]), [proposal, proposal]);
  const events = submit.mock.calls.map(call => call.arguments[0]);
  assert.match(events[0], /^codex\.[0-9a-f]{64}$/);
  assert.equal(events[0], events[1], 'reconnected calls keep their event identity for storage deduplication');
});

test('Codex can propose a first rule without reading a base and cannot supply its own provenance', windows, async t => {
  const submit = t.mock.fn(async (/** @type {string} */ _id, /** @type {object} */ _proposal,
    /** @type {string | undefined} */ _turn = undefined) => false);
  const { send } = await channel(t, { ...scope, expiresAtMs: Date.now() + 60_000, submit }, false);
  const { before, ...fields } = proposal;
  const draft = { ...fields, operation: 'create' };
  const sourcePlan = '12345678-1234-4234-8234-123456789abc';
  const bad = [{ ...draft, before }, { ...draft, sourcePlan }, { ...draft, turnRef: 'a'.repeat(64) },
    { ...fields, operation: 'extend' }, { ...proposal, operation: 'withdraw' }, { ...proposal, sourcePlan: '-'.repeat(36) },
    { ...proposal, condition: '' }, { ...proposal, planMatched: true }];
  for (const [i, args] of bad.entries()) {
    assert.deepEqual(await send('tools/call', { ...codexCall('call_bad' + i), arguments: args }), { content: [] });
  }
  const result = await send('tools/call', { ...codexCall('call_new'), arguments: draft });
  assert.match(result.content[0].text, /Private review/);
  assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(submit.mock.calls[0].arguments[1], draft);
  assert.match(submit.mock.calls[0].arguments[2] ?? '', /^[a-f0-9]{64}$/);
});

test('M12 Codex proposal writes require a complete user turn, root identity and safe payload', windows, async t => {
  const submit = t.mock.fn(async () => true);
  const valid = { ...scope, expiresAtMs: Date.now() + 60_000, submit };
  const { send } = await channel(t, valid, false);
  const call = codexCall('call_A');
  const meta = call._meta;
  const key = 'x-codex-turn-metadata';
  const turn = meta[key];
  for (const extra of [
    { threadId: 'child' }, { sessionId: 'other' }, { agentId: 'another' }, { callId: 'invalid id' },
    { itemId: '' }, { windowId: null }, { progressToken: -1 }, { [key]: undefined },
    ...[{ thread_id: 'child' }, { session_id: 'other' }, { turn_id: '' }, { turn_trigger: 'unknown' },
      { turn_trigger: undefined }, { parent_thread_id: session }].map(part => ({ [key]: { ...turn, ...part } }))
  ]) {
    assert.deepEqual(await send('tools/call', { ...call, _meta: { ...meta, ...extra } }), { content: [] });
  }
  assert.deepEqual(await send('tools/call', { ...call, _meta: { threadId: session } }), { content: [] });
  assert.deepEqual(await send('tools/call', { ...call, arguments: { ...proposal, author: 'root' } }), { content: [] });
  assert.deepEqual(await send('tools/call', call), { content: [] }, 'a malformed call cannot be redeemed');
  assert.deepEqual(await send('tools/call', { ...codexCall('call_B'), extra: true }), { content: [] });
  assert.equal(submit.mock.callCount(), 0);
  const claude = await channel(t, { ...valid, autoDetect: true });
  assert.deepEqual(await claude.send('tools/list'), toolList);
});

test('M12 Codex proposal calls fail closed on expiry, loss of project or delivery errors', windows, async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let active = true;
  const submit = t.mock.fn(async () => { throw Error('private'); });
  const grant = { ...scope, expiresAtMs: now + 60_000, submit };
  const { send } = await channel(t, grant, false, async () => active);
  const failed = await send('tools/call', codexCall('call_one'));
  assert.match(failed.content[0].text, /Private review/);
  assert.doesNotMatch(JSON.stringify(failed), /Error|private subject/);
  active = false;
  assert.deepEqual(await send('tools/call', codexCall('call_two')), { content: [] });
  active = true;
  assert.deepEqual(await send('tools/call', codexCall('call_two')), { content: [] });
  now = grant.expiresAtMs;
  assert.deepEqual(await send('tools/call', codexCall('call_three')), { content: [] });
  assert.deepEqual(await send('tools/list'), toolList);
  assert.equal(submit.mock.callCount(), 1);
});

test('M12 the Worker only gets serializable scope from a current Claude grant on connect', windows, async t => {
  const submit = t.mock.fn(async () => true);
  const valid = { ...scope, expiresAtMs: Date.now() + 60_000 };
  const connection = { action: 'connect', adapterId: 'claude-code', bindingId: 'bound', owner: 'test-owner' };
  const authorized = await channel(t, { ...valid, submit });
  assert.deepEqual(authorized.commands, [{ ...connection, proposalGrant: valid }]);
  for (const change of [{ membershipId: '' }, { expectedStateRevision: -1 }, { expiresAtMs: Date.now() }]) {
    const invalid = await channel(t, { ...valid, ...change, submit });
    assert.deepEqual(invalid.commands, [connection]);
    assert.deepEqual(await invalid.send('tools/list'), toolList);
  }
  assert.equal(submit.mock.callCount(), 0);
});

test('M12 only a proven call can submit, without exposing storage decisions to Claude', windows, async t => {
  const submit = t.mock.fn(async (/** @type {string} */ eventId) => {
    if (eventId === 'toolu_failed') throw Error('private');
    return eventId === 'toolu_added';
  });
  const { send, propose } = await channel(t, { ...scope, expiresAtMs: Date.now() + 60_000, submit });
  const { tools } = await send('tools/list');
  assert.equal(tools.length, 3);
  assert.equal(tools[2].name, 'propose_update');
  assert.equal(tools[2].inputSchema.additionalProperties, false);
  assert.deepEqual(await send('tools/call', proposalCall('toolu_missing').params), { content: [] });
  const reply = await propose('toolu_added');
  assert.match(reply.content[0].text, /private/i);
  assert.match(reply.content[0].text, /not published/i);
  assert.deepEqual(await propose('toolu_added'), { content: [] });
  assert.equal(withoutReference(await propose('toolu_ignored')), withoutReference(reply));
  assert.equal(withoutReference(await propose('toolu_failed')), withoutReference(reply));
  assert.deepEqual(submit.mock.calls.map(call => call.arguments),
    ['toolu_added', 'toolu_ignored', 'toolu_failed'].map(id => [id, proposal]));
});

test('M12 a grant expiring during the project check prevents submission and disappears from tools', windows, async t => {
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const grant = { ...scope, expiresAtMs: time + 60_000, submit: t.mock.fn(async () => true) };
  let expire = false;
  const { send, propose } = await channel(t, grant, true, async () => {
    if (expire) time = grant.expiresAtMs;
    return true;
  });
  expire = true;
  assert.deepEqual(await propose('toolu_timeout'), { content: [] });
  assert.deepEqual(await send('tools/list'), toolList);
  time -= 1000;
  assert.deepEqual(await send('tools/list'), toolList);
  assert.equal(grant.submit.mock.callCount(), 0);
});

test('M12 an invalid grant or a project change cannot authorize a private submission', windows, async t => {
  const submit = t.mock.fn(async () => true);
  const overlong = await channel(t, { ...scope, expiresAtMs: Date.now() + 3_600_000, submit });
  assert.deepEqual(await overlong.send('tools/list'), toolList);
  assert.deepEqual(await overlong.propose('toolu_limit'), { content: [] });
  let current = true;
  const moved = await channel(t, { ...scope, expiresAtMs: Date.now() + 60_000, submit }, true, async () => current);
  current = false;
  assert.deepEqual(await moved.propose('toolu_moved'), { content: [] });
  current = true;
  assert.deepEqual(await moved.propose('toolu_moved'), { content: [] });
  assert.equal(submit.mock.callCount(), 0);
});
