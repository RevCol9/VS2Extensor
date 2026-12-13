import { requiresApproval } from './access';
import { isRevisionDeliverable } from './revisions';
import type {
  Membership,
  Receipt,
  Revision,
  Session,
  Subscription
} from './types';

export type InboxItemState = 'received' | 'paused' | 'approval' | 'ready';

export interface InboxItem {
  seq: number;
  title: string;
  state: InboxItemState;
}

export interface InboxCounts {
  total: number;
  received: number;
  paused: number;
  approval: number;
  ready: number;
}

export interface InboxProjection {
  membershipId: string;
  items: InboxItem[];
  counts: InboxCounts;
}

export type InboxProjectionResult =
  | { ok: true; projection: InboxProjection }
  | { ok: false; code: 'SESSION_MISMATCH' };

export interface ProjectInboxInput {
  membership: Membership;
  session: Session;
  subscriptions: readonly Subscription[];
  revisions: readonly Revision[];
  receipts: readonly Receipt[];
}

export interface ProjectGroupInboxInput {
  memberships: readonly Membership[];
  sessions: readonly Session[];
  subscriptions: readonly Subscription[];
  revisions: readonly Revision[];
  receipts: readonly Receipt[];
}

export type GroupInboxResult =
  | { ok: true; projections: InboxProjection[] }
  | { ok: false; code: 'SESSION_MISSING' | 'SESSION_MISMATCH' };

export function projectInbox(input: ProjectInboxInput): InboxProjectionResult {
  if (input.membership.sessionId !== input.session.id) {
    return { ok: false, code: 'SESSION_MISMATCH' };
  }
  return {
    ok: true,
    projection: projectForMember(
      input.membership,
      input.session,
      buildTopics(input.subscriptions),
      buildReceipts(input.receipts),
      input.revisions
    )
  };
}

export function projectGroupInbox(
  input: ProjectGroupInboxInput
): GroupInboxResult {
  const sessions = new Map(input.sessions.map(session => [session.id, session]));
  const topics = buildTopics(input.subscriptions);
  const receipts = buildReceipts(input.receipts);
  const revisionsByGroup = new Map<string, Revision[]>();
  for (const revision of input.revisions) {
    const revisions = revisionsByGroup.get(revision.groupId) ?? [];
    revisions.push(revision);
    revisionsByGroup.set(revision.groupId, revisions);
  }

  const projections: InboxProjection[] = [];
  for (const membership of input.memberships) {
    const session = sessions.get(membership.sessionId);
    if (!session) return { ok: false, code: 'SESSION_MISSING' };
    projections.push(projectForMember(
      membership,
      session,
      topics,
      receipts,
      revisionsByGroup.get(membership.groupId) ?? []
    ));
  }
  return { ok: true, projections };
}

function projectForMember(
  membership: Membership,
  session: Session,
  topics: ReadonlyMap<string, ReadonlySet<string>>,
  receipts: ReadonlyMap<string, ReadonlySet<number>>,
  revisions: readonly Revision[]
): InboxProjection {
  const empty = emptyCounts();
  if (membership.leftAtMs !== undefined) {
    return { membershipId: membership.id, items: [], counts: empty };
  }

  const memberKey = membershipKey(membership.groupId, membership.id);
  const subscribedTopics = topics.get(memberKey) ?? new Set<string>();
  const receivedSeqs = receipts.get(memberKey) ?? new Set<number>();
  const items: InboxItem[] = [];
  const counts = emptyCounts();

  for (const revision of revisions) {
    if (
      revision.groupId !== membership.groupId ||
      !isRevisionDeliverable(revision.status) ||
      revision.authorMembershipId === membership.id ||
      !subscribedTopics.has(revision.topic)
    ) {
      continue;
    }

    const state: InboxItemState = receivedSeqs.has(revision.seq)
      ? 'received'
      : session.mode === 'paused'
        ? 'paused'
        : requiresApproval(session.mode, revision.risk)
          ? 'approval'
          : 'ready';
    counts[state] += 1;
    counts.total += 1;
    items.push({ seq: revision.seq, title: revision.title, state });
  }

  items.sort((left, right) => right.seq - left.seq);
  return { membershipId: membership.id, items, counts };
}

function buildTopics(
  subscriptions: readonly Subscription[]
): Map<string, Set<string>> {
  const topics = new Map<string, Set<string>>();
  for (const subscription of subscriptions) {
    const key = membershipKey(subscription.groupId, subscription.membershipId);
    const values = topics.get(key) ?? new Set<string>();
    values.add(subscription.topic);
    topics.set(key, values);
  }
  return topics;
}

function buildReceipts(
  receipts: readonly Receipt[]
): Map<string, Set<number>> {
  const values = new Map<string, Set<number>>();
  for (const receipt of receipts) {
    const key = membershipKey(receipt.groupId, receipt.membershipId);
    const seqs = values.get(key) ?? new Set<number>();
    seqs.add(receipt.seq);
    values.set(key, seqs);
  }
  return values;
}

function membershipKey(groupId: string, membershipId: string): string {
  return JSON.stringify([groupId, membershipId]);
}

function emptyCounts(): InboxCounts {
  return { total: 0, received: 0, paused: 0, approval: 0, ready: 0 };
}
