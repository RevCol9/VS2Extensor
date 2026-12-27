import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { projectId, seed } from './fixtures/collaboration-scale.mjs';

for (const fallback of [false, true]) {
  test('M09-01 lazy full text search, group isolation and index reuse ' + (fallback ? 'without FTS5' : 'with FTS5'), t => {
    const db = new DatabaseSync(':memory:');
    seed(db, { name: 'index', members: 1, revisions: 500, active: 100 });
    const store = new CollaborationStore(db, projectId, ':memory:');
    t.after(() => store.close());
    const exec = db.exec.bind(db);
    const prepare = db.prepare.bind(db);
    let attempts = 0;
    db.exec = sql => {
      if (/CREATE VIRTUAL TABLE/i.test(sql)) {
        attempts++;
        if (fallback) throw new Error('no such module: fts5');
      }
      return exec(sql);
    };
    const scope = /** @type {const} */ ({ groupId: 'main', expectedStateRevision: 0, status: 'all' });
    const schema = () => prepare('SELECT name FROM main.sqlite_schema ORDER BY name').all();
    const before = schema();
    const search = (/** @type {string} */ query, groupId = 'main') => {
      const result = store.searchRevisions({ ...scope, groupId, query });
      if (!result.ok) assert.fail(result.message);
      assert.equal(result.stateRevision, 0);
      return result.data.items.map(hit => hit.seq);
    };
    assert.equal(search('文文')[0], 500);
    assert.equal(attempts, 0);
    assert.deepEqual(search('detail-321'), [321]);
    assert.deepEqual(search('detail-317'), [317]);
    assert.equal(attempts, 1);
    assert.deepEqual(search('detail-317', 'other'), []);
    assert.deepEqual(search('detail-317'), [317]);
    assert.deepEqual(schema(), before);
    assert.equal(prepare('SELECT count(*) AS n FROM commands').get()?.n, 0);
  });
}
