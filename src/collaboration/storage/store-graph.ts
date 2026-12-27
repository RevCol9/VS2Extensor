import { integer, invalidInput, revisionStatus, storeFailure, text, type StoreContext } from './store-helpers';
import type { MemberSummary, RevisionSummary, StorageResult } from './types';
import { isOpaqueId, isPageSize, isSequence, isTimestamp, limits } from './validation';

export interface RevisionImpactQuery {
  groupId: string;
  seq: number;
  expectedStateRevision: number;
  afterSeq?: number;
  limit?: number;
}

export interface RevisionGraphQuery extends RevisionImpactQuery {
  direction: 'up' | 'down';
}

interface Page<T> {
  items: T[];
  nextSeq?: number;
  unavailable?: true;
}

type Entry = Pick<RevisionSummary, 'seq' | 'title' | 'topic'>;
export type RevisionGraphPage = Page<Entry & Pick<RevisionSummary, 'status'> & { blocked?: true }>;
export type RevisionImpactPage = Page<Entry & {
  memberCount: number;
  members: Pick<MemberSummary, 'name' | 'sessionId'>[];
}>;

const required = ['groupId', 'seq', 'expectedStateRevision'];
const impactKeys = new Set([...required, 'afterSeq', 'limit']);
const graphKeys = new Set([...impactKeys, 'direction']);

function isPageQuery(value: unknown, keys: Set<string>): value is RevisionImpactQuery {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
    !required.every(key => Object.hasOwn(value, key))) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.has(key)) return false;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !('value' in field)) return false;
  }
  const { groupId, seq, expectedStateRevision, afterSeq, limit }: Partial<RevisionImpactQuery> = value;
  return isOpaqueId(groupId) && isSequence(seq) && isTimestamp(expectedStateRevision) &&
    (afterSeq === undefined || isSequence(afterSeq)) && (limit === undefined || isPageSize(limit));
}

export function isRevisionGraphQuery(value: unknown): value is RevisionGraphQuery {
  if (!isPageQuery(value, graphKeys) || !Object.hasOwn(value, 'direction')) return false;
  const { direction }: Partial<RevisionGraphQuery> = value;
  return direction === 'up' || direction === 'down';
}

export function isRevisionImpactQuery(value: unknown): value is RevisionImpactQuery {
  return isPageQuery(value, impactKeys);
}

function readPage<T extends Entry>(
  ctx: StoreContext, query: RevisionImpactQuery, sql: string, project: (entry: Entry, row: Record<string, unknown>) => T,
  checkHidden?: () => boolean
): StorageResult<Page<T>> {
  const { groupId, seq, expectedStateRevision, afterSeq = 0, limit = 20 } = query;
  return ctx.read<Page<T>>(revision => {
    if (revision !== expectedStateRevision) throw storeFailure('CONFLICT', 'Project state changed.');
    if (!ctx.database.prepare("SELECT 1 FROM revisions WHERE group_id = ? AND seq = ? AND body <> ''").get(groupId, seq)) {
      throw storeFailure('NOT_FOUND', 'Revision not found.');
    }
    // Impact folds hidden links into a leading NULL. Graph pages seek only visible rows.
    const take = limit + (checkHidden ? 1 : 2);
    const rows = ctx.database.prepare(sql).all({ groupId, seq, afterSeq, take });
    const unavailable = checkHidden ? checkHidden() : rows[0]?.seq === null;
    if (rows[0]?.seq === null) rows.shift();
    const items = rows.slice(0, limit).map(row => project({
      seq: integer(row.seq), title: text(row.title), topic: text(row.topic)
    }, row));
    return {
      items,
      ...(rows.length > limit && { nextSeq: items[limit - 1].seq }),
      ...(unavailable && { unavailable: true })
    };
  });
}

// Without statistics SQLite can otherwise scan the whole group's covering index for every parent.
const dependents = 'revision_dependencies d INDEXED BY dependencies_by_required';

// A missing parent collapses to NULL and stops that branch. Include the dependent in the handoff limit.
const blocked = `(
  WITH RECURSIVE needed(seq) AS (
    SELECT r.seq
    UNION
    SELECT p.seq FROM needed n
    CROSS JOIN revision_dependencies dep ON dep.group_id = $groupId AND dep.seq = n.seq
    LEFT JOIN revisions p ON p.group_id = dep.group_id AND p.seq = dep.required_seq
      AND p.status = 'active' AND p.body <> ''
    LIMIT ${limits.receipts + 1}
  )
  SELECT COUNT(*) > ${limits.receipts} OR COUNT(seq) <> COUNT(*) FROM needed
)`;

