import { requiresApproval } from './access';
import { isRevisionDeliverable } from './revisions';
import type {
  Membership,
  Receipt,
  Revision,
  Session,
  Subscription
} from './types';

export type InboxItemState = 'received' | 'paused' | 'blocked' | 'approval' | 'ready';

export interface InboxItem {
  seq: number;
  title: string;
  state: InboxItemState;
}

export interface InboxCounts {
  total: number;
  received: number;
  paused: number;
  blocked?: number;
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
      buildRevisions(input.revisions, input.membership.groupId)
    )
  };
}

export function projectGroupInbox(
  input: ProjectGroupInboxInput
): GroupInboxResult {
  const sessions = new Map(input.sessions.map(session => [session.id, session]));
  const topics = buildTopics(input.subscriptions);
  const receipts = buildReceipts(input.receipts);
  const revisions = buildRevisions(input.revisions);

  const projections: InboxProjection[] = [];
  for (const membership of input.memberships) {
    const session = sessions.get(membership.sessionId);
    if (!session) return { ok: false, code: 'SESSION_MISSING' };
    projections.push(projectForMember(
      membership,
      session,
      topics,
      receipts,
      revisions
    ));
  }
  return { ok: true, projections };
}

interface IndexedRevision {
  revision: Revision;
  requiredTopics?: string[] | null;
}

// The domain stays independent of storage. The boundary test uses the receipt batch limit.
const MAX_HANDOFF_ITEMS = 100;

// Resolve shared ancestors once per dependent. Only topic membership varies by recipient.
function buildRevisions(revisions: readonly Revision[], groupId?: string) {
  const groups = new Map<string, Map<number, IndexedRevision>>();
  for (const revision of revisions) {
    if ((groupId !== undefined && revision.groupId !== groupId) || !isRevisionDeliverable(revision.status)) continue;
    const group = groups.get(revision.groupId) ?? new Map<number, IndexedRevision>();
    group.set(revision.seq, { revision });
    groups.set(revision.groupId, group);
  }
  for (const group of groups.values()) {
    for (const entry of group.values()) {
      if (entry.revision.requiresSeqs?.length) entry.requiredTopics = prerequisiteTopics(entry.revision, group);
    }
  }
  return groups;
}

function prerequisiteTopics(root: Revision, active: ReadonlyMap<number, IndexedRevision>): string[] | null {
  const needed = new Set([root.seq]);
  const topics = new Set<string>();
  // The handoff limit includes the dependent itself. Edges must point backwards.
  for (const seq of needed) {
    const current = active.get(seq)?.revision;
    if (!current) return null;
    topics.add(current.topic);
    for (const parent of current.requiresSeqs ?? []) {
      if (parent >= seq) return null;
      needed.add(parent);
      if (needed.size > MAX_HANDOFF_ITEMS) return null;
    }
  }
  return [...topics];
}

function projectForMember(
  membership: Membership,
  session: Session,
  topics: ReadonlyMap<string, ReadonlySet<string>>,
  receipts: ReadonlyMap<string, ReadonlySet<number>>,
  revisions: ReadonlyMap<string, ReadonlyMap<number, IndexedRevision>>
): InboxProjection {
  if (membership.leftAtMs !== undefined) {
    return { membershipId: membership.id, items: [], counts: emptyCounts() };
  }

  const memberKey = membershipKey(membership.groupId, membership.id);
  const subscribedTopics = topics.get(memberKey) ?? new Set<string>();
  const receivedSeqs = receipts.get(memberKey) ?? new Set<number>();
  const items: InboxItem[] = [];
  const counts = emptyCounts();

  for (const { revision, requiredTopics } of revisions.get(membership.groupId)?.values() ?? []) {
    if (revision.authorMembershipId === membership.id || !subscribedTopics.has(revision.topic)) continue;

    let state: InboxItemState;
    if (receivedSeqs.has(revision.seq)) state = 'received';
    else if (session.mode === 'paused') state = 'paused';
    else if (requiredTopics === null || requiredTopics?.some(topic => !subscribedTopics.has(topic))) state = 'blocked';
    else state = requiresApproval(session.mode, revision.risk) ? 'approval' : 'ready';
    counts[state] = (counts[state] ?? 0) + 1;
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
