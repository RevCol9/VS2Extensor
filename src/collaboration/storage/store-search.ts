import type { DatabaseSync } from 'node:sqlite';
import { integer, invalidInput, iterateRows, revisionFields, storeFailure, text, type StoreContext } from './store-helpers';
import type { RevisionSummary, StorageResult } from './types';
import { isRevisionLabelFilter, revisionLabelPredicate, type RevisionLabelFilter } from './store-labels';
import { isOpaqueId, isPageSize, isSequence, isText, isTimestamp, isTopic } from './validation';

export interface RevisionSearchQuery {
  groupId: string;
  expectedStateRevision: number;
  query: string;
  status: 'active' | 'all';
  topic?: string;
  labels?: RevisionLabelFilter;
  after?: { rank: number; seq: number };
  limit?: number;
}

const searchKeys = new Set(['groupId', 'expectedStateRevision', 'query', 'status', 'topic', 'labels', 'after', 'limit']);

export function isRevisionSearchQuery(value: unknown): value is RevisionSearchQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Object.keys(value).every(key => searchKeys.has(key))) return false;
  const { groupId, expectedStateRevision, query, status, topic, labels, after, limit }: Partial<RevisionSearchQuery> = value;
  if (!isOpaqueId(groupId) || !isTimestamp(expectedStateRevision) ||
      typeof query !== 'string' || !isText(query.trim(), 128) || (!query.trim() && !labels) ||
      (labels !== undefined && !isRevisionLabelFilter(labels)) || /[\x00-\x1f\x7f]/.test(query) || query.trim().split(/\s+/u).length > 8 ||
      (status !== 'active' && status !== 'all') || (topic !== undefined && !isTopic(topic)) ||
      (limit !== undefined && !isPageSize(limit))) return false;
  return after === undefined || (after !== null && typeof after === 'object' && !Array.isArray(after) &&
    Object.keys(after).length === 2 && Object.hasOwn(after, 'rank') && Object.hasOwn(after, 'seq') &&
    isTimestamp(after.rank) && after.rank <= 4 && isSequence(after.seq));
}

export interface RevisionSearchPage {
  items: Array<Omit<RevisionSummary, 'requiresSeqs'> & { snippet?: string }>;
  nextCursor?: RevisionSearchQuery['after'];
}

// Separators cannot occur in a search term. Keep code punctuation and decimal points literal.
const topicLabel = `CASE r.topic WHEN 'model' THEN '模型设计' WHEN 'api' THEN '接口协议'
  WHEN 'implementation' THEN '工程实现' WHEN 'test' THEN '测试验证' WHEN 'data' THEN '数据实验' ELSE '' END`;
const searchable = `r.subject || char(10) || r.title || char(10) || r.body || char(10) || ${topicLabel}`;
const summaryColumns = 'r.group_id, r.seq, r.subject, r.topic, r.title, r.critical, r.status, r.published_ms';
const visible = "r.group_id = $groupId AND r.body <> ''";
const maxIndexBytes = 4 * 1024 * 1024;
const maxScanRows = 50_000;

// Status and label filters use live rows. Neither changes the indexed text.
const metadataOnly = new Set([
  'saveRevisionLabels', 'withdrawRevision', 'confirmReceipts', 'renameGroup', 'approveContext', 'revokeApproval',
  'bindSession', 'revokeBinding', 'createSession', 'deleteSession', 'saveProfile', 'joinGroup', 'switchGroup',
  'leaveGroup', 'setSubscriptions', 'recordCompactionEvent', 'savePreCompact', 'saveSessionBlockers', 'recordRestoreResult'
]);
const groupContent = new Set(['publishRevision', 'deleteRevisionContent', 'importMemory', 'createGroup', 'deleteGroup']);

