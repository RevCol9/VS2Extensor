import test from 'node:test';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { frameReader, matchesCodexThread, openPullChannel, toolList } from '../src/collaboration/adapters/context-mcp';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, link, realpath, stat, symlink, utimes } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { discoverCodexSessions, exchange, pairCodexFile } from '../src/collaboration/adapters/local-pipe';
import { currentUser, threadId } from '../src/collaboration/adapters/codex-file';

const worker = resolve('dist/pairing-worker.cjs');
test('M06-07 CLI metadata must identify one root across all envelopes', () => {
  const turn = { session_id: 'A', thread_id: 'A', turn_id: 'turn', turn_trigger: 'user', sandbox_mode: 'read-only' };
  const meta = { threadId: 'A', sessionId: 'A', callId: 'call', itemId: 'item', windowId: 'window',
    progressToken: 1, 'x-codex-turn-metadata': turn };
  assert.equal(matchesCodexThread(meta, 'A'), true);
  assert.equal(matchesCodexThread({ threadId: 'A' }, 'A'), true);
  for (const other of [{ sessionId: 'B' }, { threadId: 'B' }, { agentId: 'child' },
    ...[{ thread_id: 'B' }, { session_id: 'B' }, { agent_id: 'child' }, { parent_thread_id: 'A' }].map(
      extra => ({ 'x-codex-turn-metadata': { ...turn, ...extra } }))]) {
    assert.equal(matchesCodexThread({ ...meta, ...other }, 'A'), false);
  }
});

test('M08-02 failed launches close once without waiting for a handshake',
  { skip: process.platform !== 'win32', timeout: 3000 }, async t => {
    /** @type {Parameters<typeof openPullChannel>[0]['launch'][]} */
    const launches = [
      () => { throw Error('creation failed'); },
      async () => { throw Error('PID lookup failed'); },
      async () => undefined,
      async (_env, close) => { close(); throw Error('late rejection'); }
    ];
    for (const launch of launches) {
      const abort = new AbortController();
      t.after(() => abort.abort());
      const onClose = t.mock.fn();
      const mutate = t.mock.fn(async () => { throw Error('unexpected mutation'); });
      const connected = await openPullChannel({
        bindingId: 'bound', threadId: 'root', current: async () => true, signal: abort.signal,
        connection: { isActive: () => true, mutate }, launch, onClose
      });
      assert.equal(connected, false);
      assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
      abort.abort();
      assert.equal(onClose.mock.callCount(), 1);
      assert.equal(mutate.mock.callCount(), 0);
    }
  });

test('R05 #11 Claude takes ownership only after the client passes initialize',
  { skip: process.platform !== 'win32', timeout: 5000 }, async t => {
    for (const version of ['wrong', '2.1.358']) {
      const abort = new AbortController();
      t.after(() => abort.abort());
      /** @type {import('../src/collaboration/storage/store-pull').PullCommand[]} */
      const commands = [];
      const connected = await openPullChannel({
        claudeRoot: 'D:/synthetic', bindingId: 'bound', threadId: 'root', owner: 'candidate',
        signal: abort.signal, current: async () => true,
        connection: {
          isActive: () => true,
          async mutate(_operation, command) {
            commands.push(command);
            return { ok: true, data: true, stateRevision: 1, replayed: false };
          }
        },
        async launch(env) {
          const peer = createConnection(env.EXTENSOR_PIPE);
          t.after(() => { peer.destroy(); });
          peer.write(JSON.stringify({ ticket: env.EXTENSOR_TICKET, pid: 42, claudeSession: 'root' }) + '\n');
          peer.once('data', data => {
            assert.equal(data.toString(), 'ready\n');
            assert.deepEqual(commands, []);
            peer.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
              params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version } } }) + '\n');
          });
          return 42;
        }
      });
      assert.equal(connected, version === '2.1.358');
      abort.abort();
      const key = { bindingId: 'bound', owner: 'candidate' };
      assert.deepEqual(commands, connected ? [
        { ...key, action: 'connect', adapterId: 'claude-code' }, { ...key, action: 'disconnect' }
      ] : []);
    }
  });

