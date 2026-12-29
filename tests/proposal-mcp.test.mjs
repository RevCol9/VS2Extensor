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

/** @param {string} id */
function proposalCall(id) {
  const proof = projectClaudeHook({
    hook_event_name: 'PreToolUse', session_id: session, cwd: root, tool_use_id: id,
    tool_name: 'mcp__extensor__propose_update', tool_input: proposal,
    mcp_server: { name: 'extensor', source: 'dynamic' }
  }, session, root);
  const params = { name: 'propose_update', arguments: proposal,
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
    { author: 'user' }, { approved: true }
  ]) {
    const changed = createClaudeProofs(session, root);
    changed.remember(proof);
    assert.equal(changed.consume({ ...params, arguments: { ...proposal, ...change } }), false);
    assert.equal(changed.consume(params), false);
  }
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
  await send('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '2.1.358' } });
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

test('M12 default Claude and all Codex launches omit and reject the proposal tool', windows, async t => {
  const submit = t.mock.fn(async () => true);
  for (const claude of [true, false]) {
    const grant = claude ? undefined : { ...scope, expiresAtMs: Date.now() + 60_000, submit };
    const { send, propose, commands } = await channel(t, grant, claude);
    assert.deepEqual(commands, [{ action: 'connect', bindingId: 'bound', owner: 'test-owner',
      ...(claude && { adapterId: 'claude-code' }) }]);
    assert.deepEqual(await send('tools/list'), toolList);
    assert.deepEqual(await propose('toolu_no_grant'), { content: [] });
  }
  assert.equal(submit.mock.callCount(), 0);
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
  assert.deepEqual(await propose('toolu_ignored'), reply);
  assert.deepEqual(await propose('toolu_failed'), reply);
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
