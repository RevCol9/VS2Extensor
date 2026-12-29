import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { MIGRATIONS, runMigrations } from '../src/collaboration/storage/migrations';
import { formatCompactGuidance, formatHandoffPayload } from '../src/collaboration/host/sanitize';

const projectId = 'a'.repeat(64);
const source = {
  adapterId: 'codex', installationId: 'b'.repeat(64), environmentId: 'local:' + process.platform,
  nativeSessionId: 'thread-a', nativeAgentId: null
};

/** @template T @param {import('../src/collaboration/storage/types').StorageResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.code);
  return result;
}

/** @param {import('node:test').TestContext} t */
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.ok(runMigrations(db, projectId).ok);
  const store = new CollaborationStore(db, projectId, ':memory:');
  for (const id of ['a', 'b']) ok(store.createSession({ id, agent: 'Codex', name: 'same', role: 'engineer', requestId: id }));
  return { db, store };
}

/** @param {import('node:test').TestContext} t */
function approvalSetup(t) {
  const { store, db } = setup(t);
  const groupId = 'g';
  const membershipId = 'ma';
  const target = { groupId, membershipId };
  ok(store.createGroup({ id: groupId, name: 'team', requestId: 'group' }));
  for (const id of ['a', 'b']) {
    ok(store.joinGroup({ requestId: 'join-' + id, sessionId: id, groupId, membershipId: 'm' + id,
      topics: ['api'], joinedAtMs: 1 }));
    ok(store.bindSession({ requestId: 'bind-' + id, sessionId: id,
      expectedStateRevision: ok(store.getStateRevision()).data, source: { ...source, nativeSessionId: 'thread-' + id } }));
  }
  for (const id of [1, 2, 3]) {
    ok(store.publishRevision({ requestId: 'pub-' + id, groupId, subject: 'api-' + id, topic: 'api',
      title: 'title-' + id, body: id === 1 ? 'token=superSecretValue987654321' : 'text-' + id,
      risk: id === 1 ? 'normal' : 'critical', status: 'active', publishedAtMs: id }));
  }
  const bindingId = ok(store.getBinding('a')).data?.id;
  assert.ok(bindingId);
  /** @type {import('../src/collaboration/storage/store-approvals').VerifiedTarget} */
  const actor = { ...target, sessionId: 'a', bindingId, trusted: true, projectId, environmentId: source.environmentId,
    purpose: 'target-context', permissions: { global: ['target-context'] } };
  const batch = ok(store.getDeliverableRevisions(groupId, membershipId, [1, 2]));
  const approve = { ...target, seqs: [1, 2], criticalSeqs: [2], requestId: 'approve', bindingId,
    deadlineMs: Date.now() + 300_000, expectedStateRevision: batch.stateRevision,
    digest: formatHandoffPayload(batch.data, batch.stateRevision).digest };
  return { store, db, actor, target, approve };
}

/** @param {import('node:test').TestContext} t */
function pullSetup(t, approveInitial = true) {
  const setup = approvalSetup(t);
  const { store, approve, actor } = setup;
  if (approveInitial) ok(store.approveContext(approve));
  const channel = { bindingId: actor.bindingId, owner: 'connection-one' };
  assert.equal(ok(store.pull({ action: 'connect', ...channel })).data, true);
  const request = { ...channel, tokens: 4096, deadline: Date.now() + 30000 };
  function claim() {
    const result = ok(store.pull({ action: 'claim', ...request })).data;
    assert.ok(result && typeof result === 'object' && !('text' in result));
    return result.planId;
  }
  /** @param {string} planId */
  function send(planId) {
    return ok(store.pull({ action: 'send', ...request, planId })).data;
  }
  return { ...setup, channel, request, claim, send };
}

test('English handoff approvals verify the exact displayed language in the write transaction', t => {
  const { store, approve } = approvalSetup(t);
  const batch = ok(store.getDeliverableRevisions(approve.groupId, approve.membershipId, approve.seqs));
  const english = formatHandoffPayload(batch.data, batch.stateRevision, 'en');
  assert.notEqual(english.digest, approve.digest);
  assert.doesNotMatch(english.text, /superSecret/);
  assert.match(english.text, /Critical change/);
  assert.equal(store.approveContext({ ...approve, requestId: 'wrong-language', language: 'en' }).ok, false);
  ok(store.approveContext({ ...approve, language: 'en', digest: english.digest }));
});

test('M08-02 session pages distinguish unbound, bound and revoked sessions with the same name', t => {
  const { store } = setup(t);
  const initial = ok(store.getSessionPage('a'));
  assert.ok(!('pullBinding' in initial.data));
  ok(store.bindSession({ sessionId: 'a', requestId: 'bind', expectedStateRevision: initial.stateRevision,
    source: { ...source, nativeSessionId: 'thread-12345678' } }));
  const binding = ok(store.getBinding('a')).data;
  assert.ok(binding);
  const bound = ok(store.getSessionPage('a'));
  assert.equal(bound.data.bindingSuffix, '12345678');
  assert.deepEqual(bound.data.pullBinding, { id: binding.id });
  assert.ok(!('pullBinding' in ok(store.getSessionPage('b')).data));

  ok(store.revokeBinding({ sessionId: 'a', bindingId: binding.id, requestId: 'revoke',
    expectedStateRevision: bound.stateRevision }));
  const revoked = ok(store.getSessionPage('a')).data;
  assert.ok(!('pullBinding' in revoked) && !('bindingSuffix' in revoked));
});

test('M08-02 only the full first page carries the current pull owner across takeover and re-pair', t => {
  const { store, channel } = pullSetup(t, false);
  const first = ok(store.getSessionPage('a', undefined, 1)).data;
  assert.deepEqual(first.pullBinding, { id: channel.bindingId, owner: channel.owner });
  const cursor = first.inbox?.nextCursor;
  assert.ok(cursor);
  for (const page of [ok(store.getSessionPage('a', cursor, 1)).data, ok(store.getSessionPage('a', undefined, 1, true)).data]) {
    assert.ok(!('pullBinding' in page));
    assert.equal(page.bindingSuffix, first.bindingSuffix);
  }

  const next = { ...channel, owner: 'connection-two' };
  assert.equal(ok(store.pull({ action: 'connect', ...next })).data, true);
  ok(store.pull({ action: 'disconnect', ...channel }));
  const current = ok(store.getSessionPage('a'));
  assert.deepEqual(current.data.pullBinding, { id: channel.bindingId, owner: next.owner });

  ok(store.bindSession({ sessionId: 'a', requestId: 'rebind', source, expectedStateRevision: current.stateRevision }));
  const rebound = ok(store.getBinding('a')).data;
  assert.ok(rebound && rebound.id !== channel.bindingId);
  const page = ok(store.getSessionPage('a')).data;
  assert.equal(page.bindingSuffix, first.bindingSuffix);
  assert.deepEqual(page.pullBinding, { id: rebound.id });
});

