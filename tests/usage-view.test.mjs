import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

const { outputFiles } = buildSync({
  entryPoints: ['src/extension.ts'], bundle: true, platform: 'node',
  external: ['vscode'], format: 'cjs', write: false, logLevel: 'silent'
});

/** @param {import('node:test').TestContext} t */
function host(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const disposable = { dispose() {} };
  /** @type {Record<string, Function>} */
  const callbacks = {};
  /** @param {string} name */
  const listen = name => (/** @type {Function} */ fn) => {
    callbacks[name] = fn;
    return disposable;
  };
  const status = { ...disposable, text: '', show() {} };
  const vscode = {
    StatusBarAlignment: {}, RelativePattern: class {},
    Uri: { file: String, joinPath: () => ({ fsPath: 'unused' }) },
    window: {
      createStatusBarItem: () => status,
      registerWebviewViewProvider: (/** @type {string} */ id, /** @type {any} */ p) => {
        callbacks.resolve = p.resolveWebviewView.bind(p);
        p.scanWorker.scan = scan;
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
          key === 'usageScope' ? 'all' : fallback };
      },
      createFileSystemWatcher: () => ({
        ...disposable, onDidChange: listen('change'), onDidCreate() {}, onDidDelete() {}
      })
    }
  };
  /** @type {string[]} */
  const scans = [];
  /** @type {string[]} */
  const snapshots = [];
  /** @param {{scope: string, force: boolean}} options */
  function scan({ scope, force }) {
    scans.push(scope + (force ? '!' : ''));
    return new Promise(resolve => {
      callbacks.finish = () => resolve({ ok: true, scope, providers: [],
        data: { totalRequests: scope === 'all' ? 500 : 1, totalTokens: 10 } });
    });
  }
  const require = createRequire(import.meta.url);
  const module = { exports: /** @type {any} */ ({}) };
  runInNewContext(outputFiles[0].text, {
    module, process, console, Buffer, setInterval, clearInterval, setTimeout, clearTimeout,
    require: (/** @type {string} */ id) => id === 'vscode' ? vscode : require(id)
  });
  let scope = '';
  module.exports.activate({ subscriptions: [], extensionUri: {}, workspaceState: {
    get: () => scope,
    update: async (/** @type {string} */ key, /** @type {string} */ value) => { scope = value; }
  } });
  const view = {
    visible: true, onDidChangeVisibility: listen('visible'), onDidDispose: listen('dispose'),
    webview: {
      onDidReceiveMessage: listen('message'),
      postMessage(/** @type {{type:string,scope:string}} */ message) {
        if (message.type === 'snapshot') snapshots.push(message.scope);
      }
    }
  };
  callbacks.resolve(view);
  callbacks.message({ type: 'ready' });
  return { callbacks, view, status, scans, snapshots };
}

test('R1 coalesces reveal, file bursts and forced refresh while discarding old scopes', async t => {
  const { callbacks, view, scans, snapshots, status } = host(t);
  await callbacks['extensor.openDashboard']();
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(scans, ['all']);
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

test('a reopened sidebar waits for its own ready message before scanning', async t => {
  const { callbacks, view, scans, snapshots } = host(t);
  callbacks.finish();
  await setImmediate();
  view.visible = false;
  callbacks.visible();
  view.visible = true;
  await callbacks['extensor.openDashboard']();
  assert.deepEqual(scans, ['all']);
  callbacks.message({ type: 'ready' });
  callbacks.finish();
  await setImmediate();
  assert.deepEqual(scans, ['all', 'all']);
  assert.deepEqual(snapshots, ['all', 'all']);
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
