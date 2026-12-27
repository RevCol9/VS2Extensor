import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { projectId, seed } from './fixtures/collaboration-scale.mjs';

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  seed(db, { name: 'visibility', members: 2, revisions: 0, active: 0 });
  const store = new CollaborationStore(db, projectId, ':memory:');
  t.after(() => store.close());
  return store;
}

const groupId = 'main';
const base = /** @type {const} */ ({ groupId, sourceMemberId: 'm1', topic: 'api', risk: 'normal',
  title: 'Threshold', body: '0.45', status: 'active', publishedAtMs: 1 });

test('M09 hides erased links in overview, list and detail without making delivery eligible', t => {
  const store = fixture(t);
  assert.ok(store.publishRevision({ ...base, requestId: 'r1', subject: 'first' }).ok);
  assert.ok(store.publishRevision({ ...base, requestId: 'r2', subject: 'second', requiresSeqs: [1] }).ok);
  assert.ok(store.publishRevision({ ...base, requestId: 'r3', subject: 'third' }).ok);
  assert.ok(store.publishRevision({ ...base, requestId: 'r4', subject: 'second', baseSeq: 2, requiresSeqs: [1, 3] }).ok);
  const before = store.getRevision(groupId, 4);
  assert.ok(before.ok && before.data.baseSeq === 2 && !before.data.unavailableLinks);
  assert.deepEqual(before.data.requiresSeqs, [1, 3]);
  assert.ok(store.deleteRevisionContent({ requestId: 'clear-base', groupId, seq: 2 }).ok);
  const partial = store.getRevision(groupId, 4);
  assert.ok(partial.ok && !partial.data.baseSeq && partial.data.unavailableLinks);
  assert.deepEqual(partial.data.requiresSeqs, [1, 3]);
  assert.ok(store.deleteRevisionContent({ requestId: 'clear-link', groupId, seq: 1 }).ok);
  const detail = store.getRevision(groupId, 4);
  const page = store.listRevisions(groupId);
  const overview = store.getOverviewPage({ groupId });
  assert.ok(detail.ok && page.ok && overview.ok && overview.data.activeGroup);
  assert.equal(detail.data.deliveryCounts?.blocked, 1);
  for (const summary of [detail.data, page.data[0], overview.data.activeGroup.recentRevisions[0]]) {
    assert.deepEqual(summary.requiresSeqs, [3]);
    assert.equal(summary.unavailableLinks, true);
  }
  const tombstone = store.getRevision(groupId, 2);
  assert.ok(tombstone.ok && !tombstone.data.authorMembershipId && !tombstone.data.requiresSeqs);
});

test('M09 keeps references to active and withdrawn revisions with deletion markers as labels until erased', t => {
  const store = fixture(t);
  const original = { ...base, subject: 'deleted:main:1', title: '[deleted]' };
  assert.ok(store.publishRevision({ ...original, requestId: 'original' }).ok);
  assert.ok(store.publishRevision({ ...original, requestId: 'dependent', subject: 'deleted:main:2', requiresSeqs: [1] }).ok);

  const checkReference = (erased = false) => {
    const detail = store.getRevision(groupId, 2);
    const page = store.listRevisions(groupId, 3, 1);
    const overview = store.getOverviewPage({ groupId });
    assert.ok(detail.ok && page.ok && overview.ok && overview.data.activeGroup);
    for (const rows of [[detail.data], page.data, overview.data.activeGroup.recentRevisions]) {
      const dependent = rows.find(row => row.seq === 2);
      assert.ok(dependent);
      assert.deepEqual(dependent.requiresSeqs, erased ? undefined : [1]);
      assert.equal(dependent.unavailableLinks, erased ? true : undefined);
    }
  };
  checkReference();

  assert.ok(store.withdrawRevision({ groupId, seq: 1, requestId: 'withdraw' }).ok);
  assert.ok(store.publishRevision({ ...original, requestId: 'restart', body: '0.50' }).ok);
  const old = store.getRevision(groupId, 1);
  assert.ok(old.ok && old.data.status === 'withdrawn');
  assert.equal(old.data.body, original.body);
  assert.equal(old.data.authorMembershipId, 'm1');
  assert.equal(old.data.activeHeadSeq, 3);
  checkReference();

  assert.ok(store.deleteRevisionContent({ groupId, seq: 1, requestId: 'clear' }).ok);
  const erased = store.getRevision(groupId, 1);
  assert.ok(erased.ok);
  assert.equal(erased.data.body, '');
  assert.equal(erased.data.authorMembershipId, undefined);
  assert.equal(erased.data.activeHeadSeq, undefined);
  checkReference(true);
});

test('M09 detail hides authors after unsubscribing or leaving the group', t => {
  const store = fixture(t);
  const member = { groupId, membershipId: 'm1' };
  assert.ok(store.publishRevision({ ...base, requestId: 'r1', subject: 'subject' }).ok);
  const author = () => {
    const result = store.getRevision(groupId, 1);
    assert.ok(result.ok);
    return result.data.authorMembershipId;
  };
  assert.equal(author(), 'm1');
  assert.ok(store.setSubscriptions({ ...member, topics: ['test'], requestId: 'unsubscribe' }).ok);
  assert.equal(author(), undefined);
  assert.ok(store.setSubscriptions({ ...member, topics: ['api'], requestId: 'subscribe' }).ok);
  assert.equal(author(), 'm1');
  assert.ok(store.leaveGroup({ ...member, leftAtMs: 10, requestId: 'leave' }).ok);
  assert.equal(author(), undefined);
});
