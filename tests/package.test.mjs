import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { listFiles, PackageManager } from '@vscode/vsce';

const allowed = [
  'package.nls.json', 'package.nls.zh-cn.json',
  'package.json', 'README.md', 'CHANGELOG.md', 'SECURITY.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
  'vendor/agy-core/LICENSE', 'media/activity.svg', 'media/icon.png', 'dist/extension.cjs', 'dist/scan-worker.cjs',
  'dist/collaboration-worker.cjs', 'dist/pairing-worker.cjs', 'dist/context-mcp.cjs'
].sort();

/** @param {string} cwd */
async function checkFiles(cwd) {
  const files = await listFiles({ cwd, packageManager: PackageManager.None });
  files.sort();
  assert.ok(files.length === allowed.length && files.every((name, i) => name === allowed[i]),
    'VSIX input list differs from the allowed set');
  const root = await realpath(cwd);
  for (const file of allowed) {
    const path = join(root, file);
    assert.ok((await lstat(path)).isFile() && await realpath(path) === path, 'Unexpected link: ' + file);
  }
}

test('v0.6 module controls have safe defaults and every manifest label is translated', async () => {
  const [manifest, en, zh] = await Promise.all(['package.json', 'package.nls.json', 'package.nls.zh-cn.json']
    .map(async file => JSON.parse(await readFile(file, 'utf8'))));
  const config = manifest.contributes.configuration.properties;
  for (const key of ['usageEnabled', 'collaborationEnabled', 'includeAntigravity']) {
    assert.equal(config['extensor.' + key].default, true);
  }
  assert.equal(config['extensor.collaborationDataDir'].default, '');
  assert.equal(config['extensor.collaborationDataDir'].scope, 'machine');
  assert.equal(config['extensor.language'].default, 'zh-CN');
  const keys = [...JSON.stringify(manifest).matchAll(/%([\w.]+)%/g)].map(match => match[1]);
  assert.ok(keys.includes('collaborationDataDir') && keys.includes('usageEnabled'));
  for (const language of [en, zh]) {
    assert.deepEqual(Object.keys(language).sort(), [...new Set(keys)].sort());
    for (const key of keys) assert.ok(language[key].trim());
  }
});

test('only trusted workspaces can override local usage data directories', async () => {
  const manifest = JSON.parse(await readFile('package.json', 'utf8'));
  const trust = manifest.capabilities.untrustedWorkspaces;
  assert.equal(trust.supported, 'limited');
  for (const key of ['extensor.antigravityDataDir', 'extensor.codexDataDir', 'extensor.claudeDataDir']) {
    assert.equal(manifest.contributes.configuration.properties[key].scope, 'machine-overridable', key);
    assert.ok(trust.restrictedConfigurations?.includes(key), `Restricted Mode must ignore workspace overrides of ${key}`);
  }
});

test('S01 local VSIX inputs match the release list', () => checkFiles(process.cwd()));

test('S01 VSIX excludes local data even inside published directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-vsix-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of [...allowed, '.vscodeignore']) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await copyFile(name, path);
  }
  for (const name of [
    'profile/plugin_data/extensor/collaboration/v1/p/state.sqlite',
    'profile/sessions/rollout-demo.jsonl', 'profile/plugin_data/extensor/codex-usage-cache.json',
    '.private/.env', 'media/secret.txt', 'dist/other.cjs', 'vendor/agy-core/cache', 'unknown'
  ]) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'synthetic');
  }
  await checkFiles(root);
});
