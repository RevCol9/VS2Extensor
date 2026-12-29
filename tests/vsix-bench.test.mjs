import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { readUsageSnapshot } from '../src/provider';
import { discoverHistory, readHistory } from '../src/collaboration/adapters/history';
import { ownWindowsFixture } from './fixtures/windows-owner.mjs';

const require = createRequire(import.meta.url);
const { waitForScan, measureSampleS, seedHistory } = require('./vscode/vsix-bench.cjs');
const { outputFiles } = buildSync({
  entryPoints: ['tests/vscode/vsix-host.ts'], bundle: true, platform: 'node',
  external: ['vscode'], format: 'cjs', write: false, logLevel: 'silent'
});
const module = { exports: /** @type {typeof import('./vscode/vsix-host')} */ ({}) };
runInNewContext(outputFiles[0].text, {
  module, require: (/** @type {string} */ id) => id === 'vscode' ? {} : require(id)
});
const { scanRecord } = module.exports;

/** @template T @param {string} _label @param {() => T | Promise<T>} probe */
async function wait(_label, probe) {
  const result = await probe();
  assert.ok(result, 'expected a new scan');
  return result;
}

test('M11 pre-install fixtures expose only the two visible messages from each selected tool', async t => {
  // Windows TEMP can be a short path while the native workspace picker returns the full path.
  const staging = resolve('.vscode-test');
  await mkdir(staging, { recursive: true });
  const root = await mkdtemp(join(await realpath(staging), 'extensor-prior-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const homes = {
    codex: join(root, 'codex'), 'claude-code': join(root, 'claude'),
    'antigravity-app': join(root, 'desktop'), agy: join(root, 'cli')
  };
  const originals = seedHistory(homes, cwd);
  await ownWindowsFixture(root);
  const signal = new AbortController().signal;
  for (const tool of /** @type {const} */ (['codex', 'claude-code', 'antigravity-app', 'agy'])) {
    const scope = { home: homes[tool], root: cwd, workspaceFolders: [{ path: cwd }] };
    const { entries } = await discoverHistory(tool, scope, signal);
    assert.equal(entries.length, 1, tool);
    assert.equal(entries[0].issue, undefined, tool);
    const page = await readHistory(entries[0], scope, 0, signal);
    assert.deepEqual(page?.messages, [
      { role: 'user', text: 'VSIX private question ' + tool },
      { role: 'assistant', text: 'Review API limits. Private note.' }
    ], tool);
  }
  originals.verifyOriginal();
});

test('P03 the real Sample S cache supplies 100 hits on scope refresh and none on the forced command', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-p03-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = join(root, 'desktop');
  const codexDataDirectory = join(root, 'codex-s');
  const cwd = join(root, 'root-s');
  await Promise.all([join(dataDirectory, 'conversations'), join(codexDataDirectory, 'sessions'), cwd]
    .map(path => mkdir(path, { recursive: true })));
  const db = new DatabaseSync(join(dataDirectory, 'conversations', 'desktop.db'));
  try {
    db.exec('CREATE TABLE steps(idx, metadata); CREATE TABLE gen_metadata(idx, data);' +
      "INSERT INTO gen_metadata VALUES(1, X'0A0422021005')");
  } finally {
    db.close();
  }
  const rows = Array.from({ length: 100 }, (_, i) => JSON.stringify({
    type: 'token_usage_record', timestamp: '2026-01-01T00:00:00Z',
    payload: { model: i % 2 ? 'o4-mini' : 'gpt-5-codex',
      usage: { input_tokens: 100, cached_input_tokens: 300, output_tokens: 50 } }
  }));
  await Promise.all(Array.from({ length: 100 }, (_, i) => {
    const meta = JSON.stringify({ type: 'session_meta', payload: { id: 'codex-' + i, cwd } });
    return writeFile(join(codexDataDirectory, 'sessions', 's' + i + '.jsonl'), [meta, ...rows, ''].join('\n'));
  }));

  const claudeDataDirectory = join(root, 'claude');
  const source = seedHistory({
    codex: join(root, 'codex-history'), 'claude-code': claudeDataDirectory,
    'antigravity-app': dataDirectory, agy: join(root, 'cli')
  }, cwd);
  /** @type {ReturnType<typeof scanRecord>[]} */
  const scans = [];
  async function scan(/** @type {boolean} */ force) {
    const result = await readUsageSnapshot({
      dataDirectory, codexDataDirectory, claudeDataDirectory,
      includeCli: false, includeClaude: true, scope: 'current', workspaceFolders: [cwd], force
    });
    scans.push(scanRecord(result));
  }
  const harness = {
    wait,
    async hostCall(/** @type {string} */ action, /** @type {{command?: string}} */ extra = {}) {
      if (action === 'metrics') return { scanCount: scans.length, lastScan: scans.at(-1) };
      assert.equal(action, 'executeCommand');
      assert.equal(extra.command, 'extensor.refresh');
      await scan(true);
    }
  };
  const frame = { async click(/** @type {string} */ selector) {
    if (selector === '[data-scope="current"]') await scan(false);
    else assert.ok(['#tab-stats', '#tab-sessions'].includes(selector));
  } };
  await scan(false);
  await waitForScan(harness, 0, 'cold', 10_000);
  const report = await measureSampleS(harness, frame, codexDataDirectory);
  assert.equal(scans.length, 3);
  assert.equal(report.sampleSWarmCacheHits, 100);
  source.verifyOriginal();
  assert.equal(report.sampleSWarmScanMs, scans[1].durationMs);
  assert.equal(report.sampleSForcedScanMs, scans[2].durationMs);
});

test('P03 rejects failures, overlapping scans, stale data, incorrect samples and cache misses', async () => {
  const sample = {
    ok: true, healthy: true, scope: 'current', totalRecords: 10_001, codexRecords: 10_000,
    totalRequests: 10_000, totalTokens: 1_500_000, cacheHits: 100, durationMs: 50
  };
  for (const change of [
    { ok: false }, { healthy: false }, { scope: 'all' }, { totalRecords: 10_000 }, { codexRecords: 9_999 },
    { totalRequests: 0 }, { totalTokens: 0 }, { cacheHits: 99 }, { cacheHits: 0 }, { durationMs: NaN }
  ]) {
    const hostCall = async () => ({ scanCount: 2, lastScan: { ...sample, ...change } });
    await assert.rejects(waitForScan({ wait, hostCall }, 1, 'warm', 10_000, 100), /warm:/);
  }
  const hostCall = async () => ({ scanCount: 3, lastScan: sample });
  await assert.rejects(waitForScan({ wait, hostCall }, 1, 'warm', 10_000, 100), /overlapping scans/);
  await assert.rejects(waitForScan({ wait, hostCall }, 2, 'forced', 10_000), /cached files/);
});
