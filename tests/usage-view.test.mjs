import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { summarizeDashboard } from '../src/summary';
import { USAGE_CLIENT_SCRIPT } from '../src/webview/usage-script.mjs';

const { outputFiles } = buildSync({
  entryPoints: ['src/extension.ts'], bundle: true, platform: 'node',
  external: ['vscode'], format: 'cjs', write: false, logLevel: 'silent'
});

/**
 * @param {import('node:test').TestContext} t
 * @param {{describeContextSync(): object, handleRawMessage(message: any): Promise<object>}} [collaboration]
 * @param {Record<string, unknown>} [settings]
 */
function host(t, collaboration, settings = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 29, 12).getTime() });
  const disposable = { dispose() {} };
  /** @type {Record<string, Function>} */
  const callbacks = {};
  /** @param {string} name */
  const listen = name => (/** @type {Function} */ fn) => {
    callbacks[name] = fn;
    return disposable;
  };
  const watchers = new Set();
  const status = { text: '', tooltip: '', visible: false, show() { this.visible = true; },
    hide() { this.visible = false; }, dispose() { this.visible = false; } };
  const vscode = {
    StatusBarAlignment: {}, RelativePattern: class {},
    Uri: { file: String, joinPath: () => ({ fsPath: 'unused' }) },
    window: {
      onDidChangeWindowState: listen('focus'),
      createStatusBarItem: () => status,
      registerWebviewViewProvider: (/** @type {string} */ id, /** @type {any} */ p) => {
        callbacks.resolve = p.resolveWebviewView.bind(p);
        p.scanWorker.scan = scan;
        if (collaboration && p.collab) Object.assign(p.collab, collaboration);
        return disposable;
      }
    },
    commands: {
      registerCommand: (/** @type {string} */ id, /** @type {Function} */ fn) => listen(id)(fn),
      executeCommand: () => callbacks.visible()
    },
    workspace: {
      onDidChangeConfiguration: listen('config'), onDidChangeWorkspaceFolders: listen('folders'),
      getConfiguration: (/** @type {string} */ section, /** @type {unknown} */ resource) => {
        assert.equal(section, 'extensor');
        assert.equal(resource, null);
        return { get: (/** @type {string} */ key, /** @type {unknown} */ fallback) =>
          settings[key] ?? (key === 'usageScope' ? 'all' : fallback) };
      },
      createFileSystemWatcher: () => {
        const watcher = { dispose() { watchers.delete(watcher); },
          onDidChange: listen('change'), onDidCreate() {}, onDidDelete() {} };
        watchers.add(watcher);
        return watcher;
      }
    }
  };
  /** @type {string[]} */
  const scans = [];
  /** @type {string[]} */
  const snapshots = [];
  /** @type {any[]} */
  const messages = [];
  /** @param {{scope: string, force: boolean}} options */
  function scan({ scope, force }) {
    scans.push(scope + (force ? '!' : ''));
    return new Promise(resolve => {
      callbacks.finish = (/** @type {unknown} */ value) => resolve(value ?? { ok: true, scope, providers: [],
        data: { generatedAt: Date.now(), totalRequests: scope === 'all' ? 500 : 1, totalTokens: 10 } });
    });
  }
  const require = createRequire(import.meta.url);
  const module = { exports: /** @type {any} */ ({}) };
  runInNewContext(outputFiles[0].text, {
    module, process, console, Buffer, Date, setInterval, clearInterval, setTimeout, clearTimeout,
    require: (/** @type {string} */ id) => id === 'vscode' ? vscode : require(id)
  });
  let scope = '';
  module.exports.activate({ subscriptions: [], extensionUri: {}, workspaceState: {
    get: () => scope,
    update: async (/** @type {string} */ key, /** @type {string} */ value) => { scope = value; }
  } });
  let documentAtScriptEnable = '';
  const view = {
    visible: true, onDidChangeVisibility: listen('visible'), onDidDispose: listen('dispose'),
    webview: {
      html: '',
      /** @param {{ enableScripts?: boolean }} value */
      set options(value) {
        if (value.enableScripts) documentAtScriptEnable = this.html;
      },
      onDidReceiveMessage: listen('message'),
      postMessage(/** @type {{type:string,scope:string}} */ message) {
        messages.push(message);
        if (message.type === 'snapshot') snapshots.push(message.scope);
        callbacks.receive?.({ data: message });
      }
    }
  };
  callbacks.resolve(view);
  if (!collaboration) callbacks.message({ type: 'ready' });
  function configure(/** @type {string} */ name, /** @type {unknown} */ value) {
    settings[name] = value;
    callbacks.config({ affectsConfiguration: (/** @type {string} */ key) => key === 'extensor' || key === 'extensor.' + name });
  }
  return { callbacks, view, status, scans, snapshots, messages, watchers, configure, documentAtScriptEnable };
}

