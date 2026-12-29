import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import * as identity from '../src/collaboration/domain/identity';
import { PullConnections } from '../src/collaboration/host/pull-connections';
import { CollaborationHostController } from '../src/collaboration/host/controller';
import { defaultCollaborationRoot } from '../src/collaboration/host/data-root';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { isOpaqueId } from '../src/collaboration/storage/validation';

const WORKER_PATH = resolve('dist', 'collaboration-worker.cjs');

/**
 * @param {{ roots: Array<{ id: string, label: string, fsPath: string, scheme: string }>, trusted?: boolean, dataRoot?: string, resolveDefaultDataRoot?: () => Promise<string>, resolveRealPath?: (path: string) => Promise<string> }} initial
 */
function setupController(initial) {
  let trusted = initial.trusted ?? true;
  let roots = initial.roots;
  let dataRoot = initial.dataRoot;
  /** @type {string | undefined} */
  let persistedRootId;
  let seq = 0;
  let closeCalls = 0;

  const workerClient = new CollaborationWorkerClient(WORKER_PATH);
  const origClose = workerClient.close.bind(workerClient);
  workerClient.close = (...args) => {
    closeCalls += 1;
    return origClose(...args);
  };

  /** @type {undefined | (() => Promise<void> | void)} */
  let onPersist;

  const controller = new CollaborationHostController({
    workerClient,
    resolveRealPath: initial.resolveRealPath,
    getWorkspaceState: () => ({ trusted, environmentId: 'local:test', roots }),
    getDataRoot: () => dataRoot,
    resolveDefaultDataRoot: initial.resolveDefaultDataRoot,
    writeClipboard: async () => {},
    now: () => 1_797_500_000_000 + (++seq) * 1000,
    newId: () => `pb-${++seq}`,
    getPersistedRootId: () => persistedRootId,
    setPersistedRootId: async value => {
      persistedRootId = value;
      await onPersist?.();
    }
  });

  /**
   * @param {string} type
   * @param {Record<string, unknown>} [payload]
   */
  const message = (type, payload = {}) => ({
    protocol: 1, type, requestId: `req-${++seq}`, viewId: controller.viewId, payload
  });
  /** @param {string} type @param {Record<string, unknown>} [payload] */
  const send = async (type, payload) => {
    const res = await controller.handleRawMessage(message(type, payload));
    assert.ok(res, `Expected response for ${type}`);
    return res;
  };

  return {
    controller,
    workerClient,
    message,
    send,
    getCloseCalls: () => closeCalls,
    getPersistedRootId: () => persistedRootId,
    setOnPersist: (/** @type {undefined | (() => Promise<void> | void)} */ fn) => { onPersist = fn; },
    setTrusted: (/** @type {boolean} */ value, notify = true) => {
      trusted = value;
      if (notify) return controller.invalidateEnvironment();
    },
    setRoots: (/** @type {typeof roots} */ nextRoots) => {
      roots = nextRoots;
      return controller.invalidateEnvironment();
    },
    setDataRoot: (/** @type {string} */ nextRoot, notify = true) => {
      dataRoot = nextRoot;
      if (notify) return controller.invalidateEnvironment();
    }
  };
}

function pauseOnce() {
  let enter = () => {}, release = () => {};
  const waiting = new Promise(resolve => { enter = () => resolve(true); });
  const resume = new Promise(resolve => { release = () => resolve(true); });
  let used = false;
  return { waiting, release, async pause() {
    if (used) return;
    used = true;
    enter();
    await resume;
  } };
}

/** @param {import('node:test').TestContext} t */
async function bindingRace(t, delayPath = false) {
  const base = await mkdtemp(join(tmpdir(), 'extensor-f09-'));
  const [dataA, dataB, repoA, repoB] = ['data-a', 'data-b', 'repo-a', 'repo-b'].map(name => join(base, name));
  await Promise.all([dataA, dataB, repoA, repoB].map(path => mkdir(path)));
  const gate = pauseOnce();
  const root = { id: 'root-a', label: 'A', fsPath: repoA, scheme: 'file' };
  let target = '';
  const host = setupController({
    dataRoot: dataA, roots: [root],
    async resolveRealPath(path) {
      if (delayPath) await gate.pause();
      return realpath(target || path);
    }
  });
  host.controller.bindView('view');
  t.after(async () => {
    gate.release();
    await host.controller.dispose();
    await rm(base, { recursive: true, force: true });
  });
  const snapshot = () => host.send('collab.snapshot');
  return { ...host, dataA, dataB, repoB, root, gate, snapshot, retarget: () => { target = repoB; } };
}

