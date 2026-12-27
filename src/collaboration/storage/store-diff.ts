import { integer, invalidInput, storeFailure, text, type StoreContext } from './store-helpers';
import type { RevisionDetail, StorageResult } from './types';
import { isOpaqueId, isSequence, isTimestamp } from './validation';

export interface RevisionDiffQuery {
  groupId: string;
  seq: number;
  expectedStateRevision: number;
  compareSeq?: number;
}

type Entry = Pick<RevisionDetail, 'seq' | 'title'>;
type Version = Entry & Pick<RevisionDetail, 'body'>;

export interface RevisionDiff {
  before?: Version;
  after: Version;
  unavailable?: true;
  added: Entry[];
  removed: Entry[];
  hiddenPrerequisites?: true;
}

const required = ['groupId', 'seq', 'expectedStateRevision'];

export function isRevisionDiffQuery(value: unknown): value is RevisionDiffQuery {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
      !required.every(key => Object.hasOwn(value, key))) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || (key !== 'compareSeq' && !required.includes(key))) return false;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !('value' in field)) return false;
  }
  const { groupId, seq, expectedStateRevision, compareSeq }: Partial<RevisionDiffQuery> = value;
  return isOpaqueId(groupId) && isSequence(seq) && isTimestamp(expectedStateRevision) &&
    (compareSeq === undefined || isSequence(compareSeq));
}

function version(row: Record<string, unknown>): Version {
  return { seq: integer(row.seq), title: text(row.title), body: text(row.body) };
}

function changes(rows: Record<string, unknown>[], afterSeq: number) {
  const before = new Map<number, string>();
  const after = new Map<number, string>();
  let hidden = false;
  for (const row of rows) {
    if (row.seq === null) hidden = true;
    else (row.owner === afterSeq ? after : before).set(integer(row.seq), text(row.title));
  }
  function difference(left: Map<number, string>, right: Map<number, string>): Entry[] {
    return [...left].filter(([seq]) => !right.has(seq)).map(([seq, title]) => ({ seq, title }));
  }
  return {
    added: difference(after, before),
    removed: difference(before, after),
    ...(hidden && { hiddenPrerequisites: true as const })
  };
}

export function getRevisionDiff(ctx: StoreContext, query: RevisionDiffQuery): StorageResult<RevisionDiff> {
  if (!isRevisionDiffQuery(query)) return invalidInput('Invalid revision diff query.');
  const { groupId, seq, expectedStateRevision, compareSeq } = query;
  return ctx.read<RevisionDiff>(revision => {
    if (revision !== expectedStateRevision) throw storeFailure('CONFLICT', 'Project state changed.');
    // Drive both lookups from visible history. Otherwise SQLite can rescan the group for every base.
    const [current, previous] = ctx.database.prepare(`
      WITH RECURSIVE history(seq, subject, base_seq, target) AS (
        SELECT seq, subject, base_seq, coalesce($compareSeq, base_seq) FROM revisions
        WHERE group_id = $groupId AND seq = $seq AND body <> ''
        UNION ALL
        SELECT r.seq, r.subject, r.base_seq, h.target FROM history h
        CROSS JOIN revisions r ON r.group_id = $groupId AND r.seq = h.base_seq AND r.subject = h.subject
        WHERE h.base_seq >= h.target AND r.body <> ''
      )
      SELECT r.seq, r.title, r.body, h.target IS NOT NULL AS has_target
      FROM history h CROSS JOIN revisions r ON r.group_id = $groupId AND r.seq = h.seq
      WHERE h.seq IN ($seq, h.target) ORDER BY h.seq DESC
    `).all({ groupId, seq, compareSeq: compareSeq ?? null });
    if (!current || (compareSeq !== undefined && !previous)) throw storeFailure('NOT_FOUND', 'Revision not found.');
    const after = version(current);
    if (!previous && current.has_target) return { after, unavailable: true, added: [], removed: [] };

    const before = previous && version(previous);
    const rows = ctx.database.prepare(`
      SELECT d.seq AS owner, p.seq, p.title FROM revision_dependencies d
      LEFT JOIN revisions p ON p.group_id = d.group_id AND p.seq = d.required_seq AND p.body <> ''
      WHERE d.group_id = ? AND d.seq IN (?, ?) ORDER BY d.seq, d.required_seq
    `).all(groupId, seq, before?.seq ?? null);
    return { after, ...(before && { before }), ...changes(rows, seq) };
  });
}