test('the sidebar has a restrictive CSP before VS Code enables scripts', t => {
  const { documentAtScriptEnable, view } = host(t);
  assert.match(documentAtScriptEnable, /http-equiv="Content-Security-Policy" content="default-src 'none'/);
  assert.doesNotMatch(documentAtScriptEnable, /<script\b/);
  const nonce = view.webview.html.match(/<script nonce="([^"]+)"/)?.[1];
  assert.ok(nonce && view.webview.html.includes("script-src 'nonce-" + nonce + "'"));
});

for (const usageEnabled of [false, true]) {
  for (const collaborationEnabled of [false, true]) {
    test('v0.6 only enabled modules start or refresh, usage=' + usageEnabled + ', collaboration=' + collaborationEnabled, async t => {
      const { callbacks, status, scans, messages, watchers } = host(t, undefined, { usageEnabled, collaborationEnabled });
      assert.equal(status.visible, usageEnabled);
      assert.equal(watchers.size > 0, usageEnabled);
      assert.equal(messages.some(m => m.type === 'collab.init'), collaborationEnabled);
      if (usageEnabled) { callbacks.finish(); await setImmediate(); }
      void callbacks['extensor.refresh']();
      assert.equal(messages.some(m => m.type === 'collab.refresh'), collaborationEnabled);
      if (!usageEnabled) {
        callbacks.message({ type: 'setScope', scope: 'current' });
        callbacks.message({ type: 'refresh' });
        callbacks.folders();
        t.mock.timers.tick(310_000);
      }
      assert.deepEqual(scans, usageEnabled ? ['all', 'all!'] : []);
      if (!collaborationEnabled) {
        callbacks.message({ protocol: 1, type: 'collab.snapshot', viewId: 'closed', requestId: 'late', payload: {} });
        await setImmediate();
        assert.ok(!messages.some(m => m.type.startsWith('collab.')));
      }
    });
  }
}

test('v0.6 disabling usage retires queued work and leaves the collaboration view intact', async t => {
  const { callbacks, configure, view, status, scans, snapshots, watchers, messages } = host(t);
  const page = view.webview.html;
  const count = watchers.size;
  callbacks.message({ type: 'refresh' });
  configure('usageEnabled', false);
  assert.equal(watchers.size, 0);
  assert.equal(status.visible, false);
  assert.equal(view.webview.html, page);
  assert.ok(messages.some(m => m.type === 'usageEnabled' && !m.enabled));
  callbacks.finish();
  await setImmediate();
  t.mock.timers.tick(310_000);
  assert.deepEqual(scans, ['all']);
  assert.deepEqual(snapshots, []);
  configure('usageEnabled', true);
  assert.ok(messages.some(m => m.type === 'usageEnabled' && m.enabled));
  assert.equal(watchers.size, count);
  assert.equal(status.visible, true);
  assert.deepEqual(scans, ['all', 'all']);
  assert.equal(messages.filter(m => m.type === 'collab.init').length, 1);
  view.visible = false;
  callbacks.visible();
  assert.equal(watchers.size, count);
  callbacks.dispose();
  assert.equal(watchers.size, 0);
});

test('v0.6 disabling all sources stops scans and enabling only Codex installs one watcher', t => {
  const { configure, scans, watchers } = host(t, undefined,
    { includeAntigravity: false, includeCli: false, includeClaude: false, includeCodex: false });
  assert.deepEqual(scans, []);
  assert.equal(watchers.size, 0);
  configure('includeCodex', true);
  assert.deepEqual(scans, ['all']);
  assert.equal(watchers.size, 1);
});

