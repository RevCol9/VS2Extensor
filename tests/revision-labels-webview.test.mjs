import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';
import { getWebviewHtml } from '../src/webview.mjs';

const target = { groupId: 'A', seq: 3 };
const summary = { ...target, topic: 'api', title: '接口约定旧标题', status: 'active', subject: 'api.shape', risk: 'normal' };
const revision = { ...summary, body: '原文' };
const labels = { category: '交付', tags: ['SQL', '回滚'], favorite: true };
const context = { status: 'ready', selectedRootId: 'root', roots: [] };
const group = { id: 'A', name: 'A' };
function snapshot(recentRevisions = [summary]) {
  return { context, groups: [group], independentSessions: [], activeGroup: {
    group, counts: { total: 0 }, members: [], subscribersByTopic: {}, memberCount: 0,
    recentRevisions, activeRevisionCount: recentRevisions.length
  } };
}

// Use the assembled script, the actual renderWorkspace and the Host message listener.
async function labelsUi() {
  class Node {
    id = '';
    value = '';
    checked = false;
    disabled = false;
    textContent = '';
    handlers = new Map();
    classList = { add() {}, remove() {} };
    dataset = { tab: '' };
    /** @param {string} [tagName] */
    constructor(tagName = '') { this.tagName = tagName.toUpperCase(); }
    /** @type {Node[]} */
    childNodes = [];
    get firstChild() { return this.childNodes[0]; }
    /** @returns {Node[]} */
    all() { return [this, ...this.childNodes.flatMap(child => child.all())]; }
    get isConnected() { return root.all().includes(this); }
    /** @param {Node} node */
    contains(node) { return this.all().includes(node); }
    /** @param {...Node} nodes */
    append(...nodes) { this.childNodes.push(...nodes); }
    /** @param {...Node} nodes */
    replaceChildren(...nodes) { this.childNodes = nodes; }
    /** @param {string} type @param {Function} fn */
    addEventListener(type, fn) { this.handlers.set(type, fn); }
    setAttribute() {}
    focus() { if (this.isConnected) document.activeElement = this; }
  }
  const root = new Node('body');
  const html = getWebviewHtml('nonce');
  const client = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(client);
  for (const [, id] of html.split('<script')[0].matchAll(/ id="([^"]+)"/g)) {
    const node = new Node();
    node.id = id;
    if (id.startsWith('tab-')) node.dataset.tab = id.slice(4);
    root.append(node);
  }
  const byId = (/** @type {string} */ id) => root.all().find(node => node.id === id);
  const document = {
    body: root, activeElement: root, getElementById: byId, querySelector: () => null,
    createElement: (/** @type {string} */ tag) => new Node(tag),
    querySelectorAll: (/** @type {string} */ selector) => selector === '.tab-button' ? root.childNodes.filter(n => n.dataset.tab) : []
  };
  const listeners = new Map();
  const requests = /** @type {Array<{type: string, requestId: string, expectedStateRevision?: number, payload: object}>} */ ([]);
  const ui = new Script(client + `
    ({ state, pendingRequests, renderWorkspace, popPage })
  `).runInNewContext({
    crypto, setTimeout, clearTimeout, document,
    window: { scrollTo() {}, addEventListener: listeners.set.bind(listeners) },
    acquireVsCodeApi: () => ({ getState: () => ({ tab: 'memory' }), setState() {},
      postMessage(/** @type {typeof requests[number]} */ message) {
        if (message.requestId) requests.push(structuredClone(message));
      } })
  });
  function receive(/** @type {string} */ type, payload = {}) {
    listeners.get('message')({ data: { type: 'collab.' + type, protocol: 1, viewId: 'view', ...payload } });
  }
  /** @param {string} id @param {string} [event] @param {string | boolean} [value] @param {string} [key] */
  function fire(id, event = 'click', value, key = 'Enter') {
    const node = byId(id) || root.all().find(n => n.textContent === id);
    assert.ok(node, id);
    assert.ok(node.handlers.has(event), event);
    if (typeof value === 'string') node.value = value;
    if (typeof value === 'boolean') node.checked = value;
    node.handlers.get(event)({ preventDefault() {}, key });
  }
  /** @param {string} type @param {object} payload @param {number} [version] */
  function take(type, payload, version = 7) {
    const req = requests.shift();
    assert.ok(req, type);
    assert.equal(req.type, 'collab.' + type);
    assert.equal(req.expectedStateRevision, ['listRevisions', 'snapshot', 'cancelMemoryTransfer'].includes(type) ? undefined : version);
    assert.deepEqual(req.payload, payload);
    return async (/** @type {object | null} */ data, stateRevision = version, code = 'CONFLICT') => {
      receive('response', { requestId: req.requestId, stateRevision, ...(data ? { ok: true, data } : { ok: false, error: { code } }) });
      await setImmediate();
    };
  }
  receive('init', { context });
  await take('snapshot', {})(snapshot());
  await take('listRevisions', { groupId: 'A' })({ revisions: [summary] });
  async function edit(body = revision.body) {
    fire('mem-rev-3');
    await take('getRevision', target)({ revision: { ...revision, body } });
    if (body) fire('btn-revision-labels');
  }
  const text = () => byId('collab-main')?.all().map(n => n.textContent + n.value).join(' ') || '';
  return { state: ui.state, pendingRequests: ui.pendingRequests, popPage: ui.popPage, byId, fire, take, edit, receive, text, document };
}

