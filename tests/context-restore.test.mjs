import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CollaborationHostController } from '../src/collaboration/host/controller';
import { MIGRATIONS, readUserVersion, runMigrations, SCHEMA_VERSION } from '../src/collaboration/storage/migrations';
import { ensureCollaborationStorage } from '../src/collaboration/storage/paths';
import { openCollaborationStore } from '../src/collaboration/storage/store';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { compactionFixture } from './fixtures/compaction.mjs';

const PROJECT_ID = 'c'.repeat(64);
const WORKER_PATH = join(process.cwd(), 'dist', 'collaboration-worker.cjs');

test('M05-05 migrates real v1 SQLite database to v2 with backup and preserves all v1 rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extensor-m05-mig-'));
  try {
    const loc = await ensureCollaborationStorage({ dataRoot: dir, projectId: PROJECT_ID });
    assert.equal(loc.ok, true);
    if (!loc.ok) return;

    // Seed a genuine v1-only database
    const v1Db = new DatabaseSync(loc.databasePath, { enableForeignKeyConstraints: true });
    try {
      const m1 = runMigrations(v1Db, PROJECT_ID, { migrations: [MIGRATIONS[0]] });
      assert.equal(m1.ok, true);
      assert.equal(readUserVersion(v1Db), 1);
      v1Db.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').run('grp-1', '旧版组');
      v1Db.prepare('INSERT INTO sessions (id, agent, name, role) VALUES (?, ?, ?, ?)').run('ses-old', 'Codex', '旧会话', '后端');
    } finally {
      v1Db.close();
    }

    // Reopen through production openCollaborationStore -> automatically backs up & upgrades v1 -> v2
    const opened = await openCollaborationStore({ dataRoot: dir, projectId: PROJECT_ID });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    try {
      const groups = opened.store.listGroups();
      assert.ok(groups.ok && groups.data.length === 1 && groups.data[0].name === '旧版组');
      // Old session starts cleanly at epoch 0 without treating usage logs as compaction
      const ctxState = opened.store.getSessionContextState('ses-old');
      assert.ok(ctxState.ok);
      assert.equal(ctxState.data.epoch, 0);
      assert.equal(ctxState.data.needsRestore, false);
      assert.deepEqual(ctxState.data.openBlockers, []);
    } finally {
      opened.store.close();
    }

    const checkDb = new DatabaseSync(loc.databasePath, { readOnly: true });
    try {
      assert.equal(readUserVersion(checkDb), SCHEMA_VERSION);
    } finally {
      checkDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M05-05 & M05-06 deduplicates compaction events across sources/restarts, ages blockers, and guards late epoch receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extensor-m05-epoch-'));
  let store;
  try {
    const opened = await openCollaborationStore({ dataRoot: dir, projectId: PROJECT_ID });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    store = opened.store;

    assert.equal(store.createSession({ id: 'ses-b', agent: 'Codex', name: 'B', role: '后端', mode: 'auto', requestId: 's1' }).ok, true);
    assert.equal(store.saveSessionBlockers({
      sessionId: 'ses-b',
      blockers: [
        { id: 'blk-1', text: '待确认阈值等号', createdEpoch: 0, lastTouchedEpoch: 0, status: 'open' },
        { id: 'blk-closed', text: '已解决旧问题', createdEpoch: 0, lastTouchedEpoch: 0, status: 'closed' }
      ],
      savedAtMs: 1000,
      requestId: 'blk-save-1'
    }).ok, true);

    // Cancelled & unknown outcomes MUST NOT increment epoch
    assert.equal(store.recordCompactionEvent({
      sessionId: 'ses-b', eventId: 'evt-cancel', source: 'codex-hook', outcome: 'cancelled', occurredAtMs: 1010, requestId: 'c1'
    }).ok, true);
    assert.equal(store.recordCompactionEvent({
      sessionId: 'ses-b', eventId: 'evt-unk', source: 'codex-hook', outcome: 'unknown', occurredAtMs: 1011, requestId: 'c2'
    }).ok, true);
    let state = store.getSessionContextState('ses-b');
    assert.ok(state.ok && state.data.epoch === 0 && state.data.needsRestore === false);

    // First completed compaction -> epoch 1, needsRestore = true, closed blocker pruned
    assert.equal(store.recordCompactionEvent({
      sessionId: 'ses-b', eventId: 'post-compact-1', correlationKey: 'cmp-run-1', source: 'PostCompact', outcome: 'completed', occurredAtMs: 1020, requestId: 'c3'
    }).ok, true);
    // Second source describing the SAME compaction via correlationKey -> deduped, epoch stays 1!
    assert.equal(store.recordCompactionEvent({
      sessionId: 'ses-b', eventId: 'session-start-1', correlationKey: 'cmp-run-1', source: 'SessionStart', outcome: 'completed', occurredAtMs: 1021, requestId: 'c4'
    }).ok, true);
    // Replay same event after reopening DB -> epoch stays 1!
    store.close();
    const reopened = await openCollaborationStore({ dataRoot: dir, projectId: PROJECT_ID });
    assert.equal(reopened.ok, true);
    if (!reopened.ok) return;
    store = reopened.store;
    assert.equal(store.recordCompactionEvent({
      sessionId: 'ses-b', eventId: 'post-compact-1', correlationKey: 'cmp-run-1', source: 'PostCompact', outcome: 'completed', occurredAtMs: 1020, requestId: 'c5'
    }).ok, true);
    state = store.getSessionContextState('ses-b');
    assert.ok(state.ok && state.data.epoch === 1 && state.data.needsRestore === true);
    assert.equal(state.data.openBlockers.length, 1);
    assert.equal(state.data.openBlockers[0].id, 'blk-1');

    // Second distinct compaction -> epoch 2
    assert.equal(store.recordCompactionEvent({
      sessionId: 'ses-b', eventId: 'post-compact-2', correlationKey: 'cmp-run-2', source: 'PostCompact', outcome: 'completed', occurredAtMs: 1030, requestId: 'c6'
    }).ok, true);
    state = store.getSessionContextState('ses-b');
    assert.ok(state.ok && state.data.epoch === 2 && state.data.needsRestore === true);

    // M05-06.2: Late confirmation for epoch 1 MUST NOT clear needsRestore for epoch 2!
    assert.equal(store.recordRestoreResult({
      id: 'rst-late-1', sessionId: 'ses-b', epoch: 1, planDigest: 'd'.repeat(64),
      status: 'confirmed', byteLength: 320, omittedCount: 0, timestampMs: 1040, requestId: 'r-late'
    }).ok, true);
    state = store.getSessionContextState('ses-b');
    assert.ok(state.ok && state.data.epoch === 2 && state.data.needsRestore === true);

    // Confirming current epoch 2 clears needsRestore!
    assert.equal(store.recordRestoreResult({
      id: 'rst-cur-2', sessionId: 'ses-b', epoch: 2, planDigest: 'e'.repeat(64),
      status: 'confirmed', byteLength: 340, omittedCount: 0, timestampMs: 1050, requestId: 'r-cur'
    }).ok, true);
    state = store.getSessionContextState('ses-b');
    assert.ok(state.ok && state.data.epoch === 2 && state.data.needsRestore === false);

    // Third compaction (epoch 3, untouched since epoch 0 => age 3 >= 3) ages out blk-1
    assert.equal(store.recordCompactionEvent({
      sessionId: 'ses-b', eventId: 'post-compact-3', correlationKey: 'cmp-run-3', source: 'PostCompact', outcome: 'completed', occurredAtMs: 1060, requestId: 'c7'
    }).ok, true);
    state = store.getSessionContextState('ses-b');
    assert.ok(state.ok && state.data.epoch === 3 && state.data.openBlockers.length === 0);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function restoreHost(workerClient = new CollaborationWorkerClient(WORKER_PATH)) {
  const dir = mkdtempSync(join(tmpdir(), 'extensor-m05-host-'));
  const rootA = join(dir, 'root-a');
  let clipboard = '';
  let clock = 2000;
  let idSeq = 0;

  const controller = new CollaborationHostController({
    workerClient,
    getWorkspaceState: () => ({
      trusted: true,
      environmentId: 'local:test',
      roots: [{ id: 'root-0', label: 'root-a', fsPath: rootA, scheme: 'file' }]
    }),
    getDataRoot: () => dir,
    writeClipboard: async text => { clipboard = text; },
    resolveRealPath: async p => p,
    now: () => ++clock,
    newId: () => `id-${++idSeq}`
  });

  const viewId = 'view-m05';
  /**
   * @param {string} type
   * @param {Record<string, unknown>} payload
   * @param {number} [expectedStateRevision]
   */
  const send = (type, payload, expectedStateRevision) => controller.handleRawMessage({
    protocol: 1,
    type,
    requestId: `req-${++idSeq}`,
    viewId,
    ...(expectedStateRevision !== undefined ? { expectedStateRevision } : {}),
    payload
  });

  controller.bindView(viewId);
  return {
    send, compact: compactionFixture(workerClient), get clipboard() { return clipboard; },
    async dispose() {
      await controller.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** @param {import('node:test').TestContext} t @param {CollaborationWorkerClient} [workerClient] */
async function handoffPair(t, workerClient) {
  const host = restoreHost(workerClient);
  t.after(() => host.dispose());
  /** @param {string} type @param {Record<string,unknown>} payload @param {number} [revision] */
  async function run(type, payload, revision) {
    const result = await host.send('collab.' + type, payload, revision);
    assert.ok(result?.ok, JSON.stringify(result));
    return /** @type {any} */ (result.data);
  }
  const { groupId } = await run('createGroup', { name: 'SOURCE_TEAM' });
  const create = async (/** @type {string} */ name) =>
    (await run('createSession', { name, role: 'dev', agent: 'Codex', mode: 'confirm' })).sessionId;
  const sourceSessionId = await create('A');
  const targetSessionId = await create('B');
  const { membershipId: sourceMemberId } = await run('join', { groupId, sessionId: sourceSessionId, topics: ['api'] });
  const { membershipId } = await run('join', { groupId, sessionId: targetSessionId, topics: ['api'] });
  for (const [i, risk] of ['critical', 'critical', 'normal'].entries()) {
    await run('publish', { groupId, sourceMemberId, subject: 'rule.' + i, topic: 'api', risk,
      title: 'TITLE_' + i, body: 'BODY_' + i });
  }
  const preview = (options = {}) => run('handoffPreview', {
    sourceSessionId, targetMode: 'existing', targetSessionId, targetAgent: 'Codex', ...options
  });
  return { host, run, preview, create, groupId, membershipId, targetSessionId, sourceMemberId, sourceSessionId };
}

test('F05 published dependencies survive Worker restart and gate restore, handoff and copies', async t => {
  const client = new CollaborationWorkerClient(WORKER_PATH);
  const { host, run, preview, groupId, membershipId, sourceMemberId, targetSessionId } = await handoffPair(t, client);
  const publish = { groupId, sourceMemberId, subject: 'dependent', topic: 'api',
    risk: 'normal', title: 'DEPENDENT_TITLE', body: 'DEPENDENT_BODY' };
  for (const requiresSeqs of [[0], [1, 1], ['1'], [1.5], [4], [99], null]) {
    assert.equal((await host.send('collab.publish', { ...publish, requiresSeqs }))?.ok, false);
  }
  assert.equal((await run('publish', { ...publish, requiresSeqs: [1] })).seq, 4);
  await run('publish', { ...publish, subject: 'downstream', title: 'DOWNSTREAM', body: 'DOWNSTREAM', requiresSeqs: [4] });
  await run('confirmReceipt', { groupId, membershipId, seqs: [3, 4, 5] });
  await client.close();
  const detail = await run('getRevision', { groupId, seq: 4 });
  assert.deepEqual(detail.revision.requiresSeqs, [1]);
  assert.equal(detail.revision.baseSeq, undefined);
  const restore = () => run('restorePreview', { sessionId: targetSessionId });
  const blocked = await restore();
  assert.deepEqual(blocked.includedSeqs, [3]);
  assert.deepEqual(blocked.blockedSeqs, [4, 5]);
  assert.doesNotMatch(JSON.stringify(blocked), /TITLE_0|BODY_0|DEPENDENT_|DOWNSTREAM/);
  await run('copyRestore', { previewId: blocked.previewId });
  assert.equal(host.clipboard, blocked.text);
  const handoff = await preview();
  assert.deepEqual(handoff.includedSeqs, [3]);
  assert.doesNotMatch(JSON.stringify(handoff), /TITLE_0|BODY_0|DEPENDENT_|DOWNSTREAM/);
  const reviewed = await run('reviewHandoff', { previewId: handoff.previewId, seqs: [1] }, handoff.stateRevision);
  assert.deepEqual(reviewed.includedSeqs, [1, 3, 4, 5]);
  assert.ok(reviewed.text.indexOf('BODY_0') < reviewed.text.indexOf('DEPENDENT_BODY'));
  await run('executeHandoff', { previewId: reviewed.previewId });
  assert.equal(host.clipboard, reviewed.text);
  await run('confirmReceipt', { groupId, membershipId, seqs: [1] });
  assert.deepEqual((await restore()).includedSeqs, [1, 3, 4, 5]);
  await run('publish', { ...publish, subject: 'rule.0', baseSeq: 1, title: 'replaced', body: 'replacement' });
  assert.deepEqual((await restore()).blockedSeqs, [4, 5]);
  assert.deepEqual((await preview()).includedSeqs, [3]);
});

test('F02 subscription and raw restore sequence lists do not approve or acknowledge updates', async t => {
  const { host, run, preview, targetSessionId } = await handoffPair(t);
  for (const mode of ['confirm', 'auto']) {
    await run('saveProfile', { sessionId: targetSessionId, mode });
    const pv = await preview();
    assert.deepEqual(pv.includedSeqs, []);
    assert.doesNotMatch(JSON.stringify(pv), /TITLE_|BODY_/);
    assert.deepEqual(pv.reviewableRevisions.map((/** @type {any} */ r) => r.seq), [1, 2, 3]);
    await run('executeHandoff', { previewId: pv.previewId });
    assert.equal(host.clipboard, pv.text);
    const restore = await run('restorePreview', { sessionId: targetSessionId, allowedNewSeqs: [1, 3] });
    assert.deepEqual(restore.includedSeqs, []);
    assert.doesNotMatch(JSON.stringify(restore), /TITLE_|BODY_/);
    await run('copyRestore', { previewId: restore.previewId });
    assert.equal(host.clipboard, restore.text);
  }
});

test('F02 receipt and one-off review are distinct and only the selected new revision can be copied', async t => {
  const { host, run, preview, groupId, membershipId, targetSessionId } = await handoffPair(t);
  await run('confirmReceipt', { groupId, membershipId, seqs: [1] });
  const pv = await preview();
  assert.deepEqual(pv.includedSeqs, [1]);
  assert.match(pv.text, /BODY_0/);
  const selection = { previewId: pv.previewId, seqs: [2] };
  for (const payload of [{ ...selection, seqs: [1] }, { ...selection, seqs: [2, 99] },
    { ...selection, targetSessionId: 'other' }, { ...selection, seqs: [2, 2] }]) {
    assert.equal((await host.send('collab.reviewHandoff', payload, pv.stateRevision))?.ok, false);
  }
  const checked = await run('reviewHandoff', selection, pv.stateRevision);
  assert.notEqual(checked.digest, pv.digest);
  assert.deepEqual(checked.includedSeqs, [1, 2]);
  assert.match(checked.text, /BODY_1/);
  assert.doesNotMatch(JSON.stringify(checked), /TITLE_2|BODY_2/);
  assert.equal(host.clipboard, '');
  assert.equal((await host.send('collab.executeHandoff', { previewId: pv.previewId }))?.ok, false);
  await run('executeHandoff', { previewId: checked.previewId });
  assert.equal(host.clipboard, checked.text);
  assert.deepEqual((await preview()).includedSeqs, [1]);
  assert.deepEqual((await run('restorePreview', { sessionId: targetSessionId })).includedSeqs, [1]);
});

test('F02 target authorship does not bypass source knowledge or current subscription', async t => {
  const { run, preview, groupId, membershipId, sourceMemberId, sourceSessionId } = await handoffPair(t);
  await run('publish', { groupId, sourceMemberId: membershipId, subject: 'from.target', topic: 'api',
    risk: 'critical', title: 'TARGET_TITLE', body: 'TARGET_BODY' });
  const unknown = await preview();
  assert.doesNotMatch(JSON.stringify(unknown), /TARGET_TITLE|TARGET_BODY|from\.target/);
  assert.equal((await run('getSession', { sessionId: sourceSessionId })).inbox.counts.received, 0);
  await run('confirmReceipt', { groupId, membershipId: sourceMemberId, seqs: [4] });
  const known = await preview();
  assert.deepEqual(known.includedSeqs, [4]);
  assert.match(known.text, /TARGET_BODY/);
  await run('saveProfile', { sessionId: sourceSessionId, groupId, membershipId: sourceMemberId, topics: [] });
  const unsubscribed = await preview();
  assert.deepEqual(unsubscribed.includedSeqs, []);
  assert.deepEqual(unsubscribed.reviewableRevisions, []);
  assert.doesNotMatch(JSON.stringify(unsubscribed), /TARGET_TITLE|TARGET_BODY|from\.target/);
});

test('F02 an external state change invalidates both pending review and reviewed copy', async t => {
  const { host, run, preview, targetSessionId } = await handoffPair(t);
  const first = await preview();
  const pending = await preview();
  const checked = await run('reviewHandoff', { previewId: first.previewId, seqs: [1] }, first.stateRevision);
  await host.compact(targetSessionId, 'other-writer');
  const late = await host.send('collab.reviewHandoff', { previewId: pending.previewId, seqs: [2] }, pending.stateRevision);
  assert.ok(late && !late.ok && late.error.code === 'PREVIEW_STALE');
  const copy = await host.send('collab.executeHandoff', { previewId: checked.previewId });
  assert.ok(copy && !copy.ok && copy.error.code === 'PREVIEW_STALE');
  assert.equal(host.clipboard, '');
});

test('F02 stale or disabled review cannot include paused, unsubscribed, independent or cross-group updates', async t => {
  const { host, run, preview, create, groupId, membershipId, targetSessionId } = await handoffPair(t);
  const first = await preview();
  const selection = { previewId: first.previewId, seqs: [1] };
  for (const version of [undefined, first.stateRevision + 1]) {
    assert.equal((await host.send('collab.reviewHandoff', selection, version))?.ok, false);
  }
  await run('confirmReceipt', { groupId, membershipId, seqs: [1] });
  assert.equal((await host.send('collab.reviewHandoff', selection, first.stateRevision))?.ok, false);
  const excluded = [await preview({ includeAgreements: false }), await preview({ targetMode: 'new', targetSessionId: undefined })];
  const other = await create('other');
  excluded.push(await preview({ targetSessionId: other }));
  const otherGroup = await run('createGroup', { name: 'Other' });
  await run('join', { groupId: otherGroup.groupId, sessionId: other, topics: ['api'] });
  excluded.push(await preview({ targetSessionId: other }));
  await run('saveProfile', { sessionId: targetSessionId, mode: 'paused' });
  excluded.push(await preview());
  await run('saveProfile', { sessionId: targetSessionId, mode: 'auto', groupId, membershipId, topics: [] });
  excluded.push(await preview());
  for (const pv of excluded) {
    assert.deepEqual(pv.includedSeqs, []);
    assert.deepEqual(pv.reviewableRevisions, []);
    assert.doesNotMatch(JSON.stringify(pv), /TITLE_|BODY_|rule\./);
    if (pv.targetSessionId !== targetSessionId) assert.doesNotMatch(pv.text, /SOURCE_TEAM/);
  }
  const latest = excluded.at(-1);
  assert.equal((await host.send('collab.reviewHandoff', { previewId: latest.previewId, seqs: [2] }, latest.stateRevision))?.ok, false);
  await run('executeHandoff', { previewId: latest.previewId });
  assert.equal(host.clipboard, latest.text);
});

for (const phase of ['handoffPreview', 'reviewHandoff', 'executeHandoff']) {
  for (const change of /** @type {const} */ (['withdrawRevision', 'deleteRevisionContent', 'switchGroup'])) {
    test(`F03 ${phase} rejects ${change} committed by a second Worker after the bundle read`, async t => {
      const client = new CollaborationWorkerClient(WORKER_PATH);
      const writer = new CollaborationWorkerClient(WORKER_PATH);
      const open = client.open.bind(client);
      /** @type {import('../src/collaboration/storage/worker-protocol').MutationArgs | undefined} */
      let mutation;
      let committed = 0;
      client.open = async (...args) => {
        const result = await open(...args);
        if (!result.ok) return result;
        const query = result.data.query;
        result.data.query = async (...params) => {
          const snapshot = await query(...params);
          if (params[0] === 'getRestoreBundle' && snapshot.ok && mutation) {
            const other = await writer.open(args[0], args[1]);
            assert.ok(other.ok);
            const updated = await other.data.mutate(...mutation);
            assert.ok(updated.ok, JSON.stringify(updated));
            committed = updated.stateRevision;
            assert.equal(committed, snapshot.stateRevision + 1);
            mutation = undefined;
          }
          return snapshot;
        };
        return result;
      };
      try {
        const { host, run, preview, groupId, membershipId, sourceSessionId, targetSessionId } = await handoffPair(t, client);
        const other = await run('createGroup', { name: 'Other' });
        if (phase !== 'reviewHandoff') await run('confirmReceipt', { groupId, membershipId, seqs: [1] });
        const pv = await preview();
        if (phase !== 'reviewHandoff') assert.match(pv.text, /BODY_0/);
        const payload = phase === 'handoffPreview'
          ? { sourceSessionId, targetMode: 'existing', targetSessionId, targetAgent: 'Codex' }
          : { previewId: pv.previewId, ...(phase === 'reviewHandoff' ? { seqs: [1] } : {}) };
        mutation = change === 'switchGroup'
          ? [change, { groupId, membershipId, targetGroupId: other.groupId, newMembershipId: 'other-member',
            topics: ['api'], leftAtMs: 'now', joinedAtMs: 'now' }, 'concurrent-write']
          : [change, { groupId, seq: 1 }, 'concurrent-write'];
        const result = await host.send('collab.' + phase, payload, pv.stateRevision);
        assert.equal(committed, pv.stateRevision + 1);
        assert.equal(host.clipboard, '');
        assert.ok(result && !result.ok && result.error.code === 'PREVIEW_STALE');
        assert.equal(result.stateRevision, committed);
        assert.doesNotMatch(JSON.stringify(result), /TITLE_0|BODY_0/);
        const fresh = await preview();
        assert.equal(fresh.stateRevision, committed);
        assert.doesNotMatch(JSON.stringify(fresh), /TITLE_0|BODY_0/);
      } finally {
        await writer.dispose();
      }
    });
  }
}

test('F03 a failed version check blocks copying until a successful retry', async t => {
  const client = new CollaborationWorkerClient(WORKER_PATH);
  const open = client.open.bind(client);
  let busy = false;
  client.open = async (...args) => {
    const result = await open(...args);
    if (!result.ok) return result;
    const query = result.data.query;
    result.data.query = async (...params) => {
      if (busy && params[0] === 'getStateRevision') return { ok: false, code: 'STORAGE_BUSY', message: 'busy' };
      return query(...params);
    };
    return result;
  };
  const { host, run, preview, groupId, membershipId } = await handoffPair(t, client);
  await run('confirmReceipt', { groupId, membershipId, seqs: [1] });
  const pv = await preview();
  assert.match(pv.text, /BODY_0/);
  busy = true;
  const failed = await host.send('collab.executeHandoff', { previewId: pv.previewId });
  assert.ok(failed && !failed.ok && failed.error.code === 'STORAGE_BUSY');
  assert.equal(host.clipboard, '');
  busy = false;
  await run('executeHandoff', { previewId: pv.previewId });
  assert.equal(host.clipboard, pv.text);
});

test('restore and copy distinguish a missing normal replacement from withdrawal across subscription changes', async t => {
  const host = restoreHost();
  t.after(() => host.dispose());
  const { send } = host;
  const group = await send('collab.createGroup', { name: 'Team' });
  const session = await send('collab.createSession', { name: 'B', role: 'Dev', agent: 'Codex', mode: 'auto' });
  assert.ok(group?.ok && group.data && 'groupId' in group.data);
  assert.ok(session?.ok && session.data && 'sessionId' in session.data);
  const { groupId } = group.data;
  const { sessionId } = session.data;
  const joined = await send('collab.join', { groupId, sessionId, topics: ['model'] });
  assert.ok(joined?.ok && joined.data && 'membershipId' in joined.data);
  const { membershipId } = joined.data;
  const revision = { groupId, subject: 'output.shape', topic: 'model', risk: 'normal' };
  assert.ok((await send('collab.publish', { ...revision, title: 'OLD_TITLE', body: 'OLD_BODY' }))?.ok);
  assert.ok((await send('collab.confirmReceipt', { groupId, membershipId, seqs: [1] }))?.ok);
  assert.ok((await send('collab.publish', {
    ...revision, baseSeq: 1, title: 'UPDATE_TITLE', body: 'UPDATE_BODY'
  }))?.ok);

  const preview = async (options = {}) => {
    const result = await send('collab.restorePreview', { sessionId, ...options });
    assert.ok(result?.ok && result.data && 'includedRestoreSeqs' in result.data);
    return result.data;
  };
  for (const changes of [null, { mode: 'confirm' }, { mode: 'paused' }, { mode: 'auto', topics: [] }]) {
    if (changes) {
      assert.ok((await send('collab.saveProfile', {
        sessionId, ...changes, ...(changes.topics ? { groupId, membershipId } : {})
      }))?.ok);
    }
    const plan = await preview();
    assert.deepEqual(plan.includedSeqs, []);
    assert.deepEqual(plan.warnings.map(w => w.kind), ['subject_pending_update']);
    assert.match(plan.warnings[0].message, /新版未纳入/);
    if (changes?.topics) {
      assert.match(plan.warnings[0].message, /订阅/);
      const requested = await preview({ allowedNewSeqs: [2] });
      assert.deepEqual(requested.includedSeqs, []);
      assert.doesNotMatch(JSON.stringify(requested), /UPDATE_TITLE|UPDATE_BODY/);
    }
    assert.doesNotMatch(JSON.stringify(plan), /(OLD|UPDATE)_(TITLE|BODY)/);
    assert.ok((await send('collab.copyRestore', { previewId: plan.previewId }))?.ok);
    assert.equal(host.clipboard, plan.text);
    assert.ok(host.clipboard.includes(plan.warnings[0].message));
  }
  assert.ok((await send('collab.saveProfile', { sessionId, groupId, membershipId, topics: ['model'] }))?.ok);
  assert.ok((await send('collab.confirmReceipt', { groupId, membershipId, seqs: [2] }))?.ok);
  const received = await preview();
  assert.deepEqual(received.warnings, []);
  assert.deepEqual(received.includedRestoreSeqs, [2]);
  assert.match(received.text, /UPDATE_BODY/);
  const overflow = await preview({ budgetTokens: 1 });
  assert.equal(overflow.status, 'CONTEXT_REQUIRED_OVERFLOW');
  assert.match(overflow.warnings[0].message, /新版未纳入.*预算/);
  const previous = host.clipboard;
  assert.equal((await send('collab.copyRestore', { previewId: overflow.previewId }))?.ok, false);
  assert.equal(host.clipboard, previous);
  assert.ok((await send('collab.withdraw', { groupId, seq: 2 }))?.ok);
  const withdrawn = await preview();
  assert.deepEqual(withdrawn.warnings.map(w => w.kind), ['subject_withdrawn']);
  assert.doesNotMatch(JSON.stringify(withdrawn), /(OLD|UPDATE)_(TITLE|BODY)/);
});

test('M05-04.2, M05-06 & M05-07 end-to-end Sample B: restore staleness, manual non-fake copy, and cross-tool handoff isolation', async () => {
  const host = restoreHost();
  const { send } = host;
  try {

    const g = await send('collab.createGroup', { name: '研发组' });
    assert.ok(g?.ok);
    const groupId = /** @type {{ groupId: string }} */ (g.data).groupId;

    const sA = await send('collab.createSession', { agent: 'Antigravity', name: '算法A', role: '算法', mode: 'auto' });
    const sB = await send('collab.createSession', { agent: 'Codex', name: '后端B', role: '后端', mode: 'auto' });
    const sExisting = await send('collab.createSession', { agent: 'Claude Code', name: '已有目标C', role: '测试专家', mode: 'confirm' });
    assert.ok(sA?.ok && sB?.ok && sExisting?.ok);
    const sesA = /** @type {{ sessionId: string }} */ (sA.data).sessionId;
    const sesB = /** @type {{ sessionId: string }} */ (sB.data).sessionId;
    const sesC = /** @type {{ sessionId: string }} */ (sExisting.data).sessionId;

    // Save private rules on A and private workNote on B
    await send('collab.saveProfile', { sessionId: sesA, rules: 'PRIVATE_A_RULE_NEVER_LEAK' });
    await send('collab.saveProfile', { sessionId: sesB, workNote: 'PRIVATE_B_WORKNOTE_DEFAULT_OFF' });
    await send('collab.saveProfile', { sessionId: sesC, rules: 'EXISTING_C_ROLE_RULES_PRESERVED' });

    const jA = await send('collab.join', { sessionId: sesA, groupId, topics: ['model', 'api'] });
    const jB = await send('collab.join', { sessionId: sesB, groupId, topics: ['model', 'api'] });
    assert.ok(jA?.ok && jB?.ok);
    const memA = /** @type {{ membershipId: string }} */ (jA.data).membershipId;
    const memB = /** @type {{ membershipId: string }} */ (jB.data).membershipId;

    // A publishes v1 (model.output), B receives v1
    const p1 = await send('collab.publish', {
      groupId, sourceMemberId: memA, subject: 'model.output', topic: 'model',
      title: '首版输出约定', body: '输出形状 [B,4]', risk: 'normal'
    });
    assert.ok(p1?.ok);
    const rc1 = await send('collab.confirmReceipt', { groupId, membershipId: memB, seqs: [1] });
    assert.ok(rc1?.ok);

    // Compaction on B with no new revisions -> still reloads role + v1, manual copy never claims pull access
    await host.compact(sesB, 'cmp-b-1');

    const rp1 = await send('collab.restorePreview', { sessionId: sesB });
    assert.ok(rp1?.ok);
    const rp1Data = /** @type {any} */ (rp1.data);
    assert.equal(rp1Data.epoch, 1);
    assert.equal(rp1Data.status, 'ready');
    assert.ok(rp1Data.text.includes('输出形状 [B,4]'));
    assert.ok(rp1Data.text.includes('当前无自动读取通道'));
    assert.ok(!rp1Data.text.includes('PRIVATE_A_RULE_NEVER_LEAK'));

    // M05-04.2: A replaces v1 with critical v2 BEFORE B copies old preview -> old preview MUST return PREVIEW_STALE!
    const p2 = await send('collab.publish', {
      groupId, sourceMemberId: memA, subject: 'model.output', baseSeq: 1, topic: 'model',
      title: 'BLOCKED_V2_CRITICAL_TITLE', body: 'BLOCKED_V2_BODY', risk: 'critical'
    });
    assert.ok(p2?.ok);
    const staleCopy = await send('collab.copyRestore', { previewId: rp1Data.previewId });
    assert.equal(staleCopy?.ok, false);
    assert.equal(staleCopy && !staleCopy.ok ? staleCopy.error.code : '', 'PREVIEW_STALE');

    // Fresh restore preview after replacement excludes BOTH old v1 and unapproved v2, without leaking v2 title!
    const rp2 = await send('collab.restorePreview', { sessionId: sesB });
    assert.ok(rp2?.ok);
    const rp2Data = /** @type {any} */ (rp2.data);
    assert.ok(!rp2Data.text.includes('输出形状 [B,4]'));
    assert.ok(!rp2Data.text.includes('BLOCKED_V2_CRITICAL_TITLE'));
    assert.ok(rp2Data.warnings.some((/** @type {any} */ w) => w.kind === 'subject_pending_update'));

    const okCopy = await send('collab.copyRestore', { previewId: rp2Data.previewId });
    assert.ok(okCopy?.ok);
    assert.equal(host.clipboard, rp2Data.text);
    assert.doesNotMatch(JSON.stringify(rp2Data), /BLOCKED_V2|输出形状/);
    const copied = await send('collab.getSession', { sessionId: sesB });
    assert.ok(copied?.ok && copied.data && 'contextState' in copied.data);
    assert.equal(copied.data.contextState?.latestRestore?.status, 'handed_off');
    assert.equal(copied.data.contextState?.needsRestore, true);
    assert.equal(okCopy.stateRevision, copied.stateRevision);

    const confirmation = {
      sessionId: sesB, epoch: rp2Data.epoch, planDigest: rp2Data.digest,
      byteLength: rp2Data.byteLength, omittedCount: rp2Data.omissions.length
    };
    const confirmed = await send('collab.confirmRestore', confirmation, okCopy.stateRevision);
    assert.ok(confirmed?.ok);
    assert.equal(confirmed.stateRevision, okCopy.stateRevision + 1);
    const duplicate = await send('collab.confirmRestore', confirmation, okCopy.stateRevision);
    assert.ok(duplicate && !duplicate.ok && duplicate.error.code === 'CONFLICT');
    const restored = await send('collab.getSession', { sessionId: sesB });
    assert.ok(restored?.ok && restored.data && 'contextState' in restored.data);
    assert.equal(restored.stateRevision, confirmed.stateRevision);
    assert.equal(restored.data.contextState?.latestRestore?.status, 'confirmed');
    assert.equal(restored.data.contextState?.needsRestore, false);

    // M05-07: Cross-tool handoff from B -> new Claude Code session (private workNote OFF by default!)
    const hpNew = await send('collab.handoffPreview', {
      sourceSessionId: sesB,
      targetMode: 'new',
      targetAgent: 'Claude Code',
      targetName: 'B-Claude接续',
      targetRole: '后端接续'
    });
    assert.ok(hpNew?.ok);
    const hpNewData = /** @type {any} */ (hpNew.data);
    assert.ok(!hpNewData.text.includes('PRIVATE_B_WORKNOTE_DEFAULT_OFF'));
    assert.ok(!hpNewData.text.includes('PRIVATE_A_RULE_NEVER_LEAK'));

    const execNew = await send('collab.executeHandoff', { previewId: hpNewData.previewId });
    assert.ok(execNew?.ok);
    const newTargetId = /** @type {any} */ (execNew.data).targetSessionId;
    assert.ok(newTargetId && newTargetId !== sesB);

    // Verify new session is independent (does NOT inherit group membership, authorizations, or receipts)
    const newSessDetail = await send('collab.getSession', { sessionId: newTargetId });
    assert.ok(newSessDetail?.ok);
    assert.equal(/** @type {any} */ (newSessDetail.data).detail.membership, undefined);

    // M05-07.2: Cross-tool handoff to existing session C preserves C's existing role & rules untouched
    const hpExist = await send('collab.handoffPreview', {
      sourceSessionId: sesB,
      targetMode: 'existing',
      targetSessionId: sesC,
      targetAgent: 'Claude Code'
    });
    assert.ok(hpExist?.ok);
    const execExist = await send('collab.executeHandoff', { previewId: /** @type {any} */ (hpExist.data).previewId });
    assert.ok(execExist?.ok);
    const cAfter = await send('collab.getSession', { sessionId: sesC });
    assert.ok(cAfter?.ok);
    assert.equal(/** @type {any} */ (cAfter.data).detail.session.role, '测试专家');
    assert.equal(/** @type {any} */ (cAfter.data).detail.session.rules, 'EXISTING_C_ROLE_RULES_PRESERVED');
  } finally {
    await host.dispose();
  }
});
