import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

const workerPath = join(process.cwd(), 'dist', 'collaboration-worker.cjs');
const hangingWorkerPath = fileURLToPath(
  new URL('./fixtures/hanging-worker.cjs', import.meta.url)
);
const faultyWorkerFixturePath = fileURLToPath(
  new URL('./fixtures/faulty-worker.cjs', import.meta.url)
);
const PROJECT_ID = 'a'.repeat(64);

/**
 * @param {string} dir
 * @param {Array<Record<string, unknown>>} rules
 */
function createFaultWorker(dir, rules) {
  const stateFile = join(dir, 'fault-state.json');
  const entryPath = join(dir, 'fault-entry.cjs');
  writeFileSync(stateFile, JSON.stringify({ spawnCount: 0, rules, events: [] }));
  writeFileSync(entryPath, [
    `globalThis.__EXTENSOR_FAULT__ = { stateFile: ${JSON.stringify(stateFile)} };`,
    `require(${JSON.stringify(faultyWorkerFixturePath)});`
  ].join('\n'));
  return {
    entryPath,
    readState: () => JSON.parse(readFileSync(stateFile, 'utf8'))
  };
}

function requireBuiltWorker() {
  assert.ok(existsSync(workerPath), `Built collaboration worker missing at ${workerPath}. Run npm run build first.`);
}

test('opens a persistent collaboration worker and replays mutations', async () => {
  requireBuiltWorker();
  const root = await mkdtemp(join(tmpdir(), 'extensor-worker-store-'));
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);

    const requestId = 'create-group-request';
    const first = await opened.data.mutate('createGroup', {
      id: 'group-main',
      name: 'Main'
    }, requestId);
    if (!first.ok) assert.fail(first.message);
    assert.equal(first.stateRevision, 1);

    const replay = await opened.data.mutate('createGroup', {
      id: 'group-main',
      name: 'Main'
    }, requestId);
    if (!replay.ok) assert.fail(replay.message);
    assert.equal(replay.replayed, true);
    assert.equal(replay.stateRevision, 1);

    const groups = await opened.data.query('listGroups');
    if (!groups.ok) assert.fail(groups.message);
    assert.deepEqual(groups.data, [{ id: 'group-main', name: 'Main' }]);

    const created = await Promise.all(
      Array.from({ length: 10 }, (_, index) => opened.data.mutate('createSession', {
        id: `session-${index}`,
        agent: 'codex',
        name: `Session ${index}`,
        role: 'Engineering',
        mode: 'auto'
      }, `create-session-${index}`))
    );
    for (const result of created) {
      if (!result.ok) assert.fail(result.message);
    }
    const sessions = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        opened.data.query('getSession', { sessionId: `session-${index}` })
      )
    );
    for (const result of sessions) {
      if (!result.ok) assert.fail(result.message);
    }
    const closed = await client.close();
    assert.equal(closed.ok, true);
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('returns a timeout for an unresponsive collaboration worker', async () => {
  const client = new CollaborationWorkerClient(hangingWorkerPath);
  try {
    const result = await client.open('D:\\data', PROJECT_ID, 50);
    assert.deepEqual(result.ok ? null : result.code, 'WORKER_TIMEOUT');
  } finally {
    await client.dispose();
  }
});

test('serializes a revision race between two worker connections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-worker-race-'));
  const first = new CollaborationWorkerClient(workerPath);
  const second = new CollaborationWorkerClient(workerPath);
  try {
    const openedFirst = await first.open(root, PROJECT_ID);
    if (!openedFirst.ok) assert.fail(openedFirst.message);
    const openedSecond = await second.open(root, PROJECT_ID);
    if (!openedSecond.ok) assert.fail(openedSecond.message);

    const setupResults = [
      await openedFirst.data.mutate('createGroup', {
        id: 'group-main',
        name: 'Main'
      }, 'race-group'),
      await openedFirst.data.mutate('createSession', {
        id: 'session-a',
        agent: 'codex',
        name: 'Author',
        role: 'Engineering',
        mode: 'auto'
      }, 'race-session'),
      await openedFirst.data.mutate('joinGroup', {
        groupId: 'group-main',
        sessionId: 'session-a',
        membershipId: 'member-a',
        topics: ['api'],
        joinedAtMs: 1
      }, 'race-join'),
      await openedFirst.data.mutate('publishRevision', {
        groupId: 'group-main',
        sourceMemberId: 'member-a',
        subject: 'api.race',
        topic: 'api',
        title: 'base',
        body: 'base',
        risk: 'normal',
        status: 'active',
        publishedAtMs: 1
      }, 'race-base')
    ];
    for (const result of setupResults) {
      if (!result.ok) assert.fail(result.message);
    }

    const attempts = await Promise.all([
      openedFirst.data.mutate('publishRevision', {
        groupId: 'group-main',
        sourceMemberId: 'member-a',
        subject: 'api.race',
        baseSeq: 1,
        topic: 'api',
        title: 'first',
        body: 'first',
        risk: 'normal',
        status: 'active',
        publishedAtMs: 2
      }, 'race-first'),
      openedSecond.data.mutate('publishRevision', {
        groupId: 'group-main',
        sourceMemberId: 'member-a',
        subject: 'api.race',
        baseSeq: 1,
        topic: 'api',
        title: 'second',
        body: 'second',
        risk: 'normal',
        status: 'active',
        publishedAtMs: 3
      }, 'race-second')
    ]);

    assert.equal(attempts.filter(result => result.ok).length, 1);
    assert.equal(
      attempts.filter(result => !result.ok && result.code === 'REVISION_CONFLICT').length,
      1
    );
  } finally {
    await Promise.all([first.dispose(), second.dispose()]);
    await rm(root, { recursive: true, force: true });
  }
});