for (const revoke of [true, false]) {
  test('F05 reopened pull and native restore require approved prerequisites, revoked=' + revoke, async t => {
    const { store: original, db, actor, approve, target } = approvalSetup(t);
    ok(original.publishRevision({ groupId: 'g', requestId: 'dependent', subject: 'dependent', topic: 'api',
      title: 'DEPENDENT', body: 'BODY_DEPENDENT', risk: 'critical', status: 'active', publishedAtMs: 4, requiresSeqs: [2] }));
    const seqs = [1, 2, 4];
    const batch = ok(original.getDeliverableRevisions('g', 'ma', seqs));
    ok(original.approveContext({ ...approve, seqs, criticalSeqs: [2, 4], expectedStateRevision: batch.stateRevision,
      digest: formatHandoffPayload(batch.data, batch.stateRevision).digest }));
    const dir = await mkdtemp(join(tmpdir(), 'extensor-f05-'));
    const path = join(dir, 'project.db');
    db.prepare('VACUUM INTO ?').run(path);
    const store = new CollaborationStore(new DatabaseSync(path), projectId, path);
    t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
    if (revoke) ok(store.revokeApproval({ ...target, requestId: 'revoke', seq: 2,
      expectedStateRevision: ok(store.getStateRevision()).data }));
    const channel = { bindingId: actor.bindingId, owner: 'f05' };
    ok(store.pull({ action: 'connect', ...channel }));
    const args = { ...channel, tokens: 4096, deadline: Date.now() + 30000 };
    const claim = ok(store.pull({ ...args, action: 'claim' })).data;
    assert.ok(claim && typeof claim === 'object');
    const sent = ok(store.pull({ ...args, action: 'send', planId: claim.planId })).data;
    assert.ok(sent && typeof sent === 'object' && 'text' in sent);
    assert.deepEqual(sent.seqs, revoke ? [1] : seqs);
    if (revoke) {
      assert.doesNotMatch(sent.text, /DEPENDENT|title-2|text-2/);
      assert.deepEqual(store.authorizedContext(actor, { kind: 'id', seq: 4 }), []);
      return;
    }
    assert.match(sent.text, /BODY_DEPENDENT/);
    ok(store.pull({ ...channel, action: 'ack', planId: claim.planId, seqs }));
    const guide = (/** @type {number[]} */ refs) => ok(store.savePreCompact({
      sessionId: 'a', bindingId: actor.bindingId, requestId: 'guide-' + refs.join('-'), deadline: Date.now() + 5000,
      guide: { stateRevision: ok(store.getStateRevision()).data, seqs: refs }
    })).data;
    assert.equal(guide([4]), null);
    assert.match(guide([2, 4]) ?? '', /BODY_DEPENDENT/);
    const key = '5'.repeat(64);
    const native = { sessionId: 'a', bindingId: actor.bindingId, key };
    const completed = ok(store.nativeRestore({ ...native, action: 'complete' }));
    const restored = ok(store.nativeRestore({ ...native, action: 'prepare', seqs: [1, 4],
      stateRevision: completed.stateRevision, owner: 'f05', deadline: Date.now() + 5000, tokens: 4096 })).data;
    assert.ok(restored && typeof restored === 'object');
    assert.deepEqual(restored.restoreRefs, [1]);
    assert.doesNotMatch(restored.text, /BODY_DEPENDENT/);
  });
}

