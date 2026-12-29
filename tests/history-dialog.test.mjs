import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';

const { outputFiles } = buildSync({
  entryPoints: ['src/collaboration/host/history-dialog.ts'], platform: 'node', bundle: true,
  write: false, external: ['vscode'], format: 'cjs'
});

function fixture() {
  const state = { accept: false, title: '', detail: '', action: '', commands: 0 };
  const uri = { scheme: 'file', fsPath: '' };
  const vscode = {
    window: {
      async showWarningMessage(/** @type {string} */ title, /** @type {{modal: boolean, detail: string}} */ options,
        /** @type {string} */ action) {
        assert.equal(options.modal, true);
        Object.assign(state, { title, detail: options.detail, action });
        return state.accept ? action : undefined;
      }
    },
    Uri: { file(/** @type {string} */ path) { uri.fsPath = path; return uri; } },
    commands: {
      async executeCommand(/** @type {string} */ command, /** @type {unknown} */ folder,
        /** @type {object} */ options) {
        assert.equal(command, 'vscode.openFolder');
        assert.equal(folder, uri);
        assert.deepEqual({ ...options }, { forceNewWindow: true });
        state.commands++;
      }
    }
  };
  const module = { exports: /** @type {typeof import('../src/collaboration/host/history-dialog')} */ ({}) };
  runInNewContext(outputFiles[0].text, {
    module, require(/** @type {string} */ id) { assert.equal(id, 'vscode'); return vscode; }
  });
  return { state, uri, dialogs: module.exports.historyDialogs };
}

test('opening a history folder requires a separate action and preserves the local path and workspace trust', async () => {
  const { dialogs, state, uri } = fixture();
  const source = 'D:\\开发\\API #3%';
  assert.equal(await dialogs.confirm({ action: 'open', source, language: 'zh-CN' }), false);
  assert.match(state.action, /新窗口/);
  assert.ok(state.detail.includes(source));
  state.accept = true;
  assert.equal(await dialogs.confirm({ action: 'open', source, language: 'en' }), true);
  assert.match(state.action, /new window/i);
  assert.ok(state.detail.includes(source));
  assert.equal(state.commands, 0);
  await dialogs.openFolder(source);
  assert.equal(uri.fsPath, source);
  assert.equal(state.commands, 1);
});

test('preview asks for local viewing only and identifies both projects in either language', async () => {
  const { dialogs, state } = fixture();
  const preview = { action: /** @type {const} */ ('preview'), source: '/old/app', target: '/new/app' };
  assert.equal(await dialogs.confirm({ ...preview, language: 'zh-CN' }), false);
  assert.match(state.action, /查看/);
  assert.match(state.detail, /来源项目的本地对话.*关闭或刷新列表.*切换来源后需要重新确认/);
  assert.match(state.detail, /不会自动共享.*加入协作组/);
  state.accept = true;
  assert.equal(await dialogs.confirm({ ...preview, language: 'en' }), true);
  assert.match(state.action, /view/i);
  assert.match(state.detail, /current project/i);
  assert.match(state.detail, /source project.*close or refresh.*switch sources/i);
  assert.match(state.detail, /not .*share.*group/i);
  assert.ok(state.detail.includes(preview.source) && state.detail.includes(preview.target));
  assert.equal(state.commands, 0);
});

test('cross-project confirmation separates metadata from the explanation and never grants access', async () => {
  const { dialogs, state } = fixture();
  const join = {
    action: /** @type {const} */ ('join'), source: '/archive/\u202eapp', target: '/current/\u2066app',
    tool: /** @type {const} */ ('antigravity-app'), identityLabel: '120a6b62421a',
    group: 'Team\u2028fake\u2029label', title: 'Update\r\nTarget\u0085override\u0000'
  };
  assert.equal(await dialogs.confirm({ ...join, language: 'en' }), false);
  assert.match(state.detail, /profile/i);
  assert.match(state.detail, /not .*share/i);
  assert.match(state.detail, /no .*access/i);
  state.accept = true;
  assert.equal(await dialogs.confirm({ ...join, language: 'zh-CN' }), true);
  assert.match(state.detail, /只关联.*档案/);
  assert.match(state.detail, /Antigravity.*120a6b62421a/);
  assert.match(state.detail, /不会自动共享/);
  assert.match(state.detail, /不.*授予.*权限/);
  assert.doesNotMatch(state.title + state.action, /archive|current|Team|Update/);
  for (const value of ['/archive/', '/current/', 'Team', 'Update']) assert.ok(state.detail.includes(value));
  assert.doesNotMatch(state.detail.replaceAll('\n', ''), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  assert.doesNotMatch(state.detail, /\n(?:Target|fake|label)/);
  assert.equal(await dialogs.confirm({ ...join, previousGroup: 'Group A', language: 'zh-CN' }), true);
  assert.match(state.action, /换组/);
  assert.match(state.detail, /原协作组.*Group A/);
  assert.match(state.detail, /退出原协作组.*许可.*撤销/);
  assert.doesNotMatch(state.detail, /只关联/);
  assert.equal(state.commands, 0);
});
