import { parentPort } from 'node:worker_threads';
import {
  openCollaborationStore,
  type CollaborationStore,
  type ConfirmReceiptsInput,
  type CreateGroupInput,
  type CreateSessionInput,
  type JoinGroupInput,
  type MembershipCommandInput,
  type PublishRevisionInput,
  type RevisionCommandInput,
  type SaveProfileInput,
  type SetSubscriptionsInput,
  type SwitchGroupInput
} from '../collaboration/storage/store';
import type {
  StorageErrorCode,
  StorageResult
} from '../collaboration/storage/types';
import type {
  CollaborationWorkerRequest,
  CollaborationWorkerResponse
} from '../collaboration/storage/worker-protocol';

const port = parentPort;
if (!port) throw new Error('Collaboration worker must run inside a worker thread.');

let store: CollaborationStore | undefined;
let queue = Promise.resolve();

port.on('message', (request: CollaborationWorkerRequest) => {
  queue = queue
    .then(async () => {
      const response = await handleRequest(request);
      port.postMessage(response);
    })
    .catch(error => {
      port.postMessage(responseFor(request, {
        ok: false,
        code: 'STORAGE_IO' satisfies StorageErrorCode,
        message: error instanceof Error ? error.message : String(error)
      }));
    });
});

async function handleRequest(
  request: CollaborationWorkerRequest
): Promise<CollaborationWorkerResponse> {
  if (request.type === 'open') {
    store?.close();
    store = undefined;
    const opened = await openCollaborationStore({
      dataRoot: request.dataRoot,
      projectId: request.projectId,
      ...(request.busyTimeoutMs === undefined
        ? {}
        : { busyTimeoutMs: request.busyTimeoutMs })
    });
    if (!opened.ok) return responseFor(request, opened);
    store = opened.store;
    const state = opened.store.getStateRevision();
    return responseFor(request, success({
      projectId: opened.store.projectId,
      databasePath: opened.store.databasePath
    }, state.ok ? state.data : 0));
  }

  if (request.type === 'close') {
    store?.close();
    store = undefined;
    return responseFor(request, success(null, 0));
  }

  if (!store) {
    return responseFor(request, unavailable('Collaboration store is not open.'));
  }
  if (!isRecord(request.payload)) {
    return responseFor(request, invalid('Request payload must be an object.'));
  }

  if (request.type === 'query') {
    try {
      return responseFor(
        request,
        handleQuery(store, request.operation, request.payload)
      );
    } catch (error) {
      return responseFor(request, invalid(
        error instanceof Error ? error.message : String(error)
      ));
    }
  }

  const payload = { ...request.payload, requestId: request.requestId };
  try {
    return responseFor(
      request,
      handleMutation(store, request.operation, payload)
    );
  } catch (error) {
    return responseFor(request, invalid(
      error instanceof Error ? error.message : String(error)
    ));
  }
}

function handleQuery(
  current: CollaborationStore,
  operation: string,
  payload: Record<string, unknown>
): StorageResult<unknown> {
  switch (operation) {
    case 'getStateRevision':
      return current.getStateRevision();
    case 'listGroups':
      return current.listGroups();
    case 'listMembers':
      return current.listMembers(requiredString(payload, 'groupId'));
    case 'getSession':
      return current.getSession(requiredString(payload, 'sessionId'));
    case 'projectInbox':
      return current.projectInbox(
        requiredString(payload, 'groupId'),
        requiredString(payload, 'membershipId'),
        optionalNumber(payload, 'beforeSeq'),
        optionalNumber(payload, 'limit')
      );
    case 'listRevisions':
      return current.listRevisions(
        requiredString(payload, 'groupId'),
        optionalNumber(payload, 'beforeSeq'),
        optionalNumber(payload, 'limit')
      );
    case 'getRevision':
      return current.getRevision(
        requiredString(payload, 'groupId'),
        requiredNumber(payload, 'seq')
      );
    default:
      return invalid(`Unsupported query operation: ${operation}`);
  }
}

function handleMutation(
  current: CollaborationStore,
  operation: string,
  payload: Record<string, unknown>
): StorageResult<unknown> {
  switch (operation) {
    case 'createGroup':
      return current.createGroup(payload as unknown as CreateGroupInput);
    case 'createSession':
      return current.createSession(payload as unknown as CreateSessionInput);
    case 'saveProfile':
      return current.saveProfile(payload as unknown as SaveProfileInput);
    case 'joinGroup':
      return current.joinGroup(payload as unknown as JoinGroupInput);
    case 'switchGroup':
      return current.switchGroup(payload as unknown as SwitchGroupInput);
    case 'leaveGroup':
      return current.leaveGroup(
        payload as unknown as MembershipCommandInput & { leftAtMs: number }
      );
    case 'setSubscriptions':
      return current.setSubscriptions(
        payload as unknown as SetSubscriptionsInput
      );
    case 'publishRevision':
      return current.publishRevision(
        payload as unknown as PublishRevisionInput
      );
    case 'withdrawRevision':
    case 'deleteRevisionContent':
      return operation === 'withdrawRevision'
        ? current.withdrawRevision(payload as unknown as RevisionCommandInput)
        : current.deleteRevisionContent(
          payload as unknown as RevisionCommandInput
        );
    case 'confirmReceipts':
      return current.confirmReceipts(
        payload as unknown as ConfirmReceiptsInput
      );
    default:
      return invalid(`Unsupported mutation operation: ${operation}`);
  }
}

function responseFor(
  request: CollaborationWorkerRequest,
  result: unknown
): CollaborationWorkerResponse {
  return { type: 'response', requestId: request.requestId, result };
}

function requiredString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== 'string') throw new Error(`${key} is required.`);
  return value;
}

function requiredNumber(payload: Record<string, unknown>, key: string): number {
  const value = optionalNumber(payload, key);
  if (value === undefined) throw new Error(`${key} is required.`);
  return value;
}

function optionalNumber(
  payload: Record<string, unknown>,
  key: string
): number | undefined {
  const value = payload[key];
  return Number.isSafeInteger(value) ? value as number : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function success<T>(data: T, stateRevision: number): StorageResult<T> {
  return { ok: true, data, stateRevision, replayed: false };
}

function invalid(message: string): StorageResult<never> {
  return { ok: false, code: 'INVALID_INPUT', message };
}

function unavailable(message: string): StorageResult<never> {
  return { ok: false, code: 'STORAGE_UNAVAILABLE', message };
}
