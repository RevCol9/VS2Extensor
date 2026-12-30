import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { runMigrations } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';

// Exercise the terminal and channel together, without VS Code, a real installation or OS pipes.
const { outputFiles } = buildSync({
  stdin: { resolveDir: resolve('src/collaboration/host'),
    contents: "export * from './codex-terminal'; export { PullConnections } from './pull-connections';" },
  platform: 'node', bundle: true, write: false,
  external: ['vscode', '../adapters/codex-file', './decision-watch'], format: 'cjs'
});
const require = createRequire(import.meta.url);
const home = 'synthetic-home';
const binding = {
  id: 'bound', adapterId: 'codex', environmentId: 'local:win32', nativeSessionId: randomUUID(), nativeAgentId: null,
  installationId: createHash('sha256').update(JSON.stringify(['user', home])).digest('hex')
};

/** @param {import('node:test').TestContext} t */
function fixture(t, terminals = new EventEmitter()) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const onClose = t.mock.fn();
  const terminal = { name: 'Extensor · Codex', processId: Promise.resolve(42), show: t.mock.fn(), dispose: t.mock.fn() };
  let ticket = '';
  let launchOptions = '';
  const vscode = {
    env: {}, workspace: { isTrusted: true },
    extensions: { getExtension: () => ({ extensionPath: 'extension', extensionUri: { scheme: 'file' },
      packageJSON: { version: '26.1218.51550' } }) },
    window: {
      /** @type {(title: string, options: {modal: boolean, detail: string}, ...actions: string[]) => string | undefined} */
      showWarningMessage: () => '打开 Codex 终端',
      createTerminal(/** @type {{env: {EXTENSOR_TICKET: string}}} */ options) {
        ticket = options.env.EXTENSOR_TICKET;
        launchOptions = JSON.stringify(options);
        return terminal;
      },
      onDidCloseTerminal(/** @type {(terminal: object) => void} */ listener) {
        terminals.on('close', listener);
        return { dispose: () => terminals.off('close', listener) };
      }
    }
  };
  const server = Object.assign(new EventEmitter(), {
    listening: false,
    listen(/** @type {string} */ _pipe, /** @type {() => void} */ ready) { this.listening = true; ready(); },
    close() { this.listening = false; }
  });
  /** @type {string[]} */
  const writes = [];
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false, writableLength: 0,
    destroy() { this.destroyed = true; socket.emit('close'); },
    write(/** @type {string} */ frame, /** @type {() => void} */ done) {
      writes.push(frame);
      if (done) socket.once('flush', done);
    }
  });
  /** @typedef {Parameters<typeof import('../src/collaboration/host/decision-watch').observeDecisions>[0]} Observation */
  const observer = {
    available: true,
    requests: /** @type {Observation[]} */ ([]),
    async observeDecisions(/** @type {Observation} */ request) {
      observer.requests.push(request);
      if (observer.available) return () => {};
    }
  };
  const module = { exports: /** @type {typeof import('../src/collaboration/host/codex-terminal') &
    typeof import('../src/collaboration/host/pull-connections')} */ ({}) };
  runInNewContext(outputFiles[0].text, {
    module, Buffer, AbortController, performance, setTimeout, clearTimeout,
    process: { platform: 'win32', arch: 'x64', env: { CODEX_HOME: home }, execPath: 'node' },
    require: (/** @type {string} */ key) => key === 'vscode' ? vscode
      : key === './decision-watch' ? observer
      : key === '../adapters/codex-file' ? { currentUser: () => 'user', canonical: String }
      : key === 'node:fs/promises' ? { realpath: String }
      : key === 'node:net' ? { createServer: () => server } : require(key)
  });
  /** @type {import('../src/collaboration/storage/store-pull').PullCommand[]} */
  const commands = [];
  /** @type {Parameters<typeof import('../src/collaboration/adapters/context-mcp').openPullChannel>[0]['connection'] & {
   *   query(operation: 'getPullOwners', payload: {bindingIds: string[]}): Promise<ReturnType<CollaborationStore['getPullOwners']>>
   * }} */
  const connection = {
    isActive: () => true,
    async query() {
      return { ok: true, stateRevision: 1, replayed: false, data: [{ id: binding.id, owner: '' }] };
    },
    async mutate(_operation, input) {
      commands.push(input);
      const data = input.action === 'claim' ? { planId: 'plan' }
        : input.action === 'send' ? { planId: 'plan', text: 'shared', seqs: [1] } : true;
      return { ok: true, stateRevision: 1, replayed: false, data };
    }
  };
  const active = /** @type {import('../src/collaboration/host/handlers').ActiveProjectBinding} */ ({
    rootFsPath: 'project', connection
  });
  const receive = (/** @type {object} */ frame) => socket.emit('data', Buffer.from(JSON.stringify(frame) + '\n'));
  return {
    terminal, terminals, server, socket, abort, commands, writes, onClose, connection, vscode, api: module.exports,
    active, observer,
    get launchOptions() { return launchOptions; },
    /** @param {string} owner */
    open(owner, current = async () => true, source = binding) {
      return module.exports.startCodexTerminal('relay', active, source, abort.signal, current, onClose, owner);
    },
    async handshake() {
      await tick();
      assert.equal(terminal.show.mock.callCount(), 1);
      assert.ok(server.listening && ticket);
      server.emit('connection', socket);
      receive({ ticket, pid: 42, owner: 'forged' });
    },
    pull() {
      receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
      receive({ jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'get_context', _meta: { threadId: binding.nativeSessionId } } });
    }
  };
}

