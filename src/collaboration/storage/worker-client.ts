import { Worker } from 'node:worker_threads';
import type {
  CollaborationMutationOperation,
  CollaborationQueryOperation,
  CollaborationWorkerRequest,
  CollaborationWorkerResponse,
  WorkerCallFailure,
  WorkerMutationResult,
  WorkerQueryResult
} from './worker-protocol';

const DEFAULT_TIMEOUT_MS = 15_000;

interface PendingRequest {
  resolve(value: unknown): void;
  timer: ReturnType<typeof setTimeout>;
}

export class CollaborationWorkerClient {
  private worker: Worker | undefined;
  private disposed = false;
  private requestCounter = 0;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(private readonly workerPath: string) {}

  open(
    dataRoot: string,
    projectId: string,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<WorkerQueryResult<{ projectId: string; databasePath: string }>> {
    return this.call(
      {
        type: 'open',
        requestId: this.nextRequestId('open'),
        dataRoot,
        projectId
      },
      timeoutMs
    ) as Promise<WorkerQueryResult<{ projectId: string; databasePath: string }>>;
  }

  query<T>(
    operation: CollaborationQueryOperation,
    payload: unknown = {},
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<WorkerQueryResult<T>> {
    return this.call(
      {
        type: 'query',
        requestId: this.nextRequestId('query'),
        operation,
        payload
      },
      timeoutMs
    ) as Promise<WorkerQueryResult<T>>;
  }

  mutate<T>(
    operation: CollaborationMutationOperation,
    payload: unknown,
    requestId = this.nextRequestId('mutate'),
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<WorkerMutationResult<T>> {
    return this.call(
      {
        type: 'mutate',
        requestId,
        operation,
        payload
      },
      timeoutMs
    ) as Promise<WorkerMutationResult<T>>;
  }

  close(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<WorkerQueryResult<null>> {
    return this.call(
      {
        type: 'close',
        requestId: this.nextRequestId('close')
      },
      timeoutMs
    ) as Promise<WorkerQueryResult<null>>;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failPending(cancelled('Worker client was disposed.'));
    const worker = this.worker;
    this.worker = undefined;
    void worker?.terminate();
  }

  private call(
    request: CollaborationWorkerRequest,
    timeoutMs: number
  ): Promise<unknown> {
    if (this.disposed) {
      return Promise.resolve(cancelled('Worker client is closed.'));
    }
    const worker = this.ensureWorker();
    if (!worker) {
      return Promise.resolve(failed('Collaboration worker is unavailable.'));
    }

    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        resolve({
          ok: false,
          code: 'WORKER_TIMEOUT',
          message: 'Collaboration worker request timed out.'
        } satisfies WorkerCallFailure);
      }, Math.max(1, timeoutMs));
      this.pending.set(request.requestId, { resolve, timer });
      try {
        worker.postMessage(request);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(request.requestId);
        resolve(failed(error instanceof Error ? error.message : String(error)));
      }
    });
  }

  private ensureWorker(): Worker | undefined {
    if (this.worker) return this.worker;
    try {
      this.worker = new Worker(this.workerPath);
      this.worker.on('message', (response: CollaborationWorkerResponse) => {
        if (
          response?.type !== 'response' ||
          typeof response.requestId !== 'string'
        ) {
          this.failPending(failed('Collaboration worker returned an invalid response.'));
          return;
        }
        const pending = this.pending.get(response.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(response.requestId);
        pending.resolve(response.result);
      });
      this.worker.on('error', error => {
        this.worker = undefined;
        this.failPending(failed(error.message));
      });
      this.worker.on('exit', code => {
        this.worker = undefined;
        if (!this.disposed) {
          this.failPending(failed(
            `Collaboration worker exited with code ${code}.`
          ));
        }
      });
      return this.worker;
    } catch (error) {
      this.worker = undefined;
      this.failPending(failed(error instanceof Error ? error.message : String(error)));
      return undefined;
    }
  }

  private failPending(error: WorkerCallFailure): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(error);
    }
    this.pending.clear();
  }

  private nextRequestId(prefix: string): string {
    this.requestCounter += 1;
    return `${prefix}-${Date.now()}-${this.requestCounter}`;
  }
}

function failed(message: string): WorkerCallFailure {
  return { ok: false, code: 'WORKER_FAILED', message };
}

function cancelled(message: string): WorkerCallFailure {
  return { ok: false, code: 'WORKER_CANCELLED', message };
}
