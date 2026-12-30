import type {
  BudgetEstimationMethod,
  ContextBudgetPart,
  ContextOmission,
  InvalidationWarning
} from '../context/types';
import type { HistoryDirectory, HistoryEntry, HistoryTool } from '../adapters/history';
import type { ReceiveMode, Risk } from '../domain/types';
import type { PendingPage } from '../storage/store-pending';
import type { OperationData, QueryPayloads, MutationPayloads } from '../storage/worker-protocol';
import type { RevisionReceiptPage, RevisionTimelinePage } from '../storage/store-timeline';
import type { NameCursor, PendingQuery, ReceiptCursor } from '../storage/validation';
import type {
  MemberSummary,
  OverviewPage,
  OverviewQuery,
  RestoreScope,
  RestoreScopePage,
  RevisionDetail,
  RevisionSummary,
  SessionPage,
  StoredOpenBlocker
} from '../storage/types';

export const COLLAB_PROTOCOL_VERSION = 1;

export interface WorkspaceRootOption {
  id: string;
  label: string;
}

export type CollabErrorCode =
  | 'CANCELLED'
  | 'UNTRUSTED'
  | 'NO_PROJECT'
  | 'ROOT_SELECTION_REQUIRED'
  | 'INVALID_PROJECT_ROOT'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_BUSY'
  | 'STORAGE_IO'
  | 'SCHEMA_UNKNOWN'
  | 'SCHEMA_UNSUPPORTED'
  | 'PROJECT_MISMATCH'
  | 'INVALID_INPUT'
  | 'INVALID_VIEW'
  | 'NOT_FOUND'
  | 'NOT_AUTHORIZED'
  | 'CONFLICT'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INVALID_STATE'
  | 'PREVIEW_STALE'
  | 'COPY_FAILED'
  | 'WORKER_TIMEOUT'
  | 'WORKER_FAILED'
  | 'OUTCOME_UNKNOWN';

export interface CollabError {
  code: CollabErrorCode;
  message: string;
  clipboardWritten?: true;
  outcome?: 'unknown';
  requestId?: string;
}

export interface CollabProjectContext {
  status: 'ready' | 'untrusted' | 'no_project' | 'select_root' | 'unavailable';
  roots: WorkspaceRootOption[];
  selectedRootId?: string;
  projectLabel?: string;
  error?: CollabError;
}

export interface CollabSnapshotData extends OverviewPage {
  context: CollabProjectContext;
}

export interface CollabPreviewData {
  breakdown?: ContextBudgetPart[];
  estimatedTokens?: number;
  approval?: { bindingSuffix: string; criticalSeqs: number[] };
  previewId: string;
  groupId: string;
  membershipId: string;
  targetName: string;
  targetRole: string;
  targetAgent: string;
  seqs: number[];
  digest: string;
  text: string;
  redactions: number;
  byteLength: number;
  expiresAtMs: number;
  stateRevision: number;
}

export interface CollabCopyData {
  copied: true;
  previewId: string;
  membershipId: string;
  seqs: number[];
}

export interface CollabConfirmReceiptData {
  groupId: string;
  membershipId: string;
  seqs: number[];
  replayed: boolean;
}

export type PullStatus = 'bound' | 'connected' | 'interrupted' | 'unknown';

export interface CollabPullStatusMessage {
  protocol: 1;
  type: 'collab.pullStatus';
  viewId: string;
  sessionId: string;
  pullStatus: PullStatus;
  pullVersion: number;
  proposalExpiresAtMs?: number;
  autoDetect?: true | 'local';
  proposalSaved?: true | 'withdrawn' | 'corrected';
}

export type CollabSessionDetailData = Omit<SessionPage, 'pullBinding'> & {
  compactAvailable?: boolean;
  pullAvailable?: boolean;
  claudeAvailable?: boolean;
  pullStatus?: PullStatus;
  pullVersion?: number;
  proposalExpiresAtMs?: number;
  autoDetect?: true | 'local';
};