test('R05 #13 Codex checks the exact binding after confirmation and before creating the terminal', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const project = 'a'.repeat(64);
  assert.ok(runMigrations(db, project).ok);
  const store = new CollaborationStore(db, project, ':memory:');
  const sessionId = 's';
  const created = store.createSession({ requestId: 'create', id: sessionId, name: 'A', agent: 'Codex', role: 'dev' });
  assert.ok(created.ok);
  let revision = created.stateRevision;
  const { id, ...source } = binding;
  for (const change of ['revoke', 'replace', 're-pair', 'abort']) {
    const h = fixture(t);
    const bound = store.bindSession({ requestId: 'bind-' + change, sessionId, source, expectedStateRevision: revision });
    assert.ok(bound.ok);
    const initial = store.getBinding(sessionId);
    assert.ok(initial.ok && initial.data);
    const bindingId = initial.data.id;
    revision = bound.stateRevision;
    /** @type {string[]} */
    const order = [];
    h.vscode.window.showWarningMessage = () => {
      order.push('confirm');
      const input = { requestId: change, sessionId, expectedStateRevision: revision };
      const result = change === 'revoke' ? store.revokeBinding({ ...input, bindingId })
        : change === 'abort' ? bound : store.bindSession({ ...input, source: {
          ...source, nativeSessionId: change === 'replace' ? randomUUID() : source.nativeSessionId
        } });
      assert.ok(result.ok);
      revision = result.stateRevision;
      return '打开 Codex 终端';
    };
    h.connection.query = async (operation, { bindingIds }) => {
      order.push(operation, ...bindingIds);
      if (change === 'abort') h.abort.abort();
      return store.getPullOwners(bindingIds);
    };
    assert.equal(await h.open('new', async () => true, { ...binding, id: bindingId }), false);
    assert.deepEqual(order, ['confirm', 'getPullOwners', bindingId]);
    assert.equal(h.launchOptions, '');
    assert.equal(h.server.listening, false);
    assert.deepEqual(h.commands, []);
  }
});