test('R02 first use without Antigravity creates a private store only after trust and keeps it on reopen', async t => {
  const base = await mkdtemp(join(tmpdir(), 'extensor-first-'));
  const storage = join(base, 'globalStorage', 'extensor');
  const desktop = join(base, 'desktop');
  const config = {
    roots: [{ id: 'local', label: 'project', fsPath: base, scheme: 'file' }],
    resolveDefaultDataRoot: () => defaultCollaborationRoot(desktop, storage)
  };
  let host = setupController({ ...config, trusted: false });
  t.after(async () => {
    await host.controller.dispose();
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
  });
  host.controller.bindView('first');
  await host.send('collab.snapshot');
  assert.deepEqual(await readdir(base), []);
  host.setTrusted(true);
  host.controller.bindView('trusted');
  const created = await host.send('collab.createGroup', { name: 'Offline' });
  assert.ok(created.ok, JSON.stringify(created));
  assert.deepEqual(await readdir(base), ['globalStorage']);
  assert.deepEqual(await readdir(join(storage, 'plugin_data')), ['extensor']);
  await host.controller.dispose();

  await mkdir(desktop);
  host = setupController(config);
  host.controller.bindView('reopen');
  const result = await host.send('collab.snapshot');
  assert.ok(result.ok && result.data && 'groups' in result.data);
  assert.deepEqual(result.data.groups.map(group => group.name), ['Offline']);
  assert.deepEqual(await readdir(desktop), []);
  const clean = join(base, 'fresh-extension');
  assert.equal(await defaultCollaborationRoot(desktop, clean), desktop);
  await assert.rejects(readdir(clean), { code: 'ENOENT' });

  host.setDataRoot(join(base, 'explicit-missing'));
  host.controller.bindView('explicit');
  assert.equal((await host.send('collab.createGroup', { name: 'Invalid' })).ok, false);
});

test('01 removing B or switching A-B-A rejects delayed requests before opening either project', async t => {
  const host = await bindingRace(t);
  const rootB = { ...host.root, id: 'root-b', label: 'B', fsPath: host.repoB };
  const roots = [host.root, rootB];
  host.setRoots(roots);
  const select = (/** @type {string} */ rootId) => host.send('collab.selectRoot', { rootId });
  const first = await select('root-a');
  assert.ok(first.ok && first.nextViewId);
  const fromA = { ...host.message('collab.createGroup', { name: 'late A' }), expectedStateRevision: first.stateRevision };
  const oldSelection = host.message('collab.selectRoot', { rootId: 'root-b' });
  const second = await select('root-b');
  assert.ok(second.ok && second.nextViewId);
  assert.equal(second.stateRevision, first.stateRevision);
  const fromB = host.message('collab.createGroup', { name: 'late B' });
  const back = await select('root-a');
  assert.ok(back.ok && back.nextViewId);
  assert.equal(new Set([first.nextViewId, second.nextViewId, back.nextViewId]).size, 3);

  let opens = 0;
  const open = host.workerClient.open.bind(host.workerClient);
  host.workerClient.open = (...args) => { opens++; return open(...args); };
  for (const request of [fromA, fromB, oldSelection]) {
    const stale = await host.controller.handleRawMessage(request);
    assert.ok(stale && !stale.ok && stale.error.code === 'INVALID_VIEW');
  }
  const malformed = await host.controller.handleRawMessage({ ...fromA, payload: null });
  assert.ok(malformed && !malformed.ok && malformed.error.code === 'INVALID_VIEW');
  assert.equal(opens, 0);
  assert.equal(host.getPersistedRootId(), 'root-a');
  const selectedB = await select('root-b');
  assert.ok(selectedB.ok && selectedB.data && 'groups' in selectedB.data);
  assert.deepEqual(selectedB.data.groups, []);
  const delayed = host.message('collab.createGroup', { name: 'for removed B' });
  const context = host.setRoots([host.root]);
  assert.equal(context.selectedRootId, 'root-a');
  assert.equal(host.getPersistedRootId(), undefined);
  opens = 0;
  const stale = await host.controller.handleRawMessage(delayed);
  assert.ok(stale && !stale.ok && stale.error.code === 'INVALID_VIEW');
  assert.equal(opens, 0);
  const current = await host.snapshot();
  assert.ok(current.ok && current.data && 'groups' in current.data);
  assert.deepEqual(current.data.groups, []);
  host.setRoots(roots);
  const checkB = await select('root-b');
  assert.ok(checkB.ok && checkB.data && 'groups' in checkB.data);
  assert.deepEqual(checkB.data.groups, []);
  assert.ok((await host.send('collab.createGroup', { name: 'current B' })).ok);
});

test('01 the view is pinned before the first open, including data root and trust round trips', async t => {
  const host = await bindingRace(t);
  for (const change of [
    () => { host.setDataRoot(host.dataB); host.setDataRoot(host.dataA); },
    () => { host.setTrusted(false); host.setTrusted(true); },
    () => { host.root.fsPath = host.repoB; }
  ]) {
    const request = host.message('collab.createGroup', { name: 'delayed' });
    change();
    const stale = await host.controller.handleRawMessage(request);
    assert.ok(stale && !stale.ok && stale.error.code === 'INVALID_VIEW');
    assert.notEqual(host.controller.viewId, request.viewId);
  }
  assert.deepEqual(await readdir(host.dataA), []);
  assert.deepEqual(await readdir(host.dataB), []);
});

test('01 a changed real path cannot redirect a write even without a folder event', async t => {
  const host = await bindingRace(t);
  assert.ok((await host.snapshot()).ok);
  const write = host.message('collab.createGroup', { name: 'old' });
  host.retarget();
  const stale = await host.controller.handleRawMessage(write);
  assert.ok(stale && !stale.ok && stale.error.code === 'INVALID_VIEW');
  assert.notEqual(host.controller.viewId, write.viewId);
  const fresh = await host.snapshot();
  assert.ok(fresh.ok && fresh.data && 'groups' in fresh.data);
  assert.deepEqual(fresh.data.groups, []);
});

