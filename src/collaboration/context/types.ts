import type { AccessPermissions, ReceiveMode, RevisionStatus, Risk } from '../domain/types';
import type { DisplayLanguage } from '../../shared/language';

export type ContextPurpose = 'restore' | 'target-context' | 'handoff';

export type ContextProvenance = 'restore' | 'new';

export type OptionalBlockKind =
  | 'recomputable-commands'
  | 'recomputable-files'
  | 'history-experiment'
  | 'settled-decision'
  | 'open-blocker';

export interface OpenBlockerItem {
  id: string;
  text: string;
  createdEpoch: number;
  lastTouchedEpoch: number;
  status: 'open' | 'closed';
}

export interface ContextRevisionCandidate {
  seq: number;
  subject: string;
  topic: string;
  title: string;
  body: string;
  risk: Risk;
  status: RevisionStatus;
  /** A newer head exists even if subscription filtering omitted it from this snapshot. */
  hasCurrentRevision?: boolean;
  baseSeq?: number;
  authorMembershipId?: string;
  authorName?: string;
  subscribed: boolean;
  wasReceived: boolean;
  isAuthor: boolean;
  approval: 'pending' | 'approved';
  evidenceValid?: boolean;
  requiresSeqs?: readonly number[];
}

export interface OptionalContextItem {
  id: string;
  kind: OptionalBlockKind;
  label: string;
  text: string;
  seq?: number;
  /** Optional explicit token override used by deterministic synthetic budget tests. */
  explicitTokens?: number;
}

export interface ContextTargetIdentity {
  projectId: string;
  groupId?: string;
  groupName?: string;
  sessionId: string;
  membershipId?: string;
  sessionName: string;
  role: string;
  agent: string;
  rules: string;
  workNote?: string;
  mode: ReceiveMode;
  trusted: boolean;
  projectMatches: boolean;
  groupMatches: boolean;
  bindingMatches: boolean;
  membershipActive: boolean;
  permissions: AccessPermissions;
  contextEpoch: number;
  stateRevision: number;
  policyVersion?: string;
}

export interface ContextBudgetConstraints {
  userTokenLimit?: number;
  toolTokenLimit?: number;
  remainingContextTokens?: number;
  maxUtf8Bytes?: number;
  /** When omitted, UTF-8 byte hard limit + conservative byte heuristic is used. */
  tokenCounter?: (text: string) => number;
}

export interface ContextPlanInput {
  purpose: ContextPurpose;
  /** Select the fixed wording before measuring and hashing the package. */
  language?: DisplayLanguage;
  target: ContextTargetIdentity;
  revisions: readonly ContextRevisionCandidate[];
  /** Explicit revision seqs needed for the current task (optional; defaults to all A ∩ K for restore). */
  taskRequiredSeqs?: readonly number[];
  /** Explicit new revision seqs permitted for delivery in this turn/plan. */
  allowedNewSeqs?: readonly number[];
  /** Direct prerequisite map (dependent seq -> required prerequisite seqs). Merged with revision.requiresSeqs. */
  directPrerequisites?: Readonly<Record<number, readonly number[]>>;
  /** Open blockers retained for this session until closed or expired. */
  openBlockers?: readonly OpenBlockerItem[];
  /** Optional supplementary context blocks subject to fixed-order trimming. */
  optionalBlocks?: readonly OptionalContextItem[];
  /** Whether private workNote should be included (true for own restore, false by default for cross-tool handoff). */
  includeWorkNote?: boolean;
  /** Whether a real active Extensor pull channel exists (false in manual mode). */
  hasPullChannel?: boolean;
  /** Native restore only. Null denotes no recorded save time. */
  fallbackSavedAtMs?: number | null;
  budget?: ContextBudgetConstraints;
  /** Optional explicit token overrides per block id (used for exact §14.2 synthetic replay). */
  blockTokenOverrides?: Readonly<Record<string, number>>;
}

export type OmissionReasonCode =
  | 'NOT_AUTHORIZED'
  | 'NOT_VISIBLE'
  | 'APPROVAL_REQUIRED'
  | 'PAUSED'
  | 'SUPERSEDED_OR_WITHDRAWN'
  | 'EVIDENCE_INVALID'
  | 'MISSING_PREREQUISITE'
  | 'DEPENDENCY_CYCLE'
  | 'BUDGET_EXCEEDED'
  | 'PRIVATE_NOT_SELECTED';

export interface ContextOmission {
  kind: 'revision' | 'optional' | 'private-work-note';
  ref: string;
  seq?: number;
  subject?: string;
  reason: OmissionReasonCode;
  message: string;
}

export interface InvalidationWarning {
  kind: 'subject_pending_update' | 'subject_withdrawn' | 'prerequisite_blocked';
  subject?: string;
  oldSeq?: number;
  blockedSeq?: number;
  /** Safe user-facing summary that NEVER leaks unauthorized/pending revision titles. */
  message: string;
}

export interface SelectedRevisionItem {
  revision: ContextRevisionCandidate;
  provenance: ContextProvenance[];
  /** Retained until dependency and budget checks decide whether the replacement is delivered. */
  replacesKnownSeq?: number;
}

export interface ContextSelectionResult {
  authorizedSeqs: number[];
  knownReceivedSeqs: number[];
  knownAuthoredSeqs: number[];
  restoreSeqs: number[];
  newSeqs: number[];
  selected: SelectedRevisionItem[];
  warnings: InvalidationWarning[];
  omissions: ContextOmission[];
}

export interface OrderedContextResult {
  ordered: SelectedRevisionItem[];
  blockedSeqs: number[];
  warnings: InvalidationWarning[];
  omissions: ContextOmission[];
}

export type BudgetEstimationMethod = 'custom-tokenizer' | 'utf8-bytes-heuristic';

/** Aggregate costs only. Never forward rendered blocks, labels or candidate identifiers. */
export interface ContextBudgetPart {
  kind: 'frame' | 'role' | 'task' | 'warning' | 'prerequisite' | 'agreement' | 'optional' | 'omissions';
  byteLength: number;
  estimatedTokens: number;
}

export interface ContextPlanResult {
  status: 'ready' | 'CONTEXT_REQUIRED_OVERFLOW';
  purpose: ContextPurpose;
  text: string;
  digest: string;
  byteLength: number;
  requiredBytes: number;
  estimatedTokens: number;
  requiredTokens: number;
  effectiveTokenBudget?: number;
  effectiveByteBudget?: number;
  estimationMethod: BudgetEstimationMethod;
  /** Costs of the final package, or just the required package when copying is blocked. */
  breakdown: ContextBudgetPart[];
  redactions: number;
  includedSeqs: number[];
  includedRestoreSeqs: number[];
  includedNewSeqs: number[];
  includedOptionalIds: string[];
  blockedSeqs: number[];
  warnings: InvalidationWarning[];
  omissions: ContextOmission[];
  reviewRequired: boolean;
  assemblyDurationMs: number;
}
