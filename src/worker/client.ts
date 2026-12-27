import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { SqliteStage } from '../../vendor/agy-core/analytics.mjs';
import { safeCacheDirectory } from '../../vendor/agy-core/atomic-fs.mjs';
import { safeRecord, type DiagnosticsSink } from '../shared/diagnostics';
import type { UsageSnapshot } from '../shared/types';
import type { UsageHistory } from '../providers/history';
import { resolveCliDataDirectory, resolveDataDirectory, retainUsageHistory } from '../provider';
import type {
  ScanWorkerRequest,
  ScanWorkerResponse,
  WorkerScanOptions
} from './types';

const DEFAULT_TIMEOUT_MS = 45_000;

function allocateStages(options: WorkerScanOptions): Map<string, SqliteStage> {
  const app = resolveDataDirectory(options.dataDirectory);
  const cli = options.includeCli === false ? '' : resolveCliDataDirectory(app);
  const stages = new Map<string, SqliteStage>();
  for (const dir of new Set([app, cli])) {
    if (dir) stages.set(dir, {
      name: `sqlite-${randomUUID()}`,
      identity: new BigUint64Array(new SharedArrayBuffer(3 * BigUint64Array.BYTES_PER_ELEMENT))
    });
  }
  return stages;
}

async function removeStage(dir: string, { name, identity }: SqliteStage): Promise<void> {
  if (!Atomics.load(identity, 2)) return;
  const path = join(dir, 'plugin_data', 'extensor', name);
  if (!safeCacheDirectory(dir)) throw new Error('Unsafe SQLite cache directory');
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || stat.dev !== identity[0] || stat.ino !== identity[1]) {
    throw new Error('SQLite staging directory changed');
  }
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

export class ScanWorkerClient {
  private activeWorker: Worker | undefined;
  private cancelActive: (() => void) | undefined;
  private disposed = false;
  private requestCounter = 0;
  private history: UsageHistory = new Map();

  constructor(private readonly workerPath: string, private readonly diagnostics?: DiagnosticsSink) {}

  retainSources(options: WorkerScanOptions): void {
    retainUsageHistory(this.history, options);
  }

  async scan(
    options: WorkerScanOptions,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<UsageSnapshot> {
    const started = Date.now();
    const snapshot = await this.runScan(options, timeoutMs);
    if (!snapshot.ok) safeRecord(this.diagnostics, {
      stage: 'scan.worker', operation: 'scan', code: snapshot.code, durationMs: Date.now() - started
    });
    return snapshot;
  }

  private runScan(options: WorkerScanOptions, timeoutMs: number): Promise<UsageSnapshot> {
    if (this.disposed) {
      return Promise.resolve(this.failure('Extensor scan worker is disposed.', options, 'WORKER_FAILED'));
    }

    this.cancel();
    this.retainSources(options);
    const requestId = `${Date.now()}-${++this.requestCounter}`;
    const sqliteStages = allocateStages(options);
    const request: ScanWorkerRequest = {
      type: 'scan',
      requestId,
      options,
      sqliteStages,
      history: this.history
    };

    return new Promise<UsageSnapshot>(resolve => {
      let worker: Worker;
      try {
        worker = new Worker(this.workerPath);
      } catch {
        resolve(this.failure('Extensor scan worker failed to start.', options, 'WORKER_FAILED'));
        return;
      }
      this.activeWorker = worker;
      let result: UsageSnapshot | undefined;
      const timer = setTimeout(() => {
        finish(this.failure('Extensor scan timed out.', options, 'WORKER_TIMEOUT'));
      }, timeoutMs);

      const finish = (snapshot: UsageSnapshot, exited = false): UsageSnapshot => {
        if (result) return result;
        result = snapshot;
        clearTimeout(timer);
        if (this.activeWorker === worker) {
          this.activeWorker = undefined;
          this.cancelActive = undefined;
        }
        if (!exited) void worker.terminate();
        return snapshot;
      };

      this.cancelActive = () => {
        finish(this.failure('Extensor scan was cancelled.', options, 'WORKER_CANCELLED'));
      };

      worker.once('message', (response: ScanWorkerResponse) => {
        if (result) return;
        if (
          response?.type !== 'result' ||
          !response.snapshot ||
          response.requestId !== requestId
        ) {
          finish(this.failure('Extensor scan worker returned an invalid response.', options, 'WORKER_FAILED'));
          return;
        }
        if (response.snapshot.ok && response.history) this.history = response.history;
        finish(response.snapshot);
      });
      worker.once('error', error => {
        finish(this.failure(error.message, options, 'WORKER_FAILED'));
      });
      worker.once('exit', async code => {
        const snapshot = result ?? finish(
          this.failure(`Extensor scan worker exited with code ${code}.`, options, 'WORKER_FAILED'), true
        );
        const cleanup = await Promise.allSettled([...sqliteStages].map(([dir, stage]) => removeStage(dir, stage)));
        if (cleanup.some(item => item.status === 'rejected')) {
          safeRecord(this.diagnostics, { stage: 'scan.worker', operation: 'close', code: 'STORAGE_IO' });
        }
        resolve(snapshot);
      });
      try {
        worker.postMessage(request);
      } catch {
        finish(this.failure('Could not start the usage scan.', options, 'WORKER_FAILED'));
      }
    });
  }

  cancel(): void {
    this.cancelActive?.();
  }

  dispose(): void {
    this.disposed = true;
    this.history.clear();
    this.cancel();
  }

  private failure(
    message: string,
    options: WorkerScanOptions,
    code: 'WORKER_FAILED' | 'WORKER_TIMEOUT' | 'WORKER_CANCELLED'
  ): UsageSnapshot {
    return {
      ok: false,
      code,
      message,
      dataDir: options.dataDirectory || '',
      durationMs: 0
    };
  }
}