/** @param {import('node:test').TestContext} t */
function pagedPull(t) {
  const setup = pullSetup(t, false);
  const { store, approve, channel, request, claim, send } = setup;
  let seq = 3;
  /** @param {number[]} [requiresSeqs] */
  function publish(requiresSeqs = [], body = 'x') {
    seq++;
    ok(store.publishRevision({ requestId: 'item-' + seq, groupId: 'g', subject: 'r' + seq, topic: 'api',
      title: 'x', body, status: 'active', risk: 'normal', publishedAtMs: seq, requiresSeqs }));
    return seq;
  }
  /** @param {number[]} seqs */
  function grant(seqs) {
    const batch = ok(store.getDeliverableRevisions('g', 'ma', seqs));
    ok(store.approveContext({ ...approve, requestId: 'grant-' + seqs.at(-1), seqs, criticalSeqs: [],
      expectedStateRevision: batch.stateRevision, digest: formatHandoffPayload(batch.data, batch.stateRevision).digest }));
  }
  function page() {
    const planId = claim();
    const sent = send(planId);
    assert.ok(sent && typeof sent === 'object' && 'text' in sent);
    assert.ok(sent.seqs.length <= 100 && Buffer.byteLength(sent.text) <= Math.min(12_288, request.tokens * 3.2));
    assert.deepEqual([...sent.text.matchAll(/### v(\d+) /g)].map(match => Number(match[1])), sent.seqs);
    assert.equal(ok(store.pull({ ...channel, action: 'ack', planId, seqs: sent.seqs })).data, true);
    return sent.seqs;
  }
  const pending = () => ok(store.pull({ ...request, action: 'claim' })).data;
  return { ...setup, publish, grant, page, pending };
}

test('F05 pull keeps the first and 101st grants together and delivers every revision once', t => {
  const { publish, grant, page, pending } = pagedPull(t);
  const first = publish();
  const middle = Array.from({ length: 99 }, () => publish());
  const last = publish([first]);
  grant([first, last]);
  grant(middle);
  const firstPage = page();
  assert.equal(firstPage.length, 100);
  assert.ok(firstPage.includes(first) && firstPage.includes(last));
  assert.deepEqual([...firstPage, ...page()].sort((x, y) => x - y), [first, ...middle, last]);
  assert.equal(pending(), null);
});

test('F05 shared and transitive prerequisites form one pull group across approval batches', t => {
  const { publish, grant, request, page, pending } = pagedPull(t);
  const first = publish();
  const middle = Array.from({ length: 100 }, () => publish());
  const other = publish();
  const left = publish([first]);
  const right = publish([first]);
  const tip = publish([other, left]);
  grant([first, right]);
  grant([first, other, left, tip]);
  grant(middle);
  request.tokens = 1536;
  const group = [first, other, left, right, tip];
  const found = page();
  assert.deepEqual(found.filter(seq => group.includes(seq)), group);
  while (found.length < middle.length + group.length) found.push(...page());
  assert.deepEqual(found.sort((x, y) => x - y), [first, ...middle, other, left, right, tip]);
  assert.equal(pending(), null);
});

test('F05 a group over the receipt limit leaves all its grants pending and cannot starve later items', t => {
  const { publish, grant, page, pending, db } = pagedPull(t);
  const root = publish();
  const leaves = Array.from({ length: 100 }, () => publish([root]));
  grant([root, ...leaves.slice(0, 99)]);
  grant([root, leaves[99]]);
  const later = publish();
  grant([later]);
  assert.deepEqual(page(), [later]);
  assert.equal(pending(), 'overflow');
  assert.equal(db.prepare('SELECT count(*) AS n FROM context_claims').get()?.n, 1);
});

test('F05 an entire page over budget waits for a larger pull while later groups and singles pass', t => {
  const { publish, grant, request, page, pending, db } = pagedPull(t);
  const first = publish([], '测'.repeat(800));
  const last = publish([first], '测'.repeat(800));
  const root = publish();
  const leaves = Array.from({ length: 97 }, () => publish([root], '测'.repeat(50)));
  grant([first, last, root, ...leaves]);
  const later = publish();
  const other = publish();
  const dependent = publish([other]);
  grant([later, other, dependent]);
  request.tokens = 1536;
  assert.deepEqual(page(), [later, other, dependent]);
  assert.equal(pending(), 'overflow');
  request.tokens = 4096;
  assert.deepEqual(page(), [first, last]);
  assert.equal(pending(), 'overflow');
  db.prepare('UPDATE approvals SET expires_ms = 1 WHERE seq = ?').run(root);
  assert.equal(pending(), null);
});

test('F05 an expired or revoked dependent no longer holds its valid prerequisite', t => {
  const { publish, grant, page, pending, store, target, db } = pagedPull(t);
  const root = publish();
  const expired = publish([root]);
  const revoked = publish([root]);
  const tip = publish([expired, revoked]);
  grant([root, expired, revoked, tip]);
  db.prepare('UPDATE approvals SET expires_ms = 1 WHERE seq = ?').run(expired);
  ok(store.revokeApproval({ ...target, seq: revoked, requestId: 'revoke',
    expectedStateRevision: ok(store.getStateRevision()).data }));
  assert.deepEqual(page(), [root]);
  assert.equal(pending(), null);
});

test('F05 an unavailable prerequisite invalidates its claimed group and is never sent again', t => {
  for (const change of ['expiry', 'revoke', 'receipt', 'sent']) {
    const { publish, grant, page, claim, send, pending, store, target, db } = pagedPull(t);
    const first = publish();
    const last = publish([first]);
    const later = publish();
    grant([first, last, later]);
    const planId = claim();
    if (change === 'expiry') db.prepare('UPDATE approvals SET expires_ms = 1 WHERE seq = ?').run(first);
    if (change === 'revoke') ok(store.revokeApproval({ ...target, seq: first, requestId: 'revoke',
      expectedStateRevision: ok(store.getStateRevision()).data }));
    if (change === 'receipt') ok(store.confirmReceipts({ ...target, requestId: 'manual', seqs: [first], receivedAtMs: 1 }));
    if (change === 'sent') db.prepare('UPDATE context_claims SET lease_until_ms = NULL WHERE seq = ?').run(first);
    assert.equal(send(planId), null, change);
    db.exec('UPDATE context_claims SET lease_until_ms = 1 WHERE lease_until_ms IS NOT NULL');
    assert.deepEqual(page(), [later], change);
    assert.equal(pending(), null);
  }
});

test('M07-03 restore known agreements only, never re-deliver a replaced body or a pending update', t => {
  const { store, db, channel, claim, send, approve } = pullSetup(t);
  const planId = claim();
  send(planId);
  assert.equal(ok(store.pull({ ...channel, planId, action: 'ack', seqs: [1, 2] })).data, true);
  const target = { bindingId: channel.bindingId, sessionId: 'a' };
  const key = 'd'.repeat(64);
  ok(store.savePreCompact({ ...target, requestId: 'pre:' + key, deadline: Date.now() + 5000 }));
  ok(store.publishRevision({ requestId: 'new-critical', groupId: 'g', subject: 'api-2', baseSeq: 2,
    topic: 'api', title: 'PENDING-NEW', body: 'HIDDEN-NEW', risk: 'critical', status: 'active', publishedAtMs: 7 }));
  const batch = ok(store.getDeliverableRevisions('g', 'ma', [3]));
  ok(store.approveContext({ ...approve, requestId: 'allow-third', seqs: [3], criticalSeqs: [3],
    expectedStateRevision: batch.stateRevision, digest: formatHandoffPayload(batch.data, batch.stateRevision).digest }));
  const completed = ok(store.nativeRestore({ ...target, action: 'complete', key }));
  const prepare = { ...target, key, action: /** @type {const} */ ('prepare'), owner: 'live',
    deadline: Date.now() + 5000, stateRevision: completed.stateRevision, tokens: 4096 };
  assert.equal(ok(store.nativeRestore({ ...prepare, seqs: [1, 4] })).data, null);
  assert.equal(ok(store.nativeRestore({ ...prepare, seqs: [3] })).data, null);
  const data = ok(store.nativeRestore({ ...prepare, seqs: [1, 2] })).data;
  assert.ok(data && typeof data === 'object');
  assert.deepEqual(data.restoreRefs, [1]);
  assert.match(data.text, /title-1/);
  assert.match(data.text, /旧版已失效/);
  assert.doesNotMatch(data.text, /superSecret|title-2|text-2|PENDING|HIDDEN|title-3/);
  assert.equal(ok(store.nativeRestore({ ...target, action: 'ack', epoch: 1, owner: 'live', restoreId: data.restoreId })).data, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get()?.n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM context_claims').get()?.n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM restore_records').get()?.n, 1);
  assert.equal(ok(store.getSessionContextState('a')).data.needsRestore, false);
  const delivery = send(claim());
  assert.ok(delivery && typeof delivery === 'object' && 'text' in delivery);
  assert.deepEqual(delivery.seqs, [3]);
  assert.doesNotMatch(delivery.text, /title-1|title-2|PENDING|HIDDEN/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get()?.n, 2);
  assert.equal(ok(store.pull({ ...channel, action: 'ack', planId: delivery.planId, seqs: [3] })).data, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get()?.n, 3);
});

test('M07-03 v6 migration rolls back safely and never converts a manual epoch into an automatic grant', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const old = MIGRATIONS.slice(0, 6);
  assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
  db.exec(`
    INSERT INTO sessions (id, agent, name, role) VALUES ('a','Codex','A','Dev');
    INSERT INTO session_epochs (session_id, epoch, needs_restore) VALUES ('a',2,1);
    INSERT INTO bindings VALUES ('a','b','local:${process.platform}','codex','install','thread','',NULL);
  `);
  const broken = { ...MIGRATIONS[6], up(/** @type {DatabaseSync} */ database, /** @type {string} */ id) {
    MIGRATIONS[6].up(database, id);
    throw Error('interruption');
  } };
  assert.equal(runMigrations(db, projectId, { migrations: [...old, broken] }).ok, false);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 6);
  assert.ok(runMigrations(db, projectId).ok);
  const store = new CollaborationStore(db, projectId, ':memory:');
  assert.equal(ok(store.getSessionContextState('a')).data.epoch, 2);
  assert.equal(ok(store.nativeRestore({ sessionId: 'a', bindingId: 'b', action: 'prepare', seqs: [],
    stateRevision: 0, owner: 'live', tokens: 4096, deadline: Date.now() + 5000 })).data, null);
});