test('correlates concurrent retries independently of the command id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-retry-'));
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);
    const calls = ['a', 'b', 'a'].map(id =>
      opened.data.mutate('createGroup', { id, name: id }, 'same-id', 1000)
    );
    const [first, different, replay] = await Promise.all(calls);
    if (!first.ok || !replay.ok) assert.fail('same input must succeed twice');
    assert.equal(first.replayed, false);
    assert.equal(different.ok ? null : different.code, 'IDEMPOTENCY_MISMATCH');
    assert.equal(replay.replayed, true);
    assert.equal(replay.stateRevision, 1);
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('keeps a timed-out write verifiable and ignores its late reply', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-late-'));
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);
    const db = new DatabaseSync(opened.data.databasePath);
    const payload = { id: 'first', name: 'First' };
    try {
      db.exec('BEGIN IMMEDIATE');
      const result = await opened.data.mutate('createGroup', payload, 'slow', 40);
      if (result.ok || result.code !== 'WORKER_TIMEOUT') assert.fail('expected timeout');
      assert.equal(result.outcome, 'unknown');
      assert.equal(result.requestId, 'slow');
    } finally {
      db.close();
    }
    const different = await opened.data.mutate('createGroup', { id: 'second', name: 'Second' }, 'slow');
    assert.equal(different.ok ? null : different.code, 'IDEMPOTENCY_MISMATCH');
    const committed = await opened.data.query('hasCommand', { commandId: 'slow' });
    assert.equal(committed.ok && committed.data, true);
    const missing = await opened.data.query('hasCommand', { commandId: 'missing' });
    if (!missing.ok) assert.fail(missing.message);
    assert.equal(missing.data, false);
    const retry = await opened.data.mutate('createGroup', payload, 'slow');
    if (!retry.ok) assert.fail(retry.message);
    assert.equal(retry.replayed, true);
    assert.equal(retry.stateRevision, 1);
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('switching projects invalidates queued work and old handles even after reopening A', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-switch-'));
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const opening = client.open(root, PROJECT_ID);
    assert.equal(client.open(root, PROJECT_ID), opening);
    const first = await opening;
    if (!first.ok) assert.fail(first.message);
    const running = first.data.query('listGroups');
    const stale = () => first.data.mutate('createGroup', { id: 'old', name: 'Old' }, 'old');
    const waiting = stale();
    const switching = client.open(root, 'b'.repeat(64));
    for (const result of await Promise.all([running, waiting, stale()])) {
      assert.equal(result.ok ? null : result.code, 'WORKER_CANCELLED');
    }
    const second = await switching;
    if (!second.ok) assert.fail(second.message);
    const old = await stale();
    assert.equal(old.ok ? null : old.code, 'WORKER_CANCELLED');
    const other = await second.data.query('listGroups');
    assert.deepEqual(other.ok && other.data, []);
    const again = await client.open(root, PROJECT_ID);
    if (!again.ok) assert.fail(again.message);
    assert.equal((await stale()).ok, false);
    const groups = await again.data.query('listGroups');
    assert.deepEqual(groups.ok && groups.data, []);
    await client.close();
    assert.equal((await again.data.query('listGroups')).ok, false);
  } finally {
    await Promise.all([client.dispose(), client.dispose()]);
    await rm(root, { recursive: true, force: true });
  }
});

