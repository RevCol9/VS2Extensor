// Opt-in M08-06 probe. Only the Messages API, command hook and stdio tool are fixtures.
import assert, { AssertionError } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const tool = 'mcp__extensor__diagnose';
const model = 'claude-sonnet-4-6';
const self = fileURLToPath(import.meta.url);
const base = join(dirname(self), '..', '.vscode-test', 'm86');
const [mode, endpoint] = process.argv.slice(2);

/** @param {NodeJS.ReadableStream} input */
async function json(input) {
  let data = '';
  for await (const chunk of input) data += chunk;
  return JSON.parse(data);
}

// Never relay a prompt, tool arguments, transcript, or a hook's full input.
/** @param {Record<string, unknown>} fields */
async function observe(fields) {
  assert(/^http:\/\/127\.0\.0\.1:\d+\/[\da-f-]+$/.test(endpoint));
  const { cwd, transcript_path, hook_event_name, session_id, agent_id, agent_type, tool_name, tool_use_id } = fields;
  if (mode === 'hook') {
    const config = process.env.CLAUDE_CONFIG_DIR;
    assert(cwd === process.cwd() && config && (!transcript_path || typeof transcript_path === 'string' &&
      resolve(transcript_path).startsWith(config + sep)), 'Hook outside isolated workspace or config');
  }
  const ids = mode === 'hook' ? { hook_event_name, session_id, agent_id, agent_type, tool_name, tool_use_id }
    : { toolUseId: fields['claudecode/toolUseId'] };
  const reply = await fetch(endpoint + '/' + mode, { method: 'POST', redirect: 'error',
    body: JSON.stringify({ keys: Object.keys(fields).sort(), ...ids }) });
  assert(reply.ok);
}

async function mcp() {
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line);
    if (id == null) continue;
    let result;
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'extensor', version: '1' } };
    } else if (method === 'tools/list') {
      result = { tools: [{ name: 'diagnose', description: 'Synthetic identity check',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] };
    } else if (method === 'tools/call' && params.name === 'diagnose' && !Object.keys(params.arguments).length) {
      await observe(params._meta ?? {});
      result = { content: [{ type: 'text', text: 'ok' }] };
    } else if (method === 'ping') result = {};
    console.log(JSON.stringify({ jsonrpc: '2.0', id,
      ...(result ? { result } : { error: { code: -32601, message: 'Unsupported method' } }) }));
  }
}

/** @param {string} [child] */
function call(child) {
  return { type: 'tool_use', id: 'toolu_' + randomUUID().replaceAll('-', ''), name: child ? 'Agent' : tool,
    input: child ? { subagent_type: 'probe', description: 'Synthetic test', prompt: child } : {} };
}

/** @param {import('node:http').ServerResponse} res @param {ReturnType<typeof call> | null} next */
function respond(res, next) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  /** @param {string} type @param {object} [data] */
  function emit(type, data) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  }
  emit('message_start', { message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 0 } } });
  emit('content_block_start', { index: 0, content_block: next ? { ...next, input: {} } : { type: 'text', text: '' } });
  emit('content_block_delta', { index: 0, delta: next
    ? { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } : { type: 'text_delta', text: 'done' } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: next ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 10 } });
  emit('message_stop');
  res.end();
}