test('M09-05 empty-text label filters combine with topic, status, search and cursor, then reset independently', async () => {
  const ui = await labelsUi();
  ui.state.revisionsFilter = 'all';
  ui.state.revisionsTopic = 'api';
  ui.fire('btn-memory-labels');
  ui.fire('memory-label-favorite', 'change', true);
  ui.fire('memory-labels-form', 'submit');
  const base = { groupId: 'A', status: 'all', topic: 'api', query: '', labels: { favorite: true } };
  const after = { rank: 4, seq: 3 };
  await ui.take('searchRevisions', base)({ search: { items: [revision], nextCursor: after } });
  ui.fire('btn-next-memory-search');
  const late = ui.take('searchRevisions', { ...base, after });
  ui.fire('btn-memory-labels');
  ui.fire('memory-label-category', 'input', ' 交付 ');
  ui.fire('memory-label-tags', 'input', 'SQL， sql、回滚, ');
  ui.fire('memory-labels-form', 'submit');
  await ui.take('searchRevisions', { ...base, labels })({ search: { items: [] } });
  await late({ search: { items: [revision] } });
  assert.equal(ui.byId('mem-rev-3'), undefined);
  ui.fire('memory-search-input', 'keydown', 'v3');
  await ui.take('searchRevisions', { ...base, labels, query: 'v3' })({ search: { items: [] } });
  ui.fire('btn-reset-memory-labels');
  await ui.take('searchRevisions', { groupId: 'A', status: 'all', topic: 'api', query: 'v3' })({ search: { items: [] } });
  ui.fire('btn-clear-memory-search');
  assert.ok(ui.byId('mem-rev-3'));
  assert.equal(ui.pendingRequests.size, 0);
});

test('M09-05 editing guards drafts, validates bounds and saves normalized labels for the exact revision', async () => {
  const ui = await labelsUi();
  await ui.edit();
  await ui.take('getRevisionLabels', target)({ labels: { category: '', tags: ['SQL'], favorite: false } });
  assert.equal(ui.byId('revision-label-tags')?.value, 'SQL');
  ui.fire('revision-label-category', 'input', ' 交付 ');
  ui.fire('revision-label-favorite', 'change', true);
  ui.fire('btn-page-back');
  assert.ok(ui.state.pendingSwitch);
  ui.fire('btn-keep-draft');
  for (const invalid of ['x'.repeat(25), '1,2,3,4,5,6,7,8,9']) {
    ui.fire('revision-label-tags', 'input', invalid);
    ui.fire('revision-labels-form', 'submit');
    assert.equal(ui.pendingRequests.size, 0);
  }
  ui.fire('revision-label-tags', 'input', 'SQL,sql，回滚');
  ui.fire('revision-labels-form', 'submit');
  ui.fire('revision-labels-form', 'submit');
  await ui.take('saveRevisionLabels', { ...target, ...labels })(target, 8);
  assert.equal(ui.state.stateRevision, 8);
  assert.equal(ui.state.stack.length, 0);
  assert.equal(ui.state.draftDirty, false);
  ui.take('snapshot', { groupId: 'A' });
});

