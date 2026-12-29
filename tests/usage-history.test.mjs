import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ScanWorkerClient } from '../src/worker/client';
import { readUsageSnapshot } from '../src/provider';
import { ProviderRegistry } from '../src/providers/registry';
import { providerUsage } from '../src/providers/history';

/** @typedef {import('../src/worker/types').WorkerScanOptions} Options */
/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-s02-'));
  const client = new ScanWorkerClient(join(process.cwd(), 'dist/scan-worker.cjs'));
  t.after(async () => {
    client.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const codex = join(root, 'codex');
  const claude = join(root, 'claude');
  const sessions = join(codex, 'sessions');
  const projects = join(claude, 'projects');
  const workspace = join(root, 'repo');
  await mkdir(sessions, { recursive: true });
  await mkdir(projects, { recursive: true });
  /** @param {number} tokens */
  const writeClaude = tokens => writeFile(join(projects, 'trace.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: 'c', cwd: workspace, timestamp: new Date().toISOString(),
    message: { model: 'claude', usage: { input_tokens: tokens, output_tokens: 5 } }
  }));
  await writeClaude(20);
  await writeFile(join(sessions, 'trace.jsonl'), [
    { type: 'session_meta', payload: { id: 's', cwd: workspace } },
    { type: 'token_usage_record', timestamp: new Date().toISOString(),
      payload: { model: 'codex', usage: { input_tokens: 10, output_tokens: 5 } } }
  ].map(row => JSON.stringify(row)).join('\n'));
  /** @type {Options} */
  const options = { dataDirectory: join(root, 'missing'), codexDataDirectory: codex,
    claudeDataDirectory: claude, includeCli: false, workspaceFolders: [workspace], scope: 'current' };
  /** @param {Options} [overrides] */
  async function scan(overrides) {
    const value = await client.scan({ ...options, ...overrides });
    if (!value.ok) assert.fail(value.message);
    return value;
  }
  return { client, root, sessions, projects, scan, writeClaude, options };
}

test('F13 scan workers exclude sibling usage before saving current workspace history', async t => {
  const { projects, root, scan } = await fixture(t);
  await writeFile(join(projects, 'other.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: 'other', cwd: join(root, 'repo') + '/../other',
    message: { model: 'outside', usage: { input_tokens: 60 } }
  }));
  const current = await scan();
  assert.equal(current.data.totalTokens, 40);
  assert.equal(current.unattributedRecords, 1);
  await rename(projects, projects + '-offline');
  assert.equal((await scan()).data.totalTokens, 40);
  await rename(projects + '-offline', projects);
  const global = await scan({ scope: 'all' });
  assert.equal(global.data.totalTokens, 100);
  assert.equal(global.unattributedRecords, 1);
});

test('S02 real scans keep only the failing source, then recover and accept a genuine empty result', async t => {
  const { sessions, projects, scan, writeClaude } = await fixture(t);
  const good = await scan();
  assert.equal(good.data.totalTokens, 40);
  await rename(sessions, sessions + '-offline');
  await writeClaude(30);
  const stale = await scan({ force: true });
  assert.equal(stale.data.totalTokens, 50);
  assert.equal(stale.data.totalRequests, 2);
  assert.equal(stale.totalRecords, 2);
  assert.equal(stale.data.ranges?.today.totalTokens, 50);
  assert.deepEqual(stale.providers.map(p => [p.status, p.recordCount]),
    [['error', 0], ['warning', 1], ['ok', 1]]);
  assert.equal(stale.providers[1].lastSuccessAtMs, good.providers[1].lastSuccessAtMs);
  assert.ok(stale.providers[1].stale);
  assert.ok(stale.providers[1].lastSuccessAtMs);
  assert.ok(!stale.providers[2].stale);
  assert.ok(!('history' in stale));

  await rename(projects, projects + '-offline');
  await writeFile(projects, 'not a directory');
  const failed = await scan();
  assert.equal(failed.data.totalTokens, 50);
  assert.equal(failed.providers.filter(p => p.stale).length, 2);
  assert.equal(failed.providers[1].lastSuccessAtMs, stale.providers[1].lastSuccessAtMs);
  await rm(projects);
  await rename(projects + '-offline', projects);
  await rename(sessions + '-offline', sessions);
  const recovered = await scan();
  assert.equal(recovered.data.totalTokens, 50);
  assert.ok(recovered.providers.every(p => !p.stale));
  await rm(join(sessions, 'trace.jsonl'));
  assert.equal((await scan()).data.totalTokens, 35);
  await rename(sessions, sessions + '-offline');
  assert.equal((await scan()).data.totalTokens, 35);
});

