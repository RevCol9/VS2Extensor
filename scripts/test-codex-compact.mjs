// Opt-in M08-05 protocol probe. Only the loopback Responses model is scripted.
import assert, { AssertionError } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const [executable] = process.argv.slice(2);
if (!executable || !isAbsolute(executable) || process.argv.length !== 3) {
  throw Error('Pass the absolute path to a trusted Codex executable.');
}

const route = '/' + randomUUID() + '/v1';
let requests = 0;
const model = createServer((req, res) => {
  req.resume(); // Discard input without retaining prompt text.
  if (req.method !== 'POST' || req.url !== route + '/responses') return void res.writeHead(404).end();
  req.once('end', () => {
    requests++;
    model.emit('ready', res);
  });
});

/** @param {import('node:http').ServerResponse} res */
function succeed(res) {
  const id = 'resp_' + randomUUID();
  const item = { type: 'message', role: 'assistant', id: 'msg_' + randomUUID(),
    content: [{ type: 'output_text', text: 'Synthetic summary.' }] };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  /** @param {string} type @param {object} fields */
  function emit(type, fields) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  }
  emit('response.created', { response: { id, status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, status: 'completed', output: [item] } });
  res.end();
}

/** @param {unknown} id */
function validId(id) {
  return typeof id === 'string' && /^[\w.:-]{1,128}$/.test(id);
}