test('M06-05 Windows relay checks launcher, thread, strict arguments, and disconnect before sending',
  { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
    for (const wrongParent of [true, false]) {
      const abort = new AbortController();
      let valid = true;
      let phase = 'deny';
      /** @type {unknown[]} */
      const reports = [];
      /** @type {string[]} */
      const actions = [];
      /** @type {import('node:child_process').ChildProcessWithoutNullStreams[]} */
      const peers = [];
      let closed = 0;
      const connected = await openPullChannel({
        onClose() { closed++; },
        signal: abort.signal, current: async () => valid, bindingId: 'bound', threadId: 'expected-thread',
        connection: {
          isActive: () => true,
          async mutate(operation, input) {
            assert.equal(operation, 'pull');
            const { action } = input;
            actions.push(action);
            if (action === 'claim' && phase === 'deny' || action === 'send' && phase === 'withhold') valid = false;
            if (action === 'settle' || action === 'ack') reports.push(input);
            const data = action === 'send' ? { planId: 'plan', seqs: [1, 2], text: 'shared' }
              : action === 'claim' && phase === 'overflow' ? 'overflow'
              : action === 'claim' ? { planId: 'plan' } : true;
            return { ok: true, stateRevision: 1, replayed: false, data };
          }
        },
        async launch(env) {
          const peer = spawn(process.execPath, [resolve('dist/context-mcp.cjs')], {
            env: { SystemRoot: process.env.SystemRoot, ...env }, windowsHide: true
          });
          peers.push(peer);
          t.after(() => { abort.abort(); peer.kill(); });
          return wrongParent ? process.pid + 1 : process.pid;
        }
      });
      if (wrongParent) {
        assert.equal(connected, false);
        assert.deepEqual(actions, []);
        continue;
      }
      assert.ok(connected);
      const peer = peers[0];
      const lines = createInterface({ input: peer.stdout })[Symbol.asyncIterator]();
      let id = 0;
      /** @param {string} method @param {object} params */
      async function request(method, params) {
        peer.stdin.write(JSON.stringify({ method, params, id: ++id, jsonrpc: '2.0' }) + '\n');
        const line = await lines.next();
        assert.ok(!line.done);
        return JSON.parse(line.value);
      }
      await request('initialize', { protocolVersion: '2025-06-18' });
      peer.stdin.write('x'.repeat(17000) + '\n');
      assert.equal(JSON.parse((await lines.next()).value).error.code, -32700);
      assert.deepEqual((await request('tools/list', {})).result, toolList);
      const target = { name: 'get_context', _meta: { threadId: 'expected-thread' } };
      for (const extra of [{ _meta: { threadId: 'other' } }, { _meta: { threadId: 'expected-thread', agentId: 'child' } }]) {
        assert.deepEqual((await request('tools/call', { ...target, ...extra })).result.content, []);
      }
      for (const args of [{ sessionId: 'fake' }, { owner: 'fake' }, { tokens: 10000 }, { trusted: true }]) {
        assert.equal((await request('tools/call', { ...target, arguments: args })).error.code, -32602);
      }
      assert.deepEqual(actions, ['connect']);
      assert.deepEqual((await request('tools/call', target)).result.content, []);
      assert.deepEqual(actions, ['connect', 'claim']);
      valid = true;
      phase = 'overflow';
      for (const tokens of [1536, 4096]) {
        const { result } = await request('tools/call', { ...target, arguments: { tokens } });
        assert.equal(result.isError, true);
        assert.equal(result._meta, undefined);
        assert.match(result.content[0].text, /手工交接/);
        assert.equal(result.content[0].text.includes('4096'), tokens < 4096);
      }
      assert.deepEqual(actions, ['connect', 'claim', 'claim', 'claim']);
      phase = 'read';
      const response = await request('tools/call', target);
      assert.deepEqual(response.result._meta, { planId: 'plan', seqs: [1, 2] });
      const ack = { ...target, name: 'acknowledge', arguments: { planId: 'plan', seqs: [2] } };
      await request('tools/call', { ...ack, _meta: { threadId: 'other' } });
      for (const extra of [{ seqs: [1, 1] }, { seqs: [] }, { owner: 'fake' }, { planId: null }, { outcome: 'failed' }]) {
        assert.equal((await request('tools/call', { ...ack, arguments: { ...ack.arguments, ...extra } })).error.code, -32602);
      }
      assert.equal((await request('tools/call', ack)).result.content[0].text, 'Acknowledged');
      const common = { bindingId: 'bound', planId: 'plan' };
      const owner = /** @type {{owner: string}} */ (reports[0]).owner;
      assert.match(owner, /^[a-f0-9-]{36}$/);
      assert.deepEqual(reports, [
        { action: 'settle', ...common, owner, outcome: 'handedOff', seqs: [1, 2] },
        { action: 'ack', ...common, owner, seqs: [2] }
      ]);
      phase = 'withhold';
      assert.deepEqual((await request('tools/call', target)).result.content, []);
      assert.deepEqual(reports[2], { action: 'settle', ...common, owner, outcome: 'failed', seqs: [1, 2] });
      abort.abort();
      assert.equal(actions.at(-1), 'disconnect');
      assert.equal(closed, 1);
    }
  });