export interface CollabRestorePreviewData {
  breakdown?: ContextBudgetPart[];
  previewId: string;
  sessionId: string;
  sessionName: string;
  role: string;
  agent: string;
  groupId?: string;
  groupName?: string;
  epoch: number;
  needsRestore: boolean;
  stateRevision: number;
  status: 'ready' | 'CONTEXT_REQUIRED_OVERFLOW';
  text: string;
  digest: string;
  byteLength: number;
  requiredBytes: number;
  estimatedTokens: number;
  requiredTokens: number;
  effectiveTokenBudget?: number;
  effectiveByteBudget?: number;
  estimationMethod: BudgetEstimationMethod;
  redactions: number;
  includedSeqs: number[];
  includedRestoreSeqs: number[];
  includedNewSeqs: number[];
  blockedSeqs: number[];
  warnings: InvalidationWarning[];
  omissions: ContextOmission[];
  reviewRequired: boolean;
  assemblyDurationMs: number;
  expiresAtMs: number;
}

export interface CollabHandoffPreviewData {
  breakdown?: ContextBudgetPart[];
  requiredTokens?: number;
  requiredBytes?: number;
  effectiveTokenBudget?: number;
  effectiveByteBudget?: number;
  reviewableRevisions: { seq: number; topic: string; risk: 'normal' | 'critical'; requiresSeqs?: readonly number[] }[];
  previewId: string;
  sourceSessionId: string;
  sourceSessionName: string;
  targetMode: 'new' | 'existing';
  targetSessionId?: string;
  targetAgent: string;
  targetName: string;
  targetRole: string;
  status: 'ready' | 'CONTEXT_REQUIRED_OVERFLOW';
  text: string;
  digest: string;
  byteLength: number;
  estimatedTokens: number;
  estimationMethod: BudgetEstimationMethod;
  redactions: number;
  includedSeqs: number[];
  warnings: InvalidationWarning[];
  omissions: ContextOmission[];
  reviewRequired: boolean;
  stateRevision: number;
  expiresAtMs: number;
}

export interface CollabEnvelopeBase {
  protocol: 1;
  requestId: string;
  viewId: string;
  expectedStateRevision?: number;
}

type VersionedRequest<T extends string, P> = CollabEnvelopeBase & {
  type: T;
  expectedStateRevision: number;
  payload: Omit<P, 'expectedStateRevision' | 'requestId'>;
};

export type TransferTarget = { groupId: string; direction: 'import' | 'export' };
export type TransferRequest =
  | VersionedRequest<'collab.previewMemoryTransfer', TransferTarget>
  | VersionedRequest<'collab.confirmMemoryTransfer', TransferTarget & { previewId: string }>;

export type HistoryRequest =
  | (CollabEnvelopeBase & {
    type: 'collab.listHistory';
    payload: { agent: HistoryTool; cursor?: string; refresh?: boolean };
  })
  | (CollabEnvelopeBase & { type: 'collab.previewHistory'; payload: { ref: string; cursor?: string; crossProject?: true } })
  | (CollabEnvelopeBase & { type: 'collab.openHistoryProject'; payload: { ref: string } })
  | (CollabEnvelopeBase & { type: 'collab.closeHistory'; payload: Record<string, never> })
  | VersionedRequest<'collab.joinHistory', {
    ref: string;
    groupId?: string;
    newGroupName?: string;
    topics: string[];
    name?: string;
    role?: string;
    mode?: ReceiveMode;
    reuseSessionId?: string;
    switchFrom?: string;
  }>
  | VersionedRequest<'collab.unlinkHistory', { sessionId: string }>
  | (CollabEnvelopeBase & { type: 'collab.getHistoryBase'; payload: {
    ref: string; sessionId: string; groupId: string; membershipId: string; subject: string
  } });

export interface HistoryItem {
  ref: string;
  title: string;
  agent: HistoryTool;
  identityLabel: string;
  updatedAt: number;
  projectLabel: string;
  rootId?: string;
  unavailableReason?: HistoryEntry['issue'];
  linked?: NonNullable<OperationData<'getHistoryProfiles'>[number]>;
}

