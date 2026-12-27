import type { DatabaseSync } from 'node:sqlite';
import { integer, invalidInput, revisionFields, storeFailure, text, type StoreContext } from './store-helpers';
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
const visible = "r.group_id = $groupId AND r.body <> ''";
const maxIndexBytes = 4 * 1024 * 1024;
const maxScanRows = 50_000;

// The index lives only on this worker connection. Its scope and postings commit or roll
// back together. No derived plaintext, virtual tables or trigger changes in state.sqlite.
function useIndex(db: DatabaseSync, groupId: string, revision: number): boolean {
  if (!db.prepare("SELECT 1 FROM pragma_database_list WHERE name = 'memory_search'").get()) {
    db.exec("ATTACH DATABASE ':memory:' AS memory_search");
  }
  db.exec('CREATE TABLE IF NOT EXISTS memory_search.scope (group_id TEXT, revision INTEGER, indexed INTEGER)');
  const prior = db.prepare('SELECT * FROM memory_search.scope').get();
  if (prior?.group_id === groupId && prior.revision === revision) return prior.indexed === 1;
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
  db.prepare('INSERT INTO memory_search.scope VALUES (?, ?, ?)').run(groupId, revision, Number(enabled));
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
    const terms = [...new Set(input.query.trim().split(/\s+/u).filter(Boolean))];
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
    const rank = `CASE WHEN lower(r.subject) = lower($phrase) OR 'v' || r.seq = lower($phrase) THEN 0
      WHEN lower(r.title) = lower($phrase) THEN 1
      WHEN instr(lower(r.subject), lower($phrase)) THEN 2
      WHEN instr(lower(r.title), lower($phrase)) THEN 3 ELSE 4 END`;
    const rows = db.prepare(`
      WITH hits AS (
        SELECT r.seq, ${rank} AS score
        FROM ${fts ? 'memory_search.terms CROSS JOIN' : ''} revisions r
        WHERE ${fts ? 'terms MATCH $match AND r.seq = terms.rowid AND' : ''} ${scope}
          AND ${filters.join(' AND ') || '1'}
      ), page AS (
        SELECT * FROM hits
        ${after ? 'WHERE score > $rank OR (score = $rank AND seq < $seq)' : ''}
        ORDER BY score, seq DESC LIMIT $take
      )
      SELECT r.group_id, r.seq, r.subject, r.topic, r.title, r.critical, r.status, r.published_ms, r.body, page.score
      FROM page JOIN revisions r ON r.group_id = $groupId AND r.seq = page.seq
      ORDER BY page.score, page.seq DESC
    `).all({ ...params, phrase: input.query.trim(), take: limit + 1, ...after });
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