for (const running of [false, true]) {
  test('v0.6 a ' + (running ? 'running' : 'queued') + ' manual scan survives a sidebar reload', async t => {
    const { configure, callbacks, scans, snapshots } = host(t);
    if (running) { callbacks.finish(); await setImmediate(); }
    callbacks.message({ type: 'refresh' });
    if (running) configure('collaborationEnabled', false);
    else configure('language', 'en');
    callbacks.finish();
    await setImmediate();
    assert.deepEqual(scans, running ? ['all', 'all!'] : ['all']);
    callbacks.message({ type: 'ready' });
    assert.equal(scans.at(-1), 'all!');
    callbacks.finish();
    await setImmediate();
    // Reloaded views can show the previous result before the manual refresh completes.
    assert.deepEqual(snapshots, running ? ['all', 'all', 'all'] : ['all']);
    t.mock.timers.tick(300_000);
    assert.equal(scans.at(-1), 'all');
  });
}

test('v0.6 disabling and immediately enabling usage drops queued manual scans', async t => {
  const { callbacks, configure, scans } = host(t);
  callbacks.message({ type: 'refresh' });
  configure('usageEnabled', false);
  configure('usageEnabled', true);
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(scans, ['all', 'all']);
});

test('v0.6 a disabled source directory change preserves the active scan and watchers', async t => {
  const { callbacks, configure, watchers, scans, snapshots } = host(t, undefined, { includeClaude: false });
  const active = [...watchers];
  configure('claudeDataDir', 'unused');
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(scans, ['all']);
  assert.deepEqual(snapshots, ['all']);
  assert.deepEqual([...watchers], active);
});

// Run the complete sidebar script against the registered provider, including both message directions.
function sidebar() {
  const nodes = new Map();
  class Node {
    id = '';
    tagName = '';
    textContent = '';
    value = '';
    disabled = false;
    style = {};
    classList = { add() {}, remove() {} };
    listeners = new Map();
    /** @type {Node[]} */
    childNodes = [];
    get firstChild() { return this.childNodes[0]; }
    /** @returns {string} */
    get text() { return [this.textContent, ...this.childNodes.map(child => child.text)].join(' '); }
    /** @returns {string[]} */
    get tags() { return [this.tagName, ...this.childNodes.flatMap(child => child.tags)]; }
    setAttribute() {}
    focus() {}
    /** @param {Node[]} children */
    append(...children) {
      this.childNodes.push(...children);
      for (const child of children) if (child.id) nodes.set(child.id, child);
    }
    /** @param {Node[]} children */
    replaceChildren(...children) { this.childNodes.length = 0; this.append(...children); }
    /** @param {string} event @param {Function} handler */
    addEventListener(event, handler) { this.listeners.set(event, handler); }
    click() {
      assert.equal(this.disabled, false);
      this.listeners.get('click')();
    }
  }
  /** @param {string} id @returns {Node} */
  function getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, new Node());
    return nodes.get(id);
  }
  return {
    getElementById, createElement: () => new Node(),
    createElementNS: (/** @type {string} */ _ns, /** @type {string} */ tagName) => Object.assign(new Node(), { tagName }),
    querySelector: () => null, querySelectorAll: () => []
  };
}

/** @param {string} html @param {Record<string, Function>} callbacks */
function connectSidebar(html, callbacks) {
  const document = sidebar();
  const script = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  runInNewContext(script, {
    document, crypto, setTimeout, clearTimeout,
    window: { addEventListener(/** @type {string} */ type, /** @type {Function} */ fn) {
      if (type === 'message') callbacks.receive = fn;
    } },
    acquireVsCodeApi: () => ({ postMessage: callbacks.message, getState() {}, setState() {} })
  });
  return document.getElementById;
}

test('M10-03 cache card shows unknown without inputs and excludes those days from averages', t => {
  const { callbacks, view } = host(t);
  const get = connectSidebar(view.webview.html, callbacks);
  const now = new Date(2026, 11, 12, 12).getTime();
  const day = 24 * 60 * 60 * 1000;
  const output = { id: 'output', timestampMs: now - day, outputTokens: 10 };
  const miss = { id: 'miss', timestampMs: now, inputTokens: 100 };
  const hit = { id: 'hit', timestampMs: now - 2 * day, inputTokens: 100, cacheReadTokens: 300, outputTokens: 50 };
  /** @param {(typeof output | typeof miss | typeof hit)[]} requests */
  function render(requests) {
    const data = summarizeDashboard({ requests }, { now });
    callbacks.receive({ data: { type: 'snapshot', ok: true, scope: 'all', providers: [], data } });
    const card = get('content').firstChild.childNodes.find(node => node.text.includes('缓存复用'));
    assert.ok(card);
    return { text: card.text.replace(/\s+/g, ' '), tags: card.tags };
  }
  for (const requests of [[], [output]]) {
    const empty = render(requests);
    assert.match(empty.text, /缓存复用 未知 .*均值 未知 峰值 未知/);
    assert.ok(!empty.tags.includes('svg'));
  }
  assert.match(render([miss]).text, /缓存复用 0\.0% .*均值 0\.0% 峰值 0\.0%/);
  assert.match(render([hit]).text, /缓存复用 75\.0%/);
  assert.match(get('content').text, /Token 总量\s+450/);
  const mixed = render([hit, output, miss]);
  assert.match(mixed.text, /缓存复用 60\.0% .*均值 37\.5% 峰值 75\.0%/);
  assert.equal(mixed.tags.filter(tag => tag === 'circle').length, 2);
  assert.ok(!mixed.tags.includes('path'));
});

