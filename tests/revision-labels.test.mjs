import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, readUserVersion, runMigrations } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';
import {
  getRevisionLabels, isRevisionLabelFilter, isRevisionLabelsQuery, isSaveRevisionLabelsInput,
  revisionLabelPredicate, saveRevisionLabels
} from '../src/collaboration/storage/store-labels';
import { projectId, seed } from './fixtures/collaboration-scale.mjs';

const query = { groupId: 'main', seq: 1, expectedStateRevision: 0 };
const empty = { category: '', tags: [], favorite: false };
const input = { ...query, requestId: 'save', category: 'Design', tags: ['DB', 'SQL'], favorite: true };

/** @param {import('node:test').TestContext} t */
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  seed(db, { name: 'labels', members: 1, revisions: 3, active: 2 });
  db.exec(`INSERT INTO revisions (group_id, seq, subject, topic, title, body, critical, status, published_ms)
    VALUES ('other', 1, 'item.1', 'api', 'Other', 'Other body', 0, 'active', 1)`);
  const store = new CollaborationStore(db, projectId, ':memory:');
  return { db, store, ctx: store['ctx'] };
}

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function success(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

test('M09-05 v11 verifies and rolls back both tables, preserving v10 state and history', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const v10 = MIGRATIONS.slice(0, 10);
  assert.ok(runMigrations(db, projectId, { migrations: v10 }).ok);
  db.exec(`UPDATE meta SET state_rev = 7;
    INSERT INTO groups VALUES ('main', 'Main');
    INSERT INTO revisions (group_id, seq, subject, topic, title, body, critical, status, published_ms)
    VALUES ('main', 1, 'item.1', 'api', 'Title', 'Body', 0, 'active', 1),
      ('main', 2, 'deleted:main:2', 'api', '[deleted]', '', 0, 'withdrawn', 2)`);
  const broken = runMigrations(db, projectId, { migrations: [...v10, {
    ...MIGRATIONS[10], up(database, id) {
      MIGRATIONS[10].up(database, id);
      database.exec('DROP TABLE revision_tags');
    }
  }] });
  assert.ok(!broken.ok && broken.migrationPhase === 'verify' && broken.code === 'SCHEMA_UNKNOWN');
  assert.equal(readUserVersion(db), 10);
  assert.ok(runMigrations(db, projectId, { migrations: v10 }).ok);
  const reverseKeys = () => db.prepare("PRAGMA index_info('dependencies_by_required')").all().map(row => row.name);
  assert.deepEqual(reverseKeys(), ['group_id', 'required_seq']);
  assert.deepEqual(runMigrations(db, projectId, { migrations: MIGRATIONS.slice(0, 11) }),
    { ok: true, version: 11, stateRevision: 7, upgraded: true });
  assert.deepEqual(reverseKeys(), ['group_id', 'required_seq', 'seq']);
  assert.equal(db.prepare('SELECT body FROM revisions WHERE seq = 1').get()?.body, 'Body');
  assert.deepEqual(db.prepare('SELECT cleared FROM revisions ORDER BY seq').all().map(r => r.cleared), [0, 1]);
  assert.equal(db.prepare("SELECT hidden FROM pragma_table_xinfo('revisions') WHERE name = 'cleared'").get()?.hidden, 2);
  assert.equal(db.prepare('SELECT 1 FROM revision_labels').get(), undefined);
  assert.throws(() => db.exec("INSERT INTO revision_labels VALUES ('other', 1, '', 1)"), /FOREIGN KEY/);
  db.exec("INSERT INTO revision_labels VALUES ('main', 1, '', 1); INSERT INTO revision_tags VALUES ('main', 1, 0, 'DB')");
  assert.throws(() => db.exec("INSERT INTO revision_tags VALUES ('main', 1, 1, 'db')"), /UNIQUE/);
  assert.throws(() => db.exec("INSERT INTO revision_tags VALUES ('main', 1, 8, 'x')"), /CHECK/);
});