test('switching while a write waits for SQLite preserves its outcome only in the original project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-switch-write-'));
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);
    const db = new DatabaseSync(opened.data.databasePath);
    let switching;
    try {
      db.exec('BEGIN IMMEDIATE');
      const active = opened.data.mutate('createGroup', { id: 'a', name: 'A' }, 'sent');
      const queued = opened.data.mutate('createGroup', { id: 'b', name: 'B' }, 'waiting');
      switching = client.open(root, 'b'.repeat(64));
      const interrupted = await active;
      if (interrupted.ok || interrupted.code !== 'WORKER_CANCELLED') assert.fail('expected switch');
      assert.equal(interrupted.outcome, 'unknown');
      assert.equal(interrupted.requestId, 'sent');
      const cancelled = await queued;
      if (cancelled.ok || cancelled.code !== 'WORKER_CANCELLED') assert.fail('expected cancellation');
      assert.equal(cancelled.outcome, undefined);
    } finally {
      db.close();
    }
    const other = await switching;
    if (!other.ok) assert.fail(other.message);
    const groups = await other.data.query('listGroups');
    assert.deepEqual(groups.ok && groups.data, []);
    const original = await client.open(root, PROJECT_ID);
    if (!original.ok) assert.fail(original.message);
    const sent = await original.data.query('hasCommand', { commandId: 'sent' });
    const waiting = await original.data.query('hasCommand', { commandId: 'waiting' });
    assert.ok(sent.ok && sent.data);
    assert.ok(waiting.ok && !waiting.data);
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

/** @param {Worker} worker */
function rawWorkerCaller(worker) {
  /** @param {Record<string, unknown>} request */
  return async function call(request) {
    worker.postMessage(request);
    const [response] = await once(worker, 'message');
    assert.equal(response.callId, request.callId);
    assert.equal(response.generation, request.generation);
    return response.result;
  };
}

test('M08-03 worker requires a snapshot version and rejects forged timeline selectors and cursors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-timeline-'));
  const worker = new Worker(workerPath);
  t.after(async () => {
    await worker.terminate();
    await rm(root, { recursive: true, force: true });
  });
  const call = rawWorkerCaller(worker);
  let callId = 0;
  /** @param {Record<string, unknown>} request @returns {Promise<import('../src/collaboration/storage/types').StorageResult<unknown>>} */
  const send = request => call({ ...request, generation: 1, callId: ++callId });
  assert.ok((await send({ type: 'open', dataRoot: root, projectId: PROJECT_ID })).ok);
  assert.ok((await send({ type: 'mutate', operation: 'createGroup', requestId: 'group',
    payload: { id: 'g', name: 'Model' } })).ok);
  const published = await send({ type: 'mutate', operation: 'publishRevision', requestId: 'publish', payload: {
    groupId: 'g', subject: 'model.output', topic: 'api', title: '检测框', body: 'xyxy',
    risk: 'normal', status: 'review', publishedAtMs: 1
  } });
  assert.ok(published.ok);
  const anchor = { groupId: 'g', seq: 1 };
  const payload = { ...anchor, expectedStateRevision: published.stateRevision };
  const after = { receivedAtMs: 1, membershipId: 'm' };
  for (const [operation, items, invalid] of /** @type {const} */ ([
    ['getRevisionTimeline', [{ seq: 1, title: '检测框', status: 'review', publishedAtMs: 1, receiptCount: 0 }],
      [{ beforeSeq: 0 }, { beforeSeq: '2' }, { after }]],
    ['getRevisionReceipts', [], [
      { beforeSeq: 2 }, { after: { ...after, receivedAtMs: -1 } }, { after: { ...after, membershipId: '' } },
      { after: { membershipId: 'm' } }, { after: { ...after, actor: 'manager' } }
    ]]
  ])) {
    const query = { type: 'query', operation };
    const page = await send({ ...query, payload: { ...payload, limit: 100 } });
    assert.ok(page.ok, JSON.stringify(page));
    assert.equal(page.stateRevision, published.stateRevision);
    assert.deepEqual(page.data, { items });
    const stale = await send({ ...query, payload: { ...payload, expectedStateRevision: 0 } });
    assert.ok(!stale.ok && stale.code === 'CONFLICT');
    const missing = await send({ ...query, payload: anchor });
    assert.ok(!missing.ok && missing.code === 'INVALID_INPUT');
    for (const extra of [
      { expectedStateRevision: -1 }, { seq: 0 }, { limit: 101 }, { membershipId: 'm' },
      { subject: 'model.output' }, { sessionId: 's' }, { projectId: PROJECT_ID }, ...invalid
    ]) {
      const result = await send({ ...query, payload: { ...payload, ...extra } });
      assert.ok(!result.ok && result.code === 'INVALID_INPUT', JSON.stringify({ operation, extra }));
    }
  }
  const state = await send({ type: 'query', operation: 'getStateRevision', payload: {} });
  assert.ok(state.ok);
  assert.equal(state.data, published.stateRevision);
});

