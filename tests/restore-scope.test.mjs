import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { ensureCollaborationStorage } from '../src/collaboration/storage/paths';
import { RestorePreviewStore } from '../src/collaboration/host/restore-previews';
import { decodeCollabRequest } from '../src/collaboration/host/protocol';
import { COLLAB_CONTEXT_PAGES_SCRIPT } from '../src/webview/collab-context-pages.mjs';
import { projectId, samples, seed } from './fixtures/collaboration-scale.mjs';

/** @param {import('node:test').TestContext} t */
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'extensor-restore-scope-'));
  const client = new CollaborationWorkerClient(resolve('dist/collaboration-worker.cjs'));
  t.after(async () => { await client.dispose(); await rm(dir, { recursive: true, force: true }); });
  const path = await ensureCollaborationStorage({ dataRoot: dir, projectId });
  assert.ok(path.ok);
  const db = new DatabaseSync(path.databasePath);
  try {
    seed(db, samples[1]);
    db.exec("INSERT INTO receipts(group_id, member_id, seq, received_ms) SELECT group_id, 'm0', seq, 12000 FROM revisions");
    db.exec("INSERT INTO revision_dependencies VALUES ('main',9999,9998), ('main',9998,9997), ('main',9996,20)");
  } finally { db.close(); }
  const opened = await client.open(dir, projectId);
  assert.ok(opened.ok);
  const ctx = { connection: opened.data, projectId };
  let id = 0;
  let clipboard = '';
  const previews = new RestorePreviewStore(Date.now, () => String(++id), async text => { clipboard = text; });
  /** @param {string} name @param {object} payload @param {number} [expectedStateRevision] */
  async function send(name, payload, expectedStateRevision) {
    const decoded = decodeCollabRequest({
      protocol: 1, viewId: 'view', type: 'collab.' + name, payload, requestId: 'req-' + ++id, expectedStateRevision
    });
    assert.ok(decoded.ok);
    const req = decoded.request;
    switch (req.type) {
      case 'collab.restorePreview': return previews.createRestorePreview(req, ctx);
      case 'collab.copyRestore': return previews.copyRestorePreview(req, ctx);
      case 'collab.reviewHandoff':
      case 'collab.handoffPreview': return previews.createHandoffPreview(req, ctx);
      case 'collab.executeHandoff': return previews.executeHandoff(req, ctx);
      default: assert.fail('Unexpected request');
    }
  }
  return { send, ctx, get clipboard() { return clipboard; } };
}

test('R11 large restores page metadata and recheck only the selected dependency closure before copying', async t => {
  const h = await setup(t);
  const target = { sessionId: 's0' };
  const result = await h.ctx.connection.query('getRestoreBundle', target);
  assert.ok(result.ok);
  assert.equal(result.data.revisions.length, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 8192);
  const first = await h.send('restorePreview', target);
  assert.ok(first.ok && first.data && 'scopePage' in first.data);
  assert.equal(first.data.scopePage.items.length, 30);
  assert.equal(first.data.scopePage.nextCursor, 9971);
  assert.doesNotMatch(JSON.stringify(first.data), /detail-|Revision |previewId|body|title/);
  const page = await h.send('restorePreview', { ...target, beforeSeq: 9971 }, first.stateRevision);
  assert.ok(page.ok && page.data && 'scopePage' in page.data);
  assert.equal(page.data.scopePage.items[0].seq, 9970);
  const overLimit = await h.send('restorePreview', {
    ...target, taskRequiredSeqs: Array.from({ length: 100 }, (_, index) => 9900 + index)
  }, first.stateRevision);
  assert.ok(!overLimit.ok && overLimit.error.code === 'INVALID_INPUT');
  const focus = { ...target, taskRequiredSeqs: [9999, 9996] };
  const preview = await h.send('restorePreview', focus, first.stateRevision);
  assert.ok(preview.ok && preview.data && 'includedRestoreSeqs' in preview.data);
  assert.deepEqual(preview.data.includedRestoreSeqs, [9997, 9998, 9999]);
  assert.deepEqual(preview.data.blockedSeqs, [9996]);
  assert.doesNotMatch(preview.data.text, /detail-9996|detail-20\b/);
  assert.match(preview.data.text, /其他历史/);
  assert.ok((await h.send('copyRestore', { previewId: preview.data.previewId })).ok);
  assert.equal(h.clipboard, preview.data.text);
  assert.equal((await h.send('restorePreview', focus, first.stateRevision)).ok, false);
  const forbidden = await h.send('restorePreview', { ...focus, sessionId: 's1' });
  assert.equal(forbidden.ok, false);
  const tooBig = await h.send('restorePreview', { ...target, maxUtf8Bytes: 512000,
    taskRequiredSeqs: Array.from({ length: 20 }, (_, i) => 10000 - i * 10) });
  assert.ok(tooBig.ok && tooBig.data && 'includedRestoreSeqs' in tooBig.data);
  assert.equal(tooBig.data.status, 'CONTEXT_REQUIRED_OVERFLOW');
  assert.equal(tooBig.data.text, '');
  assert.equal((await h.send('copyRestore', { previewId: tooBig.data.previewId })).ok, false);
});

