import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, readUserVersion, runMigrations } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';

const projectId = 'a'.repeat(64);

/** @param {import('node:test').TestContext} t */
function memoryDatabase(t, migrations = MIGRATIONS) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const result = runMigrations(db, projectId, { migrations });
  if (!result.ok) assert.fail(result.message);
  return db;
}

test('M08-03 new databases have nullable withdrawal times and ordered timeline indexes', t => {
  const db = memoryDatabase(t);
  const column = db.prepare('PRAGMA table_info(revisions)').all().find(row => row.name === 'withdrawn_ms');
  assert.equal(column?.type, 'INTEGER');
  assert.equal(column?.notnull, 0);
  const keys = db.prepare('SELECT name, "desc" FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno');
  assert.deepEqual(keys.all('revisions_by_subject').map(row => [row.name, row.desc]),
    [['group_id', 0], ['subject', 0], ['seq', 1]]);
  assert.deepEqual(keys.all('receipts_by_revision').map(row => [row.name, row.desc]),
    [['group_id', 0], ['seq', 0], ['received_ms', 1], ['member_id', 1]]);
});

test('M08-03 v9 rolls back an incomplete upgrade and leaves historical withdrawal times unknown', t => {
  const old = MIGRATIONS.slice(0, 8);
  const db = memoryDatabase(t, old);
  db.exec(`
    UPDATE meta SET state_rev = 5;
    INSERT INTO groups VALUES ('g', 'Group');
    INSERT INTO revisions (group_id, seq, subject, topic, title, body, critical, status, published_ms)
    VALUES ('g',1,'one','api','first','old',0,'withdrawn',10),
      ('g',2,'one','api','second','new',0,'active',20);
  `);
  const failed = runMigrations(db, projectId, { migrations: [...old, {
    ...MIGRATIONS[8], up(database, id) {
      MIGRATIONS[8].up(database, id);
      database.exec('DROP INDEX receipts_by_revision');
    }
  }] });
  assert.ok(!failed.ok && failed.code === 'SCHEMA_UNKNOWN' && failed.migrationPhase === 'verify');
  assert.equal(readUserVersion(db), 8);
  assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
  assert.deepEqual(runMigrations(db, projectId, { migrations: MIGRATIONS.slice(0, 9) }),
    { ok: true, version: 9, stateRevision: 5, upgraded: true });
  const rows = db.prepare('SELECT status, published_ms, withdrawn_ms FROM revisions ORDER BY seq').all();
  assert.deepEqual(rows.map(row => [row.status, row.published_ms, row.withdrawn_ms]),
    [['withdrawn', 10, null], ['active', 20, null]]);
});

test('R07 v10 verifies both revision foreign key indexes and rolls back a partial upgrade', t => {
  const v9 = MIGRATIONS.slice(0, 9);
  const db = memoryDatabase(t, v9);
  const keys = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno');
  for (const index of ['revisions_by_base', 'claims_by_revision']) {
    const failed = runMigrations(db, projectId, { migrations: [...v9, {
      ...MIGRATIONS[9], up(database, id) {
        MIGRATIONS[9].up(database, id);
        database.exec('DROP INDEX ' + index);
      }
    }] });
    assert.ok(!failed.ok && failed.code === 'SCHEMA_UNKNOWN' && failed.migrationPhase === 'verify');
    assert.equal(readUserVersion(db), 9);
    assert.deepEqual(keys.all('revisions_by_base'), []);
    assert.deepEqual(keys.all('claims_by_revision'), []);
    assert.ok(runMigrations(db, projectId, { migrations: v9 }).ok);
  }
  assert.deepEqual(runMigrations(db, projectId, { migrations: MIGRATIONS.slice(0, 10) }),
    { ok: true, version: 10, stateRevision: 0, upgraded: true });
  assert.deepEqual(keys.all('revisions_by_base').map(row => row.name), ['group_id', 'base_seq']);
  assert.deepEqual(keys.all('claims_by_revision').map(row => row.name), ['group_id', 'seq']);
});

test('M08-03 only a committed withdrawal records the local time, once', t => {
  const db = memoryDatabase(t);
  db.exec("INSERT INTO groups VALUES ('g', 'Group')");
  const store = new CollaborationStore(db, projectId, ':memory:');
  const revision = /** @type {const} */ ({
    requestId: 'publish', groupId: 'g', subject: 'one', topic: 'api', title: 'One',
    body: 'text', risk: 'normal', status: 'active', publishedAtMs: 1
  });
  assert.ok(store.publishRevision(revision).ok);
  const head = store.publishRevision({ ...revision, requestId: 'replace', baseSeq: 1, status: 'review' });
  assert.ok(head.ok);
  const input = { groupId: 'g', seq: 2, requestId: 'withdraw', expectedStateRevision: head.stateRevision };
  const evidence = () => db.prepare('SELECT status, withdrawn_ms FROM revisions ORDER BY seq')
    .all().map(row => [row.status, row.withdrawn_ms]);
  const clock = t.mock.method(Date, 'now', () => 100);
  db.exec(`CREATE TRIGGER fail_command BEFORE INSERT ON commands
    BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
  assert.equal(store.withdrawRevision(input).ok, false);
  assert.deepEqual(evidence(), [['replaced', null], ['review', null]]);
  db.exec('DROP TRIGGER fail_command');

  clock.mock.mockImplementation(() => 200);
  const saved = store.withdrawRevision(input);
  assert.ok(saved.ok && !saved.replayed);
  assert.equal(saved.stateRevision, head.stateRevision + 1);
  assert.deepEqual(evidence(), [['replaced', null], ['withdrawn', 200]]);
  clock.mock.mockImplementation(() => 300);
  assert.deepEqual(store.withdrawRevision(input), { ...saved, replayed: true });
  assert.equal(store.withdrawRevision({ groupId: 'g', seq: 2, requestId: 'again' }).ok, false);
  assert.ok(store.deleteRevisionContent({ groupId: 'g', seq: 1, requestId: 'erase' }).ok);
  assert.deepEqual(evidence(), [['withdrawn', null], ['withdrawn', 200]]);
});
