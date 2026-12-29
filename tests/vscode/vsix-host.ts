import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { cpus, platform, release, totalmem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';
import type { UsageSnapshot } from '../../src/shared/types';

interface HostCommand {
  id: string;
  action: string;
  key?: string;
  value?: unknown;
  command?: string;
}

export function scanRecord(snapshot: UsageSnapshot) {
  const result = { at: Date.now(), durationMs: snapshot.durationMs, ok: snapshot.ok };
  if (!snapshot.ok) return { ...result, code: snapshot.code };
  return {
    ...result,
    scope: snapshot.scope,
    totalRecords: snapshot.totalRecords,
    totalRequests: snapshot.data.totalRequests,
    totalTokens: snapshot.data.totalTokens,
    codexRecords: snapshot.providers.find(provider => provider.providerId === 'codex')?.recordCount,
    healthy: snapshot.providers.every(provider => provider.status === 'ok' && !provider.stale),
    cacheHits: snapshot.data.models.find(model => model.model === 'vsix-cache-hit')?.requests ?? 0
  };
}

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension('revcol.extensor');
  assert.ok(extension, 'Installed revcol.extensor extension not found.');

  const expectedExtDir = normalize(join(__dirname, 'extensions')).toLowerCase();
  const actualExtPath = normalize(extension.extensionPath).toLowerCase();
  assert.ok(
    actualExtPath.startsWith(expectedExtDir),
    `Expected installed VSIX under ${expectedExtDir}, but loaded from ${actualExtPath}`
  );

  const reportPath = join(__dirname, 'host.json');
  const cmdPath = join(__dirname, 'cmd.json');
  const replyPath = join(__dirname, 'reply.json');

  const workers = new Set<Worker>();
  let totalWorkersSpawned = 0;
  let peakLiveWorkers = 0;
  const scans: ReturnType<typeof scanRecord>[] = [];

  const trackWorker = (worker: Worker) => {
    totalWorkersSpawned += 1;
    workers.add(worker);
    const live = countLive(workers);
    if (live > peakLiveWorkers) peakLiveWorkers = live;
    worker.on('message', response => {
      if (response && typeof response === 'object' && 'type' in response && response.type === 'result') {
        const snap = (response as { snapshot?: UsageSnapshot }).snapshot;
        if (snap) scans.push(scanRecord(snap));
      }
    });
    worker.on('exit', () => {
      workers.delete(worker);
    });
  };
  process.on('worker', trackWorker);

  try {
    const start = performance.now();
    await extension.activate();
    const activateMs = +(performance.now() - start).toFixed(2);
    const envInfo = {
      os: `${platform()} ${release()}`,
      cpu: cpus()[0]?.model || 'unknown',
      cpuCores: cpus().length,
      totalMemGB: +(totalmem() / (1024 ** 3)).toFixed(1),
      vscode: vscode.version,
      node: process.version,
      sqlite: process.versions.sqlite,
      extensionPath: extension.extensionPath,
      extensionVersion: String((extension.packageJSON as { version?: string })?.version || ''),
      activateMs
    };
    writeFileSync(reportPath, JSON.stringify({ ...envInfo, ready: true }));

    const deadline = Date.now() + 300_000;
    while (!existsSync(join(__dirname, 'done'))) {
      if (existsSync(join(__dirname, 'abort')) || Date.now() > deadline) {
        throw new Error('Aborted or timed out waiting for VSIX benchmark.');
      }
      if (existsSync(cmdPath)) {
        const raw = readFileSync(cmdPath, 'utf8');
        unlinkSync(cmdPath);
        const cmd = JSON.parse(raw) as HostCommand;
        const reply = await handleCommand(cmd, () => {
          const mem = process.memoryUsage();
          return {
            totalWorkersSpawned,
            peakLiveWorkers,
            liveWorkers: countLive(workers),
            scanCount: scans.length,
            lastScan: scans.at(-1) ?? null,
            scans: scans.slice(-10),
            heapUsedMB: +(mem.heapUsed / (1024 ** 2)).toFixed(2),
            rssMB: +(mem.rss / (1024 ** 2)).toFixed(2)
          };
        });
        writeFileSync(replyPath + '.tmp', JSON.stringify({ id: cmd.id, ...reply }));
        renameSync(replyPath + '.tmp', replyPath);
      }
      await delay(20);
    }

    const mem = process.memoryUsage();
    writeFileSync(reportPath, JSON.stringify({
      ...envInfo,
      totalWorkersSpawned,
      peakLiveWorkers,
      liveWorkers: countLive(workers),
      scanCount: scans.length,
      heapUsedMB: +(mem.heapUsed / (1024 ** 2)).toFixed(2),
      rssMB: +(mem.rss / (1024 ** 2)).toFixed(2),
      completed: true
    }));
  } catch (error) {
    writeFileSync(join(__dirname, 'error.txt'), String(error instanceof Error ? error.stack || error.message : error));
    throw error;
  } finally {
    process.off('worker', trackWorker);
  }
}

function countLive(workers: Set<Worker>): number {
  let count = 0;
  for (const worker of workers) {
    if (worker.threadId !== -1) count += 1;
  }
  return count;
}

async function handleCommand(
  cmd: HostCommand,
  metrics: () => Record<string, unknown>
): Promise<{ ok: true; data?: unknown } | { ok: false; error: string }> {
  try {
    if (cmd.action === 'metrics') return { ok: true, data: metrics() };
    if (cmd.action === 'readClipboard') {
      return { ok: true, data: await vscode.env.clipboard.readText() };
    }
    if (cmd.action === 'updateSetting') {
      const parts = String(cmd.key ?? '').split('.');
      const section = parts.shift() || '';
      const prop = parts.join('.');
      await vscode.workspace.getConfiguration(section, null)
        .update(prop, cmd.value, vscode.ConfigurationTarget.Global);
      return { ok: true };
    }
    if (cmd.action === 'executeCommand') {
      await vscode.commands.executeCommand(String(cmd.command ?? ''));
      return { ok: true };
    }
    return { ok: false, error: 'Unknown host command: ' + cmd.action };
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) };
  }
}