test('native Codex dialogs disclose costs and model access in English and honour cancellation', async t => {
  const h = fixture(t);
  Object.assign(h.vscode.workspace, { getConfiguration: () => ({ get: () => 'en' }) });
  const prompts = /** @type {{title:string, action:string, detail:string}[]} */ ([]);
  h.vscode.window.showWarningMessage = (title, { detail, modal }, action) => {
    assert.equal(modal, true);
    prompts.push({ title, detail, action });
    return 'Cancel';
  };
  const target = { root: '项目', thread: binding.nativeSessionId, signal: h.abort.signal,
    current: async () => true, started: () => assert.fail() };
  assert.equal(await h.api.compactCodex(binding, target), false);
  assert.equal(await h.open('owner'), false);
  assert.deepEqual(prompts.map(p => p.action), ['Compact in Codex', 'Open Codex terminal']);
  assert.match(prompts[0].title, /compact/i);
  assert.match(prompts[0].detail, /项目/);
  assert.match(prompts[0].detail, /charges/);
  assert.match(prompts[1].title, /approved updates/);
  assert.match(prompts[1].detail, /get_context.*model/);
  assert.ok(prompts.every(prompt => prompt.detail.includes(binding.nativeSessionId)));
  assert.equal(h.launchOptions, '');
  assert.deepEqual(h.commands, []);
});

/** @param {import('node:test').TestContext} t */
function proposalLaunch(t) {
  const h = fixture(t);
  const statuses = t.mock.fn();
  const pulls = new h.api.PullConnections(statuses);
  t.after(() => pulls.clear('reset'));
  const scope = { membershipId: 'member-A', expectedStateRevision: 1,
    sessionName: 'Algorithm', groupName: 'Vision', topics: ['model', 'api'] };
  const start = (current = async () => true) => pulls.open('A', h.active, binding,
    (...args) => h.api.startCodexTerminal('relay', ...args), current, scope);
  return { h, scope, statuses, pulls, start };
}

test('M12 native Codex consent separates proposal submission from watching completed turns', async t => {
  for (const auto of [false, true, 'local']) {
    const { h, scope, pulls, statuses, start } = proposalLaunch(t);
    const language = auto ? 'zh-CN' : 'en';
    Object.assign(h.vscode.workspace, { getConfiguration: () => ({ get: () => language }) });
    const warnings = /** @type {string[]} */ ([]);
    let detail = '';
    let modal = false;
    let choices = /** @type {string[]} */ ([]);
    h.vscode.window.showWarningMessage = (title, options, ...actions) => {
      if (!options) { warnings.push(title); return; }
      modal = options.modal;
      detail = options.detail;
      choices = actions;
      return choices[auto === 'local' ? 0 : auto ? 2 : 1];
    };
    const opening = start();
    await h.handshake();
    assert.equal(await opening, 'connected');
    assert.equal(modal, true);
    assert.deepEqual(choices, auto ? ['仅本地识别', '仅允许提案', '提案并自动识别']
      : ['Local detection only', 'Proposals only', 'Proposals and auto-detection']);
    for (const label of ['project', binding.nativeSessionId, scope.groupName, scope.sessionName, 'model, api', '15']) {
      assert.ok(detail.includes(label), label);
    }
    assert.match(detail, auto ? /新增部分.*回合完成.*隐藏侧栏.*停止拉取/ : /new entries.*sidebar hidden.*completed turns.*Stop pull/);
    assert.match(detail, auto ? /不会自动发布/ : /Nothing is published/);
    assert.equal(h.commands.length, 1);
    const command = h.commands[0];
    assert.ok(command.action === 'connect' && !command.adapterId && command.proposalGrant);
    const grant = command.proposalGrant;
    assert.equal(grant.autoDetect, auto || undefined);
    assert.equal(grant.membershipId, scope.membershipId);
    assert.equal(grant.expectedStateRevision, scope.expectedStateRevision);
    const remaining = grant.expiresAtMs - Date.now();
    assert.ok(remaining > 0 && remaining <= 15 * 60_000);
    assert.doesNotMatch(h.launchOptions, /member-A|Algorithm|Vision|autoDetect|expiresAtMs/);
    assert.equal(statuses.mock.calls[0].arguments[3].autoDetect, grant.autoDetect);
    assert.equal(h.observer.requests.length, auto ? 1 : 0);
    if (auto) {
      const [request] = h.observer.requests;
      assert.ok(await request.connected);
      assert.equal(request.home, home);
      assert.equal(request.threadId, binding.nativeSessionId);
      assert.equal(request.owner, command.owner);
      assert.equal(request.expiresAtMs, grant.expiresAtMs);
      request.onInvalid();
      assert.equal(request.signal.aborted, true);
      assert.match(warnings[0], /已停止自动识别/);
      assert.equal(statuses.mock.calls.at(-1)?.arguments[1], 'interrupted');
    } else {
      pulls.stop('A');
      assert.deepEqual(warnings, []);
    }
    assert.ok(!pulls.connected('A'));
    assert.deepEqual(h.commands.map(command => command.action), ['connect', 'disconnect']);
  }
});

