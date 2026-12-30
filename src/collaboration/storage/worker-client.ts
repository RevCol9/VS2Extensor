import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { safeRecord, type DiagnosticsSink, type DiagnosticEvent } from '../../shared/diagnostics';
import type {
  CallIdentity, CollaborationWorkerResponse,
  MutationArgs, OperationData, QueryArgs, WorkerCallFailure, WorkerCommand, WorkerQueryResult
} from './worker-protocol';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_LATE_REPLY_GRACE_MS = 1_500;
const MAX_PENDING = 128;
type Result = WorkerQueryResult<unknown>;
type OpenResult = WorkerQueryResult<ProjectConnection>;

export interface CollaborationWorkerClientOptions {
  diagnostics?: DiagnosticsSink;
  defaultTimeoutMs?: number;
  lateReplyGraceMs?: number;
}

export interface ProjectConnection {
  readonly projectId: string;
  readonly databasePath: string;
  readonly invalidated: AbortSignal;
  isActive(): boolean;
  query<A extends QueryArgs>(...args: A): Promise<WorkerQueryResult<OperationData<A[0]>>>;
  mutate<A extends MutationArgs>(...args: A): Promise<WorkerQueryResult<OperationData<A[0]>>>;
}

type LifecycleCommand = Extract<WorkerCommand, { type: 'open' | 'close' }>;
type OperationCommand =
  | { type: 'query'; args: QueryArgs }
  | { type: 'mutate'; args: MutationArgs; requestId: string };
type QueuedCommand = LifecycleCommand | OperationCommand;

function isPullCleanup(command: QueuedCommand) {
  if (command.type !== 'mutate' || command.args[0] !== 'pull') return false;
  const action = command.args[1]?.action;
  return action === 'settle' || action === 'disconnect';
}

interface PendingRequest {
  request: CallIdentity & QueuedCommand;
  resolve(value: Result): void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveRequest {
  callId: number;
  generation: number;
  type: WorkerCommand['type'];
  timedOut: boolean;
  graceTimer?: ReturnType<typeof setTimeout>;
}

export class CollaborationWorkerClient {
  private readonly diagnostics?: DiagnosticsSink;
  private readonly defaultTimeoutMs: number;
  private readonly lateReplyGraceMs: number;
  private worker?: Worker;
  private generation = 0;
  private lifetime?: AbortController;
  private nextCallId = 0;
  private opening?: { dataRoot: string; projectId: string; promise: Promise<OpenResult> };
  private disposing?: Promise<void>;
  private retiring?: Promise<void>;
  private readonly pending = new Map<number, PendingRequest>();
  private active?: ActiveRequest;