/** @param {string} executable @param {string} root */
async function probe(executable, root) {
  const cwd = join(root, 'workspace');
  await mkdir(join(cwd, '.git'), { recursive: true });
  const a = randomUUID(), b = randomUUID();
  const begin = call(), middle = call(), end = call(), other = call();
  const first = call('first'), one = call(), second = call('second'), two = call();
  const order = [begin, other, middle, first, one, second, two, end];
  /** @typedef {{keys:string[], session_id:string, agent_id?:string, agent_type?:string}} Identity */
  /** @type {(Identity & {tool_name:string, tool_use_id:string})[]} */
  const hooks = [];
  /** @type {Identity[]} */
  const starts = [];
  /** @type {{keys:string[], toolUseId:string}[]} */
  const calls = [];
  /** @type {{id:string, session:string, agent?:string, parent:string | null}[]} */
  const stream = [];
  let version = '';

  /** @param {string} session */
  async function run(session) {
    const home = join(root, session), tmp = join(home, 'tmp'), config = join(home, 'config');
    await Promise.all([tmp, config].map(p => mkdir(p, { recursive: true })));
    // Each pair requires the preceding tool result, including both returns to the parent.
    const steps = session === a ? [
      [null, begin], [begin, middle], [middle, first], [null, one], [one, null],
      [first, second], [null, two], [two, null], [second, end], [end, null]
    ] : [[null, other], [other, null]];
    const route = '/' + randomUUID();
    const key = 'sk-ant-test-' + randomUUID();
    let index = 0, failure;
    const server = createServer(async (req, res) => {
      try {
        const path = req.url?.split('?')[0];
        if (req.method !== 'POST' || !path?.startsWith(route + '/')) return void res.writeHead(404).end();
        const data = await json(req);
        if (path === route + '/mcp') {
          const pre = hooks.at(-1);
          assert(pre?.session_id === session && pre.tool_name === tool && pre.tool_use_id === data.toolUseId,
            'Missing matching PreToolUse before tools/call');
          calls.push(data);
          return void res.writeHead(204).end();
        }
        if (path === route + '/hook') {
          assert(data.session_id === session, 'Hook session differs from --session-id');
          if (data.hook_event_name === 'SubagentStart') starts.push(data);
          else if (data.hook_event_name === 'PreToolUse') hooks.push(data);
          else assert.fail('Unexpected Hook event');
          return void res.writeHead(204).end();
        }
        assert(path === route + '/v1/messages' && req.headers['x-api-key'] === key, 'Unexpected API request');
        const [previous, next] = steps[index++] ?? [];
        const result = data.messages.at(-1).content?.find?.(/** @param {any} part */ part => part.type === 'tool_result');
        assert(previous !== undefined && previous?.id === result?.tool_use_id && !result?.is_error, 'Wrong tool result');
        const names = data.tools.map(/** @param {{name:string}} t */ t => t.name);
        assert(names.every(/** @param {string} name */ name => name === tool || name === 'Agent') &&
          (!next || names.includes(next.name)), 'Unexpected tools');
        // Keep A alive, complete B, then continue the very same A process.
        if (previous === begin) await run(b);
        respond(res, next);
      } catch (error) {
        failure ??= error;
        res.writeHead(400).end();
        cli.kill(); // A failed stdio peer can otherwise leave Claude waiting for a reply.
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address === 'object');
    const url = 'http://127.0.0.1:' + address.port + route;
    const hook = { type: 'command', command: '"$EXTENSOR_NODE" "$EXTENSOR_SCRIPT" hook ' + url, timeout: 10 };
    const args = ['-p', '--restricted', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
      '--system-prompt-snapshot', 'off',
      '--disable-slash-commands', '--no-chrome', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
      '--tools', session === a ? 'Agent' : '', '--allowedTools', tool, '--model', model, '--session-id', session,
      '--system-prompt', 'Synthetic identity experiment.', '--output-format', 'stream-json', '--verbose',
      '--agents', JSON.stringify({ probe: { description: 'Test child', prompt: 'Synthetic child.', tools: [tool] } }),
      '--mcp-config', JSON.stringify({ mcpServers: { extensor: {
        type: 'stdio', command: process.execPath, args: [self, 'mcp', url] } } }),
      '--settings', JSON.stringify({ hooks: {
        PreToolUse: [{ matcher: '^(' + tool + '|Agent)$', hooks: [hook] }], SubagentStart: [{ hooks: [hook] }]
      } }), 'test'];
    // Whitelist the child environment. No inherited credentials, settings, search paths or proxies.
    const { SystemRoot, WINDIR, COMSPEC } = process.env;
    const offline = 'http://127.0.0.1:1';
    const env = {
      SystemRoot, WINDIR, COMSPEC, PATH: join(SystemRoot || 'C:\\Windows', 'System32'),
      HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
      APPDATA: home, LOCALAPPDATA: home, PROGRAMDATA: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
      XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
      CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_GIT_BASH_PATH: 'D:\\Git\\bin\\bash.exe',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: root, GIT_TERMINAL_PROMPT: '0',
      HTTP_PROXY: offline, HTTPS_PROXY: offline, ALL_PROXY: offline, NO_PROXY: '127.0.0.1',
      ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_TELEMETRY: '1',
      DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', ENABLE_TOOL_SEARCH: 'false',
      EXTENSOR_NODE: process.execPath.replaceAll('\\', '/'), EXTENSOR_SCRIPT: self.replaceAll('\\', '/')
    };
    const cli = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = once(cli, 'close').catch(() => [null]);
    const timer = setTimeout(() => cli.kill(), 45_000);
    let initialized = false, success = false;
    try {
      for await (const line of createInterface({ input: cli.stdout })) {
        const frame = JSON.parse(line);
        if (frame.type === 'system' && frame.subtype === 'init') {
          assert(frame.session_id === session && frame.cwd === cwd, 'Wrong CLI session or workspace');
          version ||= frame.claude_code_version;
          assert(version === frame.claude_code_version && /^\d+\.\d+\.\d+$/.test(version), 'Wrong CLI version');
          initialized = true;
        }
        if (frame.type === 'assistant') {
          for (const part of frame.message.content) {
            if (part.type === 'tool_use') stream.push({ id: part.id, session: frame.session_id,
              agent: frame.agent_id, parent: frame.parent_tool_use_id });
          }
        }
        if (frame.type === 'result') success = frame.session_id === session && frame.subtype === 'success' &&
          !frame.is_error && !frame.permission_denials?.length;
      }
      const [code] = await closed;
      if (failure) throw failure;
      assert(initialized && success && code === 0 && index === steps.length, 'Incomplete CLI run');
    } finally {
      clearTimeout(timer);
      cli.kill();
      await closed;
      server.close();
      server.closeAllConnections();
    }
  }

  await run(a);
  assert(hooks.length === order.length && stream.length === order.length && starts.length === 2 &&
    calls.length === 6, 'Unexpected number of calls or hooks');
  const pre = hooks.filter(h => h.tool_name === tool);
  const checks = {
    distinctRoots: a !== b,
    distinctSiblingsOfA: starts.every(s => s.session_id === a && s.agent_type === 'probe' &&
      typeof s.agent_id === 'string' && s.agent_id.length > 0) && starts[0].agent_id !== starts[1].agent_id,
    session_idMatchesCLI: order.every((item, i) => hooks[i].session_id === (item === other ? b : a) &&
      hooks[i].session_id === stream[i].session),
    parent_tool_use_idMatchesAgent: order.every((item, i) =>
      stream[i].parent === (item === one ? first.id : item === two ? second.id : null)),
    agent_idMatchesStreamAndSubagentStart: order.every((item, i) => {
      const child = item === one ? starts[0] : item === two ? starts[1] : null;
      return hooks[i].agent_id === stream[i].agent && (child
        ? hooks[i].agent_id === child.agent_id && hooks[i].agent_type === child.agent_type
        : !hooks[i].keys.includes('agent_id'));
    }),
    uniqueToolIdsMatchStreamAndHook: new Set(hooks.map(h => h.tool_use_id)).size === order.length &&
      order.every((item, i) => stream[i].id === item.id && hooks[i].tool_use_id === item.id && hooks[i].tool_name === item.name),
    tool_use_idMatchesMcpToolUseId: calls.every((c, i) => c.toolUseId === pre[i]?.tool_use_id),
    sameMetaKeysForRootsAndChildren: calls.every(c => c.keys.join() === calls[0].keys.join())
  };
  for (const [name, matched] of Object.entries(checks)) assert(matched, 'Mismatch: ' + name);
  return { version, order: ['A', 'B', 'A', 'A.1', 'A.2', 'A'], checks,
    PreToolUse: { root: pre[0].keys, child: pre[3].keys }, SubagentStart: starts[0].keys,
    'tools/call._meta': calls[0].keys };
}

try {
  if (mode === 'hook') await observe(await json(process.stdin));
  else if (mode === 'mcp') await mcp();
  else {
    assert(process.platform === 'win32' && process.argv.length === 3 && /^[a-z]:[\\/].+\.exe$/i.test(mode),
      'Usage: node scripts/test-claude-identity.mjs <absolute path to trusted claude.exe>');
    for (const dir of [dirname(base), base]) {
      await mkdir(dir, { recursive: true });
      assert((await lstat(dir)).isDirectory(), 'Unsafe test directory');
    }
    const root = await mkdtemp(join(base, 'identity-'));
    try {
      const report = JSON.stringify(await probe(mode, root), null, 2);
      await writeFile(join(root, 'report.txt'), report + '\n');
      await rename(join(root, 'report.txt'), join(base, 'report.txt'));
      console.log(report);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  }
} catch (error) {
  console.error('M08-06', error instanceof AssertionError ? error.message : 'Probe failed');
  process.exitCode = 1;
}