test('M07-02 guide allows only exact, active, acknowledged critical items on the current binding', t => {
  const { store, channel, claim, send, db, target } = pullSetup(t);
  let counter = 0;
  /** @param {number[]} seqs */
  const checkpoint = seqs => ok(store.savePreCompact({
    sessionId: 'a', bindingId: channel.bindingId, deadline: Date.now() + 5000, requestId: 'pre-' + ++counter,
    guide: { stateRevision: ok(store.getStateRevision()).data, seqs }
  })).data;
  assert.equal(checkpoint([2]), null);
  const planId = claim();
  assert.equal(checkpoint([2]), null);
  send(planId);
  assert.equal(checkpoint([2]), null);
  ok(store.pull({ ...channel, action: 'ack', planId, seqs: [1, 2] }));
  const hint = checkpoint([2]);
  assert.ok(hint);
  assert.match(hint, /engineer/);
  assert.match(hint, /text-2/);
  assert.doesNotMatch(hint, /secret|text-3|title-2/i);
  assert.ok(Buffer.byteLength(hint) <= 1024);
  assert.equal(checkpoint([1, 2]), null);
  assert.equal(checkpoint([2, 2]), null);
  ok(store.confirmReceipts({ ...target, requestId: 'manual-check', seqs: [3], receivedAtMs: 42 }));
  assert.equal(checkpoint([3]), null);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM commands WHERE operation = 'savePreCompact'").all()), /engineer|text-2/);
  ok(store.withdrawRevision({ groupId: 'g', seq: 2, requestId: 'withdraw-guide' }));
  assert.equal(checkpoint([2]), null);
});

test('M07-02 a different session checkpoint cannot invalidate a claimed pull or expose private guidance', t => {
  const { store, claim, send } = pullSetup(t);
  const bindingId = ok(store.getBinding('b')).data?.id;
  assert.ok(bindingId);
  const plan = claim();
  const saved = ok(store.savePreCompact({ bindingId, sessionId: 'b', requestId: 'private', deadline: Date.now() + 5000 }));
  assert.equal(saved.data, null);
  const sent = send(plan);
  assert.ok(sent && typeof sent === 'object' && 'text' in sent);
  assert.deepEqual(sent.seqs, [1, 2]);
  assert.doesNotMatch(sent.text, /engineer/);
});