test('M09-05 filters are nonempty and commands require a complete, bounded payload', t => {
  const { ctx, store } = setup(t);
  assert.ok(isRevisionLabelsQuery(query));
  assert.ok(isSaveRevisionLabelsInput({ ...input, ...empty }));
  const bounds = { category: '分'.repeat(32), tags: Array.from({ length: 8 }, (_, i) => 'a'.repeat(23) + i) };
  assert.ok(isSaveRevisionLabelsInput({ ...input, ...bounds }));
  assert.ok(isRevisionLabelFilter(bounds));
  for (const bad of [null, [], {}, { category: '' }, { category: ' ' }, { favorite: false },
    { favorite: 1 }, { tags: [] }, { favorite: true, tags: undefined }, { tags: ['x'], topic: 'api' }]) {
    assert.equal(isRevisionLabelFilter(bad), false);
  }
  for (const bad of [{ category: 'a'.repeat(33) }, { tags: ['a'.repeat(25)] }, { tags: [...bounds.tags, 'x'] },
    { tags: [' '] }, { tags: [null] }, { tags: Array(1) }, { tags: ['a\0b'] }, { category: 'a\nb' },
    { tags: 'x' }, { category: 1 }, { favorite: 'true' }, { actor: 'member' }]) {
    assert.equal(isRevisionLabelFilter({ favorite: true, ...bad }), false);
    assert.equal(isSaveRevisionLabelsInput({ ...input, ...bad }), false);
  }
  for (const bad of [{ groupId: '' }, { seq: 0 }, { seq: 1.2 }, { expectedStateRevision: -1 },
    { expectedStateRevision: undefined }, { memberId: 'm0' }]) {
    assert.equal(isRevisionLabelsQuery({ ...query, ...bad }), false);
    assert.equal(isSaveRevisionLabelsInput({ ...input, ...bad }), false);
  }
  assert.equal(isSaveRevisionLabelsInput({ ...query, ...empty }), false);
  assert.equal(isSaveRevisionLabelsInput({ ...input, requestId: 'bad id' }), false);
  assert.equal(isSaveRevisionLabelsInput({ groupId: 'main', seq: 1, requestId: 'id', ...empty }), false);
  assert.equal(getRevisionLabels(ctx, input).ok, false);
  assert.equal(saveRevisionLabels(ctx, { ...input, tags: [''] }).ok, false);
  assert.equal(success(store.hasCommand(input.requestId)).data, false);
});

