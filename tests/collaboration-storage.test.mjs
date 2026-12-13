import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureCollaborationStorage } from '../src/collaboration/storage/paths';
import {
  MIGRATIONS,
  readUserVersion,
  runMigrations
} from '../src/collaboration/storage/migrations';
import {
  openCollaborationStore
} from '../src/collaboration/storage/store';

/** @typedef {import('../src/collaboration/storage/store').CollaborationStore} CollaborationStore */

const PROJECT_ID = 'a'.repeat(64);

test('creates an isolated project storage path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-path-'));
  try {
    const realRoot = resolve(root);
    const result = await ensureCollaborationStorage({
      dataRoot: root,
      projectId: PROJECT_ID
    });
    if (!result.ok) assert.fail(result.message);

    assert.equal(result.databasePath, join(
      realRoot,
      'plugin_data',
      'extensor',
      'collaboration',
      'v1',
      PROJECT_ID,
      'state.sqlite'
    ));
    assert.equal(existsSync(result.databasePath), false);
    assert.equal(existsSync(result.projectDirectory), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects invalid roots and symlink escapes', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-path-symlink-'));
  try {
    const relative = await ensureCollaborationStorage({
      dataRoot: 'relative',
      projectId: PROJECT_ID
    });
    assert.deepEqual(relative.ok ? null : relative.code, 'INVALID_DATA_ROOT');
    const foreignPlugin = await ensureCollaborationStorage({
      dataRoot: join(root, 'plugin_data', 'agy-powertools'),
      projectId: PROJECT_ID
    });
    assert.deepEqual(
      foreignPlugin.ok ? null : foreignPlugin.code,
      'INVALID_DATA_ROOT'
    );

    const data = join(root, 'data');
    const outside = join(root, 'outside');
    await mkdir(data);
    await mkdir(outside);
    try {
      await symlink(
        outside,
        join(data, 'plugin_data'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch (error) {
      context.skip(`symlinks unavailable: ${String(error)}`);
      return;
    }
    const escaped = await ensureCollaborationStorage({
      dataRoot: data,
      projectId: PROJECT_ID
    });
    assert.deepEqual(escaped.ok ? null : escaped.code, 'INVALID_DATA_ROOT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runs the same migration against an in-memory database', () => {
  const database = new DatabaseSync(':memory:');
  const migrated = runMigrations(database, PROJECT_ID);
  if (!migrated.ok) assert.fail(migrated.message);
  assert.equal(readUserVersion(database), 1);
  const meta = database.prepare(
    'SELECT project_id FROM meta WHERE singleton = 1'
  ).get();
  assert.ok(meta);
  assert.equal(meta.project_id, PROJECT_ID);
  database.close();
});

test('opens, persists, and reopens a project database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-store-'));
  /** @type {CollaborationStore | undefined} */
  let reopened;
  try {
    const first = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    assertResult(first.createGroup({
      requestId: 'create-group',
      id: 'group-main',
      name: 'Main'
    }));
    first.close();

    reopened = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    const groups = assertResult(reopened.listGroups());
    assert.deepEqual(groups.data, [{ id: 'group-main', name: 'Main' }]);
  } finally {
    reopened?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('deduplicates commands and advances the state revision once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-idempotency-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    const input = {
      requestId: 'create-group',
      id: 'group-main',
      name: 'Main'
    };
    const first = assertResult(store.createGroup(input));
    assert.equal(first.stateRevision, 1);
    const replay = assertResult(store.createGroup(input));
    assert.equal(replay.replayed, true);
    assert.equal(replay.stateRevision, 1);

    const mismatch = store.createGroup({
      requestId: 'create-group',
      id: 'group-other',
      name: 'Other'
    });
    assert.deepEqual(mismatch.ok ? null : mismatch.code, 'IDEMPOTENCY_MISMATCH');
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publishes, replaces, and conflicts on stale revision baselines', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-revisions-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(store);

    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.output',
      topic: 'api',
      title: 'v1',
      body: 'first',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 1
    })));
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.review',
      topic: 'api',
      title: 'review',
      body: 'review',
      risk: 'normal',
      status: 'review',
      publishedAtMs: 5
    })));
    const duplicateReview = store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.review',
      topic: 'api',
      title: 'review duplicate',
      body: 'review duplicate',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 6
    }));
    assert.deepEqual(
      duplicateReview.ok ? null : duplicateReview.code,
      'REVISION_CONFLICT'
    );
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.output',
      baseSeq: 1,
      topic: 'api',
      title: 'v2',
      body: 'second',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 2
    })));
    const stale = store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.output',
      baseSeq: 1,
      topic: 'api',
      title: 'stale',
      body: 'stale',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 3
    }));
    assert.deepEqual(stale.ok ? null : stale.code, 'REVISION_CONFLICT');

    const revisions = assertResult(store.listRevisions('group-main'));
    assert.deepEqual(
      revisions.data.map(revision => [revision.seq, revision.status]),
      [[3, 'active'], [2, 'review'], [1, 'replaced']]
    );

    assertResult(store.withdrawRevision({
      requestId: 'withdraw-sequence',
      groupId: 'group-main',
      seq: 3
    }));
    const afterWithdrawal = assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.output',
      topic: 'api',
      title: 'v3',
      body: 'third',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 4
    })));
    assert.equal(afterWithdrawal.data, '["group-main",4]');
    assertResult(store.deleteRevisionContent({
      requestId: 'delete-content',
      groupId: 'group-main',
      seq: 4
    }));
    const deleted = assertResult(store.getRevision('group-main', 4));
    assert.equal(deleted.data.body, '');
    assert.equal(deleted.data.title, '[deleted]');
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('projects the inbox and rolls back an invalid receipt batch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-inbox-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(store);
    assertResult(store.createSession({
      requestId: 'create-reader',
      id: 'session-b',
      agent: 'claude-code',
      name: 'Reader',
      role: 'Testing',
      mode: 'auto'
    }));
    assertResult(store.joinGroup({
      requestId: 'join-reader',
      groupId: 'group-main',
      sessionId: 'session-b',
      membershipId: 'member-b',
      topics: ['api'],
      joinedAtMs: 1
    }));
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.one',
      topic: 'api',
      title: 'One',
      body: 'one',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 1
    })));
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.two',
      topic: 'api',
      title: 'Two',
      body: 'two',
      risk: 'critical',
      status: 'active',
      publishedAtMs: 2
    })));

    const inbox = assertResult(store.projectInbox('group-main', 'member-b'));
    assert.deepEqual(inbox.data.counts, {
      total: 2,
      received: 0,
      paused: 0,
      approval: 1,
      ready: 1
    });
    assert.equal('body' in inbox.data.items[0], false);

    assertResult(store.withdrawRevision(command('withdrawRevision', {
      groupId: 'group-main',
      seq: 2
    })));
    const rejected = store.confirmReceipts(command('confirmReceipts', {
      groupId: 'group-main',
      membershipId: 'member-b',
      seqs: [1, 2],
      receivedAtMs: 3
    }));
    assert.equal(rejected.ok, false);
    const after = assertResult(store.projectInbox('group-main', 'member-b'));
    assert.equal(after.data.counts.received, 0);
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('keeps the previous schema when an upgrade fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-migration-'));
  try {
    const path = join(root, 'state.sqlite');
    const database = new DatabaseSync(path);
    const migrated = runMigrations(database, PROJECT_ID);
    if (!migrated.ok) assert.fail(migrated.message);
    database.prepare('INSERT INTO groups (id, name) VALUES (?, ?)')
      .run('group-main', 'Main');

    const failed = runMigrations(database, PROJECT_ID, {
      migrations: [...MIGRATIONS, {
        version: 2,
        up() {
          throw new Error('interrupted');
        }
      }]
    });
    assert.equal(failed.ok, false);
    assert.equal(readUserVersion(database), 1);
    const count = database.prepare('SELECT COUNT(*) AS count FROM groups').get();
    assert.equal(count?.count, 1);
    database.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('returns storage busy without replacing the database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-busy-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID,
      busyTimeoutMs: 20
    }));
    const lock = new DatabaseSync(store.databasePath, {
      enableForeignKeyConstraints: true
    });
    lock.exec('BEGIN IMMEDIATE');
    const result = store.createGroup({
      requestId: 'create-group',
      id: 'group-main',
      name: 'Main'
    });
    assert.deepEqual(result.ok ? null : result.code, 'STORAGE_BUSY');
    lock.exec('ROLLBACK');
    lock.close();
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reports a missing SQLite runtime without breaking the host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-no-sqlite-'));
  try {
    const result = await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID,
      sqliteLoader: async () => {
        throw new Error('node:sqlite is unavailable');
      }
    });
    assert.deepEqual(result.ok ? null : result.code, 'STORAGE_UNAVAILABLE');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects unknown, mismatched, and newer schemas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-schema-'));
  try {
    const unknown = new DatabaseSync(join(root, 'unknown.sqlite'));
    unknown.exec('CREATE TABLE unrelated (value TEXT) STRICT');
    const unknownResult = runMigrations(unknown, PROJECT_ID);
    assert.deepEqual(unknownResult.ok ? null : unknownResult.code, 'SCHEMA_UNKNOWN');
    unknown.close();

    const mismatch = new DatabaseSync(join(root, 'mismatch.sqlite'));
    const first = runMigrations(mismatch, PROJECT_ID);
    if (!first.ok) assert.fail(first.message);
    const mismatchResult = runMigrations(mismatch, 'b'.repeat(64));
    assert.deepEqual(
      mismatchResult.ok ? null : mismatchResult.code,
      'PROJECT_MISMATCH'
    );
    mismatch.exec('PRAGMA user_version = 2');
    const newer = runMigrations(mismatch, PROJECT_ID);
    assert.deepEqual(newer.ok ? null : newer.code, 'SCHEMA_UNSUPPORTED');
    mismatch.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejected switches preserve identity, subscriptions and state revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-rejected-switch-'));
  const store = requireOpen(await openCollaborationStore({ dataRoot: root, projectId: PROJECT_ID }));
  try {
    seedGroupAndMember(store);
    assertResult(store.createGroup({ requestId: 'other', id: 'other', name: 'Other' }));
    assertResult(store.publishRevision(publishCommand({
      groupId: 'group-main', subject: 'api.one', topic: 'api', title: 'One',
      body: 'one', risk: 'normal', status: 'active', publishedAtMs: 1
    })));
    const before = assertResult(store.projectInbox('group-main', 'member-a'));
    assert.equal(before.data.counts.total, 1);
    const input = {
      groupId: 'group-main', membershipId: 'member-a', newMembershipId: 'member-b',
      topics: [], leftAtMs: 3, joinedAtMs: 3
    };
    const same = store.switchGroup({ ...input, requestId: 'same', targetGroupId: 'group-main' });
    const overlap = store.switchGroup({
      ...input, requestId: 'overlap', targetGroupId: 'other', joinedAtMs: 2
    });
    assert.equal(same.ok ? null : same.code, 'INVALID_STATE');
    assert.equal(overlap.ok ? null : overlap.code, 'INVALID_INPUT');
    assert.deepEqual(store.projectInbox('group-main', 'member-a'), before);
    assert.deepEqual(assertResult(store.listMembers('other')).data, []);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('updates profiles and switches membership atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-profile-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(store);
    assertResult(store.createGroup({
      requestId: 'create-other-group',
      id: 'group-other',
      name: 'Other'
    }));
    assertResult(store.saveProfile({
      requestId: 'save-profile',
      id: 'session-a',
      name: 'Author updated',
      role: 'Research',
      rules: 'Keep private.',
      fileLabel: 'agent.md',
      workNote: 'Next: test.',
      mode: 'paused'
    }));
    const profile = assertResult(store.getSession('session-a'));
    assert.deepEqual(profile.data, {
      id: 'session-a',
      agent: 'codex',
      name: 'Author updated',
      role: 'Research',
      rules: 'Keep private.',
      fileLabel: 'agent.md',
      workNote: 'Next: test.',
      mode: 'paused'
    });

    const switched = assertResult(store.switchGroup({
      requestId: 'switch-group',
      groupId: 'group-main',
      membershipId: 'member-a',
      targetGroupId: 'group-other',
      newMembershipId: 'member-a2',
      topics: ['api', 'test'],
      leftAtMs: 2,
      joinedAtMs: 2
    }));
    assert.equal(switched.data, '["group-other","member-a2"]');
    const members = assertResult(store.listMembers('group-other'));
    assert.deepEqual(members.data.map(member => member.membershipId), ['member-a2']);
    assert.equal('rules' in members.data[0], false);
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('serializes competing writes across two store connections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-race-'));
  try {
    const first = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(first);
    const second = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));

    assertResult(first.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.race',
      topic: 'api',
      title: 'first',
      body: 'first',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 1
    })));
    const stale = second.publishRevision(publishCommand({
      groupId: 'group-main',
      sourceMemberId: 'member-a',
      subject: 'api.race',
      topic: 'api',
      title: 'second',
      body: 'second',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 2
    }));
    assert.deepEqual(stale.ok ? null : stale.code, 'REVISION_CONFLICT');

    second.close();
    first.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pages revision summaries and inbox rows with sequence cursors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-pagination-'));
  try {
    const store = requireOpen(await openCollaborationStore({
      dataRoot: root,
      projectId: PROJECT_ID
    }));
    seedGroupAndMember(store);
    assertResult(store.createSession({
      requestId: 'create-reader',
      id: 'session-b',
      agent: 'claude-code',
      name: 'Reader',
      role: 'Testing',
      mode: 'auto'
    }));
    assertResult(store.joinGroup({
      requestId: 'join-reader',
      groupId: 'group-main',
      sessionId: 'session-b',
      membershipId: 'member-b',
      topics: ['api'],
      joinedAtMs: 1
    }));

    for (let seq = 1; seq <= 35; seq += 1) {
      assertResult(store.publishRevision(publishCommand({
        groupId: 'group-main',
        sourceMemberId: 'member-a',
        subject: `api.item-${seq}`,
        topic: 'api',
        title: `Item ${seq}`,
        body: `body ${seq}`,
        risk: 'normal',
        status: 'active',
        publishedAtMs: seq
      })));
    }

    const firstPage = assertResult(store.listRevisions('group-main', undefined, 10));
    assert.deepEqual(
      firstPage.data.map(revision => revision.seq),
      [35, 34, 33, 32, 31, 30, 29, 28, 27, 26]
    );
    const secondPage = assertResult(store.listRevisions('group-main', 26, 10));
    assert.deepEqual(
      secondPage.data.map(revision => revision.seq),
      [25, 24, 23, 22, 21, 20, 19, 18, 17, 16]
    );
    assert.equal('body' in firstPage.data[0], false);

    const inbox = assertResult(store.projectInbox('group-main', 'member-b', undefined, 10));
    assert.equal(inbox.data.counts.total, 35);
    assert.equal(inbox.data.items.length, 10);
    assert.equal(inbox.data.nextCursor, 26);
    const nextInbox = assertResult(store.projectInbox(
      'group-main',
      'member-b',
      inbox.data.nextCursor,
      10
    ));
    assert.deepEqual(
      nextInbox.data.items.map(item => item.seq),
      [25, 24, 23, 22, 21, 20, 19, 18, 17, 16]
    );
    store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * @param {{ok: true; store: CollaborationStore} | {ok: false; message: string}} opened
 * @returns {CollaborationStore}
 */
function requireOpen(opened) {
  if (!opened.ok) assert.fail(opened.message);
  return opened.store;
}

/**
 * @template T
 * @param {import('../src/collaboration/storage/types').StorageResult<T>} result
 */
function assertResult(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/**
 * @param {Omit<import('../src/collaboration/storage/store').PublishRevisionInput, 'requestId'>} payload
 * @returns {import('../src/collaboration/storage/store').PublishRevisionInput}
 */
function publishCommand(payload) {
  return {
    requestId: `publish-${Math.random().toString(36).slice(2)}`,
    ...payload
  };
}

/**
 * @template {Record<string, unknown>} T
 * @param {string} operation
 * @param {T} payload
 * @returns {T & {requestId: string}}
 */
function command(operation, payload) {
  return {
    requestId: `${operation}-${Math.random().toString(36).slice(2)}`,
    ...payload
  };
}

/**
 * @param {CollaborationStore} store
 */
function seedGroupAndMember(store) {
  assertResult(store.createGroup({
    requestId: 'create-group-main',
    id: 'group-main',
    name: 'Main'
  }));
  assertResult(store.createSession({
    requestId: 'create-session-a',
    id: 'session-a',
    agent: 'codex',
    name: 'Author',
    role: 'Engineering',
    mode: 'auto'
  }));
  assertResult(store.joinGroup({
    requestId: 'join-session-a',
    groupId: 'group-main',
    sessionId: 'session-a',
    membershipId: 'member-a',
    topics: ['api'],
    joinedAtMs: 1
  }));
}