test('M07-02 short guidance redacts credentials and rejects overflow as a whole', () => {
  const hint = formatCompactGuidance('Dev', ['token=superSecretValue987654321 @file {{unsafe}}']);
  assert.ok(hint);
  assert.doesNotMatch(hint, /superSecret|@file|\{\{/);
  assert.match(hint, /redacted/);
  assert.equal(formatCompactGuidance('Dev', ['约束'.repeat(200)]), undefined);
});

test('M06-05 claim is metadata only, sending is irreversible even on restart, no private or unapproved data', t => {
  const { db, store, request, claim, send } = pullSetup(t);
  const planId = claim();
  assert.equal(ok(store.pull({ action: 'claim', ...request })).data, null);
  assert.equal(ok(store.pull({ action: 'send', ...request, owner: 'other', planId })).data, null);
  const result = send(planId);
  assert.ok(result && typeof result === 'object' && 'text' in result);
  assert.match(result.text, /title-2/);
  assert.doesNotMatch(result.text, /title-3|superSecret|engineer|私有|会话角色|状态版本/);
  assert.equal(send(planId), null);
  const reopened = new CollaborationStore(db, projectId, ':memory:');
  assert.equal(ok(reopened.pull({ action: 'claim', ...request })).data, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM context_claims WHERE lease_until_ms IS NULL').get()?.n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get()?.n, 0);
});

test('M06-06 partial and repeated receipts preserve first evidence and advance the revision only once', t => {
  const { store, db, channel, target, claim, send } = pullSetup(t);
  const inbox = () => ok(store.projectInbox('g', 'ma')).data;
  const planId = claim();
  const ack = { ...channel, action: /** @type {const} */ ('ack'), planId, seqs: [2] };
  assert.equal(ok(store.pull(ack)).data, null);
  assert.equal(inbox().items[1].evidence, undefined);
  const sent = send(planId);
  assert.ok(sent && typeof sent === 'object' && 'text' in sent);
  assert.deepEqual(JSON.parse(sent.text.split('\n')[0]), { planId, seqs: sent.seqs });
  assert.deepEqual([...sent.seqs].sort(), [1, 2]);
  assert.equal(inbox().items[1].evidence, 'unknown');
  const before = ok(store.getStateRevision()).data;
  assert.equal(ok(store.pull({ ...ack, seqs: [1, 3] })).data, null);
  assert.equal(ok(store.pull({ ...ack, planId: 'wrong' })).data, null);
  for (const seqs of [[], [1, 1], [0], [1.2], Array.from({ length: 101 }, (_, i) => i + 1)]) {
    assert.equal(store.pull({ ...ack, seqs }).ok, false);
  }
  assert.equal(inbox().counts.received, 0);
  assert.equal(ok(store.pull(ack)).stateRevision, before + 1);
  const first = db.prepare('SELECT * FROM receipts').get();
  assert.equal(first?.source, 'agent');
  assert.equal(ok(store.pull(ack)).stateRevision, before + 1);
  assert.deepEqual(db.prepare('SELECT * FROM receipts').get(), first);
  assert.equal(ok(store.pull({ ...ack, action: 'settle', seqs: [1, 2], outcome: 'unknown' })).data, true);
  assert.equal(inbox().counts.received, 1);
  assert.deepEqual(inbox().items.map(i => i.evidence), [undefined, 'agent', 'unknown']);
  assert.equal(ok(store.getRevision('g', 2)).data.deliveries?.find(d => d.membershipId === 'ma')?.evidence, 'agent');
  ok(store.confirmReceipts({ requestId: 'manual', ...target, seqs: [1, 2], receivedAtMs: 42 }));
  const revision = ok(store.getStateRevision()).data;
  assert.equal(ok(store.pull({ ...ack, seqs: [1, 2] })).stateRevision, revision);
  assert.deepEqual(inbox().items.map(i => i.evidence), [undefined, 'agent', 'manual']);
  assert.equal(db.prepare('SELECT received_ms FROM receipts WHERE seq=1').get()?.received_ms, 42);
  assert.deepEqual(db.prepare('SELECT * FROM receipts WHERE seq=2').get(), first);
});

test('M06-06 transport settlement is per item, terminal, and never substitutes for a receipt', t => {
  const { store, approve, channel, claim, send, request } = pullSetup(t);
  const planId = claim();
  send(planId);
  const base = { ...channel, planId };
  const report = { ...base, action: /** @type {const} */ ('settle'), seqs: [1] };
  assert.equal(ok(store.pull({ ...report, outcome: 'failed', seqs: [1, 3] })).data, null);
  assert.equal(ok(store.pull({ ...report, outcome: 'handedOff' })).data, true);
  ok(store.pull({ ...report, outcome: 'failed', seqs: [2] }));
  ok(store.pull({ ...report, outcome: 'unknown', seqs: [1, 2] }));
  const inbox = ok(store.projectInbox('g', 'ma')).data;
  assert.deepEqual(inbox.items.map(i => i.evidence), [undefined, 'failed', 'handedOff']);
  const preview = ok(store.getDeliverableRevisions('g', 'ma', [1, 2]));
  assert.equal(store.approveContext({ ...approve, expectedStateRevision: preview.stateRevision, requestId: 'renew-sent',
    digest: formatHandoffPayload(preview.data, preview.stateRevision).digest }).ok, false);
  assert.equal(inbox.counts.received, 0);
  assert.equal(ok(store.pull({ ...base, action: 'ack', seqs: [1, 2] })).data, null);
  assert.equal(ok(store.pull({ ...base, action: 'ack', seqs: [1] })).data, true);
  assert.equal(ok(store.pull({ action: 'claim', ...request })).data, null);
  assert.equal(ok(store.projectInbox('g', 'ma')).data.counts.received, 1);
});

test('M06-06 a lost connection, new owner, replaced binding or former member cannot confirm an old plan', t => {
  for (const change of ['disconnect', 'rotate', 'rebind', 'leave', 'other']) {
    const { store, db, target, channel, claim, send } = pullSetup(t);
    const planId = claim();
    send(planId);
    const next = { ...channel, owner: 'new-connection' };
    if (change === 'disconnect') ok(store.pull({ action: 'disconnect', ...channel }));
    if (change === 'rebind') {
      ok(store.bindSession({ sessionId: 'a', source, requestId: 'new', expectedStateRevision: ok(store.getStateRevision()).data }));
      next.bindingId = ok(store.getBinding('a')).data?.id ?? '';
    }
    if (change === 'other') next.bindingId = ok(store.getBinding('b')).data?.id ?? '';
    if (change === 'leave') ok(store.leaveGroup({ ...target, requestId: 'leave', leftAtMs: 5 }));
    if (change !== 'disconnect' && change !== 'leave') assert.equal(ok(store.pull({ action: 'connect', ...next })).data, true);
    for (const caller of change === 'other' ? [next] : [channel, next]) {
      const batch = { ...caller, planId, seqs: [1] };
      assert.equal(ok(store.pull({ ...batch, action: 'ack' })).data, null, change);
      assert.equal(ok(store.pull({ ...batch, action: 'settle', outcome: 'handedOff' })).data, null, change);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get()?.n, 0);
  }
});

test('M06-06 late evidence stays on its original revision and cannot clear its replacement', t => {
  const { store, channel, claim, send } = pullSetup(t);
  const planId = claim();
  send(planId);
  ok(store.publishRevision({ groupId: 'g', topic: 'api', title: 'replacement', body: 'changed',
    risk: 'normal', status: 'active', publishedAtMs: 4, subject: 'api-1', baseSeq: 1, requestId: 'replacement' }));
  const ack = { ...channel, planId, action: /** @type {const} */ ('ack') };
  assert.equal(ok(store.pull({ ...ack, seqs: [4] })).data, null);
  assert.equal(ok(store.pull({ ...ack, seqs: [1] })).data, true);
  assert.equal(ok(store.projectInbox('g', 'ma')).data.counts.received, 0);
});

test('M06-06 v5 migration preserves manual receipts and indeterminate sends, including after rollback', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const old = MIGRATIONS.slice(0, 5);
  assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
  db.exec(`
    INSERT INTO groups VALUES ('g','team');
    INSERT INTO sessions (id,agent,name,role) VALUES ('a','Codex','A','dev');
    INSERT INTO memberships VALUES ('g','ma','a',1,NULL);
    INSERT INTO subscriptions VALUES ('g','ma','api');
    INSERT INTO revisions (group_id, seq, subject, topic, title, body, critical, status, published_ms)
    VALUES ('g',1,'one','api','first','text',0,'active',1),
      ('g',2,'two','api','second','text',0,'active',2);
    INSERT INTO receipts VALUES ('g','ma',1,42);
    INSERT INTO context_claims VALUES ('g','ma',2,'old','plan','owner','${'b'.repeat(64)}',NULL);
  `);
  const broken = { ...MIGRATIONS[5], up(/** @type {DatabaseSync} */ database, /** @type {string} */ id) {
    MIGRATIONS[5].up(database, id);
    throw Error('interruption');
  } };
  assert.equal(runMigrations(db, projectId, { migrations: [...old, broken] }).ok, false);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 5);
  assert.ok(runMigrations(db, projectId).ok);
  const store = new CollaborationStore(db, projectId, ':memory:');
  assert.deepEqual(ok(store.projectInbox('g', 'ma')).data.items.map(i => i.evidence), ['unknown', 'manual']);
  assert.equal(db.prepare('SELECT received_ms FROM receipts').get()?.received_ms, 42);
});

test('M06-05 only expired uncommitted leases can be reclaimed, old owner and stale plans fail', t => {
  const { store, db, claim, send, request, channel } = pullSetup(t);
  const original = claim();
  db.exec('UPDATE context_claims SET lease_until_ms = 1');
  assert.equal(send(original), null);
  const replacement = claim();
  assert.notEqual(original, replacement);
  assert.equal(send(original), null);
  ok(store.pull({ action: 'connect', ...channel, owner: 'second' }));
  ok(store.pull({ action: 'disconnect', ...channel }));
  assert.equal(send(replacement), null);
  assert.equal(ok(store.pull({ action: 'claim', ...request, owner: 'second' })).data, null);
  db.exec('UPDATE context_claims SET lease_until_ms = 1');
  assert.ok(ok(store.pull({ action: 'claim', ...request, owner: 'second' })).data);
  assert.equal(ok(store.pull({ ...channel, action: 'ack', planId: replacement, seqs: [1] })).data, null);
});

test('M06-05 rechecks revocation, receipt, expiry, connection and unchanged digest before sending', t => {
  for (const change of ['leave', 'revoke', 'disconnect', 'expiry', 'tamper', 'receipt', 'pause', 'rebind']) {
    const { claim, send, target, db, store, channel } = pullSetup(t);
    const planId = claim();
    const expectedStateRevision = ok(store.getStateRevision()).data;
    if (change === 'leave') ok(store.leaveGroup({ ...target, requestId: 'leave', leftAtMs: 5 }));
    if (change === 'revoke') ok(store.revokeApproval({ ...target, seq: 2, requestId: 'revoke', expectedStateRevision }));
    if (change === 'disconnect') ok(store.pull({ action: 'disconnect', ...channel }));
    if (change === 'expiry') db.exec('UPDATE approvals SET expires_ms = 1 WHERE seq = 2');
    if (change === 'tamper') db.exec("UPDATE revisions SET body = 'other' WHERE seq = 1");
    if (change === 'receipt') ok(store.confirmReceipts({ ...target, seqs: [1], requestId: 'manual', receivedAtMs: 20 }));
    if (change === 'pause') ok(store.saveProfile({ id: 'a', mode: 'paused', requestId: 'pause' }));
    if (change === 'rebind') ok(store.bindSession({ sessionId: 'a', source, requestId: 'new', expectedStateRevision }));
    assert.equal(send(planId), null, change);
    assert.equal(db.prepare('SELECT count(*) AS n FROM context_claims WHERE lease_until_ms IS NULL').get()?.n, 0);
  }
});

test('M06-05 applies M05 budget across more than 100 grants without gaps or partial revisions', t => {
  const { store, actor, target, request } = pullSetup(t);
  for (let seq = 4; seq <= 106; seq++) {
    ok(store.publishRevision({ groupId: 'g', subject: 'item-' + seq, topic: 'api', title: 'grant-' + seq,
      body: '测'.repeat(150), requestId: 'pub-' + seq, status: 'active', publishedAtMs: seq, risk: 'normal' }));
  }
  for (const seqs of [Array.from({length: 100}, (_, i) => i + 4), [104, 105, 106]]) {
    const batch = ok(store.getDeliverableRevisions('g', 'ma', seqs));
    ok(store.approveContext({ ...target, seqs, bindingId: actor.bindingId, requestId: 'grant-' + seqs[0],
      criticalSeqs: [], expectedStateRevision: batch.stateRevision, deadlineMs: Date.now() + 30000,
      digest: formatHandoffPayload(batch.data, batch.stateRevision).digest }));
  }
  const found = new Set();
  const args = { ...request, tokens: 1536 };
  for (let i = 0; i < 110; i++) {
    const claim = ok(store.pull({ action: 'claim', ...args })).data;
    if (!claim) break;
    assert.ok(typeof claim === 'object');
    const sent = ok(store.pull({ action: 'send', ...args, planId: claim.planId })).data;
    assert.ok(sent && typeof sent === 'object' && 'text' in sent);
    assert.ok(Buffer.byteLength(sent.text) <= args.tokens * 3.2);
    for (const [, seq] of sent.text.matchAll(/### v(\d+) /g)) {
      assert.ok(!found.has(seq));
      found.add(seq);
    }
    assert.ok(Buffer.byteLength(sent.text) <= 1536 * 3.2);
  }
  assert.equal(found.size, 105);
  assert.ok(!found.has('3'));
});

test('M06-04 manager preview never grants access. List, ID, search and request share a fail-closed gate', t => {
  const { store, db, actor, approve } = approvalSetup(t);
  /** @type {import('../src/collaboration/storage/store-approvals').TargetQuery[]} */
  const queries = [{ kind: 'list' }, { kind: 'id', seq: 2 }, { kind: 'search', term: 'title-' },
    { kind: 'request', seqs: [1, 2, 3] }];
  for (const query of queries) assert.deepEqual(store.authorizedContext(actor, query), []);
  for (const invalid of [{ criticalSeqs: [] }, { criticalSeqs: [1, 2] }, { criticalSeqs: [2, 2] },
    { bindingId: 'other' }, { digest: '0'.repeat(64) }, { deadlineMs: Date.now() - 1 }]) {
    assert.equal(store.approveContext({ ...approve, ...invalid }).ok, false);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM approvals').get()?.n, 0);
  ok(store.approveContext(approve));
  const otherBinding = ok(store.getBinding('b')).data?.id;
  assert.ok(otherBinding);
  for (const query of queries) {
    const items = store.authorizedContext(actor, query);
    assert.deepEqual(items.map(item => item.seq), query.kind === 'id' ? [2] : [2, 1]);
    assert.doesNotMatch(JSON.stringify(items), /title-3|text-3|superSecretValue|total|stateRevision/);
    for (const alternate of /** @type {const} */ ([
      { trusted: false }, { projectId: 'other' }, { purpose: 'summary' }, { purpose: 'restore' },
      { permissions: { global: ['target-context'], session: [] } }, { environmentId: 'remote:other' },
      { groupId: 'other' }, { membershipId: 'mb' }, { sessionId: 'b' }, { bindingId: otherBinding },
      { bindingId: otherBinding, membershipId: 'mb', sessionId: 'b' }
    ])) assert.deepEqual(store.authorizedContext({ ...actor, ...alternate }, query), []);
  }
  assert.deepEqual(store.authorizedContext(actor, { kind: 'id', seq: 3 }), []);
  assert.deepEqual(store.authorizedContext(actor, { kind: 'search', term: 'superSecretValue' }), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get()?.n, 0);
});

test('M06-04 grant replay cannot renew, resurrect or survive edits and expiration', t => {
  const { store, db, actor, target, approve } = approvalSetup(t);
  const saved = ok(store.approveContext(approve));
  const revoke = { ...target, requestId: 'remove', seq: 2, expectedStateRevision: saved.stateRevision };
  ok(store.revokeApproval(revoke));
  assert.ok(ok(store.approveContext(approve)).replayed);
  assert.deepEqual(store.authorizedContext(actor, { kind: 'id', seq: 2 }), []);
  db.exec("UPDATE revisions SET body = 'new content' WHERE seq = 1");
  assert.deepEqual(store.authorizedContext(actor, { kind: 'list' }), []);
  db.exec("UPDATE revisions SET body = 'token=superSecretValue987654321' WHERE seq = 1");
  db.exec('UPDATE approvals SET expires_ms = 1');
  assert.ok(ok(store.approveContext(approve)).replayed);
  assert.deepEqual(store.authorizedContext(actor, { kind: 'list' }), []);
});

test('M06-04 v3 migration rolls back on error, then preserves bindings without granting access', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const old = MIGRATIONS.slice(0, 3);
    assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
    db.exec(`
      INSERT INTO sessions (id, agent, name, role) VALUES ('a', 'Codex', 'A', 'dev');
      INSERT INTO bindings VALUES ('a', 'generation', 'local:test', 'codex', 'test', 'thread', '');
      INSERT INTO commands VALUES ('manager', 'old', 'bindSession', 'hash', 'ref');
    `);
    const failed = runMigrations(db, projectId, { migrations: [...old, {
      ...MIGRATIONS[3], up(database, id) { MIGRATIONS[3].up(database, id); throw Error('interrupted'); }
    }] });
    assert.equal(failed.ok, false);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'approvals'").get(), undefined);
    assert.ok(runMigrations(db, projectId).ok);
    assert.equal(db.prepare('SELECT id FROM bindings').get()?.id, 'generation');
    assert.equal(db.prepare('SELECT request_id FROM commands').get()?.request_id, 'old');
    assert.equal(db.prepare('SELECT count(*) AS n FROM approvals').get()?.n, 0);
  } finally { db.close(); }
});

test('M06-04 an unrelated publish preserves grants. Replacement and withdrawal remove only their own approvals', t => {
  const { store, db, actor, target, approve } = approvalSetup(t);
  ok(store.approveContext(approve));
  const revision = { groupId: target.groupId, topic: 'api', title: 'replacement', body: 'changed',
    risk: /** @type {const} */ ('normal'), status: /** @type {const} */ ('active'), publishedAtMs: 4 };
  ok(store.publishRevision({ ...revision, subject: 'other', requestId: 'other' }));
  assert.equal(store.authorizedContext(actor, { kind: 'list' }).length, 2);
  ok(store.publishRevision({ ...revision, subject: 'api-1', baseSeq: 1, requestId: 'replacement' }));
  assert.deepEqual(store.authorizedContext(actor, { kind: 'list' }).map(item => item.seq), [2]);
  ok(store.withdrawRevision({ groupId: target.groupId, seq: 2, requestId: 'withdraw' }));
  assert.deepEqual(store.authorizedContext(actor, { kind: 'list' }), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM approvals').get()?.n, 0);
});

test('M06-04 concurrent consent cannot be overwritten by a stale revoke or replay', t => {
  const { store, actor, target, approve } = approvalSetup(t);
  const first = ok(store.approveContext(approve));
  const revoke = { ...target, seq: 1, requestId: 'revoke', expectedStateRevision: first.stateRevision };
  ok(store.revokeApproval(revoke));
  const again = ok(store.getDeliverableRevisions(target.groupId, target.membershipId, [1, 2]));
  const renewed = ok(store.approveContext({ ...approve, requestId: 'renew', expectedStateRevision: again.stateRevision,
    digest: formatHandoffPayload(again.data, again.stateRevision).digest }));
  assert.ok(ok(store.revokeApproval(revoke)).replayed);
  assert.equal(store.revokeApproval({ ...revoke, expectedStateRevision: renewed.stateRevision }).ok, false);
  assert.equal(store.revokeApproval({ ...revoke, requestId: 'second-window' }).ok, false);
  assert.equal(store.authorizedContext(actor, { kind: 'id', seq: 1 }).length, 1);
});

test('M06-04 policy ABA, membership loss and identical re-pair cannot restore old grants', t => {
  for (const change of ['pause', 'unsubscribe', 'rebind', 'leave', 'delete']) {
    const { store, db, actor, target, approve } = approvalSetup(t);
    const saved = ok(store.approveContext(approve));
    if (change === 'pause') {
      ok(store.saveProfile({ id: 'a', requestId: 'pause', mode: 'paused' }));
      ok(store.saveProfile({ id: 'a', requestId: 'resume', mode: 'confirm' }));
    } else if (change === 'unsubscribe') {
      ok(store.setSubscriptions({ ...target, requestId: 'unsubscribe', topics: [] }));
      ok(store.setSubscriptions({ ...target, requestId: 'subscribe', topics: ['api'] }));
    } else if (change === 'rebind') {
      ok(store.bindSession({ sessionId: 'a', requestId: 'rotate', expectedStateRevision: saved.stateRevision, source }));
    } else if (change === 'leave') {
      ok(store.leaveGroup({ ...target, requestId: 'leave', leftAtMs: 10 }));
    } else {
      ok(store.deleteGroup({ groupId: target.groupId, requestId: 'delete' }));
    }
    assert.deepEqual(store.authorizedContext(actor, { kind: 'list' }), []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM approvals').get()?.n, 0, change);
  }
});

test('M06-02 v2 upgrade keeps manager commands and rolls back a failed migration', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const old = MIGRATIONS.slice(0, 2);
    assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
    db.exec("INSERT INTO commands VALUES ('same', 'legacy', 'hash', 'ref')");
    assert.equal(runMigrations(db, projectId, { migrations: [...old, {
      ...MIGRATIONS[2], up(database, id) { MIGRATIONS[2].up(database, id); throw Error('fault'); }
    }] }).ok, false);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2);
    assert.ok(runMigrations(db, projectId).ok);
    assert.equal(db.prepare('SELECT actor_id FROM commands').get()?.actor_id, 'manager');
    assert.equal(ok(new CollaborationStore(db, projectId, ':memory:').hasCommand('same')).data, true);
  } finally { db.close(); }
});