test('S02 changing roots, scope, directories or enabled sources cannot resurrect unrelated usage', async t => {
  const { root, sessions, scan, options } = await fixture(t);
  for (const overrides of [
    { workspaceFolders: [join(root, 'other')] }, { scope: /** @type {const} */ ('all') },
    { codexDataDirectory: join(root, 'other-codex') }, { includeCodex: false }
  ]) {
    assert.equal((await scan()).data.totalTokens, 40);
    await rename(sessions, sessions + '-offline');
    const switched = await scan(overrides);
    assert.equal(switched.data.totalTokens, overrides.workspaceFolders ? 0 : 25);
    assert.ok(switched.providers.every(p => !p.stale));
    assert.equal((await scan(options)).data.totalTokens, 25);
    await rename(sessions + '-offline', sessions);
  }
});

test('S02 a failed first scan is unavailable, and a cancelled scan never seeds the next one', async t => {
  const { client, sessions, options } = await fixture(t);
  const onlyCodex = { ...options, includeClaude: false };
  const pending = client.scan(onlyCodex);
  client.cancel();
  const cancelled = await pending;
  assert.ok(!cancelled.ok && cancelled.code === 'WORKER_CANCELLED');
  await rename(sessions, sessions + '-offline');
  const missing = await client.scan(onlyCodex);
  assert.equal(missing.ok, false);
  await mkdir(sessions);
  const empty = await client.scan(onlyCodex);
  assert.ok(empty.ok && empty.data.totalRequests === 0);
  assert.ok(!empty.providers.find(p => p.providerId === 'codex')?.stale);
});

test('S02 changing one source preserves the other source and its scoped counts', async t => {
  const { sessions, scan, root } = await fixture(t);
  await writeFile(join(sessions, 'other.jsonl'), [
    { type: 'session_meta', payload: { id: 'outside', cwd: join(root, 'outside') } },
    { type: 'token_usage_record', payload: { model: 'outside', usage: { input_tokens: 100 } } }
  ].map(row => JSON.stringify(row)).join('\n'));
  const good = await scan();
  assert.equal(good.data.totalTokens, 40);
  await rename(sessions, sessions + '-offline');
  const stale = await scan({ includeClaude: false });
  assert.equal(stale.totalRecords, 2);
  assert.equal(stale.unattributedRecords, 1);
  assert.equal(stale.data.totalTokens, 15);
  assert.deepEqual(stale.data.sources, good.data.sources.filter(row => row.label === 'Codex'));
  assert.deepEqual(stale.data.models.map(row => row.model), ['codex']);
  assert.ok(stale.providers.find(p => p.providerId === 'codex')?.stale);
});

test('Codex turn_aborted survives trusted history fallback without retaining session or error text', () => {
  const history = new Map();
  const keys = new Map([['codex', 'key']]);
  const scope = { mode: /** @type {const} */ ('all'), workspaceFolders: [] };
  const source = { providerId: 'codex', label: 'Codex', startedAtMs: 1, durationMs: 1 };
  const row = { agent: 'codex', sessionId: 'private-session', error: 'private-error', model: 'model',
    timestampMs: 1, inputTokens: 5, cacheReadTokens: 0, outputTokens: 1, status: /** @type {const} */ ('error') };
  providerUsage({ ...source, ok: true, records: [
    { ...row, id: 'private-first', aborted: true }, { ...row, id: 'private-second' }
  ] }, history, keys, 2, scope);
  const stale = providerUsage({ ...source, ok: false, error: 'offline' }, history, keys, 3, scope);
  assert.ok(stale.stale);
  assert.deepEqual(stale.parts[0].records.map(record => [record.status, record.aborted]),
    [['error', true], ['error', undefined]]);
  assert.doesNotMatch(JSON.stringify(stale.parts[0].records), /private/);
});

