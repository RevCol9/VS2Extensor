import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PreviewStore } from '../src/collaboration/host/previews';
import { ensureCollaborationStorage } from '../src/collaboration/storage/paths';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { addSharedPrerequisite, projectId, recipient, receiptBatch, samples, seed, traceStatements }
  from '../tests/fixtures/collaboration-scale.mjs';

const worker = join(process.cwd(), 'dist', 'collaboration-worker.cjs');
const iterations = 20;

/** @param {{ ok: boolean; message?: string }} result */
function check(result) {
  if (!result.ok) throw new Error(result.message);
}

/** @param {number[]} times */
function summary(times) {
  times.sort((a, b) => a - b);
  return [0.5, 0.95, 1].map(p => Number(times[Math.ceil(times.length * p) - 1].toFixed(3)));
}

/** @param {import('../tests/fixtures/collaboration-scale.mjs').Sample} sample @param {string} dataRoot */
async function benchmark(sample, dataRoot) {
  const group = { groupId: recipient.groupId, expectedStateRevision: 0 };
  const path = await ensureCollaborationStorage({ dataRoot, projectId });
  if (!path.ok) throw new Error(path.message);
  const db = new DatabaseSync(path.databasePath);
  const store = new CollaborationStore(db, projectId, path.databasePath);
  try {
    console.log(sample.name, seed(db, sample));
    const trace = traceStatements(db);
    let start = 0;
    for (const [key, read] of /** @type {const} */ ([
      ['groups', () => store.listGroups()],
      ['members', () => store.listMembers('main')],
      ['history', () => store.listRevisions('main')],
      ['inbox', () => store.projectInbox('main', 'm0')],
      ['page', () => store.projectInbox('main', 'm0', sample.revisions - 29)],
      ['pending', () => store.getPendingPage(group)],
      ['session', () => store.getSessionPage('s0')],
      ['receipts', () => store.confirmReceipts({
        ...receiptBatch(sample, 0), membershipId: 'm9', requestId: 'probe'
      })]
    ])) {
      const result = read();
      check(result);
      const bytes = Buffer.byteLength(JSON.stringify(result));
      console.log(key, trace.calls.length - start, 'statements', bytes, 'bytes');
      start = trace.calls.length;
    }
    console.log('plans', JSON.stringify(trace.plans()));
    // Restore the seed before timing fresh, non-replayed writes.
    db.exec('DELETE FROM receipts; DELETE FROM commands; UPDATE meta SET state_rev = 0');
  } finally {
    store.close();
  }

  /** @type {Record<string, number[]>} */
  const timings = { restart: [], inbox: [], page: [], history: [], pending: [], session: [], write100: [] };
  const client = new CollaborationWorkerClient(worker);
  try {
    const opened = await client.open(dataRoot, projectId);
    if (!opened.ok) throw new Error(opened.message);
    const connection = opened.data;
    const page = { ...recipient, beforeSeq: sample.revisions - 29 };
    for (let i = -3; i < iterations; i++) {
      for (const [key, request] of /** @type {const} */ ([
        ['inbox', () => connection.query('projectInbox', recipient)],
        ['page', () => connection.query('projectInbox', page)],
        ['pending', () => connection.query('getPendingPage', group)],
        ['session', () => connection.query('getSessionPage', { sessionId: 's0' })],
        ['history', () => connection.query('listRevisions', { groupId: 'main' })]
      ])) {
        const start = performance.now();
        const response = await request();
        const elapsed = performance.now() - start;
        check(response);
        if (i >= 0) timings[key].push(elapsed);
      }
    }
    for (let i = 0; i < iterations; i++) {
      const payload = receiptBatch(sample, i);
      const start = performance.now();
      const response = await connection.mutate('confirmReceipts', payload, 'bench-' + i);
      timings.write100.push(performance.now() - start);
      if (!response.ok) throw new Error(response.message);
      assert.equal(response.stateRevision, i + 1);
    }
    // Each sample alternates ordinary and critical revisions for auto-mode recipients.
    const remaining = await connection.query('getPendingPage', { ...group, expectedStateRevision: iterations });
    if (!remaining.ok) throw new Error(remaining.message);
    assert.equal(remaining.data.counts.approval, (sample.active * sample.members - iterations * 100) / 2);
    assert.ok(remaining.data.items.length <= 20 && Buffer.byteLength(JSON.stringify(remaining)) <= 64 * 1024);
    /** @type {number | undefined} */
    let beforeSeq;
    let rows = 0;
    let maxHistoryBytes = 0;
    const start = performance.now();
    while (rows < sample.revisions) {
      const result = await connection.query('listRevisions', { groupId: 'main', beforeSeq });
      if (!result.ok) throw new Error(result.message);
      assert.ok(Array.isArray(result.data) && result.data.length > 0 && result.data.length <= 30);
      maxHistoryBytes = Math.max(maxHistoryBytes, Buffer.byteLength(JSON.stringify(result)));
      rows += result.data.length;
      beforeSeq = result.data[result.data.length - 1].seq;
      assert.equal(beforeSeq, sample.revisions - rows + 1);
    }
    console.log('full history', rows, (performance.now() - start).toFixed(2), 'ms, max bytes', maxHistoryBytes);
    assert.ok(maxHistoryBytes <= 64 * 1024);
  } finally {
    await client.dispose();
  }
  for (let i = 0; i < iterations; i++) {
    const fresh = new CollaborationWorkerClient(worker);
    try {
      const start = performance.now();
      const opened = await fresh.open(dataRoot, projectId);
      if (!opened.ok) throw new Error(opened.message);
      const result = await opened.data.query('projectInbox', recipient);
      timings.restart.push(performance.now() - start);
      if (!result.ok) throw new Error(result.message);
      assert.equal(result.stateRevision, iterations);
      const inbox = /** @type {import('../src/collaboration/storage/types').InboxPage} */ (result.data);
      assert.equal(inbox.counts.received, sample.active);
    } finally {
      await fresh.dispose();
    }
  }
  for (const [op, times] of Object.entries(timings)) {
    console.log(op, times.length, 'P50/P95/max ms', summary(times));
  }
}