test('M06-02 binding is exact, unique, revision guarded and never restored by replay', t => {
  const { store } = setup(t);
  const input = { requestId: 'bind', sessionId: 'a', expectedStateRevision: 2, source };
  const first = ok(store.bindSession(input));
  const current = ok(store.getBinding('a')).data;
  assert.ok(current);
  assert.equal(ok(store.bindSession(input)).replayed, true);
  assert.equal(store.bindSession({ ...input, requestId: 'window2' }).ok, false);
  assert.equal(store.bindSession({ ...input, sessionId: 'b', requestId: 'busy', expectedStateRevision: 3 }).ok, false);
  assert.equal(store.bindSession({ ...input, source: { ...source, nativeAgentId: '' } }).ok, false);
  assert.equal(store.bindSession({ ...input, source: { ...source, adapterId: 'claude-code' },
    requestId: 'wrong-tool', expectedStateRevision: 3 }).ok, false);
  const next = ok(store.bindSession({ ...input, requestId: 'replace', expectedStateRevision: first.stateRevision,
    source: { ...source, nativeSessionId: 'thread-b' } }));
  assert.notEqual(ok(store.getBinding('a')).data?.id, current.id);
  assert.equal(store.revokeBinding({ requestId: 'old', sessionId: 'a', bindingId: current.id,
    expectedStateRevision: next.stateRevision }).ok, false);
  assert.ok(ok(store.bindSession(input)).replayed);
  assert.equal(ok(store.getBinding('a')).data?.nativeSessionId, 'thread-b');
});

