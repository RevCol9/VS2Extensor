import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

const workerPath = join(process.cwd(), 'dist', 'collaboration-worker.cjs');
const hangingWorkerPath = fileURLToPath(
  new URL('./fixtures/hanging-worker.cjs', import.meta.url)
);
const PROJECT_ID = 'a'.repeat(64);

test('opens a persistent collaboration worker and replays mutations', {
  skip: !existsSync(workerPath)
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-worker-store-'));
  const client = new CollaborationWorkerClient(workerPath);
  try {
    const opened = await client.open(root, PROJECT_ID);
    if (!opened.ok) assert.fail(opened.message);

    const requestId = 'create-group-request';
    const first = await client.mutate('createGroup', {
      id: 'group-main',
      name: 'Main'
    }, requestId);
    if (!first.ok) assert.fail(first.message);
    assert.equal(first.stateRevision, 1);

    const replay = await client.mutate('createGroup', {
      id: 'group-main',
      name: 'Main'
    }, requestId);
    if (!replay.ok) assert.fail(replay.message);
    assert.equal(replay.replayed, true);
    assert.equal(replay.stateRevision, 1);

    const groups = await client.query('listGroups');
    if (!groups.ok) assert.fail(groups.message);
    assert.deepEqual(groups.data, [{ id: 'group-main', name: 'Main' }]);

    const created = await Promise.all(
      Array.from({ length: 10 }, (_, index) => client.mutate('createSession', {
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
        client.query('getSession', { sessionId: `session-${index}` })
      )
    );
    for (const result of sessions) {
      if (!result.ok) assert.fail(result.message);
    }
    const closed = await client.close();
    assert.equal(closed.ok, true);
  } finally {
    client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('returns a timeout for an unresponsive collaboration worker', async () => {
  const client = new CollaborationWorkerClient(hangingWorkerPath);
  try {
    const result = await client.open('D:\\data', PROJECT_ID, 50);
    assert.deepEqual(result.ok ? null : result.code, 'WORKER_TIMEOUT');
  } finally {
    client.dispose();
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
      await first.mutate('createGroup', {
        id: 'group-main',
        name: 'Main'
      }, 'race-group'),
      await first.mutate('createSession', {
        id: 'session-a',
        agent: 'codex',
        name: 'Author',
        role: 'Engineering',
        mode: 'auto'
      }, 'race-session'),
      await first.mutate('joinGroup', {
        groupId: 'group-main',
        sessionId: 'session-a',
        membershipId: 'member-a',
        topics: ['api'],
        joinedAtMs: 1
      }, 'race-join'),
      await first.mutate('publishRevision', {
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
      first.mutate('publishRevision', {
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
      second.mutate('publishRevision', {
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
    first.dispose();
    second.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
