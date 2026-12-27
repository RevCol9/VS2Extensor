import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';
import { COLLAB_CORE_SCRIPT } from '../src/webview/collab-core-script.mjs';
import { COLLAB_HANDOFF_PAGES_SCRIPT } from '../src/webview/collab-handoff-pages.mjs';
import { COLLAB_TRANSFER_PAGE_SCRIPT } from '../src/webview/collab-transfer-page.mjs';

const items = [
  { subject: 'api.<base>', topic: 'api', title: '<svg onload=bad()>', body: 'line one\n  <b>literal</b>', risk: 'critical', requires: [] },
  { subject: 'test.case', topic: 'test', title: '验证', body: 'second body', risk: 'normal', requires: ['api.<base>'] }
];
const transfer = { previewId: 'transfer-123', document: { format: 'extensor-memory-v1', items }, conflicts: [] };
const preview = 'btn-preview-memory-import';
const exportButton = 'btn-preview-memory-export';
const confirm = 'btn-confirm-memory-transfer';
const cancel = 'btn-cancel-memory-transfer';

class Element {
  id = '';
  textContent = '';
  listeners = new Map();
  attributes = new Map();
  focused = false;
  /** @type {Element[]} */
  children = [];
  /** @type {Element | undefined} */
  parent;
  /** @param {string} tag */
  constructor(tag) { this.tag = tag; }
  /** @returns {boolean} */
  get isConnected() { return this.tag === 'main' || !!this.parent?.isConnected; }
  /** @returns {Element[]} */
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
  /** @param {...Element} nodes */
  append(...nodes) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  /** @param {...Element} nodes */
  replaceChildren(...nodes) {
    for (const node of this.children) node.parent = undefined;
    this.children = [];
    this.append(...nodes);
  }
  /** @param {string} event @param {Function} handler */
  addEventListener(event, handler) { this.listeners.set(event, handler); }
  /** @param {string} key @param {string} value */
  setAttribute(key, value) { this.attributes.set(key, value); }
  focus() { this.focused = true; }
  /** @param {string} _value */
  set innerHTML(_value) { assert.fail('Unsafe HTML'); }
}

function setup() {
  const main = new Element('main');
  /** @type {Array<{ requestId: string, type: string, expectedStateRevision: number, payload: object }>} */
  const sent = [];
  /** @type {string[]} */
  const writes = [];
  const ui = new Script(COLLAB_CORE_SCRIPT + COLLAB_HANDOFF_PAGES_SCRIPT + COLLAB_TRANSFER_PAGE_SCRIPT + `
    currentViewId = 'view';
    Object.assign(state, {
      tab: 'memory', stateRevision: 7, context: { status: 'ready', selectedRootId: 'root' },
      activeGroupId: 'g', activeGroup: { group: { id: 'g', name: 'Group' }, recentRevisions: [{}] },
      revisions: [{}], revisionsVersion: 7, revisionsCursor: 2, revisionsQuery: 'old', revisionSearch: { version: 7 }
    });
    renderNotice = announce = () => {};
    renderWorkspace = () => {
      clearCollabMain();
      const page = state.stack.at(-1)?.page;
      if (page) renderSubPage(page);
    };
    pushPage({ kind: 'memoryTransfer', groupId: state.activeGroupId, version: state.stateRevision });
    ({ state, renderWorkspace, persistUiState, pendingRequests })
  `).runInNewContext({
    crypto, collabMain: main, window: { scrollTo() {} },
    document: { createElement: (/** @type {string} */ tag) => new Element(tag) },
    vscode: {
      postMessage(/** @type {typeof sent[number]} */ message) { sent.push(structuredClone(message)); },
      setState(/** @type {object} */ value) { writes.push(JSON.stringify(value)); }
    }
  });
  const find = (/** @type {string} */ id) => main.all().find(node => node.id === id);
  function click(/** @type {string} */ id) {
    const handle = find(id)?.listeners.get('click');
    assert.ok(handle, id);
    handle();
    return handle;
  }
  function request(direction = 'import', confirming = false) {
    const message = sent.shift();
    assert.ok(message);
    assert.equal(message.type, confirming ? 'collab.confirmMemoryTransfer' : 'collab.previewMemoryTransfer');
    assert.equal(message.expectedStateRevision, 7);
    assert.deepEqual(message.payload, { groupId: 'g', direction, ...(confirming && { previewId: transfer.previewId }) });
    const waiter = ui.pendingRequests.get(message.requestId);
    ui.pendingRequests.delete(message.requestId);
    return async (/** @type {object} */ result, stateRevision = 7) => {
      waiter.resolve({ ok: true, stateRevision, ...result });
      await setImmediate();
    };
  }
  /** @param {string} previewRequestId */
  function cancellation(previewRequestId) {
    const message = sent.shift();
    assert.ok(message);
    assert.notEqual(message.requestId, previewRequestId);
    assert.deepEqual(message, { protocol: 1, viewId: 'view', type: 'collab.cancelMemoryTransfer',
      requestId: message.requestId, payload: { previewRequestId } });
    const waiter = ui.pendingRequests.get(message.requestId);
    ui.pendingRequests.delete(message.requestId);
    return async (ok = true) => {
      waiter.resolve({ ok, stateRevision: 0, data: null });
      await setImmediate();
    };
  }
  const { state, renderWorkspace, persistUiState } = ui;
  return { state, renderWorkspace, persistUiState, sent, writes, request, click, find, cancellation,
    status: () => main.all().find(node => node.focused && node.attributes.get('role') === 'status')?.textContent,
    text: () => main.all().map(node => node.textContent).join('\n') };
}