test('expiring proposal consent clears the sidebar grant and leaves the pull connected', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { h, statuses, pulls, start } = proposalLaunch(t);
  h.vscode.window.showWarningMessage = (_title, _options, _local, _only, auto) => auto;
  const opening = start();
  await h.handshake();
  assert.equal(await opening, 'connected');
  assert.equal(statuses.mock.calls.at(-1)?.arguments[3]?.autoDetect, true);
  t.mock.timers.tick(15 * 60_000);
  assert.equal(statuses.mock.calls.at(-1)?.arguments[3], undefined);
  assert.ok(pulls.connected('A'));
  assert.deepEqual(h.commands.map(command => command.action), ['connect']);
});

test('M12 cancellation, stale scope, lost trust or an invalid Codex log cannot fall back to a terminal', async t => {
  for (const reason of ['cancel', 'changed project', 'untrusted', 'old revision', 'missing log', 'stopped']) {
    const { h, pulls, scope, start } = proposalLaunch(t);
    if (reason === 'old revision') scope.expectedStateRevision++;
    if (reason === 'missing log') h.observer.available = false;
    const messages = /** @type {string[]} */ ([]);
    h.vscode.window.showWarningMessage = (title, options, local) => {
      if (!options) { messages.push(title); return; }
      if (reason === 'cancel') return;
      if (reason === 'untrusted') h.vscode.workspace.isTrusted = false;
      if (reason === 'stopped') pulls.stop('A');
      return local;
    };
    assert.equal(await start(async () => reason !== 'changed project'), reason === 'stopped' ? 'cancelled' : 'unavailable', reason);
    assert.equal(h.observer.requests.length, reason === 'missing log' ? 1 : 0, reason);
    assert.equal(messages.length, reason === 'missing log' ? 1 : 0, reason);
    assert.equal(h.launchOptions, '', reason);
    assert.ok(!pulls.connected('A') && !h.server.listening, reason);
    assert.deepEqual(h.commands, [], reason);
  }
});

test('M08-05 unsupported version, wrong home and cancelled native modal never launch a CLI', async t => {
  const { api, vscode, abort } = fixture(t);
  let dialogs = 0;
  vscode.window.showWarningMessage = () => { dialogs++; return 'Cancel'; };
  const target = { root: 'project', thread: binding.nativeSessionId, signal: abort.signal,
    current: async () => true, started: () => assert.fail() };
  assert.ok(api.compactAvailable());
  assert.equal(await api.compactCodex({ ...binding, installationId: 'other' }, target), undefined);
  assert.equal(await api.compactCodex(binding, { ...target, thread: 'other' }), undefined);
  assert.equal(await api.compactCodex(binding, target), false);
  const installed = vscode.extensions.getExtension();
  installed.packageJSON.version = 'next';
  vscode.extensions.getExtension = () => installed;
  assert.ok(!api.compactAvailable());
  assert.equal(await api.compactCodex(binding, target), undefined);
  assert.equal(dialogs, 1);
});