export type CollabRequest =
  | HistoryRequest
  | VersionedRequest<'collab.openProposalPull', QueryPayloads['listProposals']>
  | VersionedRequest<'collab.listProposals', QueryPayloads['listProposals']>
  | VersionedRequest<'collab.dismissProposal', QueryPayloads['listProposals'] & { id: string }>
  | TransferRequest
  | (CollabEnvelopeBase & { type: 'collab.cancelMemoryTransfer'; payload: { previewRequestId: string } })
  | VersionedRequest<'collab.searchRevisions', QueryPayloads['searchRevisions']>
  | VersionedRequest<'collab.getRevisionDiff', QueryPayloads['getRevisionDiff']>
  | VersionedRequest<'collab.getRevisionGraph', QueryPayloads['getRevisionGraph']>
  | VersionedRequest<'collab.getRevisionImpact', QueryPayloads['getRevisionImpact']>
  | VersionedRequest<'collab.getRevisionLabels', QueryPayloads['getRevisionLabels']>
  | VersionedRequest<'collab.saveRevisionLabels', MutationPayloads['saveRevisionLabels']>
  | (CollabEnvelopeBase & {
    expectedStateRevision: number;
    payload: { sessionId: string };
  } & ({ type: 'collab.pairSession' } | { type: 'collab.unpairSession' } |
    { type: 'collab.openPull' } | { type: 'collab.stopPull' } | { type: 'collab.compactCodex' }))
  | (CollabEnvelopeBase & {
    type: 'collab.snapshot';
    payload: OverviewQuery;
  })
  | (CollabEnvelopeBase & {
    type: 'collab.selectRoot';
    payload: { rootId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.listRevisions';
    payload: { groupId: string; beforeSeq?: number; limit?: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.getRevision';
    payload: { groupId: string; seq: number; after?: NameCursor; limit?: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.getPendingPage';
    expectedStateRevision: number;
    payload: Omit<PendingQuery, 'expectedStateRevision'>;
  })
  | (CollabEnvelopeBase & {
    type: 'collab.getRevisionTimeline';
    expectedStateRevision: number;
    payload: { groupId: string; seq: number; beforeSeq?: number; limit?: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.getRevisionReceipts';
    expectedStateRevision: number;
    payload: { groupId: string; seq: number; after?: ReceiptCursor; limit?: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.getSession';
    payload: { sessionId: string; beforeSeq?: number; limit?: number; pendingOnly?: boolean };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.createGroup';
    payload: { name: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.renameGroup';
    expectedStateRevision: number;
    payload: { groupId: string; name: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.deleteGroup';
    expectedStateRevision: number;
    payload: { groupId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.createSession';
    payload: { agent: string; name: string; role: string; mode?: ReceiveMode };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.deleteSession';
    payload: { sessionId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.join';
    payload: { sessionId: string; groupId: string; topics: string[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.switchGroup';
    payload: { groupId: string; membershipId: string; targetGroupId: string; topics: string[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.leave';
    payload: { groupId: string; membershipId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.saveProfile';
    payload: {
      sessionId: string;
      name?: string;
      role?: string;
      rules?: string;
      workNote?: string;
      fileLabel?: string | null;
      mode?: ReceiveMode;
    } & (
      | { topics?: undefined; groupId?: string; membershipId?: string }
      | { topics: string[]; groupId: string; membershipId: string }
    );
  })
  | (CollabEnvelopeBase & {
    type: 'collab.publish';
    payload: {
      historyRef?: string;
      groupId: string;
      sourceMemberId?: string;
      subject: string;
      baseSeq?: number;
      requiresSeqs?: number[];
      topic: string;
      title: string;
      body: string;
      risk: Risk;
    };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.withdraw';
    payload: { groupId: string; seq: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.deleteContent';
    payload: { groupId: string; seq: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.preview';
    payload: { groupId: string; membershipId: string; seqs: number[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.approveContext';
    payload: { previewId: string; criticalSeqs: number[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.revokeApproval';
    expectedStateRevision: number;
    payload: { groupId: string; membershipId: string; seq: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.copy';
    payload: { previewId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.confirmReceipt';
    payload: { groupId: string; membershipId: string; seqs: number[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.saveBlockers';
    payload: { sessionId: string; blockers: StoredOpenBlocker[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.restorePreview';
    payload: RestoreScope & {
      sessionId: string;
      budgetTokens?: number;
      maxUtf8Bytes?: number;
    };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.copyRestore';
    payload: { previewId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.confirmRestore';
    payload: {
      sessionId: string;
      epoch: number;
      planDigest: string;
      byteLength: number;
      omittedCount: number;
    };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.handoffPreview';
    payload: RestoreScope & {
      sourceSessionId: string;
      targetMode: 'new' | 'existing';
      targetSessionId?: string;
      targetAgent: string;
      targetName?: string;
      targetRole?: string;
      includeRole?: boolean;
      includeBlockers?: boolean;
      includeAgreements?: boolean;
      includeWorkNote?: boolean;
      budgetTokens?: number;
    };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.reviewHandoff';
    expectedStateRevision: number;
    payload: { previewId: string; seqs: number[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.executeHandoff';
    payload: { previewId: string };
  });

export type CollabResponseData =
  | { proposals: OperationData<'listProposals'> }
  | { dismissed: boolean }
  | { items: HistoryItem[]; nextCursor?: string; notice?: HistoryDirectory['unavailable'] | 'incomplete' }
  | { messages: { role: 'user' | 'assistant'; text: string }[]; nextCursor?: string; notice?: 'metadata' | 'incomplete' }
  | { sessionId: string; groupId: string; membershipId: string }
  | { head?: OperationData<'getRevisionHead'> }
  | CollabSnapshotData
  | CollabSessionDetailData
  | CollabPreviewData
  | { approvalExpiresAtMs: number }
  | CollabCopyData
  | CollabConfirmReceiptData
  | { scopePage: RestoreScopePage }
  | CollabRestorePreviewData
  | CollabHandoffPreviewData
  | { copied: true; previewId: string; sessionId: string; epoch: number; digest: string }
  | { copied: true; createdNewSession: boolean; targetSessionId?: string; targetAgent: string; targetName: string; digest: string }
  | { sessionId: string; epoch: number; confirmed: true }
  | { revisions: RevisionSummary[]; nextCursor?: number }
  | { revision: RevisionDetail }
  | { search: OperationData<'searchRevisions'> }
  | { diff: OperationData<'getRevisionDiff'> }
  | { graph: OperationData<'getRevisionGraph'> }
  | { impact: OperationData<'getRevisionImpact'> }
  | { labels: OperationData<'getRevisionLabels'> }
  | { transfer: OperationData<'previewMemoryTransfer'> & { previewId?: string } }
  | { transferred: number }
  | { cancelled: true }
  | { pending: PendingPage }
  | { timeline: RevisionTimelinePage }
  | { receipts: RevisionReceiptPage }
  | { groupId: string }
  | { sessionId: string }
  | { groupId: string; membershipId: string }
  | { groupId: string; seq: number }
  | { members: MemberSummary[] }
  | null;

// A root selection replies to the old view and hands it the new project-scoped ID.
export type CollabResponseMessage = { nextViewId?: string } & (
  | {
    protocol: 1;
    type: 'collab.response';
    requestId: string;
    viewId: string;
    stateRevision: number;
    ok: true;
    data: CollabResponseData;
  }
  | {
    protocol: 1;
    type: 'collab.response';
    requestId: string;
    viewId: string;
    stateRevision: number;
    ok: false;
    error: CollabError;
  });

export interface CollabInitMessage {
  protocol: 1;
  type: 'collab.init';
  viewId: string;
  context: CollabProjectContext;
}

export type DecodeCollabResult =
  | { ok: true; request: CollabRequest }
  | { ok: false; requestId: string; viewId: string; error: CollabError };