test('F09 a delayed path resolution cannot create storage after the environment changes', async t => {
  for (const change of ['data root', 'trust', 'trust before event', 'data root before event',
    'same id with new path', 'different root', 'away and back']) {
    const host = await bindingRace(t, true);
    let opens = 0;
    const open = host.workerClient.open.bind(host.workerClient);
    host.workerClient.open = (...args) => { opens++; return open(...args); };
    const pending = host.send('collab.createGroup', { name: 'Stale' });
    await host.gate.waiting;
    switch (change) {
      case 'data root': host.setDataRoot(host.dataB); break;
      case 'trust': host.setTrusted(false); break;
      case 'trust before event': host.setTrusted(false, false); break;
      case 'data root before event': host.setDataRoot(host.dataB, false); break;
      case 'same id with new path': host.root.fsPath = host.repoB; break;
      case 'different root': host.root.id = 'root-b'; break;
      case 'away and back': host.setDataRoot(host.dataB); host.setDataRoot(host.dataA); break;
    }
    host.gate.release();
    const result = await pending;
    assert.deepEqual(await readdir(host.dataA), [], change);
    assert.deepEqual(await readdir(host.dataB), [], change);
    assert.equal(opens, 0, change);
    assert.ok(!result.ok && result.error.code === 'INVALID_VIEW', change);
  }
});

for (const notify of [true, false]) {
  test('F09 trust lost during first open releases the connection ' + (notify ? 'on event' : 'before event'), async t => {
    const host = await bindingRace(t);
    const open = host.workerClient.open.bind(host.workerClient);
    let active = () => false;
    host.workerClient.open = async (...args) => {
      const result = await open(...args);
      assert.ok(result.ok);
      active = result.data.isActive;
      await host.gate.pause();
      return result;
    };
    const pending = host.snapshot();
    await host.gate.waiting;
    assert.ok(active());
    host.setTrusted(false, notify);
    if (notify) assert.equal(active(), false);
    host.gate.release();
    const result = await pending;
    assert.ok(!result.ok && result.error.code === 'INVALID_VIEW');
    assert.equal(active(), false);
    host.setTrusted(true);
    const fresh = await host.snapshot();
    assert.ok(fresh.ok && fresh.data && 'context' in fresh.data && fresh.data.context.status === 'ready');
  });
}

test('F09 concurrent initial reads share one live project connection', async t => {
  const host = await bindingRace(t);
  const open = host.workerClient.open.bind(host.workerClient);
  const attempts = /** @type {ReturnType<typeof open>[]} */ ([]);
  host.workerClient.open = async (...args) => {
    const opening = open(...args);
    attempts.push(opening);
    return opening;
  };
  const responses = await Promise.all([host.snapshot(), host.snapshot(), host.snapshot()]);
  for (const result of responses) {
    assert.ok(result.ok && result.data && 'context' in result.data && result.data.context.status === 'ready');
  }
  assert.equal(new Set(attempts).size, 1);
  assert.ok((await host.send('collab.createGroup', { name: 'Shared' })).ok);
  assert.equal(new Set(attempts).size, 1);
});

test('F09 an old selection finishing persistence cannot detach the next selected root', async t => {
  const host = await bindingRace(t);
  host.setRoots([host.root, { ...host.root, id: 'root-b', fsPath: host.repoB }]);
  host.setOnPersist(host.gate.pause);
  const delayed = host.message('collab.createGroup', { name: 'before selection' });
  const pending = host.send('collab.selectRoot', { rootId: 'root-a' });
  await host.gate.waiting;
  const rejected = await host.controller.handleRawMessage(delayed);
  assert.ok(rejected && !rejected.ok && rejected.error.code === 'INVALID_VIEW');
  const selected = await host.send('collab.selectRoot', { rootId: 'root-b' });
  assert.ok(selected.ok && selected.data && 'context' in selected.data);
  assert.equal(selected.data.context.selectedRootId, 'root-b');
  const closes = host.getCloseCalls();
  host.gate.release();
  const stale = await pending;
  assert.ok(!stale.ok && stale.error.code === 'INVALID_VIEW');
  assert.equal(host.getCloseCalls(), closes);
  assert.ok((await host.send('collab.createGroup', { name: 'B' })).ok);
});

for (const late of ['success', 'failure']) {
  test('F09 a late open ' + late + ' cannot close or replace the new project', async t => {
    const host = await bindingRace(t);
    const open = host.workerClient.open.bind(host.workerClient);
    const connections = /** @type {import('../src/collaboration/storage/worker-client').ProjectConnection[]} */ ([]);
    host.workerClient.open = async (...args) => {
      const result = await open(...args);
      assert.ok(result.ok);
      connections.push(result.data);
      if (connections.length === 1) {
        await host.gate.pause();
        if (late === 'failure') return { ok: false, code: 'WORKER_CANCELLED', message: 'obsolete' };
      }
      return result;
    };
    const pending = host.snapshot();
    await host.gate.waiting;
    host.setDataRoot(host.dataB);
    assert.ok((await host.send('collab.createGroup', { name: 'Current' })).ok);
    host.gate.release();
    const stale = await pending;
    assert.ok(!stale.ok && stale.error.code === 'INVALID_VIEW');
    assert.equal(connections[0].isActive(), false);
    assert.ok(connections[1].isActive());
    const current = await host.snapshot();
    assert.ok(current.ok && current.data && 'groups' in current.data);
    assert.deepEqual(current.data.groups.map(group => group.name), ['Current']);
    assert.equal(connections.length, 2);
  });
}