for (const entry of ['extensor.refresh', 'webview']) {
  test('R03 ' + entry + ' refreshes receipts during an automatic scan and preserves unsaved input', async t => {
    const context = { status: 'ready', selectedRootId: 'root', roots: [] };
    const group = { id: 'group', name: 'Synthetic' };
    let received = 0;
    let requests = 0;
    const { callbacks, view, scans, messages } = host(t, {
      describeContextSync: () => context,
      async handleRawMessage({ type, protocol, requestId, viewId }) {
        assert.equal(type, 'collab.snapshot');
        return { type: 'collab.response', protocol, requestId, viewId, ok: true, stateRevision: ++requests,
          data: { context, groups: [group], independentSessions: [], activeGroup: {
            group, members: [], recentRevisions: [], memberCount: 0, activeRevisionCount: 1,
            counts: { total: 1, received, approval: 1 - received, ready: 0, paused: 0 }
          } } };
      }
    });
    const get = connectSidebar(view.webview.html, callbacks);
    await setImmediate();
    assert.match(get('collab-stats-slot').text, /0 \/ 1 已确认接收/);
    assert.match(get('collab-main').text, /1 项待确认/);
    const run = () => entry === 'webview' ? get('refresh').click() : callbacks[entry]();
    received = 1;
    run();
    await setImmediate();
    assert.equal(requests, 2);
    assert.match(get('collab-stats-slot').text, /1 \/ 1 已确认接收/);
    assert.match(get('collab-main').text, /当前无待收项/);
    assert.deepEqual(scans, ['all']);
    const failure = { ok: false, code: 'WORKER_TIMEOUT', message: 'timeout' };
    callbacks.finish(failure);
    await setImmediate();
    assert.deepEqual(scans, ['all', 'all!']);
    assert.equal(get('refresh').disabled, true);
    callbacks.finish(failure);
    await setImmediate();
    get('btn-new-group-top').click();
    const input = () => get('collab-main').childNodes[1].firstChild.firstChild.childNodes[1];
    const draft = input();
    draft.value = '未保存的组名';
    draft.listeners.get('input')();
    received = 0;
    run();
    await setImmediate();
    assert.equal(requests, 3);
    assert.match(get('collab-stats-slot').text, /0 \/ 1 已确认接收/);
    assert.equal(input(), draft);
    assert.equal(draft.value, '未保存的组名');
    assert.deepEqual(scans, ['all', 'all!', 'all!']);
    callbacks.receive({ data: { protocol: 1, type: 'collab.refresh', viewId: 'stale' } });
    view.visible = false;
    callbacks.visible();
    void callbacks['extensor.refresh']();
    assert.equal(messages.filter(m => m.type === 'collab.refresh').length, 2);
    assert.equal(requests, 3);
  });
}