test('M09-06 previews every untrusted field as text, sends only the ticket and refreshes after import', async () => {
  const ui = setup();
  assert.match(ui.text(), /当前有效约定.*前置.*100 条/);
  assert.match(ui.text(), /私有笔记.*绑定.*许可.*回执/);
  assert.match(ui.text(), /Extensor JSON.*512 KiB/);
  assert.match(ui.text(), /新.*\.json.*不覆盖/);
  const startAgain = ui.click(preview);
  startAgain();
  await ui.request()({ data: { transfer } });
  for (const item of items) {
    for (const text of [item.subject, item.title, item.body]) assert.ok(ui.text().includes(text));
  }
  assert.match(ui.text(), /关键变更[\s\S]*接口协议[\s\S]*普通更新[\s\S]*测试验证[\s\S]*前置业务键 api\.<base>/);
  ui.persistUiState();
  assert.doesNotMatch(JSON.stringify([ui.state.stack, ui.writes]), /literal|second body|transfer-123|memory-[a-f0-9-]{36}/);
  const again = ui.click(confirm);
  again();
  await ui.request('import', true)({ data: { transferred: 2 } }, 8);
  assert.equal(ui.state.stateRevision, 8);
  assert.equal(ui.state.stack.length, 0);
  assert.equal(ui.state.revisions.length, 0);
  assert.equal(ui.state.activeGroup.recentRevisions.length, 0);
  assert.equal(ui.state.revisionsCursor, undefined);
  assert.equal(ui.state.revisionSearch, undefined);
  assert.match(ui.state.notice.title, /导入 2 条/);
  assert.deepEqual(ui.sent.map(m => [m.type, m.payload]), [['collab.snapshot', { groupId: 'g' }]]);
});

test('M09-06 native picker cancellation consumes the preview and export leaves the group untouched', async () => {
  const ui = setup();
  ui.click(preview);
  await ui.request()({ data: { cancelled: true } });
  assert.match(ui.text(), /已取消导入/);
  ui.click(exportButton);
  await ui.request('export')({ data: { transfer } });
  assert.ok(ui.text().includes(items[1].body));
  const stale = ui.click(confirm);
  await ui.request('export', true)({ data: { cancelled: true } });
  stale();
  assert.match(ui.text(), /已取消导出/);
  assert.doesNotMatch(ui.text(), /second body/);
  assert.equal(ui.find(confirm), undefined);
  ui.click(exportButton);
  await ui.request('export')({ data: { transfer } });
  ui.click(confirm);
  await ui.request('export', true)({ data: { transferred: 2 } });
  assert.match(ui.state.notice.title, /导出 2 条/);
  assert.equal(ui.state.revisions.length, 1);
  assert.equal(ui.state.stateRevision, 7);
  assert.equal(ui.sent.length, 0);
});

test('M09-06 conflicts, invalid or empty documents and missing tickets cannot be confirmed', async () => {
  for (const patch of [
    { conflicts: ['<conflict>', 'also-occupied'] }, { invalid: '<invalid>' }, { previewId: undefined },
    { previewId: ' ' }, { document: { ...transfer.document, items: [] } }, { document: { format: 'other', items } }
  ]) {
    const ui = setup();
    ui.click(preview);
    const id = ui.sent[0].requestId;
    await ui.request()({ data: { transfer: { ...transfer, ...patch } } });
    assert.equal(ui.find(confirm), undefined);
    if (patch.conflicts) {
      assert.match(ui.text(), /冲突.*刷新[\s\S]*<conflict>[\s\S]*also-occupied/);
      assert.ok(ui.text().includes(items[1].body));
    }
    if (patch.invalid) assert.ok(ui.text().includes(patch.invalid));
    if (ui.sent.length) await ui.cancellation(id)();
    assert.equal(ui.sent.length, 0);
  }
});