const base = fileURLToPath(new URL('../.vscode-test', import.meta.url));
await mkdir(base, { recursive: true });
assert((await lstat(base)).isDirectory(), 'Expected a local .vscode-test directory');
const root = await mkdtemp(join(base, 'm85-probe-'));
const cwd = join(root, 'workspace'), home = join(root, 'home'), codex = join(root, 'codex'), tmp = join(root, 'tmp');
let stage = 'setup';
try {
  // Stop project discovery before it reaches the enclosing Extensor checkout.
  await Promise.all([join(cwd, '.git'), home, codex, tmp].map(dir => mkdir(dir, { recursive: true })));
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port + route;
  const overrides = ['model="gpt-5.4"', 'model_provider="fixture"',
    'model_providers.fixture={name="fixture",base_url="' + url +
      '",wire_api="responses",request_max_retries=0,stream_max_retries=0}',
    'check_for_update_on_startup=false', 'analytics.enabled=false', 'feedback.enabled=false',
    'cli_auth_credentials_store="file"', 'project_doc_max_bytes=0'];
  const { SystemRoot, WINDIR, COMSPEC } = process.env;
  const offline = 'http://127.0.0.1:1';
  const child = spawn(executable, ['app-server', '--stdio', ...overrides.flatMap(v => ['-c', v])], {
    cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      SystemRoot, WINDIR, COMSPEC, PATH: SystemRoot ? join(SystemRoot, 'System32') : '/usr/bin:/bin',
      CODEX_HOME: codex, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PROGRAMDATA: home,
      XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
      GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_NOSYSTEM: '1', OPENAI_BASE_URL: offline + '/v1',
      HTTP_PROXY: offline, HTTPS_PROXY: offline, ALL_PROXY: offline, NO_PROXY: '127.0.0.1'
    }
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = once(child, 'close').catch(() => {});
  const signal = AbortSignal.timeout(30_000);
  signal.addEventListener('abort', () => child.kill(), { once: true });
  child.stdin.on('error', () => child.kill());

  const watched = new Set(['thread/started', 'turn/started', 'item/started', 'item/completed', 'error', 'turn/completed']);
  /** @type {any[]} */
  const queued = [];
  let id = 0;
  async function read() {
    for (;;) {
      const line = await lines.next();
      assert(!line.done, 'App Server closed before the expected event');
      const frame = JSON.parse(line.value);
      if (frame.id !== undefined || watched.has(frame.method)) return frame;
    }
  }
  // Notifications can precede the response, including during turn/interrupt.
  /** @param {string} method @param {object} params */
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ method, params, id: ++id }) + '\n');
    for (;;) {
      const frame = await read();
      if (frame.id === undefined) {
        queued.push(frame);
        continue;
      }
      assert(frame.id === id && !frame.method && !frame.error && frame.result, 'Unexpected response to ' + method);
      return frame.result;
    }
  }
  /** @param {string} method */
  async function expect(method) {
    const frame = queued.shift() ?? await read();
    assert(frame.id === undefined && frame.method === method, 'Expected ' + method);
    return frame;
  }

  try {
    stage = 'initialize';
    const clientInfo = { name: 'extensor_probe', version: '1' };
    const init = await rpc('initialize', { clientInfo, capabilities: { experimentalApi: true } });
    assert(init.codexHome === codex, 'Wrong Codex home');
    child.stdin.write('{"method":"initialized","params":{}}\n');

    stage = 'thread/start';
    async function start() {
      const { thread, runtimeWorkspaceRoots, instructionSources } = await rpc('thread/start', {
        cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never'
      });
      assert(runtimeWorkspaceRoots.length === 1 && runtimeWorkspaceRoots[0] === cwd && !instructionSources.length,
        'Unexpected workspace or instructions');
      const { params } = await expect('thread/started');
      assert(validId(thread.id) && params.thread.id === thread.id, 'Wrong thread/started identity');
      for (const t of [thread, params.thread]) {
        assert(t.sessionId === t.id && t.cwd === cwd &&
          t.ephemeral === true && t.path === null && t.modelProvider === 'fixture' &&
          t.source === 'vscode' && t.originator === clientInfo.name && t.threadSource === null &&
          t.parentThreadId === null && t.forkedFromId === null && t.attachedToThreadId === null &&
          t.agentNickname === null && t.agentRole === null, 'Unexpected root thread identity');
      }
      return thread;
    }
    const a = await start(), b = await start();
    assert(a.id !== b.id && a.cliVersion === b.cliVersion && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(a.cliVersion),
      'Expected two distinct roots from the same CLI');

    const turns = new Set(), items = new Set(), results = [];
    for (const [label, threadId, status] of [
      ['A', a.id, 'completed'], ['B', b.id, 'failed'], ['A', a.id, 'interrupted'],
      ['B', b.id, 'completed'], ['A', a.id, 'completed']
    ]) {
      stage = label + ' ' + status;
      /** @type {string[]} */
      const events = [];
      /** @param {string} method */
      async function event(method) {
        const frame = await expect(method);
        assert(frame.params.threadId === threadId, 'Wrong thread for ' + method);
        events.push(frame.method);
        return frame.params;
      }
      const [[res]] = await Promise.all([once(model, 'ready', { signal }), rpc('thread/compact/start', { threadId })]);
      const { turn } = await event('turn/started');
      const turnId = turn.id;
      assert(validId(turnId) && !turns.has(turnId) && turn.rootTurnId === turnId &&
        turn.status === 'inProgress', 'Unexpected compaction turn');
      turns.add(turnId);
      const begin = await event('item/started');
      const itemId = begin.item.id;
      assert(begin.turnId === turnId && begin.item.type === 'contextCompaction' &&
        validId(itemId) && itemId !== turnId && itemId !== threadId && !items.has(itemId), 'Invalid or reused item.id');
      items.add(itemId);

      // Keep the real request pending until the native start IDs have been observed.
      let sameItemId = null;
      if (status === 'completed') {
        succeed(res);
        const end = await event('item/completed');
        sameItemId = end.item.id === itemId;
        assert(end.turnId === turnId && end.item.type === 'contextCompaction' && sameItemId,
          'Compaction completion did not match its start');
      } else if (status === 'failed') {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          error: { type: 'invalid_request_error', message: 'Synthetic failure.' }
        }));
        const error = await event('error');
        assert(error.turnId === turnId && error.willRetry === false && error.error, 'Expected non-retryable error');
      } else {
        await rpc('turn/interrupt', { threadId, turnId });
      }
      // Failure and interruption have no item/completed. The turn carries the outcome.
      const { turn: last } = await event('turn/completed');
      assert(last.id === turnId && last.status === status && last.items.length === 0 &&
        (status === 'failed' ? !!last.error : last.error === null), 'Unexpected terminal turn');
      results.push({ root: label, events, sameItemId, status: last.status });
    }
    const loaded = await rpc('thread/loaded/list', {});
    assert(loaded.data.length === 2 && loaded.data.includes(a.id) && loaded.data.includes(b.id) &&
      !loaded.nextCursor && !queued.length && requests === results.length, 'Unexpected threads, events or requests');
    console.log(JSON.stringify({ version: a.cliVersion, source: a.source, roots: 2, type: 'contextCompaction',
      uniqueItemIds: items.size, results }));
  } finally {
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 2000);
    await closed;
    clearTimeout(stop);
  }
} catch (error) {
  // Never echo native frames, prompt text or server diagnostics.
  console.error('M08-05 ' + stage, error instanceof AssertionError ? error.message : 'Probe failed');
  process.exitCode = 1;
} finally {
  model.close();
  model.closeAllConnections();
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