test('M09-05 labels normalize, replay, reject stale edits and leave subscriptions intact', t => {
  const { ctx, store, db } = setup(t);
  const member = () => success(store.getSessionDetail('s0')).data;
  const before = member();
  assert.deepEqual(success(getRevisionLabels(ctx, query)).data, empty);
  const saved = success(saveRevisionLabels(ctx, { ...input, category: ' Cafe\u0301 ', tags: [' DB ', 'sql', 'db', 'SQL'] }));
  assert.equal(saved.stateRevision, 1);
  assert.equal(saved.data, '["main",1]');
  const labels = { category: 'Café', tags: ['DB', 'sql'], favorite: true };
  const current = { ...query, expectedStateRevision: 1 };
  assert.deepEqual(success(getRevisionLabels(ctx, current)).data, labels);
  assert.deepEqual(saveRevisionLabels(ctx, { ...input, ...labels }), { ...saved, replayed: true });
  const mismatch = saveRevisionLabels(ctx, input);
  assert.ok(!mismatch.ok && mismatch.code === 'IDEMPOTENCY_MISMATCH');
  for (const stale of [getRevisionLabels(ctx, query), saveRevisionLabels(ctx, { ...input, requestId: 'stale' })]) {
    assert.ok(!stale.ok && stale.code === 'CONFLICT');
  }
  assert.equal(success(store.hasCommand('stale')).data, false);
  assert.equal(success(saveRevisionLabels(ctx, { ...current, ...labels, requestId: 'same' })).stateRevision, 1);
  const off = success(saveRevisionLabels(ctx, { ...current, ...labels, requestId: 'off', favorite: false }));
  assert.deepEqual(success(getRevisionLabels(ctx, { ...query, expectedStateRevision: off.stateRevision })).data,
    { ...labels, favorite: false });
  success(saveRevisionLabels(ctx, { ...input, ...empty, requestId: 'reset', expectedStateRevision: off.stateRevision }));
  assert.equal(db.prepare('SELECT 1 FROM revision_labels').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM revision_tags').get(), undefined);
  assert.deepEqual(member(), before);
});

test('M09-05 exact category, all tags and favorite compose within a single revision and group', t => {
  const { ctx, db } = setup(t);
  const literal = "x%'_ OR 1=1";
  success(saveRevisionLabels(ctx, { ...input, tags: ['DB', literal, 'Ä', 'ä'] }));
  success(saveRevisionLabels(ctx, { ...input, requestId: 'two', seq: 2, expectedStateRevision: 1, tags: ['DB'] }));
  success(saveRevisionLabels(ctx, { ...input, requestId: 'three', seq: 3, expectedStateRevision: 2,
    tags: ['db', literal, 'ä'], favorite: false }));
  success(saveRevisionLabels(ctx, { ...input, requestId: 'other', groupId: 'other', expectedStateRevision: 3 }));
  /** @param {import('../src/collaboration/storage/store-labels').RevisionLabelFilter} filter */
  function find(filter) {
    const { sql, params } = revisionLabelPredicate(filter);
    assert.ok(Object.keys(params).every(key => key.startsWith('label')));
    assert.ok(!sql.includes(literal));
    return db.prepare(`SELECT r.seq FROM revisions r WHERE r.group_id = $groupId AND (${sql}) ORDER BY r.seq`)
      .all({ groupId: 'main', ...params }).map(row => row.seq);
  }
  assert.deepEqual(find({ category: ' DESIGN ', tags: [literal, 'db', ' DB '], favorite: true }), [1]);
  assert.deepEqual(find({ tags: [literal, 'DB'] }), [1, 3]);
  assert.deepEqual(find({ tags: ['Ä'] }), [1]);
  assert.deepEqual(find({ tags: ['ä'] }), [1, 3]);
  assert.deepEqual(find({ tags: ['sql'] }), []);
  assert.deepEqual(find({ tags: ['D%'] }), []);
  assert.deepEqual(find({ category: 'Des' }), []);
  assert.deepEqual(find({ favorite: true }), [1, 2]);
  assert.deepEqual(find({}), []);
});

test('M09-05 edits and erasure roll back together with the ledger, and cleanup stays group-local', t => {
  const { ctx, store, db } = setup(t);
  success(saveRevisionLabels(ctx, input));
  success(saveRevisionLabels(ctx, { ...input, requestId: 'other', groupId: 'other', expectedStateRevision: 1 }));
  const current = { ...query, expectedStateRevision: 2 };
  const clear = { ...current, requestId: 'clear' };
  const otherProject = new CollaborationStore(db, 'a'.repeat(64), ':memory:');
  for (const denied of [getRevisionLabels(otherProject['ctx'], current),
    saveRevisionLabels(otherProject['ctx'], { ...input, ...current, requestId: 'wrong' })]) {
    assert.ok(!denied.ok && denied.code === 'PROJECT_MISMATCH');
  }
  const labels = success(getRevisionLabels(ctx, current)).data;
  db.exec(`CREATE TRIGGER fail_command BEFORE INSERT ON commands
    BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
  assert.equal(saveRevisionLabels(ctx, { ...input, ...current, requestId: 'edit', tags: ['new'] }).ok, false);
  assert.equal(store.deleteRevisionContent(clear).ok, false);
  db.exec('DROP TRIGGER fail_command');
  assert.deepEqual(success(getRevisionLabels(ctx, current)).data, labels);
  success(store.deleteRevisionContent(clear));
  const cleared = { ...query, expectedStateRevision: 3 };
  for (const missing of [getRevisionLabels(ctx, cleared), saveRevisionLabels(ctx, { ...input, ...cleared, requestId: 'gone' })]) {
    assert.ok(!missing.ok && missing.code === 'NOT_FOUND');
  }
  assert.ok(success(saveRevisionLabels(ctx, input)).replayed);
  assert.deepEqual(success(getRevisionLabels(ctx, { ...cleared, groupId: 'other' })).data, labels);
  assert.deepEqual(db.prepare('SELECT group_id FROM revision_labels').all().map(row => row.group_id), ['other']);
  assert.deepEqual(db.prepare('SELECT group_id FROM revision_tags').all().map(row => row.group_id), ['other', 'other']);
  success(store.deleteGroup({ groupId: 'other', requestId: 'delete' }));
  assert.equal(db.prepare('SELECT 1 FROM revision_labels').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM revision_tags').get(), undefined);
});