test('M06-05 MCP tool schema stays small and framing recovers after oversized or fragmented messages', () => {
  assert.deepEqual(toolList.tools.map(tool => tool.name), ['get_context', 'acknowledge']);
  assert.ok(Buffer.byteLength(JSON.stringify(toolList)) < 680);
  /** @type {(string | null)[]} */
  const frames = [];
  const receive = frameReader(line => frames.push(line));
  receive(Buffer.alloc(16384, 65));
  receive(Buffer.from('x\n{"id":1}\n'));
  const bytes = Buffer.from('算法\n');
  receive(bytes.subarray(0, 1));
  receive(bytes.subarray(1));
  assert.deepEqual(frames, [null, '{"id":1}', '算法']);
});


/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  // Windows runner TEMP may be an 8.3 alias. Use the same canonical path as the native picker.
  const base = await realpath(await mkdtemp(join(tmpdir(), 'extensor-pair-')));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(base, 'project');
  const home = join(base, '.codex');
  const dir = join(home, 'sessions', '2026', '12', '20');
  await Promise.all([mkdir(root), mkdir(dir, { recursive: true })]);
  const id = randomUUID();
  const file = join(dir, 'rollout-2026-12-20T00-10-20-' + id + '.jsonl');
  const cwd = process.platform === 'win32' ? root.replace(/^[A-Z]:/, drive => drive.toLowerCase()) : root;
  const payload = { id, source: 'vscode', cwd };
  const challenge = { user: currentUser(), file, home, root, nonce: randomUUID() };
  return { base, file, root, home, payload, challenge };
}

test('M06-03 packaged child checks one selected root without modifying the file', async t => {
  const { file, root, home, payload, challenge } = await fixture(t);
  const contents = JSON.stringify({ type: 'session_meta', payload }) + '\nnot-json-or-readable-as-a-record\n';
  await writeFile(file, contents);
  const source = await pairCodexFile(worker, root, home, file, new AbortController().signal);
  assert.equal(source?.nativeSessionId, payload.id);
  assert.equal(source?.nativeAgentId, null);
  assert.equal(JSON.stringify(source).includes(home), false);
  assert.equal(await readFile(file, 'utf8'), contents);
  assert.equal(await exchange(worker, { ...challenge, user: 'another-user' }, new AbortController().signal), false);
  await link(file, join(root, 'alias.jsonl'));
  assert.equal(await exchange(worker, challenge, new AbortController().signal), false);
});

test('M06-03 unknown, child, mismatched and oversized metadata fail closed', async t => {
  const { file, challenge, payload, home } = await fixture(t);
  for (const extra of [{ id: randomUUID() }, { source: 'unknown' }, { source: { subagent: {} } },
    { agent_id: 'child' }, { parent_thread_id: 'other' }, { cwd: home }, { padding: 'x'.repeat(131072) }]) {
    await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { ...payload, ...extra } }) + '\n');
    assert.equal(await exchange(worker, challenge, new AbortController().signal), false);
  }
});

