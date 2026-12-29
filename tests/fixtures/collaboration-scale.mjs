import { createHash } from 'node:crypto';
import { runMigrations } from '../../src/collaboration/storage/migrations';

export const projectId = 'b'.repeat(64);
export const samples = [
  { name: 'S', members: 10, revisions: 500, active: 200 },
  { name: 'L', members: 100, revisions: 10_000, active: 500 }
];
export const recipient = { groupId: 'main', membershipId: 'm0' };

/** @typedef {import('node:sqlite').DatabaseSync} Database */
/** @typedef {typeof samples[number]} Sample */

/** @param {Database} db @param {Sample} sample @param {string} [id] */
export function seed(db, { members, revisions, active }, id = projectId) {
  const migration = runMigrations(db, id);
  if (!migration.ok) throw new Error(migration.message);
  const hash = createHash('sha256');
  db.exec("BEGIN; INSERT INTO groups VALUES ('main','Main'), ('other','Other')");
  const session = db.prepare(`
    INSERT INTO sessions(id, agent, name, role, mode) VALUES (?, 'codex', ?, 'Engineer', 'auto')
  `);
  const join = db.prepare("INSERT INTO memberships VALUES ('main', ?, ?, 1, NULL)");
  const subscribe = db.prepare("INSERT INTO subscriptions VALUES ('main', ?, 'api')");
  const publish = db.prepare(`
    INSERT INTO revisions(group_id, seq, subject, topic, title, body, critical, status, published_ms)
    VALUES ('main', ?, ?, 'api', ?, ?, ?, ?, ?)
  `);
  for (let i = 0; i < members; i++) {
    const name = 'Session ' + (i % 4);
    session.run('s' + i, name);
    join.run('m' + i, 's' + i);
    subscribe.run('m' + i);
    hash.update(JSON.stringify([i, name]));
  }
  for (let seq = 1; seq <= revisions; seq++) {
    const long = seq % 10 === 0;
    const title = long ? '约'.repeat(64) : 'Revision ' + seq;
    const body = long ? '文'.repeat(800) : 'detail-' + seq;
    const status = seq > revisions - active ? 'active' : 'withdrawn';
    const row = [seq, 'item.' + seq, title, body, seq % 2, status, seq];
    publish.run(...row);
    hash.update(JSON.stringify(row));
  }
  db.exec('COMMIT');
  return hash.digest('hex');
}

// Keep the original S/L samples intact. Every other active revision in this variant
// depends on the oldest active one, so the number of prerequisites scales with the sample.
/** @param {Database} db @param {Sample} sample */
export function addSharedPrerequisite(db, sample) {
  const first = sample.revisions - sample.active + 1;
  db.prepare(`
    INSERT INTO revision_dependencies (group_id, seq, required_seq)
    SELECT group_id, seq, ? FROM revisions WHERE group_id = 'main' AND status = 'active' AND seq > ?
  `).run(first, first);
  return first;
}

/** @param {Sample} sample @param {number} batch */
export function receiptBatch({ revisions, active }, batch) {
  const offset = batch * 100;
  return {
    groupId: 'main', membershipId: 'm' + Math.floor(offset / active),
    seqs: Array.from({ length: 100 }, (_, i) => revisions - (offset % active) - i),
    receivedAtMs: 20_000 + batch
  };
}

// Observe actual statement executions on this test connection, including reused statements.
/** @param {Database} db */
export function traceStatements(db) {
  const prepare = db.prepare.bind(db);
  /** @type {string[]} */
  const calls = [];
  db.prepare = sql => new Proxy(prepare(sql), {
    get(statement, key) {
      const method = Reflect.get(statement, key);
      if (typeof method !== 'function') return method;
      return (/** @type {unknown[]} */ ...args) => {
        if (['get', 'all', 'run', 'iterate'].includes(String(key))) calls.push(sql);
        return Reflect.apply(method, statement, args);
      };
    }
  });
  return {
    calls,
    plans() {
      return [...new Set(calls)].filter(sql => /\b(revisions|receipts|memberships)\b/i.test(sql))
        .map(sql => prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail));
    }
  };
}