test('F13 scope matching leaves persisted v1 project and root IDs unchanged', () => {
  for (const [platform, rootPath, key] of /** @type {const} */ ([
    ['win32', 'D:\\Work\\tmp\\..\\Repo\\.\\', 'd:/work/tmp/../repo/.'],
    ['posix', '/work/tmp/../Repo/./', '/work/tmp/../Repo/.']
  ])) {
    const environmentId = 'local:' + platform;
    const projectId = createHash('sha256')
      .update(JSON.stringify(['extensor-project-v1', environmentId, key])).digest('hex');
    const rootId = createHash('sha256')
      .update(JSON.stringify(['extensor-root-v1', 'file', key])).digest('hex').slice(0, 24);
    assert.deepEqual(identity.resolveProjectIdentity({ environmentId, rootPath, platform }), { ok: true, projectId });
    assert.equal(identity.computeWorkspaceRootId('file', rootPath, platform), 'root-' + rootId);
  }
});

test('07 computeWorkspaceRootId is stable across case/slash variations and keeps resolveProjectIdentity compatible', () => {
  const computeWorkspaceRootId = /** @type {any} */ (identity).computeWorkspaceRootId;
  assert.equal(typeof computeWorkspaceRootId, 'function', 'computeWorkspaceRootId must be exported');

  const winA = computeWorkspaceRootId('file', 'D:\\Work\\RepoA\\', 'win32');
  const winB = computeWorkspaceRootId('file', 'd:/work/repoa', 'win32');
  assert.equal(winA, winB);
  assert.match(winA, /^root-[0-9a-f]{24}$/);
  assert.equal(isOpaqueId(winA), true);
  assert.notEqual(winA, 'root-0');
  assert.notEqual(winA, 'root-1');

  const posixUpper = computeWorkspaceRootId('file', '/work/RepoA', 'posix');
  const posixLower = computeWorkspaceRootId('file', '/work/repoa', 'posix');
  assert.notEqual(posixUpper, posixLower);

  const vfs = computeWorkspaceRootId('vscode-vfs', '/work/repoa', 'posix');
  const filePosix = computeWorkspaceRootId('file', '/work/repoa', 'posix');
  assert.notEqual(vfs, filePosix);

  const resolved = identity.resolveProjectIdentity({
    environmentId: 'local:win32',
    rootPath: 'D:\\Work\\RepoA\\',
    platform: 'win32'
  });
  assert.equal(resolved.ok, true);
  const expectedLegacyHash = createHash('sha256')
    .update(JSON.stringify(['extensor-project-v1', 'local:win32', 'd:/work/repoa']))
    .digest('hex');
  assert.equal(resolved.ok ? resolved.projectId : '', expectedLegacyHash);
});

