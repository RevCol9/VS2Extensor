import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';
import { COLLAB_CORE_SCRIPT } from '../src/webview/collab-core-script.mjs';
import { COLLAB_HOME_SCRIPT } from '../src/webview/collab-home-script.mjs';
import { COLLAB_HANDOFF_PAGES_SCRIPT } from '../src/webview/collab-handoff-pages.mjs';

const target = { groupId: 'A', seq: 3 };
const revision = { ...target, topic: 'api', title: '接口', status: 'active', subject: 'api.shape', body: '原文' };
const labels = { category: '交付', tags: ['SQL', '回滚'], favorite: true };

function labelsUi() {
  class Node {
    id = '';
    value = '';
    checked = false;
    disabled = false;
    textContent = '';
    handlers = new Map();
    /** @type {Node[]} */
    childNodes = [];
    get firstChild() { return this.childNodes[0]; }
    /** @returns {Node[]} */
    all() { return [this, ...this.childNodes.flatMap(child => child.all())]; }
    get isConnected() { return main.all().includes(this) || bar.all().includes(this); }
    /** @param {...Node} nodes */
    append(...nodes) { this.childNodes.push(...nodes); }
    replaceChildren() { this.childNodes = []; }
    /** @param {string} type @param {Function} fn */
    addEventListener(type, fn) { this.handlers.set(type, fn); }
    setAttribute() {}
    focus() {}
  }
  const main = new Node();
  const bar = new Node();
  const byId = (/** @type {string} */ id) => [...main.all(), ...bar.all()].find(node => node.id === id);
  const ui = new Script(COLLAB_CORE_SCRIPT + COLLAB_HOME_SCRIPT + COLLAB_HANDOFF_PAGES_SCRIPT + `
    currentViewId = 'view';
    Object.assign(state, { tab: 'memory', context: { status: 'ready' }, stateRevision: 7,
      activeGroupId: 'A', revisions: [revision], groups: [] });
    renderNotice = renderCollabStats = announce = () => {};
    renderWorkspace();
    ({ state, pendingRequests, renderWorkspace, popPage })
  `).runInNewContext({
    revision, crypto, setTimeout, clearTimeout, contextBar: bar,
    collabMain: Object.assign(main, { classList: { remove() {} } }), statsMain: { classList: { add() {} } },
    document: { createElement: () => new Node(), getElementById: byId },
    window: { scrollTo() {} }, vscode: { postMessage() {} }
  });
  /** @param {string} id @param {string} [event] @param {string | boolean} [value] */
  function fire(id, event = 'click', value) {
    const node = byId(id);
    assert.ok(node, id);
    assert.ok(node.handlers.has(event), event);
    if (typeof value === 'string') node.value = value;
    if (typeof value === 'boolean') node.checked = value;
    node.handlers.get(event)({ preventDefault() {}, key: 'Enter' });
  }
  /** @param {string} type @param {object} payload */
  function take(type, payload) {
    assert.equal(ui.pendingRequests.size, 1, type);
    const [[id, pending]] = ui.pendingRequests;
    ui.pendingRequests.delete(id);
    const req = JSON.parse(pending.signature);
    assert.equal(req.type, 'collab.' + type);
    assert.equal(req.expectedStateRevision, ['getRevision', 'snapshot'].includes(type) ? undefined : 7);
    assert.deepEqual(req.payload, payload);
    return async (/** @type {object | null} */ data, stateRevision = 7) => {
      pending.resolve(data ? { ok: true, stateRevision, data } : { ok: false, error: { code: 'CONFLICT' } });
      await setImmediate();
    };
  }
  async function edit(body = revision.body) {
    fire('mem-rev-3');
    await take('getRevision', target)({ revision: { ...revision, body } });
    if (body) fire('btn-revision-labels');
  }
  return { ...ui, byId, fire, take, edit };
}

test('M09-05 empty-text label filters combine with topic, status, search and cursor, then reset independently', async () => {
  const ui = labelsUi();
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
  const ui = labelsUi();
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
  const removed = labelsUi();
  await removed.edit('');
  assert.equal(removed.byId('btn-revision-labels'), undefined);
  const ui = labelsUi();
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