test('M09-05 cleared revisions, late reads and a save conflict cannot revive stale data', async () => {
  const removed = await labelsUi();
  await removed.edit('');
  assert.equal(removed.byId('btn-revision-labels'), undefined);
  const ui = await labelsUi();
  await ui.edit();
  const late = ui.take('getRevisionLabels', target);
  ui.popPage();
  ui.fire('btn-revision-labels');
  await ui.take('getRevisionLabels', target)({ labels });
  await late({ labels: { ...labels, category: '过期' } });
  assert.equal(ui.byId('revision-label-category')?.value, labels.category);
  ui.fire('revision-label-favorite', 'change', false);
  ui.fire('revision-labels-form', 'submit');
  await ui.take('saveRevisionLabels', { ...target, ...labels, favorite: false })(null);
  assert.doesNotMatch(JSON.stringify(ui.state.stack), /原文/);
  assert.equal(ui.byId('btn-revision-labels-apply')?.disabled, true);
  assert.equal(ui.state.draftDirty, true);
});

test('M09 a newer snapshot removes a detail and replacement defaults, preserving only hand edits', async () => {
  for (const mode of ['detail', 'replace', 'edited', 'picker']) {
    const ui = await labelsUi();
    if (mode === 'picker') {
      ui.fire('btn-memory-publish');
      ui.fire('select-replace-target', 'change', '3');
    } else {
      if (mode !== 'detail') {
        ui.fire('memory-search-input', 'keydown', 'v3');
        await ui.take('searchRevisions', { groupId: 'A', status: 'active', query: 'v3' })({
          search: { items: [{ ...summary, snippet: '命中片段' }] }
        });
      }
      ui.fire('mem-rev-3');
      await ui.take('getRevision', target)({ revision });
      if (mode !== 'detail') ui.fire('替代为新版本');
      if (mode === 'edited') {
        const title = ui.document.body.all().find(node => node.value === summary.title);
        assert.ok(title);
        title.value = '手工修订标题';
        title.handlers.get('input')();
      }
    }
    ui.receive('refresh');
    await ui.take('snapshot', { groupId: 'A' })(snapshot([]), 8);
    assert.doesNotMatch(ui.text() + JSON.stringify(ui.state.stack), /接口约定旧标题|api\.shape|命中片段|原文/, mode);
    assert.equal(ui.byId('btn-revision-diff'), undefined);
    assert.equal(ui.byId('btn-submit-publish'), undefined);
    if (mode === 'edited') {
      assert.match(ui.text(), /手工修订标题/);
      assert.equal(ui.state.draftDirty, true);
    } else assert.equal(ui.state.stack.length, 0);
  }
});

test('M09 conflicts on opening or paging a detail evict its cache and body', async () => {
  for (const paging of [false, true]) {
    const ui = await labelsUi();
    ui.fire('mem-rev-3');
    const after = { name: 'n', id: 'id' };
    if (paging) {
      await ui.take('getRevision', target)({ revision: { ...revision, deliveries: [],
        deliveryCounts: { total: 1, received: 0 }, nextDeliveryCursor: after } });
      ui.fire('btn-next-deliveries');
    }
    await ui.take('getRevision', paging ? { ...target, after } : target)(null, 8);
    assert.doesNotMatch(ui.text() + JSON.stringify(ui.state), /接口约定旧标题|api\.shape|原文/);
    assert.equal(ui.state.stack.length, 0);
    ui.take('snapshot', { groupId: 'A' });
  }
});

test('M09 Esc and tab changes cannot resurrect a rejected page or a list from a previous snapshot', async () => {
  for (const code of ['CONFLICT', 'NOT_AUTHORIZED', 'NOT_FOUND', 'INVALID_VIEW', 'STORAGE_BUSY']) {
    const ui = await labelsUi();
    if (code === 'STORAGE_BUSY') {
      ui.receive('refresh');
      await ui.take('snapshot', { groupId: 'A' })(snapshot([]), 8);
      await ui.take('listRevisions', { groupId: 'A' })(null, 8, code);
    } else {
      const params = { groupId: 'A', query: 'v3', status: 'active' };
      const after = { rank: 4, seq: 3 };
      ui.fire('memory-search-input', 'keydown', 'v3');
      await ui.take('searchRevisions', params)({ search: { items: [summary], nextCursor: after } });
      ui.fire('btn-next-memory-search');
      await ui.take('searchRevisions', { ...params, after })(null, 8, code);
      ui.fire('memory-search-input', 'keydown', undefined, 'Escape');
    }
    assert.equal(ui.byId('mem-rev-3'), undefined, code);
    ui.fire('tab-sessions');
    assert.doesNotMatch(ui.text(), /接口约定旧标题|api\.shape/, code);
  }
});

