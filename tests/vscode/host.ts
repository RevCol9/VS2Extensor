import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';
import { canonical } from '../../src/collaboration/adapters/codex-file';
import { discoverCodexSessions, pairCodexFile } from '../../src/collaboration/adapters/local-pipe';
import { pairingDialog } from '../../src/collaboration/host/pairing-dialog';
import { formatHandoffPayload } from '../../src/collaboration/host/sanitize';
import { resolveProjectIdentity } from '../../src/collaboration/domain/identity';
import type { NativeSource } from '../../src/collaboration/storage/store-bindings';
import { CollaborationWorkerClient } from '../../src/collaboration/storage/worker-client';
import { ensureCollaborationStorage } from '../../src/collaboration/storage/paths';
import type { WorkerQueryResult } from '../../src/collaboration/storage/worker-protocol';
import type { InboxPage } from '../../src/collaboration/storage/types';
import { samples, seed, receiptBatch, recipient } from '../fixtures/collaboration-scale.mjs';

function success<T>(result: WorkerQueryResult<T>) {
  if (!result.ok) throw new Error(result.code + ' ' + result.message);
  return result;
}

function stats(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  return [0.5, 0.95, 1].map(p => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
}

// Use only the isolated test home and project. Leave an owner in SQLite for one
// profile without opening a channel in the UI's Extension Host.
async function seedSidebarProject(worker: string, root: string, source: NativeSource) {
  const project = resolveProjectIdentity({
    rootPath: realpathSync(root), environmentId: source.environmentId,
    platform: process.platform === 'win32' ? 'win32' : 'posix'
  });
  assert.ok(project.ok);
  const client = new CollaborationWorkerClient(worker);
  try {
    const db = success(await client.open(join(__dirname, 'antigravity'), project.projectId)).data;
    const groupId = 'vision';
    success(await db.mutate('createGroup', { id: groupId, name: '视觉模型' }));
    for (const id of ['model', 'backend']) {
      const name = id === 'model' ? '模型优化' : '后处理';
      success(await db.mutate('createSession', { id, name, agent: 'Codex', role: '开发' }));
      const member = success(await db.mutate('joinGroup', {
        groupId, membershipId: id, sessionId: id, topics: ['api'], joinedAtMs: 1
      }));
      success(await db.mutate('bindSession', {
        sessionId: id, expectedStateRevision: member.stateRevision,
        source: id === 'model' ? source : { ...source, nativeSessionId: 'synthetic-foreign-thread' }
      }));
    }
    for (const [id, agent] of [['desktop', 'Antigravity'], ['cli', 'agy CLI']]) {
      success(await db.mutate('createSession', { id, name: '同名会话', agent, role: '只读核对' }));
    }
    const revision = {
      groupId, sourceMemberId: 'model', subject: 'model.output', topic: 'api',
      risk: 'normal', status: 'active'
    } as const;
    success(await db.mutate('publishRevision', {
      ...revision, title: '检测框格式', body: '使用左上角坐标和宽高', publishedAtMs: 10
    }));
    success(await db.mutate('confirmReceipts', {
      groupId, membershipId: 'backend', seqs: [1], receivedAtMs: 20
    }));
    success(await db.mutate('publishRevision', {
      ...revision, baseSeq: 1, title: '检测框新格式', body: '使用左上角和右下角坐标', publishedAtMs: 30
    }));
    success(await db.mutate('withdrawRevision', { groupId, seq: 2 }));
    // The mapping was received, but its pinned class numbering has since changed.
    const labels = { ...revision, subject: 'model.labels' };
    success(await db.mutate('publishRevision', {
      ...labels, title: '类别编号', body: '类别从零开始', publishedAtMs: 40
    }));
    const target = { groupId, membershipId: 'backend' };
    success(await db.mutate('publishRevision', {
      ...revision, subject: 'backend.mapping', title: '标签映射', body: '按原编号直接取标签',
      requiresSeqs: [3], publishedAtMs: 50
    }));
    success(await db.mutate('confirmReceipts', { ...target, seqs: [3, 4], receivedAtMs: 60 }));
    success(await db.mutate('publishRevision', {
      ...labels, baseSeq: 3, title: '类别编号变更', body: '类别从一开始', publishedAtMs: 70
    }));
    success(await db.mutate('publishRevision', {
      ...revision, subject: 'model.threshold', title: '筛选阈值', body: '保留高置信度目标', publishedAtMs: 80
    }));
    const binding = success(await db.query('getBinding', { sessionId: 'backend' })).data;
    assert.ok(binding);
    const batch = success(await db.query('getDeliverableRevisions', { ...target, seqs: [6] }));
    success(await db.mutate('approveContext', {
      ...target, bindingId: binding.id, seqs: [6], criticalSeqs: [], deadlineMs: Date.now() + 30_000,
      expectedStateRevision: batch.stateRevision, digest: formatHandoffPayload(batch.data, batch.stateRevision).digest
    }));
    const connected = success(await db.mutate('pull', {
      action: 'connect', bindingId: binding.id, owner: 'synthetic-previous-window'
    }));
    assert.equal(connected.data, true);
  } finally {
    await client.dispose();
  }
}

async function collaboration(workerPath: string) {
  const client = new CollaborationWorkerClient(workerPath);
  const results = [];
  const ids = ['a'.repeat(64), 'b'.repeat(64)];
  try {
    for (const [index, sample] of samples.entries()) {
      const projectId = ids[index];
      const location = await ensureCollaborationStorage({ dataRoot: __dirname, projectId });
      if (!location.ok) throw new Error(location.message);
      const db = new DatabaseSync(location.databasePath);
      try {
        seed(db, sample, projectId);
      } finally {
        db.close();
      }
      const start = performance.now();
      const connection = success(await client.open(__dirname, projectId)).data;
      const first = success(await connection.query('projectInbox', recipient));
      const openMs = performance.now() - start;
      const inbox = first.data as InboxPage;
      assert.equal(inbox.counts.total, sample.active);
      assert.equal(inbox.items.length, 30);
      const bytes = Buffer.byteLength(JSON.stringify(first));
      assert.ok(bytes < 65536);
      const reads = [], writes = [];
      for (let i = 0; i < 20; i++) {
        const before = performance.now();
        const next = success(await connection.query('projectInbox', recipient));
        reads.push(performance.now() - before);
        assert.equal(next.stateRevision, i);
        const batch = receiptBatch(sample, i);
        const write = performance.now();
        const saved = success(await connection.mutate('confirmReceipts', batch, 'batch-' + i));
        writes.push(performance.now() - write);
        assert.equal(saved.stateRevision, i + 1);
      }
      const replay = success(await connection.mutate('confirmReceipts', receiptBatch(sample, 0), 'batch-0'));
      assert.ok(replay.replayed);
      assert.equal(replay.stateRevision, 20);
      success(await client.close());
      assert.equal((await connection.query('getStateRevision')).ok, false);
      results.push({ sample: sample.name, openMs: +openMs.toFixed(2), bytes,
        readMs: stats(reads), writeMs: stats(writes) });
    }
    for (let i = 0; i < 10; i++) {
      const index = i % 2;
      const connection = success(await client.open(__dirname, ids[index])).data;
      const inbox = success(await connection.query('projectInbox', recipient));
      assert.equal(inbox.stateRevision, 20);
      assert.equal((inbox.data as InboxPage).counts.received, samples[index].active);
    }
    return results;
  } finally {
    await client.dispose();
  }
}

export async function run() {
  const extension = vscode.extensions.getExtension('revcol.extensor');
  assert.ok(extension);
  const workspace = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
  assert.ok(workspace && relative(__dirname, workspace) === 'workspace');
  const config = vscode.workspace.getConfiguration('extensor', null);
  for (const [key, dir] of [['antigravityDataDir', 'antigravity'], ['codexDataDir', 'codex'],
    ['claudeDataDir', 'claude']]) {
    assert.equal(relative(__dirname, config.get<string>(key) ?? ''), dir);
  }
  assert.equal(relative(__dirname, process.env.ANTIGRAVITY_CLI_DATA_DIR ?? ''), 'antigravity-cli');
  const report = join(__dirname, 'host.json');
  const scans: { at: number; requests?: number; scope?: string }[] = [];
  const workers: WeakRef<Worker>[] = [];
  const track = (worker: Worker) => {
    workers.push(new WeakRef(worker));
    worker.on('message', response => {
      if (response?.type === 'result' && response.snapshot) {
        const { scope, data } = response.snapshot;
        scans.push({ at: Date.now(), requests: data?.totalRequests, scope });
        writeFileSync(join(__dirname, 'scans.log'), JSON.stringify(scans.at(-1)) + '\n', { flag: 'a' });
      }
    });
  };
  process.on('worker', track);
  try {
    const start = performance.now();
    await extension.activate();
    const activateApiMs = +(performance.now() - start).toFixed(2);
    // Exercise Electron's actual process.execPath with a private test home and no live account.
    const id = '019bf87c-c342-79a8-8a01-099dfe23b103';
    const home = canonical(join(__dirname, 'codex'));
    assert.ok(process.env.CODEX_HOME);
    assert.equal(canonical(process.env.CODEX_HOME), home);
    const root = join(__dirname, 'workspace');
    const dir = join(home, 'sessions', '2026', '12', '20');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'rollout-2026-12-20T03-45-00-' + id + '.jsonl');
    writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, source: 'vscode', cwd: root } }) + '\n');
    const worker = join(extension.extensionPath, 'dist', 'pairing-worker.cjs');
    const signal = new AbortController().signal;
    const startDiscovery = performance.now();
    const discovered = await discoverCodexSessions(worker, root, home, signal);
    assert.equal(discovered?.candidates.length, 1);
    assert.equal(discovered?.candidates[0].source, 'vscode');
    assert.equal(discovered?.candidates[0].file, file);
    const discoveryMs = +(performance.now() - startDiscovery).toFixed(2);
    const startPair = performance.now();
    const source = await pairCodexFile(worker, root, home, file, signal);
    assert.equal(source?.nativeSessionId, id);
    const pairingMs = +(performance.now() - startPair).toFixed(2);
    assert.ok(source);
    await seedSidebarProject(join(extension.extensionPath, 'dist', 'collaboration-worker.cjs'), root, source);
    const info = { vscode: vscode.version, node: process.version, sqlite: process.versions.sqlite, activateApiMs, discoveryMs, pairingMs };
    writeFileSync(report, JSON.stringify(info));
    const results = await collaboration(join(extension.extensionPath, 'dist', 'collaboration-worker.cjs'));
    writeFileSync(report, JSON.stringify({ ...info, results }));
    const deadline = Date.now() + 150_000;
    const wait = async (name: string) => {
      while (!existsSync(join(__dirname, name))) {
        if (existsSync(join(__dirname, 'abort')) || Date.now() > deadline) throw new Error('Waiting for ' + name);
        await delay(50);
      }
    };
    await wait('pick-session');
    const selected = await pairingDialog(worker)({
      adapterId: 'codex', root, name: 'Local test', sessionId: 'test', revoke: false
    }, AbortSignal.timeout(15000));
    assert.equal(selected, undefined);
    writeFileSync(join(__dirname, 'picker-cancelled'), '');
    await wait('cli-only');
    await config.update('antigravityDataDir', join(__dirname, 'missing'), vscode.ConfigurationTarget.Global);
    await config.update('includeClaude', false, vscode.ConfigurationTarget.Global);
    await config.update('includeCodex', false, vscode.ConfigurationTarget.Global);
    await wait('partial');
    await config.update('includeCodex', true, vscode.ConfigurationTarget.Global);
    await config.update('includeClaude', true, vscode.ConfigurationTarget.Global);
    await config.update('includeCli', false, vscode.ConfigurationTarget.Global);
    await wait('failure');
    await config.update('includeClaude', false, vscode.ConfigurationTarget.Global);
    await config.update('includeCodex', false, vscode.ConfigurationTarget.Global);
    await wait('restore');
    await config.update('includeCli', true, vscode.ConfigurationTarget.Global);
    await config.update('includeCodex', true, vscode.ConfigurationTarget.Global);
    await config.update('includeClaude', true, vscode.ConfigurationTarget.Global);
    await config.update('antigravityDataDir', join(__dirname, 'antigravity'), vscode.ConfigurationTarget.Global);
    await wait('hidden');
    await vscode.commands.executeCommand('extensor.refresh');
    await wait('done');
    const liveThreads = workers.filter(ref => (ref.deref()?.threadId ?? -1) !== -1).length;
    writeFileSync(report, JSON.stringify({ ...info, results, scans: scans.length, liveThreads, completed: true }));
  } catch (error) {
    writeFileSync(join(__dirname, 'error.txt'), String(error));
    throw error;
  } finally {
    process.off('worker', track);
  }
}
