import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';

interface CommandPayload {
  id: string;
  action: string;
  key?: string;
  value?: unknown;
  command?: string;
  args?: unknown[];
}

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension('revcol.extensor');
  assert.ok(extension, 'Extensor extension not found in host.');

  const reportPath = join(__dirname, 'host.json');
  const cmdPath = join(__dirname, 'cmd.json');
  const replyPath = join(__dirname, 'reply.json');

  const workers = new Set<Worker>();
  let totalWorkersSpawned = 0;
  let peakLiveWorkers = 0;
  let scanCount = 0;
  let missingScans = 0;

  const trackWorker = (worker: Worker) => {
    totalWorkersSpawned += 1;
    workers.add(worker);
    const liveNow = countLive(workers);
    if (liveNow > peakLiveWorkers) peakLiveWorkers = liveNow;
    worker.on('message', response => {
      if (response && typeof response === 'object' && 'type' in response && response.type === 'result') {
        scanCount += 1;
        if (response.snapshot?.code === 'DATA_DIRECTORY_NOT_FOUND') missingScans++;
      }
    });
    worker.on('exit', () => {
      workers.delete(worker);
    });
  };
  process.on('worker', trackWorker);

  try {
    // VS Code can refresh the process environment before the test runner starts.
    const home = join(__dirname, 'home');
    process.env.USERPROFILE = process.env.HOME = home;
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    assert.equal(relative(home, homedir()), '', 'Refusing to scan outside the isolated test home');
    const start = performance.now();
    await extension.activate();
    const activateMs = +(performance.now() - start).toFixed(2);
    const baseInfo = {
      vscode: vscode.version,
      node: process.version,
      sqlite: process.versions.sqlite,
      isTrusted: vscode.workspace.isTrusted,
      workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map(f => ({
        name: f.name,
        fsPath: f.uri.fsPath
      })),
      activateMs
    };
    writeFileSync(reportPath, JSON.stringify({ ...baseInfo, ready: true }));

    const deadline = Date.now() + 240_000;
    while (!existsSync(join(__dirname, 'done'))) {
      if (existsSync(join(__dirname, 'abort')) || Date.now() > deadline) {
        throw new Error('Aborted or timed out waiting for M04-10 verification.');
      }
      if (existsSync(cmdPath)) {
        const raw = readFileSync(cmdPath, 'utf8');
        unlinkSync(cmdPath);
        const cmd = JSON.parse(raw) as CommandPayload;
        const reply = await handleCommand(cmd, workers, () => ({
          totalWorkersSpawned,
          peakLiveWorkers,
          liveWorkers: countLive(workers),
          scanCount, missingScans
        }));
        writeFileSync(replyPath, JSON.stringify({ id: cmd.id, ...reply }));
      }
      await delay(30);
    }

    writeFileSync(reportPath, JSON.stringify({
      ...baseInfo,
      totalWorkersSpawned,
      peakLiveWorkers,
      liveWorkers: countLive(workers),
      scanCount,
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
  cmd: CommandPayload,
  _workers: Set<Worker>,
  metrics: () => Record<string, number>
): Promise<{ ok: true; data?: unknown } | { ok: false; error: string }> {
  try {
    if (cmd.action === 'readClipboard') {
      const text = await vscode.env.clipboard.readText();
      return { ok: true, data: text };
    }
    if (cmd.action === 'writeClipboard') {
      await vscode.env.clipboard.writeText(String(cmd.value ?? ''));
      return { ok: true };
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
      const result = await vscode.commands.executeCommand(String(cmd.command ?? ''), ...(cmd.args ?? []));
      return { ok: true, data: result ?? null };
    }
    if (cmd.action === 'metrics') {
      return { ok: true, data: metrics() };
    }
    return { ok: false, error: 'Unknown host command: ' + cmd.action };
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) };
  }
}