test('R11 scoped handoff never auto-approves dependencies or emits an unrelated subject', async t => {
  const h = await setup(t);
  const target = { sourceSessionId: 's0', targetMode: 'existing', targetSessionId: 's1', targetAgent: 'codex' };
  const first = await h.send('handoffPreview', target);
  assert.ok(first.ok && first.data && 'scopePage' in first.data);
  const skip = await h.send('handoffPreview', { ...target, includeAgreements: false });
  assert.ok(skip.ok && skip.data && 'reviewableRevisions' in skip.data);
  assert.deepEqual(skip.data.reviewableRevisions, []);
  const selected = await h.send('handoffPreview', { ...target, taskRequiredSeqs: [9999] }, first.stateRevision);
  assert.ok(selected.ok && selected.data && 'reviewableRevisions' in selected.data);
  assert.deepEqual(selected.data.reviewableRevisions.map(r => r.seq), [9997, 9998, 9999]);
  assert.doesNotMatch(JSON.stringify(selected.data), /item\.999|detail-|Revision /);
  const reviewed = await h.send('reviewHandoff', {
    previewId: selected.data.previewId, seqs: [9997, 9998, 9999]
  }, selected.stateRevision);
  assert.ok(reviewed.ok && reviewed.data && 'reviewableRevisions' in reviewed.data);
  assert.deepEqual(reviewed.data.includedSeqs, [9997, 9998, 9999]);
  assert.ok((await h.send('executeHandoff', { previewId: reviewed.data.previewId })).ok);
  assert.equal(h.clipboard, reviewed.data.text);
});

test('R11 scope picker preserves checks across pages and sends an explicit selection only', () => {
  const controls = new Map();
  const requests = /** @type {object[]} */ ([]);
  /** @param {string} [tag] @param {string} [style] @param {string} [label] */
  function element(tag, style, label) {
    return { id: '', append() {},
      addEventListener(/** @type {string} */ name, /** @type {Function} */ handler) {
        controls.set(this.id || label, { node: this, handler });
      } };
  }
  const { picker, retryScope } = new Script(COLLAB_CONTEXT_PAGES_SCRIPT + '\n({ picker: renderScopePicker, retryScope })').runInNewContext({
    renderWorkspace() {}, setNotice() {},
    element, section: element, collabMain: element(), topicLabel: String, revisionStatusLabel: String
  });
  const page = { preview: { scopePage: { items: [{ seq: 101 }], nextCursor: 101 } } };
  const render = () => picker(page, (/** @type {object} */ scope) => requests.push(scope));
  render();
  assert.ok(controls.get('btn-scope-preview').node.disabled);
  controls.get('scope-seq-101').node.checked = true;
  controls.get('scope-seq-101').handler();
  controls.get('更早的修订').handler();
  page.preview.scopePage.items = [{ seq: 4 }];
  render();
  controls.get('scope-seq-4').node.checked = true;
  controls.get('scope-seq-4').handler();
  controls.get('btn-scope-preview').handler();
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{ beforeSeq: 101 }, { taskRequiredSeqs: [4, 101] }]);
  const scope = page.preview.scopePage;
  assert.ok(!retryScope(page, scope, { code: 'PREVIEW_STALE' }));
  assert.ok(retryScope(page, scope, { code: 'INVALID_INPUT' }));
  render();
  assert.ok(controls.get('scope-seq-4').node.checked);
  controls.get('清空勾选').handler();
  render();
  assert.ok(!controls.get('scope-seq-4').node.checked && controls.get('btn-scope-preview').node.disabled);
});