test('M06-05 two Workers race to claim, crash after sending and reconnect without a second delivery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-window-'));
  const stateFile = join(root, 'fault.json');
  const entry = join(root, 'drop.cjs');
  await writeFile(stateFile, JSON.stringify({ rules: [{
    requestId: 'stop-after-send', type: 'mutate', operation: 'pull', stage: 'after_commit', action: 'exit'
  }] }));
  await writeFile(entry, 'globalThis.__EXTENSOR_FAULT__=' + JSON.stringify({ stateFile }) +
    ';require(' + JSON.stringify(resolve('tests/fixtures/faulty-worker.cjs')) + ');');
  const clients = [entry, resolve('dist/collaboration-worker.cjs')].map(file => new CollaborationWorkerClient(file));
  t.after(async () => {
    await Promise.all(clients.map(client => client.dispose()));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = await clients[0].open(root, projectId);
  const b = await clients[1].open(root, projectId);
  assert.ok(a.ok && b.ok);
  const sessionId = 'shared';
  const target = { groupId: 'g', membershipId: 'm' };
  assert.ok((await a.data.mutate('createSession', { id: sessionId, agent: 'Codex', name: 'A', role: 'Dev' })).ok);
  assert.ok((await a.data.mutate('createGroup', { id: 'g', name: 'G' })).ok);
  assert.ok((await a.data.mutate('joinGroup', { ...target, sessionId, topics: ['api'], joinedAtMs: 1 })).ok);
  assert.ok((await a.data.mutate('bindSession', { sessionId, source, expectedStateRevision: 3 })).ok);
  assert.ok((await a.data.mutate('publishRevision', { groupId: 'g', subject: 'item', topic: 'api', title: 'Item',
    body: 'shared', status: 'active', risk: 'normal', publishedAtMs: 1 })).ok);
  const batch = await a.data.query('getDeliverableRevisions', { ...target, seqs: [1] });
  assert.ok(batch.ok);
  const data = batch.data;
  assert.ok(data.binding);
  const bindingId = data.binding.id;
  const result = await a.data.mutate('approveContext', { ...target, seqs: [1], criticalSeqs: [], bindingId,
    expectedStateRevision: batch.stateRevision, digest: formatHandoffPayload(data, batch.stateRevision).digest,
    deadlineMs: Date.now() + 30000 });
  assert.ok(result.ok);
  const channel = { bindingId, owner: 'verified' };
  assert.ok((await a.data.mutate('pull', { action: 'connect', ...channel })).ok);
  const claim = { action: /** @type {const} */ ('claim'), ...channel, tokens: 4096, deadline: Date.now() + 30000 };
  const attempts = await Promise.all([a.data, b.data].map(conn => conn.mutate('pull', claim)));
  const winners = attempts.filter(r => r.ok && r.data);
  assert.equal(winners.length, 1);
  const winner = winners[0];
  assert.ok(winner.ok && winner.data && typeof winner.data === 'object' && 'planId' in winner.data);
  const send = { ...claim, action: /** @type {const} */ ('send'), planId: winner.data.planId };
  const sent = await a.data.mutate('pull', send, 'stop-after-send');
  assert.ok(!sent.ok && 'outcome' in sent && sent.outcome === 'unknown');
  await clients[0].dispose();
  const late = await b.data.mutate('pull', send);
  assert.ok(late.ok && late.data === null);
  const next = await b.data.mutate('pull', claim);
  assert.ok(next.ok && next.data === null);
  const inbox = await b.data.query('projectInbox', target);
  assert.ok(inbox.ok);
  const page = inbox.data;
  assert.equal(page.items[0].evidence, 'unknown');
  assert.equal(page.counts.received, 0);
});

