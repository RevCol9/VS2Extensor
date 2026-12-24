import { Worker } from 'node:worker_threads';
import { safeRecord, type DiagnosticsSink } from '../shared/diagnostics';
import type { UsageSnapshot } from '../shared/types';
import type {
  ScanWorkerRequest,
  ScanWorkerResponse,
  WorkerScanOptions
} from './types';

const DEFAULT_TIMEOUT_MS = 45_000;

export class ScanWorkerClient {
  private activeWorker: Worker | undefined;
  private cancelActive: (() => void) | undefined;
  private disposed = false;
  private requestCounter = 0;

  constructor(private readonly workerPath: string, private readonly diagnostics?: DiagnosticsSink) {}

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
    const requestId = `${Date.now()}-${++this.requestCounter}`;
    const request: ScanWorkerRequest = {
      type: 'scan',
      requestId,
      options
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
      let settled = false;
      const timer = setTimeout(() => {
        finish(this.failure('Extensor scan timed out.', options, 'WORKER_TIMEOUT'));
      }, timeoutMs);

      const finish = (snapshot: UsageSnapshot): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.removeAllListeners();
        if (this.activeWorker === worker) {
          this.activeWorker = undefined;
          this.cancelActive = undefined;
        }
        void worker.terminate();
        resolve(snapshot);
      };

      this.cancelActive = () => {
        finish(this.failure('Extensor scan was cancelled.', options, 'WORKER_CANCELLED'));
      };

      worker.once('message', (response: ScanWorkerResponse) => {
        if (
          response?.type !== 'result' ||
          response.requestId !== requestId
        ) {
          finish(this.failure('Extensor scan worker returned an invalid response.', options, 'WORKER_FAILED'));
          return;
        }
        finish(response.snapshot);
      });
      worker.once('error', error => {
        finish(this.failure(error.message, options, 'WORKER_FAILED'));
      });
      worker.once('exit', code => {
        if (!settled) {
          finish(this.failure(`Extensor scan worker exited with code ${code}.`, options, 'WORKER_FAILED'));
        }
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
