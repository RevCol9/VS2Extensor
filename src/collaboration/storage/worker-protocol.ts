import type { StorageResult } from './types';

export type CollaborationQueryOperation =
  | 'getStateRevision'
  | 'listGroups'
  | 'listMembers'
  | 'getSession'
  | 'projectInbox'
  | 'listRevisions'
  | 'getRevision';

export type CollaborationMutationOperation =
  | 'createGroup'
  | 'createSession'
  | 'saveProfile'
  | 'joinGroup'
  | 'switchGroup'
  | 'leaveGroup'
  | 'setSubscriptions'
  | 'publishRevision'
  | 'withdrawRevision'
  | 'deleteRevisionContent'
  | 'confirmReceipts';

export type CollaborationWorkerRequest =
  | {
    type: 'open';
    requestId: string;
    dataRoot: string;
    projectId: string;
    busyTimeoutMs?: number;
  }
  | { type: 'close'; requestId: string }
  | {
    type: 'query';
    requestId: string;
    operation: CollaborationQueryOperation;
    payload: unknown;
  }
  | {
    type: 'mutate';
    requestId: string;
    operation: CollaborationMutationOperation;
    payload: unknown;
  };

export interface CollaborationWorkerResponse {
  type: 'response';
  requestId: string;
  result: unknown;
}

export type WorkerCallFailure = {
  ok: false;
  code:
    | 'WORKER_FAILED'
    | 'WORKER_TIMEOUT'
    | 'WORKER_CANCELLED'
    | 'WORKER_CLOSED'
    | 'INVALID_RESPONSE';
  message: string;
};

export type WorkerQueryResult<T> = StorageResult<T> | WorkerCallFailure;
export type WorkerMutationResult<T> = StorageResult<T> | WorkerCallFailure;
