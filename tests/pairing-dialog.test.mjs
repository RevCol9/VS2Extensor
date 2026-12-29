import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import * as pipe from '../src/collaboration/adapters/local-pipe';

const { outputFiles } = buildSync({
  entryPoints: ['src/collaboration/host/pairing-dialog.ts'], platform: 'node', bundle: true, write: false,
  external: ['vscode', '../adapters/local-pipe', './claude-terminal', '../adapters/claude-file'], format: 'cjs'
});
const previous = '019bf87c-c342-79a8-8a01-099dfe23b103';
const id = '019bf87c-c342-79a8-8a01-66d009387001';
const name = 'backend';

/** @param {import('node:test').TestContext} t */
async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'extensor-picker-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  const home = join(dir, 'home');
  const day = join(home, 'sessions', '2026', '12', '20');
  await Promise.all([mkdir(root), mkdir(day, { recursive: true })]);
  /** @param {string} thread @param {string} source @param {string} cwd */
  async function session(thread, source, cwd) {
    const file = join(day, 'rollout-2026-12-20T03-45-00-' + thread + '.jsonl');
    await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { source, id: thread, cwd } }) +
      '\n{"content":"PRIVATE-CHAT-BODY"}\n');
    return file;
  }
  await session(previous, 'vscode', root);
  const file = await session(id, 'cli', root);
  const target = { root, name, adapterId: /** @type {const} */ ('codex'), sessionId: 's1', previous, revoke: false };
  const abort = new AbortController();
  const state = {
    claude: false, available: true, selected: '',
    language: 'zh-CN', pickerTitle: '', hint: '', fileTitle: '', action: '',
    pick: id.slice(-12), manual: '', detail: '', confirmed: true, cancelled: false,
    picks: 0, scans: 0, checks: 0, items: /** @type {{ label: string, description?: string, detail?: string }[]} */ ([]),
    beforeConfirm: async () => {},
    discovery: pipe.discoverCodexSessions
  };
  const vscode = {
    workspace: { isTrusted: true, getConfiguration: () => ({ get: () => state.language }) },
    env: { remoteName: '', language: 'en-US' }, Uri: { file: String },
    CancellationTokenSource: class { token = {}; cancel() { state.cancelled = true; } dispose() {} },
    window: {
      async showQuickPick(/** @type {Promise<typeof state.items>} */ items,
        /** @type {{title: string, placeHolder: string}} */ options) {
        state.pickerTitle = options.title;
        state.hint = options.placeHolder;
        state.picks++;
        state.items = await items;
        return state.items.find(item => item.label.includes(state.pick));
      },
      async showOpenDialog(/** @type {{defaultUri:string,title:string}} */ options) {
        state.fileTitle = options.title;
        assert.equal(options.defaultUri, join(home, state.claude ? 'projects' : 'sessions'));
        return state.manual ? [{ scheme: 'file', fsPath: state.manual }] : undefined;
      },
      async showWarningMessage(/** @type {string} */ title, /** @type {{detail:string}} */ options,
        /** @type {string} */ action) {
        assert.ok(title.includes(action));
        state.action = action;
        state.detail = options.detail;
        await state.beforeConfirm();
        return state.confirmed ? action : undefined;
      }
    }
  };
  const transport = {
    /** @param {Parameters<typeof pipe.discoverCodexSessions>} args */
    discoverCodexSessions(...args) { state.scans++; return state.discovery(...args); },
    /** @param {Parameters<typeof pipe.pairCodexFile>} args */
    pairCodexFile(...args) { state.checks++; return pipe.pairCodexFile(...args); }
  };
  const module = { exports: /** @type {typeof import('../src/collaboration/host/pairing-dialog')} */ ({}) };
  const require = createRequire(import.meta.url);
  runInNewContext(outputFiles[0].text, {
    module, AbortController, process: { platform: process.platform, env: { CODEX_HOME: home } },
    require: (/** @type {string} */ key) => key === 'vscode' ? vscode
      : key === './claude-terminal' ? { claudeHome: () => home, claudeAvailable: async () => state.available }
      : key === '../adapters/claude-file' ? {
        async pairClaudeFile(/** @type {string} */ project, /** @type {string} */ dir, /** @type {string} */ path) {
          assert.equal(project, root);
          assert.equal(dir, home);
          state.selected = path;
          return { nativeSessionId: id, adapterId: 'claude-code' };
        }
      } : key === '../adapters/local-pipe' ? transport : require(key)
  });
  const approve = module.exports.pairingDialog(resolve('dist/pairing-worker.cjs'));
  return { state, target, abort, file, vscode, session, open: () =>
    approve(state.claude ? { ...target, adapterId: 'claude-code' } : target, abort.signal) };
}

