import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { listFiles, PackageManager } from '@vscode/vsce';

const allowed = [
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