// The append-only ledger and the revisions share this read snapshot across windows.
// Rebuild if a version change cannot be accounted for or the command format is unknown.
function reuseIndex(db: DatabaseSync, groupId: string, revision: number, prior: Record<string, unknown>): boolean {
  if (prior.revision === revision) return true;
  if (!isTimestamp(prior.revision) || prior.revision > revision || !isTimestamp(prior.command_id)) return false;
  const commands = db.prepare('SELECT rowid, operation, result_ref FROM commands WHERE rowid > ? ORDER BY rowid');
  let last = prior.command_id;
  for (const row of iterateRows(commands, last)) {
    if (row.rowid !== ++last) return false;
    const op = text(row.operation);
    if (metadataOnly.has(op)) continue;
    if (!groupContent.has(op)) return false;
    let ref: unknown;
    try { ref = JSON.parse(text(row.result_ref)); } catch { return false; }
    if (!Array.isArray(ref) || !isOpaqueId(ref[0]) || ref[0] === groupId) return false;
  }
  if (last - prior.command_id < revision - prior.revision) return false;
  db.prepare('UPDATE memory_search.scope SET revision = ?, command_id = ?').run(revision, last);
  return true;
}

// The index lives only on this worker connection. Its scope and postings commit or roll
// back together. No derived plaintext, virtual tables or trigger changes in state.sqlite.
function useIndex(db: DatabaseSync, groupId: string, revision: number): boolean {
  if (!db.prepare("SELECT 1 FROM pragma_database_list WHERE name = 'memory_search'").get()) {
    db.exec("ATTACH DATABASE ':memory:' AS memory_search");
  }
  db.exec('CREATE TABLE IF NOT EXISTS memory_search.scope (group_id TEXT, revision INTEGER, indexed INTEGER, command_id INTEGER)');
  const prior = db.prepare('SELECT * FROM memory_search.scope').get();
  if (prior?.group_id === groupId && reuseIndex(db, groupId, revision, prior)) return prior.indexed === 1;
  if (prior?.indexed) db.exec("INSERT INTO memory_search.terms(terms) VALUES('delete-all')");
  const size = db.prepare(`
    SELECT sum(bytes) AS total, count(*) AS n FROM (
      SELECT length(CAST(r.body AS BLOB)) + length(CAST(r.subject AS BLOB)) +
        length(CAST(r.title AS BLOB)) + 16 AS bytes FROM revisions r WHERE ${visible} LIMIT ?
    )
  `).get({ groupId }, maxScanRows + 1);
  let enabled = integer(size?.n) <= maxScanRows && integer(size?.total) <= maxIndexBytes;
  if (enabled) {
    try {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_search.terms
        USING fts5(words, tokenize='trigram', content='', columnsize=0)`);
    } catch (error) {
      if (!(error instanceof Error) || !/no such (module: fts5|tokenizer: trigram)/i.test(error.message)) throw error;
      enabled = false;
    }
  }
  if (enabled) {
    db.prepare(`INSERT INTO memory_search.terms(rowid, words)
      SELECT r.seq, ${searchable} FROM revisions r WHERE ${visible}`).run({ groupId });
  }
  db.exec('DELETE FROM memory_search.scope');
  db.prepare('INSERT INTO memory_search.scope SELECT ?, ?, ?, coalesce(max(rowid), 0) FROM commands')
    .run(groupId, revision, Number(enabled));
  return enabled;
}

function excerpt(body: string, terms: string[]): string | undefined {
  const folded = body.toLowerCase();
  const positions = terms.map(term => folded.indexOf(term.toLowerCase())).filter(i => i >= 0);
  if (!positions.length) return;
  const start = Math.max(0, Array.from(body.slice(0, Math.min(...positions))).length - 24);
  const chars = Array.from(body);
  return (start ? '…' : '') + chars.slice(start, start + 96).join('').replace(/\s+/gu, ' ') +
    (chars.length > start + 96 ? '…' : '');
}

export function searchRevisions(ctx: StoreContext, input: RevisionSearchQuery): StorageResult<RevisionSearchPage> {
  if (!isRevisionSearchQuery(input)) return invalidInput('Invalid revision search.');
  return ctx.read(revision => {
    if (revision !== input.expectedStateRevision) throw storeFailure('CONFLICT', 'Project state changed.');
    const { groupId, status, topic, after, limit = 20 } = input;
    if (!ctx.exists('groups', groupId)) throw storeFailure('NOT_FOUND', 'Group not found.');
    const phrase = input.query.trim();
    const terms = [...new Set(phrase.split(/\s+/u).filter(Boolean))];
    const params: Record<string, string | number> = { groupId };
    let scope = visible;
    if (status === 'active') scope += " AND r.status = 'active'";
    if (topic) {
      scope += ' AND r.topic = $topic';
      params.topic = topic;
    }
    if (input.labels) {
      const { sql, params: labels } = revisionLabelPredicate(input.labels);
      scope += ' AND (' + sql + ')';
      Object.assign(params, labels);
    }
    const db = ctx.database;
    if (!terms.length) {
      // Walk only labeled revisions in cursor order, without a text scan or sort.
      const items = db.prepare(`
        SELECT ${summaryColumns} FROM revision_labels f
        CROSS JOIN revisions r ON r.group_id = f.group_id AND r.seq = f.seq
        WHERE ${scope} ${after ? 'AND f.seq < $seq' : ''}
        ORDER BY f.seq DESC LIMIT $take
      `).all({ ...params, take: limit + 1, ...(after && { seq: after.seq }) }).map(revisionFields);
      if (items.length <= limit) return { items };
      items.pop();
      // Keep the existing empty-phrase cursor rank.
      return { items, nextCursor: { rank: 2, seq: items[limit - 1].seq } };
    }
    // A trigram cannot find two-character Chinese words. Always verify every term against
    // current rows, including on runtimes without FTS5. Never pass raw MATCH syntax.
    const indexed = terms.filter(t => [...t].length >= 3 && !/^v[0-9]+$/i.test(t));
    const fts = indexed.length && useIndex(db, groupId, revision);
    if (fts) {
      params.match = indexed.map(t => '"' + t.replaceAll('"', '""') + '"').join(' AND ');
    } else if (db.prepare(`SELECT 1 FROM revisions r WHERE ${scope} LIMIT 1 OFFSET ${maxScanRows}`).get(params)) {
      throw storeFailure('INVALID_INPUT', 'Too many revisions. Narrow the search filters.');
    }
    const filters = terms.map((term, i) => {
      params['t' + i] = term;
      return `(instr(lower(${searchable}), lower($t${i})) OR 'v' || r.seq = lower($t${i}))`;
    });
    // Reserve rank zero for the requested version. Partial subject and title
    // matches share a tier for these queries to keep the 0..4 cursor format.
    const version = /^v[1-9][0-9]*$/i.test(phrase);
    const rank = `CASE WHEN 'v' || r.seq = lower($phrase) THEN 0
      WHEN lower(r.subject) = lower($phrase) THEN ${version ? 1 : 0}
      WHEN lower(r.title) = lower($phrase) THEN ${version ? 2 : 1}
      WHEN instr(lower(r.subject), lower($phrase)) THEN ${version ? 3 : 2}
      WHEN instr(lower(r.title), lower($phrase)) THEN 3 ELSE 4 END`;
    const rows = db.prepare(`
      WITH hits AS (
        SELECT r.seq, ${rank} AS score
        FROM ${fts ? 'memory_search.terms CROSS JOIN' : ''} revisions r
        WHERE ${fts ? 'terms MATCH $match AND r.seq = terms.rowid AND' : ''} ${scope}
          AND ${filters.join(' AND ')}
      ), page AS (
        SELECT * FROM hits
        ${after ? 'WHERE score > $rank OR (score = $rank AND seq < $seq)' : ''}
        ORDER BY score, seq DESC LIMIT $take
      )
      SELECT ${summaryColumns}, r.body, page.score
      FROM page JOIN revisions r ON r.group_id = $groupId AND r.seq = page.seq
      ORDER BY page.score, page.seq DESC
    `).all({ ...params, phrase, take: limit + 1, ...after });
    const more = rows.length > limit;
    if (more) rows.pop();
    const last = rows.at(-1);
    const items = rows.map(row => {
      const snippet = excerpt(text(row.body), terms);
      return { ...revisionFields(row), ...(snippet && { snippet }) };
    });
    return { items, ...(more && last && { nextCursor: { rank: integer(last.score), seq: integer(last.seq) } }) };
  });
}