test('S02 the status bar and sidebar share stale totals, but never carry them across a scope switch', async t => {
  const { callbacks, status, messages } = host(t);
  const generatedAt = Date.now();
  callbacks.finish({
    ok: true, scope: 'all', durationMs: 3, providers: [
      { providerId: 'codex', label: 'Codex', status: 'warning', stale: true, lastSuccessAtMs: generatedAt - 1000 },
      { providerId: 'claude-code', label: 'Claude Code', status: 'ok', lastSuccessAtMs: generatedAt }
    ],
    data: { generatedAt, totalRequests: 2, totalTokens: 50 }
  });
  await setImmediate();
  assert.match(status.text, /2 req \/ 50 tok/);
  assert.match(status.tooltip, /Codex.*已过期.*上次成功/);
  assert.equal(messages.at(-1).data.totalTokens, 50);
  const failure = { ok: false, code: 'WORKER_TIMEOUT', message: 'timeout', durationMs: 10 };
  callbacks.message({ type: 'refresh' });
  callbacks.finish(failure);
  await setImmediate();
  assert.equal(messages.at(-1).refreshFailure, 'timeout');
  assert.ok(messages.at(-1).providers.every(/** @param {any} p */ p => p.stale));
  assert.match(status.text, /2 req \/ 50 tok/);
  callbacks.message({ type: 'setScope', scope: 'current' });
  assert.ok(messages.some(message => message.type === 'usageReset'));
  assert.doesNotMatch(status.text, /50 tok/);
  callbacks.finish(failure);
  await setImmediate();
  assert.equal(messages.at(-1).ok, false);
  assert.equal(messages.at(-1).data, undefined);
  assert.match(status.text, /no data/);
});

test('R08 a partial file cache after restart stays marked stale without inventing a success time', async t => {
  const { callbacks, status, messages } = host(t);
  const provider = { providerId: 'codex', label: 'Codex', status: 'warning', stale: true };
  callbacks.finish({ ok: true, scope: 'all', providers: [provider],
    data: { generatedAt: Date.now(), totalRequests: 1, totalTokens: 5 } });
  await setImmediate();
  const staleLabel = runInNewContext(USAGE_CLIENT_SCRIPT + '\nstaleSourceLabel');
  assert.equal(staleLabel(provider), '上次完整读取时间未知');
  assert.match(status.tooltip, /Codex.*已过期.*时间未知/);
  callbacks.message({ type: 'refresh' });
  callbacks.finish({ ok: false, code: 'WORKER_TIMEOUT', message: 'timeout' });
  await setImmediate();
  assert.ok(messages.at(-1).providers[0].stale);
  assert.match(status.tooltip, /已过期.*时间未知/);
});

test('R1 coalesces reveal, file bursts and forced refresh while discarding old scopes', async t => {
  const { callbacks, view, scans, snapshots, status } = host(t);
  await callbacks['extensor.openDashboard']();
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(scans, ['all']);
  t.mock.timers.tick(2_000);
  for (let i = 0; i < 100; i++) {
    callbacks.change();
    t.mock.timers.tick(2);
  }
  assert.equal(scans.length, 1);
  t.mock.timers.tick(300);
  assert.equal(scans.length, 2);
  callbacks.message({ type: 'setScope', scope: 'current' });
  callbacks.message({ type: 'refresh' });
  callbacks.message({ type: 'setScope', scope: 'all' });
  callbacks.message({ type: 'setScope', scope: 'current' });
  await setImmediate();
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(snapshots, ['all']);
  assert.deepEqual(scans, ['all', 'all', 'current!']);
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(snapshots, ['all', 'current']);
  assert.match(status.text, /1 req/);
  callbacks.change();
  view.visible = false;
  callbacks.visible();
  t.mock.timers.tick(310_000);
  assert.equal(scans.length, 3);
});

test('a reopened sidebar receives the current result on ready without loading or repeating scans', async t => {
  const { callbacks, view, scans, snapshots, messages, watchers } = host(t);
  callbacks.finish();
  await setImmediate();
  const active = [...watchers];
  for (let i = 0; i < 3; i++) {
    view.visible = false;
    callbacks.visible();
    view.visible = true;
    await callbacks['extensor.openDashboard']();
    assert.equal(snapshots.length, i + 1);
    const start = messages.length;
    callbacks.message({ type: 'ready' });
    assert.deepEqual(messages.slice(start).filter(m => m.type !== 'collab.init').map(m => m.type), ['snapshot']);
    assert.equal(messages.at(-1).data.totalRequests, 500);
    assert.deepEqual([...watchers], active);
  }
  assert.deepEqual(scans, ['all']);
  assert.equal(snapshots.length, 4);
});

test('hidden writes trigger a single background update after replay, even before the interval', async t => {
  const { callbacks, view, scans, messages } = host(t);
  callbacks.finish();
  await setImmediate();
  view.visible = false;
  callbacks.visible();
  for (let i = 0; i < 100; i++) callbacks.change();
  t.mock.timers.tick(5_000);
  const start = messages.length;
  callbacks.message({ type: 'ready' });
  assert.ok(!messages.slice(start).some(m => m.type === 'snapshot'));
  assert.deepEqual(scans, ['all']);
  view.visible = true;
  callbacks.visible();
  assert.deepEqual(messages.slice(start).filter(m => m.type !== 'collab.init').map(m => m.type), ['snapshot', 'loading']);
  assert.equal(messages.at(-1).force, false);
  callbacks.finish();
  await setImmediate();
  t.mock.timers.tick(5_000);
  assert.deepEqual(scans, ['all', 'all']);
});

