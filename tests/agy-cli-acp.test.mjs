// No installed CLI, user profile, server or model needed. Only synthetic stdio.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { acpArgs, inspectAcp } from '../scripts/probe-agy.mjs';
import { isolatedEnvironment } from '../scripts/probe-agy-windows.mjs';

const options = { cliVersion: '1.6.4', cwd: 'D:\\fixture\\workspace', processPerSession: true };
const agentInfo = { name: 'Antigravity ACP Server', version: options.cliVersion };
const a = 'private-first', b = 'private-second';
const rpc = { jsonrpc: '2.0' };

/** @param {number} id @param {object} result */
function reply(id, result) { return { ...rpc, id, result }; }
/** @param {object} [change] */
function init(change = {}) {
  return reply(1, { protocolVersion: 1, agentInfo, agentCapabilities: {},
    authMethods: [{ id: 'private-method' }], ...change });
}
/** @param {number} id */
function auth(id) { return { ...rpc, id, error: { code: -32000, message: 'private-error' } }; }
/** @param {string} sessionId @param {string} [sessionUpdate] */
function event(sessionId, sessionUpdate = 'session_info_update') {
  return { ...rpc, method: 'session/update', params: {
    sessionId, update: { sessionUpdate, toolCallId: 'private-tool', title: 'private-title', rawOutput: 'private-content' }
  } };
}
const list = init({ agentCapabilities: { sessionCapabilities: { list: {} }, loadSession: true,
  mcpCapabilities: { http: true } } });
const first = reply(2, { sessionId: a }), second = reply(3, { sessionId: b });
const both = [a, b].map(sessionId => ({ sessionId, cwd: options.cwd }));

/** @param {unknown[]} messages */
async function drive(...messages) {
  /** @type {{method:string, params:object}[]} */
  const sent = [];
  let ended = false;
  async function* stream() {
    const data = Buffer.from(messages.map(m => typeof m === 'string' ? m : JSON.stringify(m) + '\r\n').join(''));
    yield data.subarray(0, 7);
    yield data.subarray(7);
  }
  const report = await inspectAcp(options, stream(), line => {
    const request = JSON.parse(line);
    assert.equal(request.jsonrpc, '2.0');
    assert.equal(request.id, sent.length + 1);
    sent.push(request);
  }, () => { ended = true; });
  assert.doesNotMatch(JSON.stringify(report), /private-|fixture|sessionId|toolCallId|rawOutput/i);
  assert.equal(report.handoff, 'manual');
  for (const status of [report.hookIdentity, report.toolCaller, report.delivery, report.receipt,
    report.authorization, report.revocation])
    assert.equal(status, 'unverified');
  return { report, sent, ended, methods: sent.map(r => r.method) };
}

test('M08-07 agy only passes disposable directories and offline options, with a worker when advertised', () => {
  const root = join(process.cwd(), 'synthetic-root');
  const env = isolatedEnvironment(root, join(root, 'system'));
  for (const [key, path] of Object.entries(env)) {
    if (/^(HOME|USERPROFILE|.*APPDATA|PROGRAMDATA|ALLUSERSPROFILE|TEMP|TMP|TMPDIR|XDG_.*|CLOUDSDK_CONFIG)$/.test(key))
      assert.ok(path.startsWith(join(root, 'data')));
    assert.doesNotMatch(key, /KEY|TOKEN|SECRET|AUTH|PASSWORD|BASE_URL|NODE_OPTIONS|SESSION/);
  }
  assert.equal(env.HOME, env.USERPROFILE);
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:1');
  const help = ['--stdio', '--disable-telemetry', '--include-default-customizations', '--gemini-dir',
    '--app-data-dir', '--log-file', '--cloud_code_endpoint', '--login', '--dangerously-skip-permissions']
    .map(f => '  ' + f + '   description').join('\n');
  const log = join(root, 'data', 'acp.log');
  const args = acpArgs(help, log);
  assert.deepEqual(args, ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false',
    '--gemini-dir', 'probe-gemini', '--app-data-dir', 'probe-cli', '--log-file', log,
    '--cloud_code_endpoint', 'http://127.0.0.1:1']);
  assert.deepEqual(acpArgs(help + '\n  --process-per-session   flag', log), [...args, '--process-per-session']);
  for (const flag of ['--gemini-dir', '--app-data-dir', '--cloud_code_endpoint', '--disable-telemetry'])
    assert.throws(() => acpArgs(help.replace(flag, flag + '-other'), log));
});

test('M08-07 auth stops immediately on initialize, either new session or listing, in any locale', async () => {
  for (const sequence of [[], [list], [list, first], [list, first, second]]) {
    const { report, methods, ended } = await drive(...sequence, auth(sequence.length + 1), event(a));
    assert.deepEqual(methods, ['initialize', 'session/new', 'session/new', 'session/list'].slice(0, sequence.length + 1));
    assert.equal(report.status, 'blocked');
    assert.equal(report.errorCode, -32000);
    assert.equal(report.sessions, 'authentication-required');
    assert.equal(report.stage, methods.at(-1));
    assert.equal(report.created, Math.max(0, sequence.length - 1));
    assert.equal(report.events.unattributed, 0);
    assert.equal(ended, false);
  }
  const { report, sent } = await drive(list, auth(2));
  assert.equal(report.authMethods, 1);
  assert.equal(report.protocol, 1);
  assert.equal(report.version, options.cliVersion);
  assert.equal(report.capabilities.list, true);
  assert.equal(report.capabilities.mcpHttp, true);
  assert.deepEqual(sent[0].params, { protocolVersion: 1, clientCapabilities: {},
    clientInfo: { name: 'extensor_probe', version: '1' } });
  assert.deepEqual(sent[1].params, { cwd: options.cwd, mcpServers: [] });
  const other = await drive(init(), { ...rpc, id: 2, error: { code: -32603, message: 'Login required private-error' } });
  assert.equal(other.report.sessions, 'authentication-required');
  assert.equal(other.report.errorCode, null);
  assert.deepEqual(other.methods, ['initialize', 'session/new']);
});

