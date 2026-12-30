import type { CollaborationStore } from './store';
import type { NativeSource } from './store-bindings';
import type { RevisionDiffQuery } from './store-diff';
import type { RevisionGraphQuery, RevisionImpactQuery } from './store-graph';
import type { RevisionLabelsQuery } from './store-labels';
import type { MemoryTransferQuery } from './store-transfer';
import type { OverviewQuery, RestoreScope, StorageResult } from './types';
import type { NameCursor, PendingQuery, ReceiptCursor } from './validation';
import type { RevisionSearchQuery } from './store-search';

type NamePage = { after?: NameCursor; limit?: number };
type RevisionPage = { groupId: string; beforeSeq?: number; limit?: number };
type TimelineTarget = { groupId: string; seq: number; expectedStateRevision: number; limit?: number };
type SessionTarget = { sessionId: string };

export interface QueryPayloads {
  getStateRevision: Record<string, never>;
  getBinding: SessionTarget;
  getHistoryProfiles: { sources: NativeSource[] };
  getRevisionHead: SessionTarget & { groupId: string; subject: string; membershipId: string; source: NativeSource };
  getPullOwners: { bindingIds: string[] };
  listProposals: SessionTarget & { membershipId: string };
  hasCommand: { commandId: string };
  getOverviewPage: OverviewQuery & { expectedStateRevision?: number };
  listGroups: NamePage;
  listMembers: NamePage & { groupId: string };
  listIndependentSessions: NamePage;
  getSession: SessionTarget;
  getSessionDetail: SessionTarget;
  getSessionPage: SessionTarget & { beforeSeq?: number; limit?: number; pendingOnly?: boolean };
  projectGroupOverview: NamePage & { groupId: string };
  projectInbox: RevisionPage & { membershipId: string };
  listRevisions: RevisionPage;
  getRevision: NamePage & { groupId: string; seq: number };
  searchRevisions: RevisionSearchQuery;
  getRevisionDiff: RevisionDiffQuery;
  getRevisionGraph: RevisionGraphQuery;
  getRevisionImpact: RevisionImpactQuery;
  getRevisionLabels: RevisionLabelsQuery;
  previewMemoryTransfer: MemoryTransferQuery;
  getPendingPage: PendingQuery;
  getRevisionTimeline: TimelineTarget & { beforeSeq?: number };
  getRevisionReceipts: TimelineTarget & { after?: ReceiptCursor };
  getDeliverableRevisions: { groupId: string; membershipId: string; seqs: number[] };
  getSessionContextState: SessionTarget;
  getRestoreBundle: SessionTarget & RestoreScope & { targetSessionId?: string; skipRevisions?: boolean };
}

export type CollaborationQueryOperation = keyof QueryPayloads;
export type CollaborationMutationOperation =
  | 'pull'
  | 'submitProposal'
  | 'submitDecision'
  | 'dismissProposal'
  | 'approveContext'
  | 'revokeApproval'
  | 'bindSession'
  | 'revokeBinding'
  | 'joinHistory'
  | 'unlinkHistory'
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
  | 'saveRevisionLabels'
  | 'importMemory'
  | 'withdrawRevision'
  | 'deleteRevisionContent'
  | 'confirmReceipts'
  | 'recordCompactionEvent'
  | 'savePreCompact'
  | 'nativeRestore'
  | 'saveSessionBlockers'
  | 'recordRestoreResult';

// Distribute over action unions (pull and nativeRestore). The transport supplies requestId.
type WithoutRequestId<T> = T extends unknown ? Omit<T, 'requestId'> & { requestId?: never } : never;
export type MutationPayloads = {
  [K in CollaborationMutationOperation]: WithoutRequestId<Parameters<CollaborationStore[K]>[0]>
};

type Operation = CollaborationQueryOperation | CollaborationMutationOperation;
export type OperationData<K extends Operation> =
  Extract<ReturnType<CollaborationStore[K]>, { ok: true }>['data'];

export type QueryArgs = {
  [P in CollaborationQueryOperation]: {} extends QueryPayloads[P]
    ? [operation: P, payload?: QueryPayloads[P], timeoutMs?: number]
    : [operation: P, payload: QueryPayloads[P], timeoutMs?: number]
}[CollaborationQueryOperation];
export type MutationArgs = {
  [P in CollaborationMutationOperation]: [operation: P, payload: MutationPayloads[P], requestId?: string, timeoutMs?: number]
}[CollaborationMutationOperation];

type OperationMessage<Payloads> = {
  [K in keyof Payloads]: { operation: K; payload: Payloads[K] }
}[keyof Payloads];

export type WorkerCommand =
  | {
    type: 'open';
    dataRoot: string;
    projectId: string;
  }
  | { type: 'close' }
  | ({ type: 'query' } & OperationMessage<QueryPayloads>)
  | ({ type: 'mutate'; requestId: string } & OperationMessage<MutationPayloads>);

export interface CallIdentity {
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
