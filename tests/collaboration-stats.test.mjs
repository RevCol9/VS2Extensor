import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCollaborationStore } from '../src/collaboration/storage/store';
import { summarizeRecords } from '../src/summary-records';
import { filterUsageRecordsByScope } from '../src/workspace/scope';
import { getWebviewHtml } from '../src/webview.mjs';

test('M10-01 collaboration progress reflects sample A 4/7 -> 5/7 -> 6/7 and preserves receipts across unsubscribe/resubscribe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extensor-m10-stats-'));
  let store;
  try {
    const opened = await openCollaborationStore({
      dataRoot: dir,
      projectId: 'a'.repeat(64)
    });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    store = opened.store;

  const groupId = 'grp-a';
  assert.equal(store.createGroup({ id: groupId, name: '算法研发组', requestId: 'g1' }).ok, true);

  assert.equal(store.createSession({ id: 'ses-a', agent: 'Antigravity', name: 'A', role: '算法', mode: 'auto', requestId: 'sA' }).ok, true);
  assert.equal(store.createSession({ id: 'ses-b', agent: 'Codex', name: 'B', role: '后端', mode: 'auto', requestId: 'sB' }).ok, true);
  assert.equal(store.createSession({ id: 'ses-c', agent: 'Claude Code', name: 'C', role: '测试', mode: 'auto', requestId: 'sC' }).ok, true);

  assert.equal(store.joinGroup({ membershipId: 'mem-a', sessionId: 'ses-a', groupId, topics: ['model', 'api', 'test'], joinedAtMs: 1004, requestId: 'jA' }).ok, true);
  assert.equal(store.joinGroup({ membershipId: 'mem-b', sessionId: 'ses-b', groupId, topics: ['model', 'api', 'implementation'], joinedAtMs: 1005, requestId: 'jB' }).ok, true);
  assert.equal(store.joinGroup({ membershipId: 'mem-c', sessionId: 'ses-c', groupId, topics: ['model', 'api', 'implementation', 'test', 'data'], joinedAtMs: 1006, requestId: 'jC' }).ok, true);

  // Sample A revisions: v1(model, A), v2(api, B), v3(implementation, B), v4(model, critical, A)
  const r1 = store.publishRevision({ groupId, sourceMemberId: 'mem-a', subject: 'model.in', topic: 'model', title: 'v25', body: 'in', risk: 'normal', status: 'active', publishedAtMs: 1010, requestId: 'r1' });
  const r2 = store.publishRevision({ groupId, sourceMemberId: 'mem-b', subject: 'api.res', topic: 'api', title: 'v26', body: 'res', risk: 'normal', status: 'active', publishedAtMs: 1011, requestId: 'r2' });
  const r3 = store.publishRevision({ groupId, sourceMemberId: 'mem-b', subject: 'impl.th', topic: 'implementation', title: 'v27', body: 'th', risk: 'normal', status: 'active', publishedAtMs: 1012, requestId: 'r3' });
  const r4 = store.publishRevision({ groupId, sourceMemberId: 'mem-a', subject: 'model.out', topic: 'model', title: 'v28', body: 'out', risk: 'critical', status: 'active', publishedAtMs: 1013, requestId: 'r4' });
  assert.ok(r1.ok && r2.ok && r3.ok && r4.ok);
  const seq1 = 1;
  const seq2 = 2;
  const seq3 = 3;
  const seq4 = 4;

  // Initial 4/7 received: B,C on r1; A,C on r2
  assert.equal(store.confirmReceipts({ groupId, membershipId: 'mem-b', seqs: [seq1], receivedAtMs: 1020, requestId: 'rc1' }).ok, true);
  assert.equal(store.confirmReceipts({ groupId, membershipId: 'mem-c', seqs: [seq1, seq2], receivedAtMs: 1021, requestId: 'rc2' }).ok, true);
  assert.equal(store.confirmReceipts({ groupId, membershipId: 'mem-a', seqs: [seq2], receivedAtMs: 1022, requestId: 'rc3' }).ok, true);

  let overview = store.projectGroupOverview(groupId);
  assert.equal(overview.ok, true);
  if (!overview.ok) return;
  assert.deepEqual(overview.data.counts, { total: 7, received: 4, approval: 2, ready: 1, paused: 0 });

  // C receives critical v28 before v27 -> 5/7 and C still has a gap
  assert.equal(store.confirmReceipts({ groupId, membershipId: 'mem-c', seqs: [seq4], receivedAtMs: 1023, requestId: 'rc4' }).ok, true);
  overview = store.projectGroupOverview(groupId);
  assert.equal(overview.ok, true);
  if (!overview.ok) return;
  assert.deepEqual(overview.data.counts, { total: 7, received: 5, approval: 1, ready: 1, paused: 0 });
  const cRow = overview.data.members.find(m => m.membershipId === 'mem-c');
  assert.equal(cRow?.hasGap, true);

  // C receives v27 -> 6/7, gap cleared
  assert.equal(store.confirmReceipts({ groupId, membershipId: 'mem-c', seqs: [seq3], receivedAtMs: 1024, requestId: 'rc5' }).ok, true);
  overview = store.projectGroupOverview(groupId);
  assert.equal(overview.ok, true);
  if (!overview.ok) return;
  assert.deepEqual(overview.data.counts, { total: 7, received: 6, approval: 1, ready: 0, paused: 0 });

  // Unsubscribing C from 'model' changes current denominator (5 instead of 7), without erasing receipt history
  const unsub = store.setSubscriptions({
    groupId,
    membershipId: 'mem-c',
    topics: ['api', 'implementation', 'test', 'data'],
    requestId: 'unsub-c'
  });
  assert.equal(unsub.ok, true);
  overview = store.projectGroupOverview(groupId);
  assert.equal(overview.ok, true);
  if (!overview.ok) return;
  assert.deepEqual(overview.data.counts, { total: 5, received: 4, approval: 1, ready: 0, paused: 0 });

  // Re-subscribing C to 'model' restores 6/7 with original receipts intact
  const resub = store.setSubscriptions({
    groupId,
    membershipId: 'mem-c',
    topics: ['model', 'api', 'implementation', 'test', 'data'],
    requestId: 'resub-c'
  });
  assert.equal(resub.ok, true);
  overview = store.projectGroupOverview(groupId);
  assert.equal(overview.ok, true);
  if (!overview.ok) return;
  assert.deepEqual(overview.data.counts, { total: 7, received: 6, approval: 1, ready: 0, paused: 0 });
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M10-02 hot path matches exact totals, cache reuse, scope matching, and recent ordering on 100k records', () => {
  const base = Date.UTC(2026, 11, 1);
  const records = Array.from({ length: 100000 }, (_, i) => ({
    id: 'r' + i,
    sessionId: 's' + (i % 100),
    agent: i % 3 === 0 ? 'codex' : i % 3 === 1 ? 'claude-code' : 'antigravity',
    model: 'm' + (i % 5),
    projectPath: i % 2 === 0 ? 'D:\\work\\proj-a\\sub' : 'D:\\work\\proj-b',
    projectName: i % 2 === 0 ? 'proj-a' : 'proj-b',
    timestampMs: base + ((i * 7919) % 100000) * 1000,
    inputTokens: 100,
    cacheReadTokens: 300,
    outputTokens: 50,
    status: i % 20 === 0 ? /** @type {const} */ ('error') : /** @type {const} */ ('ok')
  }));

  const folders = [{ path: 'D:\\work\\proj-a' }, { path: 'D:\\work\\proj-c' }];
  const scoped = filterUsageRecordsByScope(records, {
    mode: 'current',
    workspaceFolders: folders,
    platform: 'win32'
  });
  assert.equal(scoped.matchedRecords, 50000);
  assert.equal(scoped.unattributedRecords, 50000);
  assert.equal(scoped.records.length, 50000);

  const summary = summarizeRecords(records, { recentLimit: 12, now: base + 99999999 });
  assert.equal(summary.totalRequests, 100000);
  assert.equal(summary.totalTokens, 45000000);
  assert.equal(summary.cacheHitRate, 0.75);
  assert.equal(summary.errorRate, 0.05);
  assert.equal(summary.recent.length, 12);
  const expectedTop12 = records
    .map(r => r.timestampMs)
    .sort((a, b) => b - a)
    .slice(0, 12);
  assert.deepEqual(summary.recent.map(r => r.timestampMs), expectedTop12);
});