test('M08-07 advertised auth status must permit unauthenticated operation and report no accounts', async () => {
  const status = init({ agentCapabilities: { auth: { status: {} } } });
  for (const result of [{ state: 'unauthenticated' }, { state: 'unknown' }, { state: 'authenticated' },
    { state: 'not_required', accounts: [{ name: 'private-account' }] }]) {
    const { methods, report } = await drive(status, reply(2, result));
    assert.deepEqual(methods, ['initialize', 'auth/status']);
    assert.equal(report.reason, result.state === 'unauthenticated' ? 'authentication-required' : 'unsafe-auth-state');
  }
  const { methods } = await drive(status, reply(2, { state: 'not_required' }), auth(3));
  assert.deepEqual(methods, ['initialize', 'auth/status', 'session/new']);
  const update = { ...rpc, method: 'auth/status_update', params: { state: 'unauthenticated' } };
  assert.equal((await drive(init(), update, first)).report.sessions, 'authentication-required');
});

test('M08-07 same-root A/B/A labels include early and late updates, never establish tool delivery', async () => {
  const { report, sent, methods, ended } = await drive(list, event(a), first, second, event(b, 'tool_call'),
    event('private-other'), reply(4, { sessions: [...both].reverse() }), event(a, 'tool_call_update'), event(''));
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/new', 'session/list']);
  assert.deepEqual(sent[1].params, sent[2].params);
  assert.deepEqual(sent[3].params, { cwd: options.cwd });
  assert.equal(report.status, 'complete');
  assert.equal(report.sessions, 'distinct');
  assert.equal(report.listing, 'matched');
  assert.equal(ended, true);
  assert.deepEqual(report.events, { a: 2, b: 1, unattributed: 2, toolNotifications: 2 });
  const noList = await drive(init({ agentCapabilities: { loadSession: true } }), first, second);
  assert.deepEqual(noList.methods, ['initialize', 'session/new', 'session/new']);
  assert.equal(noList.report.listing, 'not-checked');
  assert.equal(noList.report.status, 'complete');
});

test('M08-07 invalid session IDs, repeated IDs and conflicting or partial lists fail closed', async () => {
  for (const sessionId of [null, 1, '', ' ', 'private/\n', 'x'.repeat(129)]) {
    const { report, methods } = await drive(list, reply(2, { sessionId }), second);
    assert.equal(report.reason, 'invalid-session');
    assert.deepEqual(methods, ['initialize', 'session/new']);
  }
  const duplicate = await drive(list, first, event(a), reply(3, { sessionId: a }));
  assert.equal(duplicate.report.reason, 'duplicate-session');
  assert.equal(duplicate.report.events.unattributed, 1);
  for (const result of [{ sessions: [both[0]] }, { sessions: [both[0], both[0]] },
    { sessions: [...both, {}] }, { sessions: both, nextCursor: 'private-cursor' },
    { sessions: [both[0], { ...both[1], cwd: 'private-wrong' }] },
    { sessions: [both[0], { ...both[1], additionalDirectories: ['private-wrong'] }] }]) {
    const { report } = await drive(list, first, second, reply(4, result));
    assert.equal(report.status, 'failed');
    assert.equal(report.listing, 'mismatch');
  }
});

test('M08-07 incompatible handshakes, malformed streams and server requests cannot advance the probe', async () => {
  for (const frame of [init({ protocolVersion: 2 }), init({ protocolVersion: '1' }),
    init({ agentInfo: { ...agentInfo, version: '1.6.3' } }), init({ agentInfo: { ...agentInfo, version: 'private-token' } }),
    init({ agentInfo: { ...agentInfo, name: 'private-other' } }), init({ agentCapabilities: null }),
    { ...init(), jsonrpc: '1.0' }, { ...init(), id: 7 }, { ...init(), error: {} },
    { ...rpc, id: 1, method: 'fs/read_text_file' }, { ...rpc, id: 1, error: { code: -32601, message: 'private-error' } },
    'private-bad-json\n', 'private-truncated', 'x'.repeat(524289)]) {
    const { report, methods } = await drive(frame);
    assert.equal(report.status, 'failed');
    assert.deepEqual(methods, ['initialize']);
  }
  const request = { ...rpc, id: 2, method: 'session/request_permission', params: { options: ['private-allow'] } };
  const { report, methods } = await drive(init(), request, first, second);
  assert.equal(report.reason, 'permission-required');
  assert.deepEqual(methods, ['initialize', 'session/new']);
  assert.equal((await drive(init())).report.reason, 'early-eof');
  assert.equal((await drive(init(), ...Array(256).fill(event(a)))).report.reason, 'invalid-stream');
});