test('native pairing dialogs follow the selected language and preserve identifiers and names', async t => {
  const { state, target, open, vscode } = await setup(t);
  target.name = '原线程 Backend';
  state.language = 'auto';
  state.confirmed = false;
  assert.equal(await open(), undefined);
  assert.match(state.pickerTitle, /Codex root session/);
  assert.match(state.hint, /online/);
  assert.match(state.items.find(item => item.label.includes('VS Code'))?.description ?? '', /Currently paired/);
  assert.equal(state.action, 'Replace pairing');
  for (const value of [target.name, target.root, id, previous]) assert.ok(state.detail.includes(value));
  assert.match(state.detail, /does not start Codex/);
  assert.equal(state.checks, 0);
  state.pick = 'Choose a session file';
  assert.equal(await open(), undefined);
  assert.match(state.fileTitle, /Codex root session file/);
  vscode.env.language = 'zh-CN';
  state.language = 'en';
  state.claude = true;
  state.manual = join(target.root, id + '.jsonl');
  assert.equal(await open(), undefined);
  assert.match(state.fileTitle, /Claude Code root session file/);
  assert.match(state.detail, /does not start Claude Code/);
  assert.equal(state.selected, '');
  target.revoke = true;
  state.confirmed = true;
  assert.equal(await open(), 'revoke');
  assert.equal(state.action, 'Unpair');
  state.language = 'auto';
  assert.equal(await open(), 'revoke');
  assert.equal(state.action, '解除绑定');
});

test('M08-06 Claude reads only the confirmed file and permits unpairing without the executable', async t => {
  const { state, target, open } = await setup(t);
  state.claude = true;
  assert.equal(await open(), undefined);
  state.manual = join(target.root, 'not-an-id.jsonl');
  await assert.rejects(open());
  state.manual = join(target.root, id + '.jsonl');
  state.confirmed = false;
  assert.equal(await open(), undefined);
  assert.ok(state.detail.includes(id) && state.detail.includes(previous));
  assert.equal(state.selected, '');
  state.confirmed = true;
  const result = await open();
  assert.ok(result && result !== 'revoke' && result.adapterId === 'claude-code');
  assert.equal(state.selected, state.manual);
  state.available = false;
  assert.equal(await open(), undefined);
  target.revoke = true;
  assert.equal(await open(), 'revoke');
  assert.equal(state.scans + state.checks + state.picks, 0);
});

test('M08-01 picks one root, names the existing binding and verifies the file again after approval', async t => {
  const h = await setup(t);
  const source = await h.open();
  assert.ok(source && source !== 'revoke');
  assert.equal(source.nativeSessionId, id);
  assert.equal(h.state.items.length, 3);
  assert.match(h.state.items.find(item => item.label.includes('VS Code'))?.description ?? '', /当前绑定/);
  assert.ok(h.state.detail.includes(previous) && h.state.detail.includes(id) && h.state.detail.includes(h.target.root));
  assert.doesNotMatch(JSON.stringify(h.state.items) + h.state.detail, /PRIVATE-CHAT-BODY/);
  h.state.beforeConfirm = async () => { await h.session(id, 'cli', tmpdir()); };
  await assert.rejects(h.open());
  assert.equal(h.state.checks, 2);
});

test('M08-01 failed or partial discovery keeps the independent file picker and never implies acceptance', async t => {
  const { state, file, open, target } = await setup(t);
  state.discovery = async () => { throw Error('discovery failed'); };
  state.pick = '手动选择';
  assert.equal(await open(), undefined);
  assert.match(state.items[0].detail ?? '', /不可用/);
  state.discovery = async () => ({ candidates: [], incomplete: true });
  state.manual = file;
  const source = await open();
  assert.ok(source && source !== 'revoke' && source.nativeSessionId === id);
  assert.match(state.items[0].detail ?? '', /不完整/);
  state.discovery = async () => ({ candidates: [], incomplete: false });
  state.pick = 'cancel';
  assert.equal(await open(), undefined);
  assert.match(state.items[0].detail ?? '', /未找到/);
  state.pick = '手动选择';
  state.confirmed = false;
  assert.equal(await open(), undefined);
  assert.equal(state.checks, 1);
  target.revoke = true;
  state.confirmed = true;
  assert.equal(await open(), 'revoke');
  assert.equal(state.scans, 4);
});

test('M08-01 blocks remote and untrusted discovery and cancels the active scan on a project change', async t => {
  const { vscode, open, abort, state } = await setup(t);
  vscode.env.remoteName = 'ssh-remote';
  assert.equal(await open(), undefined);
  vscode.env.remoteName = '';
  vscode.workspace.isTrusted = false;
  assert.equal(await open(), undefined);
  assert.equal(state.scans, 0);
  vscode.workspace.isTrusted = true;
  state.discovery = async (_worker, _root, _home, signal) => {
    abort.abort();
    assert.ok(signal.aborted);
    return undefined;
  };
  state.pick = '手动选择';
  assert.equal(await open(), undefined);
  assert.equal(state.picks, 1);
  assert.ok(state.cancelled);
  assert.equal(state.checks, 0);
});