test('switching views keeps a scan in progress and picks up later hidden changes', async t => {
  const { callbacks, view, scans, snapshots, messages } = host(t);
  view.visible = false;
  callbacks.visible();
  callbacks.change();
  view.visible = true;
  callbacks.visible();
  callbacks.message({ type: 'ready' });
  assert.equal(messages.at(-1).type, 'loading');
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(scans, ['all']);
  assert.deepEqual(snapshots, ['all']);
  t.mock.timers.tick(2_000);
  assert.deepEqual(scans, ['all', 'all']);
  view.visible = false;
  callbacks.visible();
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(snapshots, ['all']);
  view.visible = true;
  callbacks.visible();
  callbacks.message({ type: 'ready' });
  assert.deepEqual(snapshots, ['all', 'all']);
  assert.deepEqual(scans, ['all', 'all']);
});

test('the new document keeps the last cards visible while changed files refresh in the background', async t => {
  const { callbacks, view, scans } = host(t, undefined, { collaborationEnabled: false });
  assert.doesNotMatch(view.webview.html.split('<script')[0], /class="spinner"/);
  function result(tokens = 450) {
    const now = Date.now();
    const data = summarizeDashboard({ requests: [{ id: 'fixture', timestampMs: now, inputTokens: tokens }] }, { now });
    return { ok: true, scope: 'all', providers: [], data };
  }
  callbacks.finish(result());
  await setImmediate();
  view.visible = false;
  callbacks.visible();
  callbacks.change();
  view.visible = true;
  callbacks.visible();
  const get = connectSidebar(view.webview.html, callbacks);
  assert.deepEqual(scans, ['all', 'all']);
  assert.match(get('content').text, /Token 总量\s+450/);
  assert.doesNotMatch(get('content').text, /正在扫描/);
  assert.equal(get('refresh').disabled, false);
  callbacks.finish(result(600));
  await setImmediate();
  assert.match(get('content').text, /Token 总量\s+600/);
});

test('reopening uses the remaining refresh interval and catches up after expiry', async t => {
  const { callbacks, view, scans, messages } = host(t, undefined, { refreshIntervalMinutes: 1 });
  callbacks.finish();
  await setImmediate();
  view.visible = false;
  callbacks.visible();
  t.mock.timers.tick(59_999);
  view.visible = true;
  callbacks.visible();
  callbacks.message({ type: 'ready' });
  assert.deepEqual(scans, ['all']);
  t.mock.timers.tick(1);
  assert.deepEqual(scans, ['all', 'all']);
  callbacks.finish();
  await setImmediate();
  view.visible = false;
  callbacks.visible();
  t.mock.timers.tick(60_001);
  assert.equal(scans.length, 2);
  view.visible = true;
  callbacks.visible();
  callbacks.message({ type: 'ready' });
  assert.equal(messages.at(-2).type, 'snapshot');
  assert.equal(scans.length, 3);
});

for (const reason of ['date', 'workspace', 'source', 'scope', 'disabled']) {
  test('never replays a previous usage result after changing ' + reason + ' while hidden', async t => {
    const { callbacks, view, configure, scans, snapshots } = host(t);
    callbacks.finish();
    await setImmediate();
    view.visible = false;
    callbacks.visible();
    if (reason === 'date') t.mock.timers.tick(24 * 60 * 60_000);
    if (reason === 'workspace') callbacks.folders();
    if (reason === 'source') configure('includeCodex', false);
    if (reason === 'scope') configure('usageScope', 'current');
    if (reason === 'disabled') configure('usageEnabled', false);
    view.visible = true;
    callbacks.visible();
    callbacks.message({ type: 'ready' });
    assert.deepEqual(snapshots, ['all']);
    assert.deepEqual(scans, reason === 'disabled' ? ['all'] : ['all', reason === 'scope' ? 'current' : 'all']);
  });
}

