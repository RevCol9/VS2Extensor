import type { StorageResult } from './types';

export type CollaborationQueryOperation =
  | 'getStateRevision'
  | 'getBinding'
  | 'hasCommand'
  | 'getOverviewPage'
  | 'listGroups'
  | 'listMembers'
  | 'listIndependentSessions'
  | 'getSession'
  | 'getSessionDetail'
  | 'getSessionPage'
  | 'projectGroupOverview'
  | 'projectInbox'
  | 'listRevisions'
  | 'getRevision'
  | 'getDeliverableRevisions'
  | 'getSessionContextState'
  | 'getRestoreBundle';

export type CollaborationMutationOperation =
  | 'pull'
  | 'approveContext'
  | 'revokeApproval'
  | 'bindSession'
  | 'revokeBinding'
  | 'createGroup'
  | 'renameGroup'
  | 'deleteGroup'
  | 'createSession'
  | 'deleteSession'
  | 'saveProfile'
  | 'joinGroup'
  | 'switchGroup'
  | 'leaveGroup'
  | 'setSubscriptions'
  | 'publishRevision'
  | 'withdrawRevision'
  | 'deleteRevisionContent'
  | 'confirmReceipts'
  | 'recordCompactionEvent'
  | 'savePreCompact'
  | 'nativeRestore'
  | 'saveSessionBlockers'
  | 'recordRestoreResult';

export type WorkerCommand =
  | {
    type: 'open';
    dataRoot: string;
    projectId: string;
  }
  | { type: 'close' }
  | {
    type: 'query';
    operation: CollaborationQueryOperation;
    payload: unknown;
  }
  | {
    type: 'mutate';
    requestId: string;
    operation: CollaborationMutationOperation;
    payload: unknown;
  };

interface CallIdentity {
  generation: number;
  callId: number;
}

export type CollaborationWorkerRequest = CallIdentity & WorkerCommand;

export interface CollaborationWorkerResponse extends CallIdentity {
  type: 'response';
  result: StorageResult<unknown>;
}

export type WorkerCallFailure = {
  ok: false;
  code:
    | 'WORKER_FAILED'
    | 'WORKER_TIMEOUT'
    | 'WORKER_CANCELLED'
    | 'WORKER_CLOSED'
    | 'WORKER_BUSY'
    | 'INVALID_RESPONSE';
  message: string;
  outcome?: 'unknown';
  requestId?: string;
};

export type WorkerQueryResult<T> = StorageResult<T> | WorkerCallFailure;