test('07 controller rejects ambiguous roots, closes on root/dataRoot/trust changes, and guards selectRoot races', async () => {
  const base = await mkdtemp(join(tmpdir(), 'extensor-pb-ctrl-'));
  const dataRoot1 = join(base, 'data-1');
  const dataRoot2 = join(base, 'data-2');
  const dataRoot3 = join(base, 'data-3');
  const repoA = join(base, 'repo-a');
  const repoB = join(base, 'repo-b');
  /** @type {ReturnType<typeof setupController> | undefined} */
  let dup;
  /** @type {ReturnType<typeof setupController> | undefined} */
  let host;
  try {
    await Promise.all([
      mkdir(dataRoot1, { recursive: true }),
      mkdir(dataRoot2, { recursive: true }),
      mkdir(dataRoot3, { recursive: true }),
      mkdir(repoA, { recursive: true }),
      mkdir(repoB, { recursive: true })
    ]);

    // 1. Duplicate rootId in multi-root workspace must be rejected
    dup = setupController({
      dataRoot: dataRoot1,
      roots: [
        { id: 'dup-id', label: 'A', fsPath: repoA, scheme: 'file' },
        { id: 'dup-id', label: 'B', fsPath: repoB, scheme: 'file' }
      ]
    });
    dup.controller.bindView('v-dup');
    const dupSnap = await dup.send('collab.snapshot');
    assert.ok(dupSnap.ok && dupSnap.data && 'context' in dupSnap.data);
    assert.equal(dupSnap.data.context.status, 'select_root');
    const dupSel = await dup.send('collab.selectRoot', { rootId: 'dup-id' });
    assert.equal(dupSel.ok, false);
    assert.equal(dupSel.ok ? '' : dupSel.error.code, 'INVALID_INPUT');

    // 2. Single-root -> multi-root transition closes worker and invalidates old preview
    host = setupController({
      dataRoot: dataRoot1,
      roots: [{ id: 'id-a', label: 'A', fsPath: repoA, scheme: 'file' }]
    });
    host.controller.bindView('v1');
    const createdA = await host.send('collab.createGroup', { name: 'GroupA' });
    assert.equal(createdA.ok, true);
    const sesA = await host.send('collab.createSession', { agent: 'Codex', name: 'S', role: 'Dev' });
    assert.ok(sesA.ok && sesA.data && 'sessionId' in sesA.data);
    const oldPreview = await host.send('collab.restorePreview', { sessionId: sesA.data.sessionId });
    assert.ok(oldPreview.ok && oldPreview.data && 'previewId' in oldPreview.data);

    const closesBeforeMulti = host.getCloseCalls();
    const multiCtx = host.setRoots([
      { id: 'id-a', label: 'A', fsPath: repoA, scheme: 'file' },
      { id: 'id-b', label: 'B', fsPath: repoB, scheme: 'file' }
    ]);
    assert.equal(multiCtx.status, 'select_root');
    assert.ok(host.getCloseCalls() > closesBeforeMulti);
    const multiSnap = await host.send('collab.snapshot');
    assert.ok(multiSnap.ok && multiSnap.data && 'context' in multiSnap.data);
    assert.equal(multiSnap.data.context.status, 'select_root');

    const selA = await host.send('collab.selectRoot', { rootId: 'id-a' });
    assert.equal(selA.ok, true);
    const staleCopy = await host.send('collab.copyRestore', { previewId: oldPreview.data.previewId });
    assert.equal(staleCopy.ok, false);
    assert.equal(staleCopy.ok ? '' : staleCopy.error.code, 'PREVIEW_STALE');

    // 3. Changing dataRoot detaches old worker, isolates data, and invalid relative dataRoot fails safely
    const closesBeforeDataChange = host.getCloseCalls();
    host.setDataRoot(dataRoot2);
    assert.ok(host.getCloseCalls() > closesBeforeDataChange, 'changing dataRoot must close existing worker');
    const snapRoot2 = await host.send('collab.snapshot');
    assert.ok(snapRoot2.ok && snapRoot2.data && 'groups' in snapRoot2.data);
    assert.deepEqual(snapRoot2.data.groups, []);

    host.setDataRoot('relative/invalid-root');
    const snapInvalid = await host.send('collab.snapshot');
    assert.ok(snapInvalid.ok && snapInvalid.data && 'context' in snapInvalid.data);
    assert.equal(snapInvalid.data.context.status, 'unavailable');
    const createInvalid = await host.send('collab.createGroup', { name: 'ShouldFail' });
    assert.equal(createInvalid.ok, false);

    // Restore valid dataRoot1, verify race protection during handleSelectRoot
    host.setDataRoot(dataRoot1);
    const currentHost = host;
    host.setOnPersist(() => {
      currentHost.setOnPersist(undefined);
      currentHost.setRoots([{ id: 'id-b', label: 'B', fsPath: repoB, scheme: 'file' }]);
    });
    const racedSelect = await host.send('collab.selectRoot', { rootId: 'id-b' });
    assert.equal(racedSelect.ok, false);
    assert.equal(racedSelect.ok ? '' : racedSelect.error.code, 'INVALID_VIEW');

    // 4. Revoking trust closes active worker and blocks disk writes on fresh dataRoot3
    host.setDataRoot(dataRoot1);
    const activeBeforeUntrust = await host.send('collab.snapshot');
    assert.equal(activeBeforeUntrust.ok, true);
    const closesBeforeUntrust = host.getCloseCalls();
    host.setDataRoot(dataRoot3);
    host.setTrusted(false);
    assert.ok(host.getCloseCalls() > closesBeforeUntrust);
    const untrustedCreate = await host.send('collab.createGroup', { name: 'NoDisk' });
    assert.equal(untrustedCreate.ok, false);
    assert.equal(untrustedCreate.ok ? '' : untrustedCreate.error.code, 'UNTRUSTED');
    assert.deepEqual(await readdir(dataRoot3), []);
  } finally {
    await dup?.controller.dispose();
    await host?.controller.dispose();
    await rm(base, { recursive: true, force: true });
  }
});