test('reopening after a worker failure preserves the stale warning while retrying', async t => {
  const { callbacks, view, messages, scans } = host(t);
  callbacks.finish();
  await setImmediate();
  callbacks.message({ type: 'refresh' });
  callbacks.finish({ ok: false, code: 'WORKER_TIMEOUT', message: 'timeout', durationMs: 5 });
  await setImmediate();
  view.visible = false;
  callbacks.visible();
  view.visible = true;
  callbacks.visible();
  callbacks.message({ type: 'ready' });
  assert.equal(messages.at(-2).refreshFailure, 'timeout');
  assert.deepEqual(scans, ['all', 'all!', 'all']);
});

test('R1 suppresses late results for both the sidebar and status bar', async t => {
  const { callbacks, snapshots, status, scans } = host(t);
  callbacks.message({ type: 'setScope', scope: 'current' });
  await setImmediate();
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(snapshots, []);
  assert.doesNotMatch(status.text, /500 req/);
  callbacks.message({ type: 'refresh' });
  callbacks.dispose();
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(snapshots, []);
  assert.doesNotMatch(status.text, /1 req/);
  assert.equal(scans.length, 2);
});

test('R1 workspace and configuration changes invalidate in-flight scans', async t => {
  const { callbacks, view, scans, snapshots } = host(t);
  callbacks.folders();
  callbacks.config({ affectsConfiguration: () => true });
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(snapshots, []);
  assert.equal(scans.length, 2);
  for (let i = 0; i < 100; i++) callbacks.change();
  t.mock.timers.tick(300);
  callbacks.finish();
  await setImmediate();
  t.mock.timers.tick(1_999);
  assert.equal(scans.length, 2);
  t.mock.timers.tick(1);
  assert.equal(scans.length, 3);
  view.visible = false;
  callbacks.visible();
  callbacks.folders();
  callbacks.config({ affectsConfiguration: () => true });
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(snapshots, ['all']);
  assert.equal(scans.length, 3);
});

test('R07 continuous writes leave idle time between scans and the last write is eventually visible', async t => {
  const { callbacks, scans, messages, status } = host(t);
  const starts = [0];
  let writes = 0;
  let sampledWrites = 0;
  let loadingSamples = 0;
  for (let ms = 50; ms <= 15_000; ms += 50) {
    t.mock.timers.tick(50);
    if (ms <= 10_000 && ms % 500 === 0) {
      writes++;
      callbacks.change();
    }
    if (scans.length > starts.length) {
      starts.push(ms);
      sampledWrites = writes;
    }
    if (ms === starts[starts.length - 1] + 1_000) {
      callbacks.finish({ ok: true, scope: 'all', providers: [],
        data: { totalRequests: sampledWrites, totalTokens: 1 } });
      await setImmediate();
    }
    if (ms <= 10_000 && messages.at(-1).type === 'loading') loadingSamples++;
  }
  assert.deepEqual(starts, [0, 3_000, 6_000, 9_000, 12_000]);
  assert.equal(loadingSamples, 79);
  assert.equal(messages.at(-1).type, 'snapshot');
  assert.equal(messages.at(-1).data.totalRequests, 20);
  assert.match(status.text, /20 req/);
  assert.equal(messages.some(m => m.type === 'collab.refresh'), false);
});

test('R07 forced scans bypass cooldown and supersede dirty events even when queued', async t => {
  const { callbacks, scans } = host(t);
  callbacks.change();
  callbacks.finish();
  await setImmediate();
  t.mock.timers.tick(500);
  callbacks.change();
  void callbacks['extensor.refresh']();
  assert.deepEqual(scans, ['all', 'all!']);
  callbacks.change();
  t.mock.timers.tick(300);
  callbacks.message({ type: 'refresh' });
  callbacks.change();
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(scans, ['all', 'all!', 'all!']);
  callbacks.finish();
  await setImmediate();
  t.mock.timers.tick(10_000);
  assert.equal(scans.length, 3);
});

test('R07 hiding cancels a dirty cooldown, and revealing performs only one fresh scan', async t => {
  const { callbacks, view, scans } = host(t);
  callbacks.change();
  callbacks.finish();
  await setImmediate();
  t.mock.timers.tick(1_999);
  view.visible = false;
  callbacks.visible();
  callbacks.change();
  t.mock.timers.tick(310_000);
  assert.deepEqual(scans, ['all']);
  view.visible = true;
  callbacks.visible();
  callbacks.message({ type: 'ready' });
  callbacks.finish();
  await setImmediate();
  t.mock.timers.tick(3_000);
  assert.deepEqual(scans, ['all', 'all']);
});