  constructor(
    private readonly workerPath: string,
    options: CollaborationWorkerClientOptions = {}
  ) {
    this.diagnostics = options.diagnostics;
    this.defaultTimeoutMs = Math.max(1, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.lateReplyGraceMs = Math.max(1, options.lateReplyGraceMs ?? DEFAULT_LATE_REPLY_GRACE_MS);
  }

  open(dataRoot: string, projectId: string, timeoutMs = this.defaultTimeoutMs): Promise<OpenResult> {
    if (this.disposing) return Promise.resolve(closed());
    if (this.opening?.projectId === projectId && this.opening.dataRoot === dataRoot) {
      return this.opening.promise;
    }
    if (this.worker && this.active?.timedOut) {
      this.retire(this.worker);
    }
    const generation = this.invalidate(cancelled(), !!this.worker);
    const promise = this.connect(dataRoot, projectId, generation, timeoutMs).finally(() => {
      if (this.opening?.promise === promise) this.opening = undefined;
    });
    this.opening = { dataRoot, projectId, promise };
    return promise;
  }

  private async connect(
    dataRoot: string, projectId: string, generation: number, timeoutMs: number
  ): Promise<OpenResult> {
    if (this.retiring) await this.retiring;
    if (this.disposing) return closed();
    if (generation !== this.generation) return cancelled();
    try {
      if (!this.worker) this.startWorker();
    } catch (error) {
      return failed(String(error));
    }
    const result = await this.call(generation, { type: 'open', dataRoot, projectId }, timeoutMs);
    if (!result.ok) return result;
    if (generation !== this.generation) return cancelled();
    const data = result.data;
    if (!data || typeof data !== 'object' || !('projectId' in data) || data.projectId !== projectId ||
      !('databasePath' in data) || typeof data.databasePath !== 'string') {
      return invalidResponse();
    }
    // Capture the binding here. A delayed UI action must never pick up the next project.
    this.lifetime = new AbortController();
    const connection: ProjectConnection = {
      projectId, databasePath: data.databasePath, invalidated: this.lifetime.signal,
      isActive: () => !this.disposing && Boolean(this.worker) && generation === this.generation,
      query: (...args) => this.call(generation, { type: 'query', args }, args[2]),
      mutate: (...args) => this.call(generation, {
        type: 'mutate', args, requestId: args[2] === undefined ? randomUUID() : args[2]
      }, args[3])
    };
    return { ...result, data: connection };
  }

  close(timeoutMs = this.defaultTimeoutMs): Promise<Result> {
    if (this.disposing) return Promise.resolve(closed());
    const worker = this.worker;
    const timedOutActive = Boolean(this.active?.timedOut);
    const generation = this.invalidate(cancelled(), !!worker && !timedOutActive);
    if (!worker) {
      return this.retiring
        ? this.retiring.then(() => ({ ok: true, data: null, stateRevision: 0, replayed: false }))
        : Promise.resolve({ ok: true, data: null, stateRevision: 0, replayed: false });
    }
    if (timedOutActive) {
      this.retire(worker);
      return (this.retiring ?? Promise.resolve()).then(() => ({
        ok: true, data: null, stateRevision: 0, replayed: false
      }));
    }
    return this.call(generation, { type: 'close' }, timeoutMs);
  }

  dispose(): Promise<void> {
    if (!this.disposing) {
      const worker = this.worker;
      const closing = this.close(1500);
      this.disposing = closing.then(() => {
        if (worker) this.retire(worker);
        return this.retiring;
      });
    }
    return this.disposing;
  }

  private retire(worker: Worker): void {
    if (worker !== this.worker) return;
    this.worker = undefined;
    const retiring = worker.terminate()
      .catch(() => undefined)
      .then(() => {
        if (this.retiring === retiring) this.retiring = undefined;
      });
    this.retiring = retiring;
  }

  // Only the transport multiplexes different result types. Public calls retain
  // the operation from the same argument tuple that is queued for dispatch.
  private call<C extends OperationCommand>(
    generation: number, command: C, timeoutMs?: number
  ): Promise<WorkerQueryResult<OperationData<C['args'][0]>>>;
  private call(generation: number, command: LifecycleCommand, timeoutMs?: number): Promise<Result>;
  private call(generation: number, command: QueuedCommand, timeoutMs = this.defaultTimeoutMs): Promise<Result> {
    if (this.disposing) return Promise.resolve(closed());
    if (generation !== this.generation) return Promise.resolve(cancelled());
    if (!this.worker) return Promise.resolve(failed('Worker is unavailable.'));
    if (command.type === 'mutate' && command.args[0] === 'pull' && command.args[1]?.action === 'disconnect') {
      // A FIFO disconnect would otherwise let queued proposals commit after Stop.
      // Keep the transaction already sent to SQLite and any successor's work.
      const { bindingId, owner } = command.args[1];
      for (const [id, { request }] of this.pending) {
        if (id === this.active?.callId || request.generation !== generation ||
            request.type !== 'mutate' ||
            (request.args[0] !== 'submitProposal' && request.args[0] !== 'submitDecision')) continue;
        const proposal = request.args[1];
        if (proposal?.bindingId === bindingId && proposal?.owner === owner) {
          this.rejectCall(id, { ok: false, code: 'WORKER_CANCELLED', message: 'Proposal channel closed.' });
        }
      }
    }
    const lifecycle = command.type === 'open' || command.type === 'close';
    if (!lifecycle && this.pending.size >= MAX_PENDING) {
      const busy: WorkerCallFailure = { ok: false, code: 'WORKER_BUSY', message: 'Worker queue is full.' };
      // Keep the queue bounded, but do not strand an owner behind a backlog of ordinary requests.
      const queued = isPullCleanup(command) && [...this.pending.values()].reverse().find(({ request }) =>
        request.callId !== this.active?.callId && !isPullCleanup(request));
      if (!queued) return Promise.resolve(busy);
      this.rejectCall(queued.request.callId, busy);
    }
    const callId = ++this.nextCallId;
    const started = Date.now();
    return new Promise(complete => {
      const resolve = (result: Result) => {
        complete(result);
        if (result.ok) return;
        const migration = command.type === 'open' && 'migrationPhase' in result;
        safeRecord(this.diagnostics, {
          stage: migration ? 'collab.migration' :
            result.code === 'WORKER_TIMEOUT' ? 'collab.worker.timeout' : 'collab.worker',
          operation: migration ? result.migrationPhase as DiagnosticEvent['operation'] : command.type,
          requestId: callId, code: result.code, durationMs: Date.now() - started
        });
      };
      // postMessage snapshots immediately. A locally queued command needs the same guarantee.
      if (this.active !== undefined || this.pending.size > 0) {
        try {
          command = structuredClone(command);
        } catch (error) {
          resolve(failed(String(error)));
          return;
        }
      }
      const timer = setTimeout(() => {
        const active = this.active;
        const wasActive = active?.callId === callId;
        this.rejectCall(callId, timedOut());
        // A lifecycle command can be queued behind cleanup. Its original deadline still
        // bounds the entire shutdown, including a missing reply from an old owner.
        if (lifecycle && this.worker && generation === this.generation) {
          this.retire(this.worker);
          this.invalidate(timedOut());
          return;
        }
        if (!wasActive || !active || this.active !== active) return;
        const worker = this.worker;
        if (!worker) return;
        // A late reply releases the in-flight slot within the grace window; otherwise retire the wedged worker.
        active.timedOut = true;
        active.graceTimer = setTimeout(() => {
          if (this.worker !== worker || this.active !== active) return;
          this.retire(worker);
          this.invalidate(timedOut('Collaboration worker stopped responding.'));
        }, this.lateReplyGraceMs);
      }, Math.max(1, timeoutMs));
      this.pending.set(callId, { request: { ...command, callId, generation }, resolve, timer });
      this.dispatch();
    });
  }

  // Only the running operation crosses the thread boundary. Queued writes can still be cancelled.
  private dispatch(): void {
    while (this.worker && !this.active) {
      const next = this.pending.values().next().value;
      if (!next) return;
      try {
        if ('args' in next.request) {
          const { args, ...header } = next.request;
          const [operation, payload] = args;
          this.worker.postMessage({
            ...header, operation, payload: header.type === 'query' && payload === undefined ? {} : payload
          });
        } else {
          this.worker.postMessage(next.request);
        }
        this.active = {
          callId: next.request.callId,
          generation: next.request.generation,
          type: next.request.type,
          timedOut: false
        };
      } catch (error) {
        this.rejectCall(next.request.callId, failed(String(error)));
      }
    }
  }

  private startWorker(): void {
    const worker = new Worker(this.workerPath);
    this.worker = worker;
    const disconnect = (error: WorkerCallFailure, terminate = false): void => {
      if (this.worker !== worker) return;
      safeRecord(this.diagnostics, { stage: 'collab.worker.lifecycle', operation: 'close', code: error.code });
      if (terminate) this.retire(worker);
      else this.worker = undefined;
      this.invalidate(error);
    };
    worker.on('message', (response: CollaborationWorkerResponse) => {
      if (this.worker !== worker) return;
      if (response?.type !== 'response' || !Number.isSafeInteger(response.callId) ||
        !Number.isSafeInteger(response.generation)) {
        disconnect(invalidResponse(), true);
        return;
      }
      if (response.generation !== this.active?.generation || response.callId !== this.active.callId) return;
      const { result } = response;
      if (typeof result?.ok !== 'boolean' || (result.ok
        ? !Number.isSafeInteger(result.stateRevision) || typeof result.replayed !== 'boolean' || !('data' in result)
        : typeof result.code !== 'string' || typeof result.message !== 'string')) {
        disconnect(invalidResponse(), true);
        return;
      }
      if (this.active.timedOut) safeRecord(this.diagnostics, {
        stage: 'collab.worker.lateReply', operation: this.active.type,
        code: 'WORKER_TIMEOUT', requestId: response.callId
      });
      if (this.active.graceTimer) clearTimeout(this.active.graceTimer);
      this.active = undefined;
      const pending = this.pending.get(response.callId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(response.callId);
        pending.resolve(response.result);
      }
      this.dispatch();
    });
    worker.once('error', error => disconnect(failed(error.message), true));
    worker.once('messageerror', () => disconnect(invalidResponse(), true));
    worker.once('exit', code => disconnect(failed(`Worker exited with code ${code}.`)));
  }

  private invalidate(reason: WorkerCallFailure, drainPull = false): number {
    this.opening = undefined;
    // Revoke the handle synchronously. Only owner-scoped delivery reports and disconnects
    // may finish in the old generation, in order, before the next open/close reaches SQLite.
    for (const [id, pending] of this.pending) {
      if (!drainPull || !isPullCleanup(pending.request)) this.rejectCall(id, reason);
    }
    if (this.active && !this.pending.has(this.active.callId)) {
      if (this.active.graceTimer) clearTimeout(this.active.graceTimer);
      this.active = undefined;
    }
    const generation = ++this.generation;
    this.lifetime?.abort();
    this.lifetime = undefined;
    return generation;
  }

  private rejectCall(id: number, failure: WorkerCallFailure): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    const request = pending.request;
    pending.resolve(id === this.active?.callId && request.type === 'mutate'
      ? { ...failure, requestId: request.requestId, outcome: 'unknown' }
      : failure);
  }
}

function timedOut(message = 'Collaboration worker request timed out.'): WorkerCallFailure {
  return { ok: false, code: 'WORKER_TIMEOUT', message };
}

function failed(message: string): WorkerCallFailure {
  return { ok: false, code: 'WORKER_FAILED', message };
}

function closed(): WorkerCallFailure {
  return { ok: false, code: 'WORKER_CLOSED', message: 'Worker client is closed.' };
}

function cancelled(): WorkerCallFailure {
  return { ok: false, code: 'WORKER_CANCELLED', message: 'Project connection changed.' };
}

function invalidResponse(): WorkerCallFailure {
  return { ok: false, code: 'INVALID_RESPONSE', message: 'Invalid collaboration worker response.' };
}
