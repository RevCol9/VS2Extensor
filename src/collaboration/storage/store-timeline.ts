import { integer, invalidInput, revisionStatus, storeFailure, text, type StoreContext } from './store-helpers';
import type { MemberSummary, RevisionDetail, StorageResult } from './types';
import { isOpaqueId, isPageSize, isReceiptCursor, isSequence, isTimestamp, type ReceiptCursor } from './validation';

type Profile = Pick<MemberSummary, 'sessionId' | 'name' | 'agent'>;

export interface RevisionTimelinePage {
  items: Array<Pick<RevisionDetail, 'seq' | 'title' | 'status' | 'publishedAtMs' | 'baseSeq'> & {
    withdrawnAtMs?: number;
    receiptCount: number;
    source?: Profile;
  }>;
  nextBeforeSeq?: number;
}

export interface RevisionReceiptPage {
  items: Array<ReceiptCursor & Profile & { source: 'manual' | 'agent' }>;
  nextCursor?: ReceiptCursor;
}

function profile(row: Record<string, unknown>): Profile {
  return { sessionId: text(row.session_id), name: text(row.name), agent: text(row.agent) };
}

// Resolve the anchor and the page in one snapshot. A cleared subject can collide with a real one.
function readRevisionPage<T>(
  ctx: StoreContext, groupId: string, seq: number, expectedStateRevision: number, limit: number,
  read: (subject: string) => T
): StorageResult<T> {
  if (!isOpaqueId(groupId) || !isSequence(seq) || !isTimestamp(expectedStateRevision) || !isPageSize(limit)) {
    return invalidInput('Invalid revision page.');
  }
  return ctx.read(revision => {
    if (revision !== expectedStateRevision) throw storeFailure('CONFLICT', 'Project state changed.');
    const anchor = ctx.database.prepare(`
      SELECT subject FROM revisions WHERE group_id = ? AND seq = ? AND body <> ''
    `).get(groupId, seq);
    if (!anchor) throw storeFailure('NOT_FOUND', 'Revision not found.');
    return read(text(anchor.subject));
  });
}

// Start with actual receipts for this revision, even before SQLite has planner statistics.
const receiptMembers = `
  CROSS JOIN memberships m ON m.group_id = rc.group_id AND m.id = rc.member_id
    AND m.left_ms IS NULL AND m.id IS NOT r.author_member
  JOIN subscriptions t ON t.group_id = m.group_id AND t.member_id = m.id AND t.topic = r.topic
  JOIN sessions s ON s.id = m.session_id
`;

export function getRevisionTimeline(
  ctx: StoreContext, groupId: string, seq: number, expectedStateRevision: number,
  beforeSeq?: number, limit = 20
): StorageResult<RevisionTimelinePage> {
  if (beforeSeq !== undefined && !isSequence(beforeSeq)) return invalidInput('Invalid timeline cursor.');
  return readRevisionPage(ctx, groupId, seq, expectedStateRevision, limit, subject => {
    const rows = ctx.database.prepare(`
      SELECT r.seq, r.title, r.status, r.published_ms, r.withdrawn_ms, base.seq AS base_seq,
        src.id AS session_id, src.name, src.agent,
        (SELECT COUNT(*) FROM receipts rc ${receiptMembers}
         WHERE rc.group_id = r.group_id AND rc.seq = r.seq) AS receipt_count
      FROM revisions r
      LEFT JOIN revisions base ON base.group_id = r.group_id AND base.seq = r.base_seq
        AND base.subject = r.subject AND base.body <> ''
      LEFT JOIN subscriptions sub ON sub.group_id = r.group_id
        AND sub.member_id = r.author_member AND sub.topic = r.topic
      LEFT JOIN memberships author ON author.group_id = sub.group_id
        AND author.id = sub.member_id AND author.left_ms IS NULL
      LEFT JOIN sessions src ON src.id = author.session_id
      WHERE r.group_id = ? AND r.subject = ? AND r.body <> ''
        ${beforeSeq === undefined ? '' : 'AND r.seq < ?'}
      ORDER BY r.seq DESC LIMIT ?
    `).all(groupId, subject, ...(beforeSeq === undefined ? [] : [beforeSeq]), limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const items = rows.map(row => ({
      seq: integer(row.seq),
      title: text(row.title),
      status: revisionStatus(row.status),
      publishedAtMs: integer(row.published_ms),
      ...(row.base_seq === null ? {} : { baseSeq: integer(row.base_seq) }),
      ...(row.withdrawn_ms === null ? {} : { withdrawnAtMs: integer(row.withdrawn_ms) }),
      receiptCount: integer(row.receipt_count),
      ...(row.session_id === null ? {} : { source: profile(row) })
    }));
    return { items, ...(more ? { nextBeforeSeq: items[limit - 1].seq } : {}) };
  });
}

export function getRevisionReceipts(
  ctx: StoreContext, groupId: string, seq: number, expectedStateRevision: number,
  after?: ReceiptCursor, limit = 20
): StorageResult<RevisionReceiptPage> {
  if (after !== undefined && !isReceiptCursor(after)) return invalidInput('Invalid receipt cursor.');
  return readRevisionPage(ctx, groupId, seq, expectedStateRevision, limit, () => {
    const rows = ctx.database.prepare(`
      SELECT rc.member_id, rc.received_ms, rc.source, s.id AS session_id, s.name, s.agent
      FROM revisions r
      JOIN receipts rc ON rc.group_id = r.group_id AND rc.seq = r.seq
      ${receiptMembers}
      WHERE r.group_id = ? AND r.seq = ?
        ${after ? 'AND (rc.received_ms, rc.member_id) < (?, ?)' : ''}
      ORDER BY rc.received_ms DESC, rc.member_id DESC LIMIT ?
    `).all(groupId, seq, ...(after ? [after.receivedAtMs, after.membershipId] : []), limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const items: RevisionReceiptPage['items'] = rows.map(row => ({
      ...profile(row),
      membershipId: text(row.member_id),
      receivedAtMs: integer(row.received_ms),
      source: row.source === 'agent' ? 'agent' : 'manual'
    }));
    const last = items.at(-1);
    return {
      items,
      ...(more && last ? { nextCursor: { receivedAtMs: last.receivedAtMs, membershipId: last.membershipId } } : {})
    };
  });
}