test('compact worker history preserves labels, ordering and full precision across a worker boundary', () => {
  const source = { providerId: 'codex', label: 'Codex', startedAtMs: 1, durationMs: 1 };
  const scope = { mode: /** @type {const} */ ('all'), workspaceFolders: [] };
  const keys = new Map([['codex', 'key']]);
  const history = new Map();
  /** @type {import('../src/model/usage').UsageRecord[]} */
  const records = Array.from({ length: 10_000 }, (_, i) => ({
    id: 'private-id-' + i, sessionId: 'private-session', gitBranch: 'private-branch',
    agent: 'codex', model: i % 2 ? '多语言模型' : '__proto__',
    projectName: i % 3 ? 'codex' : undefined,
    projectPath: i % 2 ? '/example/path' : undefined,
    timestampMs: 1_800_000_000_000 + i, inputTokens: 2 ** 33 + i,
    cacheReadTokens: i + 0.25, outputTokens: i,
    status: i % 2 ? 'ok' : 'error',
    ...(i % 4 === 0 ? { aborted: true } : {})
  }));
  providerUsage({ ...source, ok: true, records }, history, keys, 2, scope);
  const { data } = history.get('key');
  assert.ok(data instanceof SharedArrayBuffer);
  assert.ok(data.byteLength < 50 * records.length);
  assert.ok(!Buffer.from(data).includes('private-'));
  const offline = providerUsage({ ...source, ok: false, error: 'offline' }, structuredClone(history), keys, 3, scope);
  assert.deepEqual(offline.parts[0].records, records.map(row => ({
    agent: row.agent, model: row.model, projectName: row.projectName || row.projectPath,
    timestampMs: row.timestampMs, inputTokens: row.inputTokens, cacheReadTokens: row.cacheReadTokens,
    outputTokens: row.outputTokens, status: row.status, ...(row.aborted ? { aborted: true } : {})
  })));
});

test('S02 warning results never replace a complete source or freeze relative time ranges', async t => {
  const now = new Date(2026, 4, 2, 12).getTime();
  t.mock.timers.enable({ apis: ['Date'], now });
  const row = { id: 'r', sessionId: 's', timestampMs: now, agent: 'codex',
    inputTokens: 12, cacheReadTokens: 0, outputTokens: 0, model: 'a', status: /** @type {const} */ ('ok') };
  let partial = false;
  t.mock.method(ProviderRegistry.prototype, 'scan', async () => {
    const records = partial ? [{ ...row, inputTokens: 6 }] : [row];
    return { durationMs: 1, records, results: [{ ok: true, providerId: 'codex', label: 'Codex',
      records, startedAtMs: Date.now(), durationMs: 0, warning: partial ? 'partial' : undefined }] };
  });
  const history = new Map();
  const read = () => readUsageSnapshot({ scope: 'all' }, history);
  await read();
  partial = true;
  t.mock.timers.tick(86_400_000);
  const next = await read();
  assert.ok(next.ok);
  assert.equal(next.data.totalTokens, 12);
  assert.equal(next.data.ranges?.today.totalTokens, 0);
  assert.equal(next.data.ranges?.['7d'].totalTokens, 12);
  assert.equal(next.providers[0].lastSuccessAtMs, now);
  t.mock.timers.tick(7 * 86_400_000);
  const later = await read();
  assert.ok(later.ok);
  assert.equal(later.data.ranges?.['7d'].totalTokens, 0);
  assert.equal(later.data.totalTokens, 12);
});
