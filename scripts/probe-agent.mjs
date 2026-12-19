// Explicit developer experiment. Never invoked by the extension, build or test suite.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { probeSessionSeparation } from '../src/collaboration/adapters/probe';

const [tool, executable] = process.argv.slice(2);
if (!['agy', 'codex'].includes(tool) || !executable || !isAbsolute(executable)) {
  throw new Error('Expected agy or codex followed by an absolute path to its trusted executable.');
}
const fixture = fileURLToPath(new URL('../tests/fixtures/mcp-thread-probe.mjs', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'extensor-probe-'));

/** @param {string} dir */
async function run(dir) {
  const cwd = join(dir, 'workspace');
  const tmp = join(dir, 'tmp');
  const home = join(dir, 'codex');
  await Promise.all([cwd, tmp, home].map(path => mkdir(path)));
  const offline = 'http://127.0.0.1:1';
  const { SystemRoot, WINDIR, COMSPEC } = process.env;
  const args = tool === 'agy'
    ? ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false',
      '--gemini-dir', 'probe-gemini', '--app-data-dir', 'probe-cli', '--log-file', join(dir, 'acp.log'),
      '--cloud_code_endpoint', offline]
    : ['app-server', '--stdio', '-c', 'check_for_update_on_startup=false',
      '-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false'];
  const child = spawn(executable, args, {
    cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      SystemRoot, WINDIR, COMSPEC, PATH: SystemRoot ? join(SystemRoot, 'System32') : '/usr/bin:/bin',
      CODEX_HOME: home, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      TEMP: tmp, TMP: tmp, TMPDIR: tmp, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, XDG_CACHE_HOME: dir,
      HTTP_PROXY: offline, HTTPS_PROXY: offline, OPENAI_BASE_URL: offline + '/v1'
    }
  });
  // This driver issues exactly one request at a time. Ignore interleaved notifications.
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = once(child, 'close').catch(() => {});
  const deadline = setTimeout(() => child.kill(), 15_000);
  let id = 0;
  /** @param {string} method @param {object} params */
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ ...(tool === 'agy' && { jsonrpc: '2.0' }), method, params, id: ++id }) + '\n');
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error('Probe stopped during ' + method);
      const message = JSON.parse(line.value);
      if (message.id !== id || message.method) continue;
      if (method === 'session/new' && message.error?.code === -32000 &&
          /auth|sign.in|login/i.test(message.error.message)) return null;
      if (message.error) throw new Error('Probe failed during ' + method);
      return message.result;
    }
  }

  try {
    const clientInfo = { name: 'extensor_probe', version: '1' };
    if (tool === 'agy') {
      const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo });
      if (init.protocolVersion !== 1) throw new Error('Unsupported ACP version.');
      const a = await rpc('session/new', { cwd, mcpServers: [] });
      const b = a && await rpc('session/new', { cwd, mcpServers: [] });
      const sessions = !a || !b ? 'authentication-required'
        : a.sessionId && b.sessionId && a.sessionId !== b.sessionId ? 'distinct' : 'unknown';
      console.log(JSON.stringify({ surface: 'agy-acp', version: init.agentInfo?.version, platform: process.platform,
        protocol: init.protocolVersion, sessions }));
      // ACP session creation does not test Hook or MCP session correlation.
      return;
    }
    await rpc('initialize', { clientInfo, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized","params":{}}\n');
    async function start() {
      const { thread } = await rpc('thread/start', {
        cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
        config: { mcp_servers: { probe: { command: process.execPath, args: [fixture] } } }
      });
      if (thread.ephemeral !== true || thread.path !== null || thread.parentThreadId !== null ||
          thread.cwd !== cwd || typeof thread.id !== 'string') throw new Error('Unexpected test thread scope.');
      return thread;
    }
    const a = await start();
    const b = await start();
    const loaded = await rpc('thread/loaded/list', {});
    if (a.id === b.id || loaded.data.length !== 2 || !loaded.data.includes(a.id) || !loaded.data.includes(b.id)) {
      throw new Error('Expected two distinct isolated root threads.');
    }
    /** @param {string} sessionId */
    async function observe(sessionId) {
      const reply = await rpc('mcpServer/tool/call', {
        threadId: sessionId, server: 'probe', tool: 'diagnose', arguments: {}
      });
      if (reply.isError || reply.content?.[0]?.type !== 'text') throw new Error('Diagnostic tool unavailable.');
      return { sessionId, event: JSON.parse(reply.content[0].text) };
    }
    const platform = process.platform === 'win32' ? 'win32' : 'posix';
    const correlation = probeSessionSeparation({ surface: 'codex-app-server', root: cwd, platform },
      [await observe(a.id), await observe(b.id), await observe(a.id)]);
    console.log(JSON.stringify({ surface: 'codex-app-server', version: a.cliVersion, platform: process.platform,
      threads: 2, calls: 3, correlation }));
    if (correlation !== 'supported') process.exitCode = 1;
  } finally {
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 2000);
    await closed;
    clearTimeout(stop);
    clearTimeout(deadline);
  }
}

try {
  await run(root);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