test('M06-03 one-use pipe rejects replay, oversized frames, timeout, disconnect and abort', async t => {
  const { base, challenge } = await fixture(t);
  const fake = join(base, 'stub.cjs');
  const signal = new AbortController().signal;
  await writeFile(fake, 'process.stdin.resume();process.stdout.write(' + JSON.stringify(challenge.nonce) + ')');
  assert.equal(await exchange(fake, { ...challenge, nonce: randomUUID() }, signal), false);
  assert.equal(await exchange(fake, { ...challenge, file: 'x'.repeat(16384) }, signal), false);
  await writeFile(fake, 'process.stdin.resume();process.stdout.write("x".repeat(65536))');
  assert.equal(await exchange(fake, challenge, signal), false);
  await writeFile(fake, 'process.exit(1)');
  assert.equal(await exchange(fake, challenge, signal), false);
  await writeFile(fake, 'setInterval(() => {}, 1000)');
  assert.equal(await exchange(fake, challenge, signal, 40), false);
  const controller = new AbortController();
  const pending = exchange(fake, challenge, controller.signal);
  controller.abort();
  assert.equal(await pending, false);
});

/** @param {object} payload */
function header(payload) {
  return JSON.stringify({ type: 'session_meta', payload }) + '\n';
}

test('M08-01 discovery returns recent root headers only and pairing independently reopens the selection', async t => {
  const { file, root, home, payload } = await fixture(t);
  const signal = new AbortController().signal;
  const id = randomUUID();
  const other = join(home, 'sessions', '2025', '01', '01', 'rollout-2025-01-01T10-00-00-' + id + '.jsonl');
  const contents = header({ ...payload, session_id: payload.id, title: 'private' }) + 'not-json\n';
  await mkdir(dirname(other), { recursive: true });
  await writeFile(file, contents);
  await writeFile(other, header({ id, source: 'cli', cwd: root, private: 'secret' }));
  await utimes(file, 1000, 1000);
  const result = await discoverCodexSessions(worker, root, home, signal);
  assert.deepEqual(result, { candidates: [
    { file: other, modifiedMs: (await stat(other)).mtimeMs, source: 'cli' },
    { file, modifiedMs: (await stat(file)).mtimeMs, source: 'vscode' }
  ], incomplete: false });
  assert.equal(threadId(result.candidates[0].file), id);
  assert.equal(await readFile(file, 'utf8'), contents);
  await writeFile(other, header({ id, cwd: home, source: 'cli' }));
  assert.equal(await pairCodexFile(worker, root, home, result.candidates[0].file, signal), undefined);
});

test('M08-01 rejects ambiguous IDs across projects, non-root metadata and unsafe or misplaced files', async t => {
  const { file, root, home, payload, base } = await fixture(t);
  const signal = new AbortController().signal;
  const dir = dirname(file);
  const other = join(base, 'other', basename(root));
  await mkdir(other, { recursive: true });
  await writeFile(file, header(payload));
  await writeFile(file.replace('T00', 'T01'), header({ ...payload, cwd: other }));
  const duplicate = randomUUID();
  for (const hour of ['T02', 'T03', 'T04']) {
    await writeFile(file.replace('T00', hour).replace(payload.id, duplicate), header({ ...payload, id: duplicate }));
  }
  for (const extra of [{ cwd: other }, { cwd: root + ' ' }, { cwd: join(root, 'sub') }, { agentId: 'child' },
    { parent_thread_id: 'parent' }, { source: { subagent: {} } }, { source: 'unknown' },
    { session_id: randomUUID() }, { id: randomUUID() }, { padding: 'x'.repeat(131072) }]) {
    const id = randomUUID();
    await writeFile(file.replace(payload.id, id), header({ ...payload, id, ...extra }));
  }
  for (const prefix of ['invalid\n', '{}\n', '']) {
    const id = randomUUID();
    const line = header({ ...payload, id });
    await writeFile(file.replace(payload.id, id), prefix ? prefix + line : line.trimEnd());
  }
  const hard = randomUUID();
  const linked = file.replace(payload.id, hard);
  await writeFile(linked, header({ ...payload, id: hard }));
  await link(linked, join(base, 'alias'));
  const misplaced = randomUUID();
  const name = basename(file).replace(payload.id, misplaced).replace('12-20', '12-21');
  await writeFile(join(dir, name), header({ ...payload, id: misplaced }));
  await writeFile(join(other, name), header({ ...payload, id: misplaced }));
  await symlink(other, join(dir, '..', '21'), 'junction');
  assert.deepEqual(await discoverCodexSessions(worker, root, home, signal), { candidates: [], incomplete: false });
});