/** @param {import('node:test').TestContext} t */
async function setupPendingWorker(t) {
  requireBuiltWorker();
  const root = await mkdtemp(join(tmpdir(), 'extensor-pending-'));
  const client = new CollaborationWorkerClient(workerPath);
  t.after(async () => {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const opened = await client.open(root, PROJECT_ID);
  assert.ok(opened.ok);
  const connection = opened.data;
  assert.ok((await connection.mutate('createGroup', { id: 'g', name: 'Model' })).ok);
  assert.ok((await connection.mutate('createSession', { id: 's', name: '后处理', agent: 'Codex', role: 'private' })).ok);
  const joined = await connection.mutate('joinGroup', {
    groupId: 'g', membershipId: 'm', sessionId: 's', topics: ['api'], joinedAtMs: 1
  });
  assert.ok(joined.ok);
  return { connection, query: { groupId: 'g', expectedStateRevision: joined.stateRevision } };
}

test('M08-04 worker rejects stale or forged pending queries and keeps mutations separate', async t => {
  const { connection, query } = await setupPendingWorker(t);
  const after = { seq: 1, membershipId: 'm' };
  const empty = await connection.query('getPendingPage', query);
  assert.ok(empty.ok);
  assert.deepEqual(empty.data, { counts: { approval: 0, verify: 0, blocked: 0 }, items: [] });
  for (const extra of [
    { expectedStateRevision: undefined }, { expectedStateRevision: -1 }, { groupId: '' }, { membershipId: '' },
    { kind: 'received' }, { limit: 0 }, { limit: 101 }, { offset: 1 }, { seq: 1 }, { beforeSeq: 1 },
    { sessionId: 's' }, { projectId: PROJECT_ID }, { actor: 'manager' }, { bindingId: 'private' },
    { after: null }, { after: { seq: 1 } }, { after: { ...after, seq: 0 } }, { after: { ...after, seq: 1.5 } },
    { after: { ...after, membershipId: '' } }, { after: { ...after, owner: 'private' } },
    { after: { receivedAtMs: 1, membershipId: 'm' } }, { after, membershipId: 'other' }
  ]) {
    // @ts-expect-error Exercise malformed structured clones at the Worker boundary.
    const result = await connection.query('getPendingPage', { ...query, ...extra });
    assert.ok(!result.ok && result.code === 'INVALID_INPUT', JSON.stringify(extra));
  }
  // @ts-expect-error A query cannot be dispatched as a write.
  const write = await connection.mutate('getPendingPage', query);
  assert.ok(!write.ok && write.code === 'INVALID_INPUT');
  const published = await connection.mutate('publishRevision', {
    ...query, subject: 'model', title: '检测框', body: 'private-body', topic: 'api', status: 'active',
    risk: 'critical', publishedAtMs: 1
  });
  assert.ok(published.ok);
  const active = { ...query, expectedStateRevision: published.stateRevision };
  const forged = { ...active, membershipId: 'm', seqs: [1], receivedAtMs: 1, after };
  const receipt = await connection.mutate('confirmReceipts', forged);
  assert.ok(!receipt.ok && receipt.code === 'INVALID_INPUT');
  const pending = await connection.query('getPendingPage', active);
  assert.ok(pending.ok && pending.data.counts.approval === 1);
  const paused = await connection.mutate('saveProfile', {
    id: 's', mode: 'paused', expectedStateRevision: active.expectedStateRevision
  });
  assert.ok(paused.ok);
  const stale = await connection.query('getPendingPage', { ...active, after });
  assert.ok(!stale.ok && stale.code === 'CONFLICT' && !('data' in stale));
  const hidden = await connection.query('getPendingPage', { ...query, expectedStateRevision: paused.stateRevision });
  assert.ok(hidden.ok);
  assert.deepEqual(hidden.data, empty.data);
  const left = await connection.mutate('leaveGroup', { groupId: 'g', membershipId: 'm', leftAtMs: 2 });
  assert.ok(left.ok);
  const gone = await connection.query('getPendingPage', {
    ...query, membershipId: 'm', expectedStateRevision: left.stateRevision
  });
  assert.ok(!gone.ok && gone.code === 'NOT_FOUND' && !('data' in gone));
});

test('M08-04 worker pages count the whole scope, recheck expiry and never write delivery state', async t => {
  const { connection, query } = await setupPendingWorker(t);
  const db = new DatabaseSync(connection.databasePath);
  try {
    // Legacy dependencies beyond the publication limit and transport evidence at a fixed snapshot.
    db.exec(`
      INSERT INTO groups VALUES ('other', 'Other');
      INSERT INTO sessions(id, agent, name, role) VALUES ('other-s', 'Codex', 'Other', 'private');
      INSERT INTO memberships VALUES ('other', 'other-m', 'other-s', 1, NULL);
      INSERT INTO subscriptions VALUES ('other', 'other-m', 'api');
      INSERT INTO revisions(group_id, seq, subject, topic, title, body, critical, status, published_ms)
        VALUES ('other', 100, 'model', 'api', 'other-title', 'other-body', 1, 'active', 1);
      WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 103)
      INSERT INTO revisions(group_id, seq, subject, topic, title, body, critical, status, published_ms)
        SELECT 'g', n, 'subject-' || n, 'api', 'item-' || n, 'private-body', 0,
          CASE n WHEN 102 THEN 'review' WHEN 103 THEN 'withdrawn' ELSE 'active' END, n FROM numbers;
      INSERT INTO revision_dependencies SELECT 'g', 101, seq FROM revisions WHERE group_id = 'g' AND seq <= 100;
      INSERT INTO bindings VALUES ('s', 'b', 'local:test', 'codex', 'private-install', 'private-session', '', 'owner');
      INSERT INTO approvals SELECT 'g', 'm', seq, 'b', hex(zeroblob(32)), 9007199254740991
        FROM revisions WHERE group_id = 'g' AND seq IN (99, 100);
      INSERT INTO context_claims(group_id, member_id, seq, binding_id, plan_id, owner, digest, lease_until_ms, outcome)
        SELECT 'g', 'm', seq, 'b', 'plan-' || seq, 'owner', hex(zeroblob(32)),
          CASE WHEN seq = 99 THEN 9007199254740991 END,
          CASE seq WHEN 97 THEN 'failed' WHEN 98 THEN 'unknown' END FROM revisions WHERE seq BETWEEN 97 AND 99;
    `);
    const version = db.prepare('PRAGMA data_version');
    const before = version.get();
    const foreign = await connection.query('getPendingPage', { ...query, membershipId: 'other-m' });
    assert.ok(!foreign.ok && foreign.code === 'NOT_FOUND' && !('data' in foreign));
    const first = await connection.query('getPendingPage', query);
    assert.ok(first.ok);
    assert.equal(first.stateRevision, query.expectedStateRevision);
    const counts = { approval: 96, verify: 4, blocked: 1 };
    assert.deepEqual(first.data.counts, counts);
    assert.deepEqual(first.data.items.map(item => item.seq), Array.from({ length: 20 }, (_, i) => 101 - i));
    assert.deepEqual(first.data.nextCursor, { seq: 82, membershipId: 'm' });
    const member = { membershipId: 'm', sessionId: 's', name: '后处理', agent: 'Codex' };
    assert.deepEqual(first.data.items[0], { ...member, seq: 101, title: 'item-101', kind: 'blocked', reason: 'overflow' });
    const approvals = await connection.query('getPendingPage', { ...query, kind: 'approval', limit: 100 });
    assert.ok(approvals.ok);
    assert.deepEqual(approvals.data.counts, counts);
    assert.deepEqual(approvals.data.items.map(item => item.seq), Array.from({ length: 96 }, (_, i) => 96 - i));
    const filter = /** @type {const} */ ({ ...query, membershipId: 'm', kind: 'verify' });
    const top = await connection.query('getPendingPage', { ...filter, limit: 1 });
    assert.ok(top.ok);
    const after = { seq: 100, membershipId: 'm' };
    assert.deepEqual(top.data, { counts, nextCursor: after, items: [
      { ...member, seq: 100, title: 'item-100', kind: 'verify', reason: 'authorized' }
    ] });
    assert.deepEqual(version.get(), before);

    // Expire the grant without advancing state_rev. The lease still precedes the send barrier.
    db.exec('UPDATE approvals SET expires_ms = 1 WHERE seq = 99');
    const expired = version.get();
    const remaining = await connection.query('getPendingPage', { ...filter, after, limit: 100 });
    assert.ok(remaining.ok);
    assert.equal(remaining.stateRevision, query.expectedStateRevision);
    const updated = { approval: 97, verify: 3, blocked: 1 };
    assert.deepEqual(remaining.data, { counts: updated, items: [
      { ...member, seq: 98, title: 'item-98', kind: 'verify', reason: 'unknown' },
      { ...member, seq: 97, title: 'item-97', kind: 'verify', reason: 'failed' }
    ] });
    const detail = await connection.query('getSessionPage', { sessionId: 's', beforeSeq: 50, limit: 1 });
    assert.ok(detail.ok);
    assert.deepEqual(detail.data.inbox?.pendingCounts, updated);
    assert.deepEqual(version.get(), expired);
  } finally {
    db.close();
  }
});

test('worker rejects unknown message types and obsolete generations before dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-protocol-'));
  const worker = new Worker(workerPath);
  const call = rawWorkerCaller(worker);
  try {
    const open = { type: 'open', callId: 1, generation: 2, projectId: PROJECT_ID, dataRoot: root };
    assert.equal((await call(open)).ok, true);
    const mutation = {
      type: 'mutate', generation: 2, operation: 'createGroup', requestId: 'create',
      payload: { id: 'g', name: 'group' }
    };
    assert.equal((await call({ ...mutation, type: 'other', callId: 2 })).code, 'INVALID_INPUT');
    assert.equal((await call({ ...mutation, generation: 1, callId: 3 })).ok, false);
    assert.equal((await call({ ...open, generation: 1, callId: 4 })).ok, false);
    assert.equal((await call({ type: 'close', generation: 1, callId: 5 })).ok, false);
    for (const [i, extra] of [{ projectId: PROJECT_ID }, { name: 123 }, { extra: true }].entries()) {
      const result = await call({ ...mutation, callId: 10 + i, payload: { ...mutation.payload, ...extra } });
      assert.equal(result.code, 'INVALID_INPUT');
    }
    const malformed = await call({
      type: 'query', callId: 13, generation: 2, operation: 'listRevisions',
      payload: { groupId: 'g', beforeSeq: 'invalid' }
    });
    assert.equal(malformed.code, 'INVALID_INPUT');
    for (const [index, request] of [
      { type: 'query', operation: 'getSessionPage', payload: { sessionId: 's', pendingOnly: 1 } },
      ...[[], ['x', 'x'], ['x', 2], Array.from({ length: 101 }, (_, i) => 'b' + i)].map(bindingIds => ({
        type: 'query', operation: 'getPullOwners', payload: { bindingIds }
      })),
      { type: 'query', operation: 'getRestoreBundle', payload: { sessionId: 's', targetSessionId: 1 } },
      { type: 'mutate', operation: 'pull', requestId: 'r', payload: {
        action: 'send', bindingId: 'b', owner: 'owner', tokens: 2048, deadline: Date.now()
      } }
    ].entries()) {
      const result = await call({ ...request, generation: 2, callId: 14 + index });
      assert.equal(result.code, 'INVALID_INPUT');
    }
    const groups = await call({
      type: 'query', callId: 6, generation: 2, operation: 'listGroups', payload: {}
    });
    assert.deepEqual(groups.data, []);
    await call({ type: 'close', callId: 7, generation: 3 });
  } finally {
    await worker.terminate();
    await rm(root, { recursive: true, force: true });
  }
});