// The warning applies to every cursor. Keep only the last snapshot's bit, never hidden IDs or counts.
const lastVisibility = new WeakMap<StoreContext, { key: string; unavailable: boolean }>();

export function getRevisionGraph(ctx: StoreContext, query: RevisionGraphQuery): StorageResult<RevisionGraphPage> {
  if (!isRevisionGraphQuery(query)) return invalidInput('Invalid revision graph query.');
  const [edges, from, to] = query.direction === 'up'
    ? ['revision_dependencies d', 'seq', 'required_seq'] : [dependents, 'required_seq', 'seq'];
  const visible = `revisions r ON r.group_id = d.group_id AND r.seq = d.${to} AND r.body <> ''`;
  const anchor = `d.group_id = $groupId AND d.${from} = $seq`;
  return readPage(ctx, query, `
    SELECT r.seq, r.title, r.topic, r.status, CASE WHEN r.status = 'active' THEN ${blocked} END AS blocked
    FROM ${edges} CROSS JOIN ${visible}
    WHERE ${anchor} AND d.${to} > $afterSeq
    ORDER BY d.${to} LIMIT $take
  `, (entry, row) => ({
    ...entry, status: revisionStatus(row.status), ...(row.blocked === 1 && { blocked: true as const })
  }), () => {
    const { groupId, seq, direction, expectedStateRevision } = query;
    const key = `${expectedStateRevision}:${direction}:${seq}:${groupId}`;
    const last = lastVisibility.get(ctx);
    if (last?.key === key) return last.unavailable;
    const unavailable = !!ctx.database.prepare(`
      SELECT 1 FROM ${edges} LEFT JOIN ${visible} WHERE ${anchor} AND r.seq IS NULL LIMIT 1
    `).get({ groupId, seq });
    lastVisibility.set(ctx, { key, unavailable });
    return unavailable;
  });
}

// One live membership per session and one subscription per membership/topic make this set unique.
const audience = `
  FROM memberships m
  JOIN subscriptions t ON t.group_id = m.group_id AND t.member_id = m.id AND t.topic = p.topic
  JOIN sessions s ON s.id = m.session_id
  WHERE m.group_id = $groupId AND m.left_ms IS NULL AND m.id IS NOT p.author_member
`;

// Include the anchor's direct visible base, not earlier versions or unrelated restarts of the subject.
// UNION visits each revision once, even through diamonds. A hidden child becomes NULL and cannot expand.
const impact = `
  WITH RECURSIVE roots(seq) AS (
    SELECT $seq
    UNION ALL
    SELECT b.seq FROM revisions a
    LEFT JOIN revisions b ON b.group_id = a.group_id AND b.seq = a.base_seq AND b.subject = a.subject AND b.body <> ''
    WHERE a.group_id = $groupId AND a.seq = $seq AND a.base_seq IS NOT NULL
  ), affected(seq) AS (
    SELECT seq FROM roots
    UNION
    SELECT r.seq FROM affected parent
    CROSS JOIN ${dependents} ON d.group_id = $groupId AND d.required_seq = parent.seq
    LEFT JOIN revisions r ON r.group_id = d.group_id AND r.seq = d.seq AND r.body <> ''
  ), page AS MATERIALIZED (
    SELECT r.seq, r.title, r.topic, r.author_member
    FROM affected a LEFT JOIN revisions r ON r.group_id = $groupId AND r.seq = a.seq
    WHERE a.seq IS NULL OR (a.seq > $afterSeq AND r.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM roots WHERE seq = a.seq))
    ORDER BY a.seq LIMIT $take
  )
  SELECT p.seq, p.title, p.topic,
    (SELECT COUNT(*) ${audience}) AS member_count,
    (SELECT json_group_array(json_object('name', name, 'sessionId', id))
     FROM (SELECT s.name, s.id ${audience} ORDER BY s.name, s.id LIMIT 5)) AS members
  FROM page p ORDER BY p.seq
`;

export function getRevisionImpact(ctx: StoreContext, query: RevisionImpactQuery): StorageResult<RevisionImpactPage> {
  if (!isRevisionImpactQuery(query)) return invalidInput('Invalid revision impact query.');
  return readPage(ctx, query, impact, (entry, row) => ({
    ...entry, memberCount: integer(row.member_count), members: JSON.parse(text(row.members))
  }));
}