test('M08-01 distinguishes an empty search from an unavailable or redirected session directory', async t => {
  const { base, root, home } = await fixture(t);
  const signal = new AbortController().signal;
  assert.deepEqual(await discoverCodexSessions(worker, root, home, signal), { candidates: [], incomplete: false });
  const redirected = join(base, 'redirected');
  await mkdir(redirected);
  await symlink(join(home, 'sessions'), join(redirected, 'sessions'), 'junction');
  for (const [project, directory] of [[root, redirected], [base, home], [root, 'relative'], [root, join(base, 'absent')]]) {
    assert.equal(await discoverCodexSessions(worker, project, directory, signal), undefined);
  }
});

test('M08-01 visits the newest date directories first within a fixed budget', async t => {
  const { root, home, file, payload } = await fixture(t);
  const signal = new AbortController().signal;
  await writeFile(file, header(payload));
  await Promise.all(Array.from({ length: 126 }, (_, i) => mkdir(join(home, 'sessions', String(1900 + i)))));
  const old = join(home, 'sessions', '1900', '12', '20', basename(file).replace('2026', '1900'));
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, header(payload));
  assert.deepEqual(await discoverCodexSessions(worker, root, home, signal), {
    candidates: [{ file, modifiedMs: (await stat(file)).mtimeMs, source: 'vscode' }], incomplete: true
  });
});

test('M08-01 limits recent results and metadata reads independently', async t => {
  const { root, home, file, payload } = await fixture(t);
  const signal = new AbortController().signal;
  /** @param {string} cwd @param {number} count @param {number} start */
  async function add(cwd, count, start) {
    const files = [];
    for (let index = 0; index < count; index++) {
      const id = randomUUID();
      const path = file.replace(payload.id, id);
      await writeFile(path, header({ ...payload, id, cwd }));
      await utimes(path, start, start + index);
      files.push(path);
    }
    return files;
  }
  const files = await add(root, 21, 1000);
  const result = await discoverCodexSessions(worker, root, home, signal);
  assert.equal(result?.incomplete, true);
  assert.deepEqual(result.candidates.map(item => item.file), files.slice(1).reverse());
  await add(home, 256, 2000);
  assert.deepEqual(await discoverCodexSessions(worker, root, home, signal), { candidates: [], incomplete: true });
});

test('M08-01 discovery pipe rejects abort, replay, unsafe names, duplicate replies and oversized frames', async t => {
  const { base, file, root, home, challenge } = await fixture(t);
  const fake = join(base, 'stub.cjs');
  const signal = new AbortController().signal;
  await writeFile(fake, 'setInterval(() => {}, 1000)');
  const controller = new AbortController();
  const pending = discoverCodexSessions(fake, root, home, controller.signal);
  controller.abort();
  assert.equal(await pending, undefined);
  assert.equal(await discoverCodexSessions(fake, root, home, controller.signal), undefined);
  assert.equal(await discoverCodexSessions(fake, root, 'x'.repeat(16384), signal), undefined);
  const item = { name: basename(file), modifiedMs: 1, source: 'cli' };
  for (const reply of [{ nonce: challenge.nonce }, { candidates: [{ ...item, name: file }] },
    { candidates: [item, item] }, { candidates: [{ ...item, source: 'unknown' }] }, { candidates: [{ ...item, root }] },
    { candidates: [{ ...item, modifiedMs: null }] }, { padding: 'x'.repeat(4096) }]) {
    await writeFile(fake, 'let data = ""; process.stdin.on("data", chunk => data += chunk).on("end", () => ' +
      'process.stdout.write(JSON.stringify({nonce: JSON.parse(data).nonce, candidates: [], incomplete: false, ...' +
      JSON.stringify(reply) + '})))');
    assert.equal(await discoverCodexSessions(fake, root, home, signal), undefined);
  }
});
