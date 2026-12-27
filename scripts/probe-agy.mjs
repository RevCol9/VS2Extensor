// Developer-only ACP v1 experiment. No prompt, authenticate, resume, permission
// response, Hook installation or provisioned MCP server is part of this path.
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { isOpaqueId } from '../src/collaboration/storage/validation';
import { offline, withIsolatedAgy } from './probe-agy-windows.mjs';

const agent = 'Antigravity ACP Server';
const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const flags = ['--stdio', '--disable-telemetry', '--include-default-customizations',
  '--gemini-dir', '--app-data-dir', '--log-file', '--cloud_code_endpoint'];

/** @param {string} help @param {string} log */
export function acpArgs(help, log) {
  const supported = new Set([...help.matchAll(/^\s*(--[\w-]+)(?=\s|$)/gm)].map(m => m[1]));
  if (!flags.every(flag => supported.has(flag))) throw new Error('Missing ACP isolation flags.');
  return ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false',
    '--gemini-dir', 'probe-gemini', '--app-data-dir', 'probe-cli', '--log-file', log,
    '--cloud_code_endpoint', offline, ...(supported.has('--process-per-session') ? ['--process-per-session'] : [])];
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Bound the entire conversation, including unterminated lines and notifications.
// Never let a JSON parse error expose a raw frame on stderr.
/** @param {AsyncIterable<Buffer>} output */
async function* frames(output) {
  let bytes = 0, count = 0, line = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of output) {
    if ((bytes += chunk.length) > 512 * 1024) throw new Error();
    const lines = (line + decoder.decode(chunk, { stream: true })).split('\n');
    line = lines.pop() ?? '';
    for (const raw of lines) {
      if (++count > 256) throw new Error();
      const message = JSON.parse(raw);
      if (!record(message) || message.jsonrpc !== '2.0') throw new Error();
      yield message;
    }
  }
  if (line || decoder.decode()) throw new Error();
}

/**
 * One outstanding request. Only IDs from session/new can label an update, never
 * response ordering, a cwd, a title, or a tool argument. An update is not a call.
 * @param {{cliVersion:string, cwd:string, processPerSession:boolean}} options
 * @param {AsyncIterable<Buffer>} output
 * @param {(line: string) => void} send
 * @param {() => void} finish
 */