test('M09 discarding label edits under a new group form reloads labels on back', async () => {
  const ui = await labelsUi();
  await ui.edit();
  await ui.take('getRevisionLabels', target)({ labels });
  ui.fire('revision-label-category', 'input', '未提交');
  ui.fire('btn-new-group-top');
  ui.fire('btn-discard-draft');
  ui.fire('btn-page-back');
  await ui.take('getRevisionLabels', target)({ labels });
  assert.equal(ui.byId('revision-label-category')?.value, labels.category);
});

test('M09 returning from stale labels reloads the list and drops untouched fields', async () => {
  const ui = await labelsUi();
  await ui.edit();
  await ui.take('getRevisionLabels', target)({ labels });
  ui.fire('revision-label-category', 'input', '手工分类');
  const next = { ...summary, title: '新标题' };
  ui.receive('refresh');
  await ui.take('snapshot', { groupId: 'A' })(snapshot([next]), 8);
  assert.equal(ui.byId('revision-label-category')?.value, '手工分类');
  assert.doesNotMatch(ui.text() + JSON.stringify(ui.state.stack), /SQL|回滚|原文/);
  ui.fire('btn-page-back');
  ui.fire('btn-discard-draft');
  await ui.take('snapshot', { groupId: 'A' })(snapshot([next]), 8);
  await ui.take('listRevisions', { groupId: 'A' })({ revisions: [next] }, 8);
  assert.match(ui.text(), /新标题/);
});

test('M09 a delayed normal list updates only rows, keeping keyboard focus and filter input', async () => {
  const ui = await labelsUi();
  ui.receive('refresh');
  await ui.take('snapshot', { groupId: 'A' })(snapshot());
  ui.fire('btn-memory-labels');
  const input = ui.byId('memory-label-category');
  assert.ok(input);
  input.focus();
  ui.fire(input.id, 'input', '待应用');
  await ui.take('listRevisions', { groupId: 'A' })({ revisions: [summary, { ...summary, seq: 2 }] });
  assert.ok(ui.byId('mem-rev-2'));
  assert.equal(ui.byId(input.id), input);
  assert.equal(ui.document.activeElement, input);
  assert.equal(input.value, '待应用');
});

test('M09 a cleared link requires a review before publishing a replacement', async () => {
  const ui = await labelsUi();
  ui.fire('mem-rev-3');
  await ui.take('getRevision', target)({ revision: { ...revision, requiresSeqs: [1], unavailableLinks: true } });
  assert.match(ui.text(), /前置修订 v1.*部分基版或前置已清除，无法查看。/);
  ui.fire('替代为新版本');
  assert.match(ui.text(), /请重新核对前置/);
  assert.equal(ui.byId('btn-submit-publish')?.disabled, true);
  ui.fire('publish-review-prerequisites', 'change', true);
  assert.equal(ui.byId('btn-submit-publish')?.disabled, false);
  ui.fire('input-requires-seqs', 'input', '');
  assert.equal(ui.byId('btn-submit-publish')?.disabled, true);
});

test('M09 back, covering a transfer, switching tabs and refreshing cancel the outgoing preview once', async () => {
  for (const action of ['btn-page-back', 'btn-new-group-top', 'tab-sessions', 'refresh']) {
    const ui = await labelsUi();
    ui.fire('btn-memory-transfer');
    ui.fire('btn-preview-memory-export');
    const previewRequestId = ui.pendingRequests.keys().next().value;
    const late = ui.take('previewMemoryTransfer', { groupId: 'A', direction: 'export' });
    if (action === 'refresh') {
      ui.receive('refresh');
      await ui.take('snapshot', { groupId: 'A' })(snapshot());
    } else ui.fire(action);
    await ui.take('cancelMemoryTransfer', { previewRequestId })({ cancelled: true });
    await late({ cancelled: true });
    assert.equal(ui.pendingRequests.size, 0, action);
    assert.equal(ui.byId('btn-confirm-memory-transfer'), undefined);
  }
});
