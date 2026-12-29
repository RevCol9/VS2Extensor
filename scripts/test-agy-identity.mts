// Opt-in native experiment, never loaded by the extension or CI.
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { probeAntigravityEvent, probeAntigravityMcp, probeSessionSeparation } from '../src/collaboration/adapters/probe';
import { isConversationId } from '../src/collaboration/adapters/antigravity-event';
import { discoverHistory, readHistory, verifyHistory } from '../src/collaboration/adapters/history';

const exe = process.argv[2];
if (process.platform !== 'win32' || process.arch !== 'x64' || !exe || !isAbsolute(exe)) {
  throw Error('Use npm run test:agy -- "<absolute path to the official Windows x64 agy.exe>"');
}
const fixture = fileURLToPath(new URL('../tests/fixtures/agy-observer.mjs', import.meta.url));
const offline = 'http://127.0.0.1:1';
const version = '1.6.4';
const serverName = 'extensor_probe';
const tool = 'observe';

// No assertion should expose native payloads, environment values or session IDs.
function check(value: unknown, step: string): asserts value {
  if (!value) throw Error('Unverified ' + step);
}

async function run(dir: string, acp: boolean) {
  const root = join(dir, 'project');
  const config = join(dir, '.gemini', 'config');
  const dataDir = join(dir, '.gemini', 'antigravity-cli');
  const target = { surface: 'agy', root, platform: 'win32', dataDir } as const;
  const tmp = join(dir, 'tmp');
  await Promise.all([root, config, dataDir, tmp].map(d => mkdir(d, { recursive: true })));
  const observer = '/' + randomUUID();
  const { SystemRoot, WINDIR, COMSPEC } = process.env;
  check(SystemRoot && !/["%!\r\n]/.test(fixture), 'fixture path');
  const env: NodeJS.ProcessEnv = {
    SystemRoot, WINDIR, COMSPEC, PATH: dirname(process.execPath) + ';' + join(SystemRoot, 'System32'),
    HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
    XDG_DATA_HOME: dir, XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir, GIT_CEILING_DIRECTORIES: dir,
    ANTIGRAVITY_CLI_DATA_DIR: dataDir, DO_NOT_TRACK: '1', HTTP_PROXY: offline, HTTPS_PROXY: offline,
    NO_PROXY: '127.0.0.1,localhost', GOOGLE_GEMINI_BASE_URL: offline, GEMINI_API_KEY: 'local-test-only'
  };
  const options = { cwd: root, windowsHide: true, env };
  check(execFileSync(exe, ['--version'], { ...options, timeout: 5000, stdio: 'pipe' }).toString().trim() === version, 'build');
  const settings = { modelProvider: 'gemini', permissions: { allow: ['mcp(' + serverName + '/' + tool + ')'] } };
  const hook = { type: 'command', command: 'node "' + fixture + '" hook' };
  const toolHook = [{ matcher: 'call_mcp_tool|mcp_.*', hooks: [hook] }];
  const hooks = { probe: { SessionStart: [hook], PreInvocation: [hook], PreToolUse: toolHook, PostToolUse: toolHook } };
  const mcp = { command: process.execPath, args: [fixture, 'mcp'] };
  await writeFile(join(dataDir, 'settings.json'), JSON.stringify(settings));
  await writeFile(join(config, 'hooks.json'), JSON.stringify(hooks));
  if (!acp) await writeFile(join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: { [serverName]: mcp } }));

  type Sample = { event: unknown; sessionId: string; agentId?: string };
  const samples: Sample[] = [];
  let phase: 'root' | 'child' = 'root';
  let events: unknown[] = [];
  let calls: unknown[] = [];
  let turns = 0, returned = false, invoked = false;
  let callId = '', marker = '', grantedRoot = '';
  let receivedMarker = false;
  let releaseChild: () => void;
  const childDone = new Promise<void>(resolve => { releaseChild = resolve; });
  const model = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') return void res.writeHead(404).end();
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 2_000_000) return void res.writeHead(413).end();
      }
      const msg = JSON.parse(body);
      if (req.url === observer) {
        if (msg.event) events.push(msg.event);
        if (msg.params) calls.push(msg.params);
        // Test an in-memory marker only. Never connect the probe to the Extensor database.
        const hook = events.at(-1);
        const source = probeAntigravityEvent(target, hook);
        const allow = source.status === 'observed' && source.hookEventName === 'PreToolUse' &&
          source.sessionId === grantedRoot && !source.agentId && source.toolCall.id === callId &&
          probeAntigravityMcp(target, msg.params, { hook }) === 'matched';
        return void res.end(allow ? marker : 'WITHHELD');
      }
      if (!req.url?.startsWith('/v1beta/models/') || !req.url.includes(':streamGenerateContent') ||
          ++turns > 10) return void res.writeHead(400).end();
      const reply = msg.contents.at(-1)?.parts?.find((p: { functionResponse?: unknown }) =>
        p.functionResponse)?.functionResponse;
      let part: object = { text: 'Done.' };
      if (reply?.name === 'call_mcp_tool') {
        const output = reply.response?.output;
        receivedMarker = output?.startsWith(marker) === true;
        returned = reply.id === callId && (receivedMarker || output?.startsWith('WITHHELD') === true);
        if (phase === 'child') releaseChild();
      } else if (phase === 'child' && turns === 1) {
        part = { functionCall: { name: 'invoke_subagent', id: randomUUID(),
          args: { TypeName: 'self', Role: 'Test', Prompt: 'Probe' } } };
      } else if (reply?.name === 'invoke_subagent') {
        // The parent and its child can reach the loopback server in either order.
        await Promise.race([childDone, new Promise(r => setTimeout(r, 10_000).unref())]);
      } else if (!invoked && !reply) {
        invoked = true;
        part = { functionCall: { name: 'call_mcp_tool', id: callId,
          args: { ServerName: serverName, ToolName: tool, Arguments: {} } } };
      }
      const response = { candidates: [{ content: { role: 'model', parts: [part] }, index: 0, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify(response) + '\n\n');
    } catch { res.writeHead(400).end(); }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  check(address && typeof address === 'object', 'loopback');
  env.GOOGLE_GEMINI_BASE_URL = 'http://127.0.0.1:' + address.port;
  env.EXTENSOR_TEST_OBSERVER = env.GOOGLE_GEMINI_BASE_URL + observer;

  function reset(child = false) {
    phase = child ? 'child' : 'root';
    callId = randomUUID();
    marker = 'TEST_MARKER_' + randomUUID();
    receivedMarker = false;
    turns = 0;
    invoked = returned = false;
    events = [];
    calls = [];
  }

  function verify(sessionId: string, init?: unknown, agentId?: string) {
    check(isConversationId(sessionId) && (phase !== 'child' ||
      (isConversationId(agentId) && agentId !== sessionId)), 'native stream identity');
    check(calls.length === 1 && returned, 'MCP round trip');
    check(receivedMarker === (sessionId === grantedRoot && !agentId), 'marker isolation');
    const decoded = events.map(e => probeAntigravityEvent(target, e));
    check(decoded.every(e => e.status === 'observed'), 'native Hook shape');
    const matches = (kind: string) => decoded.findIndex(e => e.hookEventName === kind &&
      e.sessionId === sessionId && e.agentId === agentId && (!e.toolCall || e.toolCall.id === callId));
    const pre = matches('PreToolUse');
    const invocation = matches('PreInvocation');
    check(invocation >= 0 && invocation < pre && matches('PostToolUse') > pre, 'Hook correlation');
    const event = events[pre];
    check(probeAntigravityMcp(target, calls[0], { hook: event, ...(init !== undefined && { init }) }) === 'matched',
      'MCP conversation');
    const other = samples.find(s => s.sessionId !== sessionId || s.agentId !== agentId);
    if (other) check(probeAntigravityMcp(target, calls[0], { hook: other.event }) === 'mismatch', 'cross-session denial');
    samples.push({ event, sessionId, agentId });
  }

  async function print(previous?: string, child = false) {
    reset(child);
    const args = ['--no-server', '--print-timeout', '25s', '--output-format', 'stream-json',
      '--log-file', join(dir, 'print.log'), ...(previous ? ['--conversation', previous] : []), '--print', 'Probe'];
    const proc = spawn(exe, args, { ...options, timeout: 35_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = once(proc, 'close');
    let init, result, childId;
    try {
      for await (const line of createInterface({ input: proc.stdout })) {
        const message = JSON.parse(line);
        if (message.event === 'init') init = message;
        if (message.event === 'result') result = message.result;
        const step = message.step_update;
        if (step?.state === 'DONE' && step.step_type === 'subagent') {
          check(step.conversation_id === init?.conversation_id && !childId &&
            step.subagent_info?.subagents?.length === 1, 'child stream');
          childId = step.subagent_info.subagents[0].conversation_id;
        }
      }
    } catch {
      proc.kill();
      await closed;
      throw Error('Unverified print stream');
    }
    check((await closed)[0] === 0 && result?.status === 'SUCCESS' && init?.conversation_id === result.conversation_id &&
      (!previous || init.conversation_id === previous), 'print result or resume');
    verify(init.conversation_id, init, childId);
    return init.conversation_id as string;
  }

  async function editor() {
    const proc = spawn(exe, ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false',
      '--gemini-dir', '.gemini', '--app-data-dir', 'antigravity-cli', '--log-file', join(dir, 'acp.log'),
      '--cloud_code_endpoint', offline], { ...options, timeout: 65_000, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = once(proc, 'close');
    proc.stdin.on('error', () => proc.kill());
    const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function rpc(method: string, params: object, expectedSession?: string) {
      let toolUpdate = false;
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      for (;;) {
        const line = await lines.next();
        check(!line.done, 'ACP response');
        const msg = JSON.parse(line.value);
        if (msg.method) {
          check(msg.id == null, 'unexpected ACP client request');
          if (expectedSession && msg.method === 'session/update' &&
              ['tool_call', 'tool_call_update'].includes(msg.params?.update?.sessionUpdate)) {
            check(msg.params.sessionId === expectedSession, 'ACP tool notification owner');
            toolUpdate = true;
          }
          continue;
        }
        check(msg.id === id && msg.result && !msg.error, 'ACP ' + method);
        check(!expectedSession || toolUpdate, 'ACP tool notification');
        return msg.result;
      }
    }
    try {
      const hello = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: 'extensor_probe', version: '1' } });
      check(hello.protocolVersion === 1, 'ACP version');
      const start = async () => (await rpc('session/new', {
        cwd: root, mcpServers: [{ name: serverName, type: 'stdio', ...mcp, env: [] }]
      })).sessionId;
      const a = await start(), b = await start();
      check(isConversationId(a) && isConversationId(b) && a !== b, 'ACP roots');
      async function prompt(sessionId: string) {
        reset();
        const result = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Probe' }] }, sessionId);
        check(result.stopReason === 'end_turn', 'ACP turn');
        verify(sessionId);
      }
      grantedRoot = a;
      for (const sessionId of [a, b, a]) await prompt(sessionId);
      grantedRoot = '';
      await prompt(a);
    } finally {
      proc.stdin.end();
      // Give the client time to checkpoint its conversation WAL on EOF.
      await Promise.race([closed, new Promise(r => setTimeout(r, 3000).unref())]);
      if (proc.exitCode === null) proc.kill();
      await closed;
    }
  }

  try {
    if (acp) await editor();
    else {
      const a = await print();
      const b = await print();
      check(a !== b, 'print roots');
      grantedRoot = a;
      await print(a);
      await print(a, true);
      grantedRoot = '';
      await print(a);
    }
    check(probeSessionSeparation(target, [samples[0], samples[1], samples[2]]) === 'supported', 'A/B/A');
    const workerPath = fileURLToPath(new URL('../dist/pairing-worker.cjs', import.meta.url));
    const scope = { home: dataDir, root, workspaceFolders: [{ path: root }], workerPath };
    const signal = new AbortController().signal;
    const { entries } = await discoverHistory('agy', scope, signal);
    const visible = entries.filter(entry => !entry.issue);
    check(visible.length === 2, 'two history roots');
    for (const sessionId of new Set(samples.map(s => s.sessionId))) {
      const entry = visible.find(e => e.source.nativeSessionId === sessionId);
      check(entry && entry.project === root && await verifyHistory(entry, scope, signal), 'history project');
      const page = await readHistory(entry, scope, 0, signal);
      check(page && !page.incomplete && !page.next && page.messages[0]?.role === 'user' &&
        page.messages.at(-1)?.role === 'assistant' &&
        page.messages.every(m => m.text === (m.role === 'user' ? 'Probe' : 'Done.')), 'visible history messages');
    }
    if (!acp) {
      const child = entries.find(e => samples.some(s => s.agentId === e.source.nativeSessionId));
      check(child?.issue && !await verifyHistory(child, scope, signal) &&
        !await readHistory(child, scope, 0, signal), 'isolated child history');
    }
    return { entry: acp ? 'acp' : 'print', version, roots: 2, child: !acp, mcpMatches: samples.length,
      separation: 'observed', markerRevoked: true, historyRoots: visible.length, extensorDelivery: 'disabled' };
  } finally {
    model.close();
    model.closeAllConnections();
  }
}

for (const acp of [false, true]) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'extensor-agy-'));
  try {
    console.log(JSON.stringify(await run(dir, acp)));
  } catch (error) {
    console.error(acp ? 'ACP' : 'print', error instanceof Error && error.message.startsWith('Unverified ')
      ? error.message : 'Native probe failed');
    process.exitCode = 1;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}