export async function inspectAcp({ cliVersion, cwd, processPerSession }, output, send, finish) {
  const report = {
    surface: 'agy-acp', platform: process.platform, cliVersion: version.test(cliVersion) ? cliVersion : '',
    processPerSession, version: '', protocol: 0, authMethods: 0,
    capabilities: { authStatus: false, list: false, load: false, mcpHttp: false, mcpSse: false },
    status: 'failed', stage: 'initialize', reason: '', errorCode: /** @type {number | null} */ (null),
    sessions: 'unknown', created: 0, listing: 'not-checked',
    events: { a: 0, b: 0, unattributed: 0, toolNotifications: 0 },
    hookIdentity: 'unverified', toolCaller: 'unverified', delivery: 'unverified', receipt: 'unverified',
    authorization: 'unverified', revocation: 'unverified', handoff: 'manual'
  };
  const messages = frames(output);
  /** @type {string[]} */
  const ids = [];
  /** @type {(string | undefined)[]} */
  const updates = [];
  let id = 0;

  /** @param {string} reason @returns {never} */
  function stop(reason) {
    report.reason = reason;
    if (reason === 'authentication-required') report.sessions = reason;
    if (reason === 'authentication-required' || reason === 'permission-required') report.status = 'blocked';
    throw new Error();
  }

  /** @param {any} status */
  function checkAuth(status) {
    if (status?.state === 'unauthenticated') stop('authentication-required');
    if (status?.state !== 'not_required' ||
        (status.accounts != null && (!Array.isArray(status.accounts) || status.accounts.length))) stop('unsafe-auth-state');
  }

  /** @param {Record<string, any>} message */
  function notification(message) {
    if ('result' in message || 'error' in message || typeof message.method !== 'string') stop('invalid-frame');
    if (message.method === 'session/request_permission') stop('permission-required');
    if (message.method === 'authenticate') stop('authentication-required');
    if ('id' in message) stop('unexpected-request');
    if (message.method === 'auth/status_update') checkAuth(message.params);
    if (message.method !== 'session/update') return;
    const { sessionId, update } = message.params ?? {};
    const kind = update?.sessionUpdate;
    const tool = kind === 'tool_call' || kind === 'tool_call_update';
    if (tool) report.events.toolNotifications++;
    updates.push(isOpaqueId(sessionId) && typeof kind === 'string' && kind.length &&
      (!tool || isOpaqueId(update.toolCallId)) ? sessionId : undefined);
  }

  /** @param {string} method @param {object} params */
  async function request(method, params) {
    report.stage = method;
    send(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    for (;;) {
      const { done, value } = await messages.next();
      if (done) return stop('early-eof');
      if ('method' in value) {
        notification(value);
        continue;
      }
      if (value.id !== id || ('error' in value) === ('result' in value)) return stop('invalid-response');
      if ('error' in value) {
        const error = value.error;
        // Retain only the standard ACP authentication code, never raw error data.
        if (error?.code === -32000) {
          report.errorCode = -32000;
          return stop('authentication-required');
        }
        if (typeof error?.message === 'string' && /authentication required|sign[ -]?in required|login required/i.test(error.message)) {
          return stop('authentication-required');
        }
        return stop('rpc-error');
      }
      if (!record(value.result)) return stop('invalid-response');
      return value.result;
    }
  }

  try {
    if (!report.cliVersion) stop('invalid-version');
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'extensor_probe', version: '1' } });
    if (Number.isSafeInteger(init.protocolVersion)) report.protocol = init.protocolVersion;
    if (report.protocol !== 1) stop('unsupported-protocol');
    const info = init.agentInfo;
    if (info?.name !== agent || typeof info.version !== 'string' || !version.test(info.version)) stop('unknown-agent');
    report.version = info.version;
    if (report.version !== cliVersion) stop('version-mismatch');
    const caps = init.agentCapabilities;
    if (!record(caps)) stop('invalid-capabilities');
    report.authMethods = Array.isArray(init.authMethods) ? init.authMethods.length : 0;
    report.capabilities = {
      authStatus: record(caps.auth?.status), list: record(caps.sessionCapabilities?.list),
      load: caps.loadSession === true, mcpHttp: caps.mcpCapabilities?.http === true, mcpSse: caps.mcpCapabilities?.sse === true
    };
    // Advertised sign-in choices alone do not mean authentication is required.
    if (report.capabilities.authStatus) checkAuth(await request('auth/status', {}));
    for (let i = 0; i < 2; i++) {
      const { sessionId } = await request('session/new', { cwd, mcpServers: [] });
      if (!isOpaqueId(sessionId)) stop('invalid-session');
      if (ids.includes(sessionId)) stop('duplicate-session');
      report.created = ids.push(sessionId);
    }
    report.sessions = 'distinct';
    if (report.capabilities.list) {
      const { sessions, nextCursor } = await request('session/list', { cwd });
      if (nextCursor != null || !Array.isArray(sessions) || sessions.length !== 2 ||
          !ids.every(id => sessions.some(s => s?.sessionId === id && s.cwd === cwd &&
            (s.additionalDirectories == null || Array.isArray(s.additionalDirectories) && !s.additionalDirectories.length)))) {
        report.listing = 'mismatch';
        stop('unexpected-session-list');
      }
      report.listing = 'matched';
    }
    report.stage = 'shutdown';
    finish();
    // Include notifications following the final response, until the isolated peer exits.
    for await (const message of messages) notification(message);
    report.status = 'complete';
  } catch {
    report.reason ||= 'invalid-stream';
  } finally {
    for (const label of updates) {
      if (report.sessions !== 'distinct' || !label || !ids.includes(label)) report.events.unattributed++;
      else if (label === ids[0]) report.events.a++;
      else report.events.b++;
    }
    await messages.return(undefined);
  }
  return report;
}

/** @param {string} executable @param {string} root */
export async function probeAgy(executable, root) {
  return withIsolatedAgy(executable, root, async ({ launcher, cwd, env }) => {
    const options = { argv0: 'agy.exe', cwd, env, windowsHide: true, timeout: 15_000 };
    /** @param {string[]} args */
    function metadata(args) {
      const result = spawnSync(launcher, args, { ...options, encoding: 'utf8', maxBuffer: 64 * 1024 });
      if (result.status !== 0 || result.error) throw new Error('CLI metadata unavailable.');
      return (result.stdout + result.stderr).trim();
    }
    const cliVersion = metadata(['--version']);
    if (!version.test(cliVersion)) throw new Error('Invalid CLI version.');
    const args = acpArgs(metadata(['acp', '--help']), join(root, 'data', 'acp.log'));
    const child = spawn(launcher, args, { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise(resolve => child.once('close', resolve));
    child.once('error', () => child.kill());
    child.stdin.once('error', () => child.kill());
    let report, exitCode;
    try {
      report = await inspectAcp({ cliVersion, cwd, processPerSession: args.includes('--process-per-session') },
        child.stdout, line => child.stdin.write(line), () => child.stdin.end());
    } finally {
      if (!child.stdin.writableEnded) child.stdin.end();
      const deadline = setTimeout(() => child.kill(), 2_000);
      exitCode = await closed;
      clearTimeout(deadline);
    }
    if (child.killed || (exitCode !== 0 && report.status === 'complete')) {
      report.status = 'failed';
      report.reason = 'transport-stopped';
    }
    return report;
  });
}
