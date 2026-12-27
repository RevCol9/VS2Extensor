import { integer, invalidInput, storeFailure, text, type StoreContext } from './store-helpers';
import { approvalExpiry, prerequisiteTopics, sentOutcome } from './store-revisions';
import type { MemberSummary, StorageResult } from './types';
import { isPendingQuery, type PendingCursor, type PendingKind, type PendingQuery } from './validation';

export interface PendingCounts {
  approval: number;
  verify: number;
  blocked: number;
}

export interface PendingPage {
  counts: PendingCounts;
  items: Array<PendingCursor & Pick<MemberSummary, 'sessionId' | 'name' | 'agent'> & {
    title: string;
    kind: PendingKind;
    reason?: 'unavailable' | 'overflow' | 'handedOff' | 'failed' | 'unknown' | 'authorized';
    received?: true;
  }>;
  nextCursor?: PendingCursor;
}

// Resolve each active chain once per query, before joining the group's recipients.
// A member must subscribe to every topic, including self-authored prerequisites.
const requirements = `WITH requirements AS MATERIALIZED (
  SELECT r.seq, ${prerequisiteTopics} AS topics
  FROM revisions r
  WHERE r.group_id = $groupId AND r.status = 'active'
    AND EXISTS (SELECT 1 FROM revision_dependencies d WHERE d.group_id = r.group_id AND d.seq = r.seq)
)`;

const disposition = `coalesce(
  CASE
    WHEN req.topics IN ('overflow', 'unavailable') THEN req.topics
    WHEN req.topics IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(req.topics) topic
      WHERE NOT EXISTS (
        SELECT 1 FROM subscriptions sub
        WHERE sub.group_id = m.group_id AND sub.member_id = m.id AND sub.topic = topic.value
      )
    ) THEN 'unavailable'
  END,
  CASE WHEN rc.received_ms IS NULL THEN coalesce(
    ${sentOutcome},
    CASE WHEN ${approvalExpiry} > $now THEN 'authorized'
      WHEN s.mode = 'confirm' OR r.critical = 1 THEN 'approval' END
  ) END
)`;

const matches = {
  approval: "state = 'approval'",
  verify: "state IN ('handedOff', 'failed', 'unknown', 'authorized')",
  blocked: "state IN ('unavailable', 'overflow')"
};

// Keep revisions first so a page can stop in (seq DESC, member ASC) order.
function candidates(membershipId?: string) {
  return `
    FROM revisions r
    LEFT JOIN requirements req ON req.seq = r.seq
    CROSS JOIN memberships m ON m.group_id = r.group_id AND m.left_ms IS NULL
    JOIN sessions s ON s.id = m.session_id AND s.mode <> 'paused'
    JOIN subscriptions t ON t.group_id = m.group_id AND t.member_id = m.id AND t.topic = r.topic
    LEFT JOIN receipts rc ON rc.group_id = m.group_id AND rc.member_id = m.id AND rc.seq = r.seq
    WHERE r.group_id = $groupId AND r.status = 'active' AND r.author_member IS NOT m.id
      ${membershipId ? 'AND m.id = $membershipId' : ''}
  `;
}

// The aggregate and the page share a read transaction and a single approval expiry cutoff.
export function readPendingCounts(
  ctx: StoreContext, { groupId, membershipId }: Pick<PendingQuery, 'groupId' | 'membershipId'>, now = Date.now()
): PendingCounts {
  const scope = membershipId
    ? 'SELECT 1 FROM memberships WHERE group_id = $groupId AND id = $membershipId AND left_ms IS NULL'
    : 'SELECT 1 FROM groups WHERE id = $groupId';
  // Evaluate the classification just once per pair. Keep only the state in the aggregate.
  const row = ctx.database.prepare(`
    ${requirements}, pending AS MATERIALIZED (SELECT ${disposition} AS state ${candidates(membershipId)})
    SELECT COUNT(*) FILTER (WHERE ${matches.approval}) AS approval,
      COUNT(*) FILTER (WHERE ${matches.verify}) AS verify,
      COUNT(*) FILTER (WHERE ${matches.blocked}) AS blocked
    FROM pending HAVING EXISTS (${scope})
  `).get({ groupId, now, ...(membershipId && { membershipId }) });
  if (!row) throw storeFailure('NOT_FOUND', 'Group or active membership not found.');
  return { approval: integer(row.approval), verify: integer(row.verify), blocked: integer(row.blocked) };
}

export function getPendingPage(ctx: StoreContext, query: PendingQuery): StorageResult<PendingPage> {
  if (!isPendingQuery(query)) return invalidInput('Invalid pending page.');
  return ctx.read(revision => {
    if (revision !== query.expectedStateRevision) throw storeFailure('CONFLICT', 'Project state changed.');
    const { groupId, membershipId, kind, after, limit = 20 } = query;
    const now = Date.now();
    const counts = readPendingCounts(ctx, query, now);
    if (kind ? !counts[kind] : !counts.approval && !counts.verify && !counts.blocked) {
      return { counts, items: [] };
    }
    const rows = ctx.database.prepare(`
      ${requirements}
      SELECT r.seq, r.title, m.id AS member_id, m.session_id, s.name, s.agent,
        rc.received_ms, ${disposition} AS state
      ${candidates(membershipId)}
        ${after ? 'AND r.seq <= $seq AND (r.seq < $seq OR m.id > $member)' : ''}
        AND ${kind ? matches[kind] : 'state IS NOT NULL'}
      ORDER BY r.seq DESC, m.id ASC LIMIT $take
    `).all({
      groupId, now, take: limit + 1, ...(membershipId && { membershipId }),
      ...(after && { seq: after.seq, member: after.membershipId })
    });
    const more = rows.length > limit;
    if (more) rows.pop();
    const items = rows.map((row): PendingPage['items'][number] => {
      const item = {
        seq: integer(row.seq), title: text(row.title), membershipId: text(row.member_id),
        sessionId: text(row.session_id), name: text(row.name), agent: text(row.agent)
      };
      const reason = row.state;
      if (reason === 'approval') return { ...item, kind: 'approval' };
      if (reason === 'unavailable' || reason === 'overflow') {
        return { ...item, kind: 'blocked', reason, ...(row.received_ms !== null && { received: true }) };
      }
      if (reason === 'authorized' || reason === 'handedOff' || reason === 'failed' || reason === 'unknown') {
        return { ...item, kind: 'verify', reason };
      }
      throw storeFailure('INVALID_STATE', 'Invalid pending state.');
    });
    const last = items.at(-1);
    return {
      counts, items,
      ...(more && last ? { nextCursor: { seq: last.seq, membershipId: last.membershipId } } : {})
    };
  });
}