/** @template T @param {number[]} times @param {() => Promise<T>} fn */
async function measure(times, fn) {
  const start = performance.now();
  const result = await fn();
  times.push(performance.now() - start);
  return result;
}

// Opt in with --history. Each round starts with a new worker and an empty search index.
/** @param {import('../tests/fixtures/collaboration-scale.mjs').Sample} sample @param {string} dataRoot */
async function benchmarkHistory(sample, dataRoot) {
  const path = await ensureCollaborationStorage({ dataRoot, projectId });
  if (!path.ok) throw new Error(path.message);
  const db = new DatabaseSync(path.databasePath);
  const store = new CollaborationStore(db, projectId, path.databasePath);
  const groupId = recipient.groupId;
  const search = /** @type {const} */ ({ groupId, expectedStateRevision: 0, status: 'active', query: 'item.' + sample.revisions });
  let first;
  try {
    const fixture = seed(db, sample);
    first = addSharedPrerequisite(db, sample);
    const result = store.searchRevisions(search);
    check(result);
    const indexed = db.prepare('SELECT indexed FROM memory_search.scope').get()?.indexed === 1;
    const changes = db.prepare('SELECT total_changes() AS n');
    const before = changes.get();
    assert.deepEqual(store.searchRevisions(search), result);
    assert.deepEqual(changes.get(), before);
    console.log(sample.name, { fixture, edges: sample.active - 1, indexed });
  } finally {
    store.close();
  }
  const seqs = Array.from({ length: 30 }, (_, i) => first + i);
  const envelope = /** @type {const} */ ({ protocol: 1, requestId: 'bench', viewId: 'history' });
  const preview = /** @type {const} */ ({ ...envelope, type: 'collab.preview', payload: { ...recipient, seqs } });
  const timings = { open: [], overview: [], searchCold: [], searchRepeat: [], preview: [], copyRecheck: [] };
  const rss = [];
  let fingerprint;
  for (let i = -3; i < iterations; i++) {
    const client = new CollaborationWorkerClient(worker);
    try {
      const opened = await measure(timings.open, () => client.open(dataRoot, projectId));
      if (!opened.ok) throw new Error(opened.message);
      const connection = opened.data;
      const overview = await measure(timings.overview, () => connection.query('getOverviewPage', { groupId }));
      if (!overview.ok) throw new Error(overview.message);
      const active = overview.data.activeGroup;
      assert.equal(active?.counts.total, sample.members * sample.active);
      assert.deepEqual(active.recentRevisions[0].requiresSeqs, [first]);
      assert.ok(Buffer.byteLength(JSON.stringify(overview)) <= 64 * 1024);
      const cold = await measure(timings.searchCold, () => connection.query('searchRevisions', search));
      const repeat = await measure(timings.searchRepeat, () => connection.query('searchRevisions', search));
      if (!cold.ok) throw new Error(cold.message);
      assert.equal(cold.data.items[0]?.seq, sample.revisions);
      assert.deepEqual(repeat, cold);

      // Exercise real formatting, state and permission checks. No system clipboard access.
      const ctx = { projectId, connection };
      /** @type {string[]} */
      const written = [];
      const previews = new PreviewStore(() => 10_000, () => 'sample', async text => { written.push(text); });
      const result = await measure(timings.preview, () => previews.createPreview(preview, ctx));
      if (!result.ok) throw new Error(result.error.message);
      const data = result.data;
      assert.ok(data && 'membershipId' in data && 'text' in data && 'seqs' in data);
      assert.deepEqual(data.seqs, seqs);
      const copy = /** @type {const} */ ({ ...envelope, type: 'collab.copy', payload: { previewId: data.previewId } });
      const copied = await measure(timings.copyRecheck, () => previews.copyPreview(copy, ctx));
      if (!copied.ok) throw new Error(copied.error.message);
      assert.deepEqual(written, [data.text]);
      rss.push(process.memoryUsage.rss() / (1024 * 1024));
      const denied = await connection.query('getDeliverableRevisions', { ...recipient, seqs: seqs.slice(1) });
      assert.ok(!denied.ok && denied.code === 'NOT_AUTHORIZED');
      const signature = createHash('sha256').update(JSON.stringify([overview.data, cold.data, data, denied.code])).digest('hex');
      fingerprint ??= signature;
      assert.equal(signature, fingerprint);
      if (i === iterations - 1) {
        check(await connection.mutate('setSubscriptions', { ...recipient, topics: [] }, 'unsubscribe'));
        const stale = await previews.copyPreview(copy, ctx);
        assert.ok(!stale.ok && stale.error.code === 'PREVIEW_STALE');
        assert.equal(written.length, 1);
      }
    } finally {
      await client.dispose();
    }
  }
  console.log('verified result', fingerprint);
  for (const [op, times] of Object.entries(timings)) {
    console.log(op, iterations, 'P50/P95/max ms', summary(times.slice(3)));
  }
  console.log('post-copy process RSS P50/P95/max MiB', summary(rss.slice(3)));
}

console.log(process.platform, cpus()[0].model.trim(), totalmem(), process.version, process.versions.sqlite);
for (const sample of samples) {
  const root = await mkdtemp(join(tmpdir(), 'extensor-bench-'));
  try {
    if (process.argv.includes('--history')) await benchmarkHistory(sample, root);
    else await benchmark(sample, root);
    console.log('process peak RSS KiB (cumulative)', process.resourceUsage().maxRSS);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
