import type { InboxCounts, InboxItemState } from '../domain/inbox';
import type { NameCursor } from './validation';

export type { InboxCounts };

export type StorageErrorCode =
  | 'INVALID_DATA_ROOT'
  | 'INVALID_PROJECT_ID'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_BUSY'
  | 'STORAGE_IO'
  | 'SCHEMA_UNKNOWN'
  | 'SCHEMA_UNSUPPORTED'
  | 'PROJECT_MISMATCH'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'NOT_AUTHORIZED'
  | 'INVALID_STATE';

export type StorageResult<T> =
  | {
    ok: true;
    data: T;
    stateRevision: number;
    replayed: boolean;
  }
  | {
    ok: false;
    code: StorageErrorCode;
    message: string;
  };

export interface GroupRecord {
  id: string;
  name: string;
}

export interface SessionRecord {
  id: string;
  agent: string;
  name: string;
  role: string;
  rules: string;
  fileLabel?: string;
  workNote: string;
  mode: 'confirm' | 'auto' | 'paused';
}

export interface MemberSummary {
  groupId: string;
  membershipId: string;
  sessionId: string;
  agent: string;
  name: string;
  role: string;
  mode: SessionRecord['mode'];
  joinedAtMs: number;
}

export interface RevisionSummary {
  requiresSeqs?: number[];
  unavailableLinks?: boolean;
  groupId: string;
  seq: number;
  subject: string;
  topic: string;
  title: string;
  risk: 'normal' | 'critical';
  status: 'active' | 'review' | 'replaced' | 'withdrawn';
  publishedAtMs: number;
}

export type DeliveryEvidence = 'manual' | 'agent' | 'handedOff' | 'failed' | 'unknown';

export interface RevisionDeliveryStatus {
  evidence?: DeliveryEvidence;
  membershipId: string;
  sessionId: string;
  name: string;
  role: string;
  agent: string;
  mode: SessionRecord['mode'];
  state: InboxItemState;
  receivedAtMs?: number;
}

export interface RevisionDetail extends RevisionSummary {
  handoffOverflow?: boolean;
  baseSeq?: number;
  authorMembershipId?: string;
  body: string;
  activeHeadSeq?: number;
  deliveries?: RevisionDeliveryStatus[];
  deliveryCounts?: Pick<InboxCounts, 'total' | 'received' | 'blocked'>;
  nextDeliveryCursor?: { name: string; id: string };
}

export interface SessionSummary {
  id: string;
  agent: string;
  name: string;
  role: string;
  mode: SessionRecord['mode'];
}

export interface ActiveMembershipDetail {
  groupId: string;
  groupName: string;
  membershipId: string;
  joinedAtMs: number;
  topics: string[];
}

export interface SessionDetail {
  session: SessionRecord;
  membership?: ActiveMembershipDetail;
}

export interface SessionPage {
  historyLinked?: true;
  bindingSuffix?: string;
  /** Worker to Host only. The Host checks liveness separately and strips this before replying. */
  pullBinding?: { id: string; owner?: string };
  detail: SessionDetail;
  inbox?: InboxPage;
  contextState: SessionContextState;
}

export interface MemberOverview extends MemberSummary {
  topics: string[];
  counts: InboxCounts;
  hasGap: boolean;
  highestReceivedSeq?: number;
}

export interface OverviewQuery {
  groupId?: string;
  groupAfter?: NameCursor;
  memberAfter?: NameCursor;
  independentAfter?: NameCursor;
  limit?: number;
}

export interface OverviewPage {
  groups: GroupRecord[];
  nextGroupCursor?: NameCursor;
  independentSessions: SessionSummary[];
  nextIndependentCursor?: NameCursor;
  activeGroup?: GroupOverviewPage;
}

export interface GroupOverviewPage {
  group: GroupRecord;
  counts: InboxCounts;
  activeRevisionCount: number;
  memberCount: number;
  subscribersByTopic: Record<string, number>;
  members: MemberOverview[];
  nextMemberCursor?: { name: string; id: string };
  recentRevisions: RevisionSummary[];
}

export interface DeliverableRevision {
  requiresSeqs?: number[];
  seq: number;
  subject: string;
  topic: string;
  title: string;
  body: string;
  risk: 'normal' | 'critical';
  publishedAtMs: number;
  authorName?: string;
  receivedAtMs?: number;
}

export interface DeliverableBatch {
  knownPrerequisiteSeqs?: number[];
  /** Selected prerequisites in chains containing a recipient-authored revision with no delivered body. */
  bridgedPrerequisiteSeqs?: number[];
  binding?: { id: string; suffix: string };
  groupId: string;
  groupName: string;
  membershipId: string;
  sessionId: string;
  targetName: string;
  targetRole: string;
  targetAgent: string;
  mode: SessionRecord['mode'];
  revisions: DeliverableRevision[];
}

export interface InboxItemSummary {
  requiresSeqs?: number[];
  prerequisiteCheck?: 'overflow' | 'unavailable' | { knownSeqs: number[]; selectSeqs: number[] };
  evidence?: DeliveryEvidence;
  approvalExpiresAtMs?: number;
  seq: number;
  title: string;
  topic: string;
  risk: 'normal' | 'critical';
  state: InboxItemState;
}

export interface InboxPage {
  membershipId: string;
  items: InboxItemSummary[];
  counts: InboxCounts;
  pendingCounts?: import('./store-pending').PendingCounts;
  nextCursor?: number;
}

export type CompactionOutcome = 'completed' | 'cancelled' | 'unknown';

export type RestoreRecordStatus = 'generated' | 'handed_off' | 'confirmed';

export interface StoredOpenBlocker {
  id: string;
  text: string;
  createdEpoch: number;
  lastTouchedEpoch: number;
  status: 'open' | 'closed';
}

export interface RestoreRecordSummary {
  id: string;
  sessionId: string;
  epoch: number;
  planDigest: string;
  status: RestoreRecordStatus;
  byteLength: number;
  omittedCount: number;
  createdAtMs: number;
  confirmedAtMs?: number;
}

export interface SessionContextState {
  sessionId: string;
  epoch: number;
  needsRestore: boolean;
  openBlockers: StoredOpenBlocker[];
  lastSavedAtMs?: number;
  missingCheckpoint?: boolean;
  latestRestore?: RestoreRecordSummary;
}

export interface RestoreBundleRevision {
  requiresSeqs?: number[];
  seq: number;
  subject: string;
  hasCurrentRevision?: boolean;
  topic: string;
  title: string;
  body: string;
  risk: 'normal' | 'critical';
  status: 'active' | 'review' | 'replaced' | 'withdrawn';
  baseSeq?: number;
  authorMembershipId?: string;
  authorName?: string;
  subscribed: boolean;
  wasReceived: boolean;
  isAuthor: boolean;
}

export interface RestoreScope {
  beforeSeq?: number;
  taskRequiredSeqs?: number[];
}

export interface RestoreScopePage {
  items: Pick<RestoreBundleRevision, 'seq' | 'status' | 'topic' | 'risk'>[];
  nextCursor?: number;
}

export interface RestoreBundle {
  scopePage?: RestoreScopePage;
  detail: SessionDetail;
  contextState: SessionContextState;
  revisions: RestoreBundleRevision[];
  handoffTarget?: Pick<SessionRecord, 'id' | 'agent' | 'name' | 'role' | 'mode'> & {
    membership?: ActiveMembershipDetail;
    receivedSeqs: number[];
  };
}
