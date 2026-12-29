import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { win32 } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';

test('native Claude Code dialogs preserve the selected executable and stop before launch on cancel', async () => {
  const { outputFiles } = buildSync({
    entryPoints: ['src/collaboration/host/claude-terminal.ts'], platform: 'node', bundle: true, write: false,
    external: ['vscode', '../adapters/codex-file'], format: 'cjs'
  });
  const file = 'C:\\工具\\claude.exe';
  const rootFsPath = 'C:\\项目\\example';
  const binding = { id: 'bound', adapterId: 'claude-code', environmentId: 'local:win32',
    installationId: 'synthetic', nativeAgentId: null, nativeSessionId: randomUUID() };
  let language = 'en';
  let detail = '';
  let action = '';
  const vscode = {
    env: { language: 'zh-CN' },
    workspace: { isTrusted: true, getConfiguration: () => ({
      inspect: () => ({ globalValue: file }), get: () => language
    }) },
    window: {
      showWarningMessage(/** @type {string} */ _title, /** @type {{modal:boolean,detail:string}} */ options,
        /** @type {string} */ confirm) {
        assert.equal(options.modal, true);
        detail = options.detail;
        action = confirm;
      },
      createTerminal: () => assert.fail()
    }
  };
  const module = { exports: /** @type {typeof import('../src/collaboration/host/claude-terminal')} */ ({}) };
  const require = createRequire(import.meta.url);
  runInNewContext(outputFiles[0].text, {
    module, process: { platform: 'win32', arch: 'x64', env: { CLAUDE_CONFIG_DIR: 'C:\\synthetic' } },
    require: (/** @type {string} */ key) => key === 'vscode' ? vscode
      : key === 'node:path' ? win32
      : key === '../adapters/codex-file' ? { canonical: String }
      : key === 'node:fs' ? { createReadStream: () => assert.fail() }
      : key === 'node:fs/promises' ? { realpath: String, stat: () => ({ size: 328540832 }) }
      : require(key)
  });
  const launch = module.exports.claudeLauncher('relay');
  const active = /** @type {import('../src/collaboration/host/handlers').ActiveProjectBinding} */ ({ rootFsPath });
  const open = () => launch(active, binding, new AbortController().signal, async () => assert.fail(),
    () => assert.fail(), 'owner');
  assert.equal(await open(), false);
  assert.equal(action, 'Open Claude Code terminal');
  for (const label of [file, rootFsPath, binding.nativeSessionId]) assert.ok(detail.includes(label));
  assert.match(detail, /model/);
  assert.match(detail, /Subagents/);
  language = 'auto';
  assert.equal(await open(), false);
  assert.equal(action, '打开 Claude Code 终端');
});