test('M09-06 cancellation and navigation detach waiting requests and obsolete confirm buttons', async () => {
  const ui = setup();
  ui.click(preview);
  const first = ui.sent[0].requestId;
  const late = ui.request();
  ui.click(cancel);
  const ack = ui.cancellation(first);
  assert.equal(ui.status(), '正在取消预览…');
  assert.equal(ui.find(exportButton), undefined);
  await late({ data: { transfer } });
  assert.equal(ui.find(confirm), undefined);
  await ack();
  assert.equal(ui.status(), '已取消预览。');
  ui.click(exportButton);
  const second = ui.sent[0].requestId;
  assert.notEqual(first, second);
  await ui.request('export')({ data: { transfer } });
  const stale = ui.find(confirm)?.listeners.get('click');
  ui.click(cancel);
  stale();
  assert.doesNotMatch(ui.text(), /second body|transfer-123|已取消预览/);
  await ui.cancellation(second)();
  assert.equal(ui.status(), '已取消预览。');
  ui.click(preview);
  const third = ui.sent[0].requestId;
  const afterBack = ui.request();
  ui.click('btn-page-back');
  await ui.cancellation(third)();
  await afterBack({ data: { transfer } });
  assert.equal(ui.text(), '');
  assert.equal(ui.sent.length, 0);
});

test('M09-06 failed cancellation never claims success or restores the approved content', async () => {
  const ui = setup();
  ui.click(preview);
  const id = ui.sent[0].requestId;
  await ui.request()({ data: { transfer } });
  ui.click(cancel);
  await ui.cancellation(id)(false);
  assert.match(ui.text(), /无法确认.*刷新/);
  assert.doesNotMatch(ui.text(), /已取消预览|second body|transfer-123/);
  assert.equal(ui.find(confirm), undefined);
  assert.equal(ui.sent.length, 0);
});

test('M09-06 scope and version changes invalidate both pending and displayed previews', async () => {
  for (const update of [{ activeGroupId: 'other' }, { stateRevision: 8 }, { switching: true }, { tab: 'stats' },
    { activeGroup: { group: { id: 'other' } } },
    { context: { status: 'untrusted' } }, { context: { status: 'ready', selectedRootId: 'other' } }]) {
    for (const pending of [true, false]) {
      const ui = setup();
      ui.click(preview);
      const id = ui.sent[0].requestId;
      const reply = ui.request();
      if (!pending) await reply({ data: { transfer } });
      Object.assign(ui.state, update);
      if (pending) await reply({ data: { transfer } });
      else ui.click(confirm);
      assert.doesNotMatch(ui.text(), /second body/);
      assert.equal(ui.find(confirm), undefined);
      await ui.cancellation(id)();
      assert.equal(ui.sent.length, 0);
    }
  }
});

test('M09-06 stale replies and conflicts require refresh, late import success cannot change another page', async () => {
  const ui = setup();
  ui.click(preview);
  const id = ui.sent[0].requestId;
  await ui.request()({ data: { transfer } }, 8);
  await ui.cancellation(id)();
  assert.match(ui.text(), /刷新/);
  assert.equal(ui.find(confirm), undefined);
  ui.renderWorkspace();
  ui.click(preview);
  await ui.request()({ data: { transfer } });
  ui.click(confirm);
  await ui.request('import', true)({ ok: false, error: { code: 'REVISION_CONFLICT' } });
  assert.match(ui.text(), /刷新/);
  assert.doesNotMatch(ui.text(), /second body/);
  ui.click('btn-refresh-memory-transfer');
  assert.equal(ui.sent.shift()?.type, 'collab.snapshot');
  const next = setup();
  next.click(preview);
  const requestId = next.sent[0].requestId;
  await next.request()({ data: { transfer } });
  next.click(confirm);
  const done = next.request('import', true);
  next.click('btn-page-back');
  await next.cancellation(requestId)();
  await done({ data: { transferred: 2 } }, 8);
  assert.equal(next.state.stateRevision, 7);
  assert.equal(next.state.notice, null);
  assert.equal(next.sent.length, 0);
});