test('M06-02 two independent window workers race on one database, stale revoke loses', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-window-'));
  const clients = [0, 1].map(() => new CollaborationWorkerClient(resolve('dist/collaboration-worker.cjs')));
  t.after(async () => {
    await Promise.all(clients.map(client => client.dispose()));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const a = await clients[0].open(root, projectId);
  const b = await clients[1].open(root, projectId);
  assert.ok(a.ok && b.ok);
  const sessionId = 'shared';
  const session = await a.data.mutate('createSession', { id: sessionId, agent: 'Codex', name: 'A', role: 'Dev' }, 'create');
  assert.ok(session.ok);
  const attempts = await Promise.all([a.data, b.data].map((connection, i) => connection.mutate('bindSession',
    { sessionId, source, expectedStateRevision: session.stateRevision }, 'window-' + i)));
  assert.equal(attempts.filter(x => x.ok).length, 1);
  const old = await b.data.query('getBinding', { sessionId });
  assert.ok(old.ok && old.data && typeof old.data === 'object' && 'id' in old.data);
  const newer = await a.data.mutate('bindSession', { sessionId, source, expectedStateRevision: old.stateRevision }, 'again');
  assert.ok(newer.ok);
  const stale = await b.data.mutate('revokeBinding', {
    sessionId, bindingId: old.data.id, expectedStateRevision: newer.stateRevision
  }, 'stale');
  assert.ok(!stale.ok && stale.code === 'NOT_AUTHORIZED');
  const deleted = await b.data.mutate('deleteSession', { sessionId, expectedStateRevision: newer.stateRevision }, 'del');
  assert.ok(deleted.ok);
  const after = await a.data.query('getBinding', { sessionId });
  assert.ok(after.ok && !after.data);
});

test('M06-02 separate parent and child, actor commands and revocation on membership loss', t => {
  const { store, db } = setup(t);
  ok(store.bindSession({ requestId: 'main', sessionId: 'a', expectedStateRevision: 2, source }));
  ok(store.bindSession({ requestId: 'child', sessionId: 'b', expectedStateRevision: 3,
    source: { ...source, nativeAgentId: 'child-1' } }));
  const child = ok(store.getBinding('b')).data;
  assert.ok(child);
  const revoke = { requestId: 'main', sessionId: 'b', bindingId: child.id, expectedStateRevision: 4 };
  ok(store.revokeBinding(revoke, child.id));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM commands WHERE request_id = 'main'").get()?.n, 2);
  assert.equal(ok(store.getBinding('b')).data, undefined);
  assert.equal(store.revokeBinding(revoke, child.id).ok, false);
  ok(store.createGroup({ id: 'g', name: 'team', requestId: 'group' }));
  ok(store.joinGroup({ requestId: 'join', sessionId: 'a', groupId: 'g', membershipId: 'm', topics: ['api'], joinedAtMs: 1 }));
  ok(store.leaveGroup({ requestId: 'leave', groupId: 'g', membershipId: 'm', leftAtMs: 2 }));
  assert.equal(ok(store.getBinding('a')).data, undefined);
});