test('M08-02 focus checks batch only live bindings and ignore superseded channels', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-pull-window-'));
  const client = new CollaborationWorkerClient(WORKER_PATH);
  const states = /** @type {string[]} */ ([]);
  const pulls = new PullConnections((id, status) => states.push(id + ':' + status));
  const gate = pauseOnce();
  t.after(async () => {
    gate.release();
    pulls.clear('reset');
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const projectId = 'a'.repeat(64);
  const opened = await client.open(root, projectId);
  if (!opened.ok) assert.fail(opened.message);
  const connection = opened.data;
  const active = { rootId: 'r', rootLabel: 'root', rootFsPath: root, dataRoot: root, projectId, connection };
  const groupId = 'g';
  assert.ok((await connection.mutate('createGroup', { id: groupId, name: 'team' })).ok);
  /** @type {Map<string, AbortSignal>} */
  const signals = new Map();
  const connect = async (/** @type {string} */ id) => {
    const binding = await connection.query('getBinding', { sessionId: id });
    assert.ok(binding.ok && binding.data);
    const status = await pulls.open(id, active, binding.data, async (_, b, signal, _current, _closed, owner) => {
      signals.set(id, signal);
      const result = await connection.mutate('pull', { action: 'connect', bindingId: b.id, owner });
      return result.ok && result.data === true;
    }, async () => true);
    assert.equal(status, 'connected');
    return binding.data.id;
  };
  for (const id of ['a', 'b']) {
    assert.ok((await connection.mutate('createSession', { id, name: id, agent: 'Codex', role: 'dev' })).ok);
    const member = await connection.mutate('joinGroup', {
      groupId, membershipId: 'm' + id, sessionId: id, topics: ['api'], joinedAtMs: 1
    });
    assert.ok(member.ok);
    assert.ok((await connection.mutate('bindSession', {
      sessionId: id, expectedStateRevision: member.stateRevision, source: { adapterId: 'codex',
        environmentId: 'local:' + process.platform, installationId: 'install', nativeSessionId: id, nativeAgentId: null }
    })).ok);
  }
  let queries = 0;
  const query = connection.query;
  connection.query = async (...args) => {
    const reply = await query(...args);
    if (args[0] === 'getPullOwners') {
      queries++;
      await gate.pause();
    }
    return reply;
  };
  await pulls.recheck(active);
  assert.equal(queries, 0);
  const bindingId = await connect('a');
  await connect('b');
  assert.ok((await connection.mutate('pull', { action: 'connect', bindingId, owner: 'another-window' })).ok);
  const pending = pulls.recheck(active);
  await gate.waiting;
  await connect('b');
  gate.release();
  await pending;
  assert.equal(queries, 1);
  assert.equal(signals.get('a')?.aborted, true);
  assert.equal(signals.get('b')?.aborted, false);
  assert.equal(states.at(-1), 'a:unknown');
});

test('07 extension binding survives root reordering, drops removed root, isolates dataRoot, and rejects untrusted disk writes', async () => {
  const base = await mkdtemp(join(tmpdir(), 'extensor-pb-ext-'));
  const dataRoot1 = join(base, 'data-root-1');
  const dataRoot2 = join(base, 'data-root-2');
  const repoA = join(base, 'repo-a');
  const repoB = join(base, 'repo-b');
  const repoC = join(base, 'repo-c');
  /** @type {Record<string, Function>} */
  const callbacks = {};
  /** @type {any} */
  let providerRef;
  try {
    await Promise.all([
      mkdir(dataRoot1, { recursive: true }),
      mkdir(dataRoot2, { recursive: true }),
      mkdir(repoA, { recursive: true }),
      mkdir(repoB, { recursive: true }),
      mkdir(repoC, { recursive: true })
    ]);

    const { outputFiles } = buildSync({
      entryPoints: ['src/extension.ts'],
      bundle: true,
      platform: 'node',
      external: ['vscode'],
      format: 'cjs',
      write: false,
      logLevel: 'silent'
    });

    const disposable = { dispose() {} };
    /** @type {any[]} */
    const posted = [];
    /** @type {Array<{ name: string, uri: { fsPath: string, scheme: string } }>} */
    let workspaceFolders = [
      { name: 'repo-a', uri: { fsPath: repoA, scheme: 'file' } },
      { name: 'repo-b', uri: { fsPath: repoB, scheme: 'file' } }
    ];
    let isTrusted = false;
    let configuredDataDir = dataRoot1;
    let collaborationDataDir = '';
    let collaborationEnabled = true;

    const workspaceStateStore = new Map();
    // Seed legacy positional selection to verify it is NOT reused for path-based roots.
    workspaceStateStore.set('collaborationSelectedRootId', 'root-0');

    const vscode = {
      StatusBarAlignment: { Left: 1 },
      RelativePattern: class {},
      Uri: {
        file: (/** @type {string} */ p) => ({ fsPath: p }),
        joinPath: (/** @type {unknown} */ _base, /** @type {string[]} */ ...parts) => ({ fsPath: resolve(process.cwd(), ...parts) })
      },
      env: { clipboard: { writeText: async () => {} } },
      window: {
        onDidChangeWindowState: (/** @type {Function} */ fn) => { callbacks.focus = fn; return disposable; },
        createStatusBarItem: () => ({ ...disposable, text: '', tooltip: '', command: '', name: '', show() {} }),
        registerWebviewViewProvider: (/** @type {string} */ _id, /** @type {any} */ provider) => {
          providerRef = provider;
          provider.scanWorker.scan = async () => ({
            ok: true,
            scope: 'current',
            providers: [],
            data: { totalRequests: 0, totalTokens: 0 }
          });
          return disposable;
        }
      },
      commands: {
        registerCommand: () => disposable,
        executeCommand: async () => {}
      },
      workspace: {
        get isTrusted() { return isTrusted; },
        get workspaceFolders() { return workspaceFolders; },
        onDidChangeConfiguration: (/** @type {Function} */ fn) => { callbacks.config = fn; return disposable; },
        onDidChangeWorkspaceFolders: (/** @type {Function} */ fn) => { callbacks.folders = fn; return disposable; },
        onDidGrantWorkspaceTrust: (/** @type {Function} */ fn) => { callbacks.trust = fn; return disposable; },
        getConfiguration: () => ({
          get: (/** @type {string} */ key, /** @type {unknown} */ fallback) =>
            key === 'antigravityDataDir' ? configuredDataDir :
            key === 'collaborationDataDir' ? collaborationDataDir :
            key === 'collaborationEnabled' ? collaborationEnabled : fallback
        }),
        createFileSystemWatcher: () => ({
          ...disposable,
          onDidCreate() {},
          onDidChange() {},
          onDidDelete() {}
        })
      }
    };

    const require = createRequire(import.meta.url);
    const mod = { exports: /** @type {any} */ ({}) };
    runInNewContext(outputFiles[0].text, {
      module: mod,
      AbortController,
      process,
      console,
      Buffer,
      performance,
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      require: (/** @type {string} */ id) => (id === 'vscode' ? vscode : require(id))
    });

    /** @type {Array<{ dispose(): void }>} */
    const subscriptions = [];
    mod.exports.activate({
      subscriptions,
      extensionUri: { fsPath: process.cwd() },
      workspaceState: {
        get: (/** @type {string} */ key) => workspaceStateStore.get(key),
        update: async (/** @type {string} */ key, /** @type {unknown} */ value) => {
          if (value === undefined) workspaceStateStore.delete(key);
          else workspaceStateStore.set(key, value);
        }
      }
    });

    const view = {
      visible: true,
      onDidChangeVisibility: (/** @type {Function} */ fn) => { callbacks.visible = fn; return disposable; },
      onDidDispose: (/** @type {Function} */ fn) => { callbacks.dispose = fn; return disposable; },
      webview: {
        options: {},
        html: '',
        onDidReceiveMessage: (/** @type {Function} */ fn) => { callbacks.message = fn; return disposable; },
        postMessage: (/** @type {unknown} */ msg) => { posted.push(msg); }
      }
    };

    let msgSeq = 0;
    const openPanel = async () => {
      posted.length = 0;
      callbacks.message({ type: 'ready' });
      await setImmediate();
      const init = posted.find(m => m.type === 'collab.init');
      assert.ok(init, 'Expected collab.init after ready');
      return init;
    };
    /** @param {string} viewId @param {string} type @param {Record<string, unknown>} [payload] */
    const sendCollab = async (viewId, type, payload = {}) => {
      const requestId = `ext-req-${++msgSeq}`;
      callbacks.message({ protocol: 1, type, requestId, viewId, payload });
      for (let i = 0; i < 200; i++) {
        const found = posted.find(m => m.type === 'collab.response' && m.requestId === requestId);
        if (found) return found;
        await new Promise(r => setTimeout(r, 15));
      }
      assert.fail(`Timed out waiting for ${type} response`);
    };

    providerRef.resolveWebviewView(view);

    // 1. Untrusted startup: no disk writes allowed
    const untrustedInit = await openPanel();
    callbacks.focus({ focused: true });
    assert.equal(untrustedInit.context.status, 'untrusted');
    const untrustedCreate = await sendCollab(untrustedInit.viewId, 'collab.createGroup', { name: 'Blocked' });
    assert.equal(untrustedCreate.ok, false);
    assert.equal(untrustedCreate.error.code, 'UNTRUSTED');
    assert.deepEqual(await readdir(dataRoot1), []);

    // 2. Grant trust: legacy 'root-0' must NOT auto-select repoA
    isTrusted = true;
    callbacks.trust();
    const afterTrustInit = [...posted].reverse().find((/** @type {any} */ m) => m.type === 'collab.init');
    assert.ok(afterTrustInit);
    assert.equal(afterTrustInit.context.status, 'select_root');
    const rootAOption = afterTrustInit.context.roots.find((/** @type {any} */ r) => r.label === 'repo-a');
    assert.ok(rootAOption);
    assert.notEqual(rootAOption.id, 'root-0');

    const selectedA = await sendCollab(afterTrustInit.viewId, 'collab.selectRoot', { rootId: rootAOption.id });
    assert.equal(selectedA.ok, true);
    assert.equal(selectedA.data.context.projectLabel, 'repo-a');
    const viewA = selectedA.nextViewId;
    assert.ok(isOpaqueId(viewA) && viewA !== afterTrustInit.viewId);
    const grpA = await sendCollab(viewA, 'collab.createGroup', { name: 'RepoAGroup' });
    assert.equal(grpA.ok, true);
    const sesA = await sendCollab(viewA, 'collab.createSession', {
      agent: 'Codex', name: 'A-Session', role: 'Dev'
    });
    assert.ok(sesA.ok);
    const preReorderPreview = await sendCollab(viewA, 'collab.restorePreview', {
      sessionId: sesA.data.sessionId
    });
    assert.ok(preReorderPreview.ok);

    // 3. Reorder [repoA, repoB] -> [repoB, repoA] and reopen panel: must stay bound to repoA!
    workspaceFolders = [
      { name: 'repo-b', uri: { fsPath: repoB, scheme: 'file' } },
      { name: 'repo-a', uri: { fsPath: repoA, scheme: 'file' } }
    ];
    callbacks.folders();
    const reordered = [...posted].reverse().find(m => m.type === 'collab.init');
    assert.equal(reordered.viewId, viewA);
    assert.equal(reordered.context.roots[0].label, 'repo-b');
    view.visible = false;
    callbacks.visible();
    view.visible = true;
    callbacks.visible();
    const reorderedInit = await openPanel();
    assert.notEqual(reorderedInit.viewId, viewA);
    assert.equal(reorderedInit.context.status, 'ready');
    assert.equal(reorderedInit.context.projectLabel, 'repo-a');
    const reorderedSnap = await sendCollab(reorderedInit.viewId, 'collab.snapshot');
    assert.equal(reorderedSnap.ok, true);
    assert.deepEqual(reorderedSnap.data.groups.map((/** @type {any} */ g) => g.name), ['RepoAGroup']);

    const oldPreviewCopy = await sendCollab(reorderedInit.viewId, 'collab.copyRestore', {
      previewId: preReorderPreview.data.previewId
    });
    assert.equal(oldPreviewCopy.ok, false);
    assert.equal(oldPreviewCopy.error.code, 'PREVIEW_STALE');

    // 4. Remove the selected root. The same document now targets the sole remaining folder.
    workspaceFolders = [workspaceFolders[0]];
    callbacks.folders();
    const removed = [...posted].reverse().find(m => m.type === 'collab.init');
    assert.notEqual(removed.viewId, reorderedInit.viewId);
    assert.equal(removed.context.projectLabel, 'repo-b');
    const late = await sendCollab(reorderedInit.viewId, 'collab.createGroup', { name: 'obsolete' });
    assert.ok(!late.ok && late.error.code === 'INVALID_VIEW');
    const onlyB = await sendCollab(removed.viewId, 'collab.snapshot');
    assert.ok(onlyB.ok);
    assert.deepEqual(onlyB.data.groups, []);
    workspaceFolders = [...workspaceFolders, { name: 'repo-c', uri: { fsPath: repoC, scheme: 'file' } }];
    callbacks.folders();
    const removedInit = await openPanel();
    assert.equal(removedInit.context.status, 'select_root');
    assert.equal(workspaceStateStore.has('collaborationSelectedRootId'), false);

    // 5. Switch back to [repoA, repoB], select repoA, change antigravityDataDir -> isolates dataRoot2, relative path fails safely
    workspaceFolders = [
      { name: 'repo-a', uri: { fsPath: repoA, scheme: 'file' } },
      { name: 'repo-b', uri: { fsPath: repoB, scheme: 'file' } }
    ];
    callbacks.folders();
    const reselectInit = await openPanel();
    const reselectA = await sendCollab(reselectInit.viewId, 'collab.selectRoot', { rootId: rootAOption.id });
    assert.equal(reselectA.ok, true);
    assert.deepEqual(reselectA.data.groups.map((/** @type {any} */ g) => g.name), ['RepoAGroup']);

    configuredDataDir = dataRoot2;
    callbacks.config({ affectsConfiguration: (/** @type {string} */ key) => key === 'extensor' || key === 'extensor.antigravityDataDir' });
    const data2Init = await openPanel();
    assert.notEqual(data2Init.viewId, reselectA.nextViewId);
    assert.equal(data2Init.context.status, 'ready');
    const data2Snap = await sendCollab(data2Init.viewId, 'collab.snapshot');
    assert.equal(data2Snap.ok, true);
    assert.deepEqual(data2Snap.data.groups, []);
    const data2Create = await sendCollab(data2Init.viewId, 'collab.createGroup', { name: 'Data2Only' });
    assert.equal(data2Create.ok, true);

    // Switching to a relative data dir must fail safely without writing to cwd or reading dataRoot2
    configuredDataDir = 'relative/bad-data-root';
    callbacks.config({ affectsConfiguration: (/** @type {string} */ key) => key === 'extensor' || key === 'extensor.antigravityDataDir' });
    const badDataInit = await openPanel();
    assert.equal(badDataInit.context.status, 'ready');
    const badDataSnap = await sendCollab(badDataInit.viewId, 'collab.snapshot');
    assert.equal(badDataSnap.ok, true);
    assert.equal(badDataSnap.data.context.status, 'unavailable');
    assert.equal(badDataSnap.data.context.error?.code, 'STORAGE_UNAVAILABLE');
    const badDataCreate = await sendCollab(badDataInit.viewId, 'collab.createGroup', { name: 'ShouldNotWrite' });
    assert.equal(badDataCreate.ok, false);

    // An explicit collaboration directory is independent of all usage directories.
    const change = (/** @type {string} */ name) => callbacks.config({
      affectsConfiguration: (/** @type {string} */ key) => key === 'extensor' || key === 'extensor.' + name
    });
    collaborationDataDir = dataRoot1;
    change('collaborationDataDir');
    const independent = posted.filter(m => m.type === 'collab.init').at(-1);
    assert.notEqual(independent.viewId, badDataInit.viewId);
    const original = await sendCollab(independent.viewId, 'collab.snapshot');
    assert.equal(original.data.groups[0].name, 'RepoAGroup');
    configuredDataDir = dataRoot2;
    change('antigravityDataDir');
    assert.equal(posted.filter(m => m.type === 'collab.init').at(-1).viewId, independent.viewId);
    assert.equal((await sendCollab(independent.viewId, 'collab.snapshot')).data.groups[0].name, 'RepoAGroup');

    collaborationDataDir = 'bad/relative';
    change('collaborationDataDir');
    const invalid = posted.filter(m => m.type === 'collab.init').at(-1);
    assert.equal((await sendCollab(invalid.viewId, 'collab.snapshot')).data.context.status, 'unavailable');
    assert.equal((await sendCollab(independent.viewId, 'collab.createGroup', { name: 'late' })).error.code, 'INVALID_VIEW');
    collaborationDataDir = '';
    change('collaborationDataDir');
    const fallback = posted.filter(m => m.type === 'collab.init').at(-1);
    assert.equal((await sendCollab(fallback.viewId, 'collab.snapshot')).data.groups[0].name, 'Data2Only');

    const beforeDisable = providerRef.collab;
    collaborationEnabled = false;
    change('collaborationEnabled');
    assert.equal(beforeDisable.viewId, undefined);
    posted.length = 0;
    callbacks.message({ type: 'ready' });
    callbacks.message({ protocol: 1, type: 'collab.createGroup', viewId: fallback.viewId,
      requestId: 'blocked', payload: { name: 'must-not-write' } });
    await setImmediate();
    assert.ok(!posted.some(m => m.type.startsWith('collab.')));
    collaborationEnabled = true;
    change('collaborationEnabled');
    const reopened = await openPanel();
    assert.notEqual(reopened.viewId, fallback.viewId);
    const reopenedSnapshot = await sendCollab(reopened.viewId, 'collab.snapshot');
    assert.deepEqual(reopenedSnapshot.data.groups.map((/** @type {any} */ g) => g.name), ['Data2Only']);
  } finally {
    await providerRef?.collab?.dispose?.();
    providerRef?.scanWorker?.dispose?.();
    providerRef?.dispose?.();
    await rm(base, { recursive: true, force: true });
  }
});