test('can reconnect immediately after a timed-out open and switch roots ten times', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-reconnect-'));
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const timedOut = await client.open(root, PROJECT_ID, 1);
    assert.equal(timedOut.ok ? null : timedOut.code, 'WORKER_TIMEOUT');
    for (let i = 0; i <= 10; i++) {
      const opened = await client.open(root, i.toString(16).repeat(64));
      if (!opened.ok) assert.fail(opened.message);
      const group = { id: 'original', name: 'Original' };
      const reading = opened.data.query('listGroups');
      const writing = opened.data.mutate('createGroup', group);
      group.id = 'changed';
      const result = await reading;
      assert.deepEqual(result.ok && result.data, []);
      const written = await writing;
      assert.equal(written.ok && written.data, '["original"]');
    }
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('settles worker failures and disposal without waiting for the original timeout', async () => {
  for (const file of ['exiting-worker.cjs', 'missing-worker.cjs']) {
    const client = new CollaborationWorkerClient(join(process.cwd(), 'tests', 'fixtures', file));
    try {
      const result = await client.open('unused', PROJECT_ID, 3000);
      assert.equal(result.ok ? null : result.code, 'WORKER_FAILED');
    } finally {
      await client.dispose();
    }
  }
  const client = new CollaborationWorkerClient(hangingWorkerPath);
  const opening = client.open('unused', PROJECT_ID);
  await client.dispose();
  assert.equal((await opening).ok, false);
  assert.equal((await client.open('unused', PROJECT_ID)).ok, false);
});

test('R3 worker accepts bounded name cursors and rejects invalid page payloads', async () => {
  requireBuiltWorker();
  const root = await mkdtemp(join(tmpdir(), 'extensor-worker-page-'));
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);
    const connection = opened.data;
    const db = new DatabaseSync(connection.databasePath);
    try {
      db.exec(`
        INSERT INTO groups VALUES ('g', 'Alpha'), ('h', 'Beta');
        INSERT INTO sessions(id, agent, name, role) VALUES
          ('s1', 'codex', 'Same', 'A'), ('s2', 'codex', 'Same', 'B');
        INSERT INTO memberships VALUES ('g', 'm1', 's1', 1, NULL), ('g', 'm2', 's2', 1, NULL);
      `);
    } finally {
      db.close();
    }
    const groups = await connection.query('listGroups', { after: { name: 'Alpha', id: 'g' }, limit: 1 });
    if (!groups.ok) assert.fail(groups.message);
    assert.deepEqual(groups.data, [{ id: 'h', name: 'Beta' }]);
    const members = await connection.query('listMembers', {
      groupId: 'g', after: { name: 'Same', id: 'm1' }, limit: 1
    });
    if (!members.ok) assert.fail(members.message);
    assert.ok(Array.isArray(members.data));
    assert.deepEqual(members.data.map(m => m.membershipId), ['m2']);
    for (const bad of [{ limit: 101 }, { limit: 1.5 }, { after: null },
      { after: { name: 'Same' } }, { after: { name: 'Same', id: 'm1', extra: 1 } }]) {
      // @ts-expect-error deliberately send malformed cursors through the real runtime validator
      const result = await connection.query('listMembers', { groupId: 'g', ...bad });
      assert.equal(result.ok ? null : result.code, 'INVALID_INPUT');
    }
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('in-flight query dropped reply retires worker after grace and reconnects cleanly', async () => {
  requireBuiltWorker();
  const root = await mkdtemp(join(tmpdir(), 'extensor-drop-query-'));
  const fault = createFaultWorker(root, [
    { type: 'query', operation: 'listGroups', action: 'drop', stage: 'reply', once: true }
  ]);
  const client = new CollaborationWorkerClient(fault.entryPath, { lateReplyGraceMs: 80 });
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);
    assert.equal(opened.data.isActive(), true);

    const dropped = opened.data.query('listGroups', {}, 40);
    const queued = opened.data.query('getStateRevision', {}, 1000);

    const firstResult = await dropped;
    assert.equal(firstResult.ok ? null : firstResult.code, 'WORKER_TIMEOUT');
    assert.equal('outcome' in firstResult ? firstResult.outcome : undefined, undefined);

    const queuedResult = await queued;
    assert.equal(queuedResult.ok, false);
    assert.equal(opened.data.isActive(), false);
    assert.equal(opened.data.invalidated.aborted, true);
    const afterDead = await opened.data.query('listGroups', {}, 100);
    assert.equal(afterDead.ok ? null : afterDead.code, 'WORKER_CANCELLED');

    const reopened = await client.open(root, PROJECT_ID);
    if (!reopened.ok) assert.fail(reopened.message);
    assert.equal(reopened.data.isActive(), true);
    assert.equal(reopened.data.invalidated.aborted, false);
    assert.equal(fault.readState().spawnCount, 2);
    const groups = await reopened.data.query('listGroups');
    assert.deepEqual(groups.ok && groups.data, []);
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('queued request timeout does not retire worker or mark outcome unknown', async () => {
  requireBuiltWorker();
  const root = await mkdtemp(join(tmpdir(), 'extensor-queued-timeout-'));
  const fault = createFaultWorker(root, [
    { type: 'query', operation: 'listGroups', action: 'delay', delayMs: 120, once: true }
  ]);
  const client = new CollaborationWorkerClient(fault.entryPath, { lateReplyGraceMs: 400 });
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);

    const slowQuery = opened.data.query('listGroups', {}, 1000);
    const queuedMutate = opened.data.mutate('createGroup', { id: 'q-grp', name: 'Queued' }, 'queued-mut', 30);
    const trailingQuery = opened.data.query('getStateRevision', {}, 1000);

    const timedOut = await queuedMutate;
    assert.equal(timedOut.ok ? null : timedOut.code, 'WORKER_TIMEOUT');
    assert.equal('outcome' in timedOut ? timedOut.outcome : undefined, undefined);

    const first = await slowQuery;
    const third = await trailingQuery;
    assert.equal(first.ok, true);
    assert.equal(third.ok, true);
    assert.equal(opened.data.isActive(), true);
    assert.equal(fault.readState().spawnCount, 1);

    const committed = await opened.data.query('hasCommand', { commandId: 'queued-mut' });
    assert.equal(committed.ok && committed.data, false);
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('late query reply within grace window releases slot on the same worker', async () => {
  requireBuiltWorker();
  const root = await mkdtemp(join(tmpdir(), 'extensor-grace-release-'));
  const fault = createFaultWorker(root, [
    { type: 'query', operation: 'listGroups', action: 'delay', delayMs: 120, once: true }
  ]);
  const client = new CollaborationWorkerClient(fault.entryPath, { lateReplyGraceMs: 400 });
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);

    const first = opened.data.query('listGroups', {}, 40);
    const second = opened.data.query('getStateRevision', {}, 1000);

    const firstRes = await first;
    assert.equal(firstRes.ok ? null : firstRes.code, 'WORKER_TIMEOUT');
    const secondRes = await second;
    assert.equal(secondRes.ok, true);
    assert.equal(opened.data.isActive(), true);
    assert.equal(fault.readState().spawnCount, 1);
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

for (const stage of /** @type {const} */ (['before_commit', 'after_commit'])) {
  test(`in-flight mutation dropped ${stage} preserves unknown outcome and recovers safely`, async () => {
    requireBuiltWorker();
    const root = await mkdtemp(join(tmpdir(), `extensor-drop-mut-${stage}-`));
    const fault = createFaultWorker(root, [
      { type: 'mutate', operation: 'createGroup', requestId: 'mut-1', action: 'drop', stage, once: true }
    ]);
    const client = new CollaborationWorkerClient(fault.entryPath, { lateReplyGraceMs: 80 });
    try {
      const opened = await client.open(root, PROJECT_ID);
      if (!opened.ok) assert.fail(opened.message);

      const payload = { id: 'grp-1', name: 'Group 1' };
      const first = opened.data.mutate('createGroup', payload, 'mut-1', 40);
      const second = opened.data.mutate('createGroup', { id: 'grp-2', name: 'Group 2' }, 'mut-2', 1000);

      const firstRes = await first;
      if (firstRes.ok || firstRes.code !== 'WORKER_TIMEOUT') assert.fail('expected timeout');
      assert.equal(firstRes.outcome, 'unknown');
      assert.equal(firstRes.requestId, 'mut-1');

      const secondRes = await second;
      assert.equal(secondRes.ok ? null : secondRes.code, 'WORKER_TIMEOUT');
      assert.equal('outcome' in secondRes ? secondRes.outcome : undefined, undefined);
      assert.equal(opened.data.isActive(), false);

      const reopened = await client.open(root, PROJECT_ID);
      if (!reopened.ok) assert.fail(reopened.message);
      const hasSecond = await reopened.data.query('hasCommand', { commandId: 'mut-2' });
      assert.equal(hasSecond.ok && hasSecond.data, false);
      const hasFirst = await reopened.data.query('hasCommand', { commandId: 'mut-1' });
      assert.equal(hasFirst.ok && hasFirst.data, stage === 'after_commit');

      const retried = await reopened.data.mutate('createGroup', payload, 'mut-1');
      if (!retried.ok) assert.fail(retried.message);
      assert.equal(retried.replayed, stage === 'after_commit');
      assert.equal(retried.stateRevision, 1);

      const groups = await reopened.data.query('listGroups');
      assert.deepEqual(groups.ok && groups.data, [{ id: 'grp-1', name: 'Group 1' }]);
    } finally {
      await client.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('late reply cannot cross to new project and close/dispose leave no hanging requests', async () => {
  requireBuiltWorker();
  const root = await mkdtemp(join(tmpdir(), 'extensor-late-isolation-'));
  const fault = createFaultWorker(root, [
    { type: 'query', operation: 'listGroups', action: 'delay', delayMs: 120, once: true },
    { type: 'query', operation: 'listGroups', action: 'drop', stage: 'reply', once: true },
    { type: 'query', operation: 'listGroups', action: 'drop', stage: 'reply', once: true }
  ]);
  const client = new CollaborationWorkerClient(fault.entryPath, { lateReplyGraceMs: 300 });
  try {
    const projectB = 'b'.repeat(64);
    const openA = await client.open(root, PROJECT_ID);
    if (!openA.ok) assert.fail(openA.message);

    const timedOutA = await openA.data.query('listGroups', {}, 40);
    assert.equal(timedOutA.ok ? null : timedOutA.code, 'WORKER_TIMEOUT');

    const openB = await client.open(root, projectB);
    if (!openB.ok) assert.fail(openB.message);
    assert.equal(openA.data.isActive(), false);
    const groupsB = await openB.data.query('getStateRevision');
    assert.equal(groupsB.ok && groupsB.data, 0);

    // Close during grace settles queued work immediately.
    const droppedB = await openB.data.query('listGroups', {}, 30);
    assert.equal(droppedB.ok ? null : droppedB.code, 'WORKER_TIMEOUT');
    const queuedClose = openB.data.query('getStateRevision', {}, 5000);
    const closed = await client.close();
    assert.equal(closed.ok, true);
    assert.equal((await queuedClose).ok, false);

    // Dispose during grace settles queued work and rejects subsequent opens.
    const reopenB = await client.open(root, projectB);
    if (!reopenB.ok) assert.fail(reopenB.message);
    const droppedDispose = await reopenB.data.query('listGroups', {}, 30);
    assert.equal(droppedDispose.ok ? null : droppedDispose.code, 'WORKER_TIMEOUT');
    const queuedDispose = reopenB.data.query('getStateRevision', {}, 5000);
    await client.dispose();
    assert.equal((await queuedDispose).ok, false);
    const afterDispose = await client.open(root, projectB);
    assert.equal(afterDispose.ok ? null : afterDispose.code, 'WORKER_CLOSED');
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