test('M10-04 webview provides day bucket controls without disk rescan and preserves last good snapshot on failure', () => {
  const html = getWebviewHtml('nonce-m10');
  assert.match(html, /dayRange/);
  assert.match(html, /用量刷新失败 · 以下为最近可信快照（已过期）/);
  assert.match(html, /手工版暂不支持按会话归属用量/);
  assert.match(html, /buildTrendCard/);
  assert.match(html, /buildSparklineSvg/);
  assert.match(html, /persistUiState/);
  assert.match(html, /memory-search-input/);
  assert.match(html, /btn-jump-active-head/);
  assert.match(html, /btn-toggle-/);
  assert.match(html, /btn-open-restore/);
  assert.match(html, /btn-open-handoff/);
});

test('Route A store operations: renameGroup, deleteGroup preserves independent sessions, deleteSession, and revision deliveries/activeHeadSeq', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extensor-route-a-'));
  let store;
  try {
    const opened = await openCollaborationStore({ dataRoot: dir, projectId: 'b'.repeat(64) });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    store = opened.store;

    assert.equal(store.createGroup({ id: 'grp-1', name: '原组名', requestId: 'g1' }).ok, true);
    assert.equal(store.renameGroup({ groupId: 'grp-1', name: '新组名', requestId: 'g2' }).ok, true);
    const groups = store.listGroups();
    assert.ok(groups.ok && groups.data[0].name === '新组名');

    assert.equal(store.createSession({ id: 'ses-1', agent: 'Antigravity', name: '甲', role: '算法', mode: 'auto', requestId: 's1' }).ok, true);
    assert.equal(store.createSession({ id: 'ses-2', agent: 'Codex', name: '乙', role: '后端', mode: 'confirm', requestId: 's2' }).ok, true);
    assert.equal(store.joinGroup({ groupId: 'grp-1', membershipId: 'mem-1', sessionId: 'ses-1', topics: ['api'], joinedAtMs: 1000, requestId: 'j1' }).ok, true);
    assert.equal(store.joinGroup({ groupId: 'grp-1', membershipId: 'mem-2', sessionId: 'ses-2', topics: ['api', 'model'], joinedAtMs: 1001, requestId: 'j2' }).ok, true);

    // MemberOverview includes topics for live publish recipient preview
    const overview = store.projectGroupOverview('grp-1');
    assert.ok(overview.ok);
    const m2 = overview.data.members.find(m => m.membershipId === 'mem-2');
    assert.deepEqual(m2?.topics, ['api', 'model']);

    // Publish v1 and replace with v2 -> v1 should expose activeHeadSeq=2 and v2 should expose deliveries
    assert.equal(store.publishRevision({
      groupId: 'grp-1', sourceMemberId: 'mem-1', subject: 'api.v1', topic: 'api',
      title: '首版接口', body: 'body1', risk: 'normal', status: 'active', publishedAtMs: 1010, requestId: 'p1'
    }).ok, true);
    assert.equal(store.publishRevision({
      groupId: 'grp-1', sourceMemberId: 'mem-1', subject: 'api.v1', baseSeq: 1, topic: 'api',
      title: '二版接口', body: 'body2', risk: 'normal', status: 'active', publishedAtMs: 1020, requestId: 'p2'
    }).ok, true);

    const rev1 = store.getRevision('grp-1', 1);
    assert.ok(rev1.ok && rev1.data.status === 'replaced' && rev1.data.activeHeadSeq === 2);

    const rev2 = store.getRevision('grp-1', 2);
    assert.ok(rev2.ok && rev2.data.deliveries?.length === 1);
    assert.equal(rev2.data.deliveries[0].membershipId, 'mem-2');
    assert.equal(rev2.data.deliveries[0].state, 'approval');

    assert.equal(store.confirmReceipts({ groupId: 'grp-1', membershipId: 'mem-2', seqs: [2], receivedAtMs: 1030, requestId: 'rc1' }).ok, true);
    const rev2After = store.getRevision('grp-1', 2);
    assert.ok(rev2After.ok && rev2After.data.deliveries?.[0].state === 'received');

    // Cannot delete session while still active in a group
    const blockedDel = store.deleteSession({ sessionId: 'ses-1', requestId: 'ds-blocked' });
    assert.equal(blockedDel.ok, false);

    // Deleting group removes group & revisions while preserving sessions as independent archives
    assert.equal(store.deleteGroup({ groupId: 'grp-1', requestId: 'dg1' }).ok, true);
    const ind = store.listIndependentSessions();
    assert.ok(ind.ok && ind.data.length === 2);

    // Now independent session can be deleted cleanly
    assert.equal(store.deleteSession({ sessionId: 'ses-1', requestId: 'ds-ok' }).ok, true);
    const indAfter = store.listIndependentSessions();
    assert.ok(indAfter.ok && indAfter.data.length === 1 && indAfter.data[0].id === 'ses-2');
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