test('M08-02 only the exact terminal closes its owner, including a late close after replacement', async t => {
  const old = fixture(t);
  const next = fixture(t, old.terminals);
  for (const [h, owner] of /** @type {const} */ ([[old, 'first'], [next, 'second']])) {
    const ready = h.open(owner);
    await h.handshake();
    assert.equal(await ready, true);
    assert.deepEqual(h.commands.map(c => c.owner), [owner]);
    assert.ok(!h.launchOptions.includes(owner));
  }
  old.terminals.emit('close', { ...old.terminal });
  assert.equal(old.terminals.listenerCount('close'), 2);
  old.terminals.emit('close', old.terminal);
  old.abort.abort();
  old.terminals.emit('close', old.terminal);
  assert.equal(old.onClose.mock.callCount(), 1);
  assert.equal(old.terminals.listenerCount('close'), 1);
  assert.deepEqual(old.commands.map(c => [c.action, c.owner]), [['connect', 'first'], ['disconnect', 'first']]);
  assert.ok(old.socket.destroyed && !next.socket.destroyed);
  assert.equal(next.onClose.mock.callCount(), 0);
  next.abort.abort();
  assert.equal(next.terminals.listenerCount('close'), 0);
  assert.equal(next.terminal.dispose.mock.callCount(), 0);
  assert.equal(next.onClose.mock.callCount(), 1);
});

test('M08-02 closing during PID lookup releases the pipe and ignores a late rejection', { timeout: 3000 }, async t => {
  const h = fixture(t);
  h.terminal.processId = once(h.terminals, 'pid').then(() => 42);
  const ready = h.open('pending');
  await h.handshake();
  h.terminals.emit('close', h.terminal);
  assert.equal(await ready, false);
  h.terminals.emit('error', Error('terminal exited'));
  await tick();
  assert.ok(!h.server.listening && h.socket.destroyed);
  assert.equal(h.terminals.listenerCount('close'), 0);
  assert.equal(h.onClose.mock.callCount(), 1);
  assert.deepEqual(h.commands, []);
});

test('M08-02 PID failure before a peer connects releases the listener and terminal subscription', async t => {
  const h = fixture(t);
  h.terminal.processId = once(h.terminals, 'pid').then(() => 42);
  const ready = h.open('pending');
  await tick();
  assert.ok(h.server.listening);
  h.terminals.emit('error', Error('no process'));
  assert.equal(await ready, false);
  assert.ok(!h.server.listening);
  assert.equal(h.terminals.listenerCount('close'), 0);
  assert.equal(h.onClose.mock.callCount(), 1);
});

test('M08-02 a late connect result cannot revive a closed terminal', { timeout: 3000 }, async t => {
  const h = fixture(t);
  const mutate = h.connection.mutate;
  h.connection.mutate = async (...args) => {
    const result = await mutate(...args);
    if (args[1].action === 'connect') await once(h.socket, 'resume');
    return result;
  };
  const ready = h.open('pending');
  await h.handshake();
  await tick();
  h.terminals.emit('close', h.terminal);
  assert.equal(await ready, false);
  h.socket.emit('resume');
  await tick();
  assert.deepEqual(h.commands.map(c => c.action), ['connect', 'disconnect']);
  assert.deepEqual(h.writes, []);
  assert.equal(h.onClose.mock.callCount(), 1);
});

test('M08-02 interrupted deliveries settle once before disconnect and ignore late completions', async t => {
  for (const writing of [false, true]) {
    const h = fixture(t);
    const ready = h.open('host', async () => {
      if (!writing && h.commands.at(-1)?.action === 'send') await once(h.socket, 'resume');
      return true;
    });
    await h.handshake();
    assert.equal(await ready, true);
    h.pull();
    await tick();
    h.terminals.emit('close', h.terminal);
    h.socket.emit('resume');
    h.socket.emit('flush');
    await tick();
    assert.equal(h.writes.join('').includes('shared'), writing);
    assert.deepEqual(h.commands.map(c => c.action === 'settle' ? c.outcome : c.action),
      ['connect', 'claim', 'send', writing ? 'unknown' : 'failed', 'disconnect']);
    assert.ok(h.commands.every(c => c.owner === 'host'));
    assert.equal(h.onClose.mock.callCount(), 1);
  }
});
