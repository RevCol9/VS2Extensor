import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';
import { COLLAB_CORE_SCRIPT } from '../src/webview/collab-core-script.mjs';
import { COLLAB_HANDOFF_PAGES_SCRIPT } from '../src/webview/collab-handoff-pages.mjs';
import { COLLAB_INSIGHTS_PAGES_SCRIPT } from '../src/webview/collab-insights-pages.mjs';

const after = { seq: 8, title: '坐标', body: '框\ncxcywh\n框\n<img src=x>' };
const before = { seq: 4, title: '边界框', body: '框\nxyxy\n框' };
const diff = { before, after, added: [{ seq: 6, title: '新增前置' }], removed: [{ seq: 1, title: '旧前置' }],
  hiddenPrerequisites: true };
const item = { seq: 10, title: '后处理', topic: 'test', status: 'replaced' };

// Run the template with the real navigation, buttons and request envelopes. Delay individual replies.
function insightsUi(body = after.body) {
  /** @type {Map<string, Node>} */
  const nodes = new Map();
  class Node {
    id = '';
    textContent = '';
    attributes = new Map();
    events = new Map();
    /** @type {Node[]} */
    children = [];
    /** @param {string} tag */
    constructor(tag) { this.tag = tag; }
    get isConnected() { return nodes.get(this.id) === this; }
    focus() {}
    /** @param {string} name @param {string} value */
    setAttribute(name, value) { this.attributes.set(name, value); }
    /** @param {string} name @param {Function} listener */
    addEventListener(name, listener) { this.events.set(name, listener); }
    /** @param {Node[]} children */
    append(...children) {
      this.children.push(...children);
      for (const child of children) if (child.id) nodes.set(child.id, child);
    }
    /** @param {string} tag @returns {string} */
    text(tag) {
      return [!tag || tag === this.tag ? this.textContent : '', ...this.children.map(child => child.text(tag))].join('');
    }
  }
  const main = new Node('main');
  const ui = new Script(COLLAB_CORE_SCRIPT + COLLAB_HANDOFF_PAGES_SCRIPT + COLLAB_INSIGHTS_PAGES_SCRIPT + `
    currentViewId = 'view';
    state.context = { status: 'ready', selectedRootId: 'root' };
    state.activeGroupId = 'A';
    state.stateRevision = 7;
    refreshCollaboration = () => {};
    setNotice = (kind, title) => state.notice = {kind, title};
    renderWorkspace = focus => {
      nodes.clear();
      collabMain.children = [];
      const page = state.stack.at(-1)?.page;
      if (page?.kind === 'revisionDetail') {
        collabMain.append(pageHeader('修订详情', focus));
        revisionInsightActions(collabMain, page);
      }
      if (page?.kind === 'revisionInsights') renderRevisionInsightsPage(page, focus);
    };
    pushPage({kind: 'revisionDetail', version: 7, revision});
    ({ state, pendingRequests, renderWorkspace, persistUiState, pushPage, popPage })
  `).runInNewContext({
    nodes, collabMain: main, revision: { ...after, groupId: 'A', body, baseSeq: 4 }, crypto,
    window: { scrollTo() {} }, document: { createElement: (/** @type {string} */ tag) => new Node(tag),
      getElementById: (/** @type {string} */ id) => nodes.get(id) },
    setTimeout: (/** @type {Function} */ fn) => fn(),
    vscode: { postMessage() {}, setState(/** @type {object} */ value) {
      assert.doesNotMatch(JSON.stringify(value), /cxcywh|xyxy|后处理|成员|revisionInsights/);
    } }
  });
  /** @param {string} id */
  function click(id) {
    const action = nodes.get(id)?.events.get('click');
    assert.ok(action, id);
    return action();
  }
  /** @param {string} type @param {object} payload */
  function request(type, payload = {}) {
    assert.equal(ui.pendingRequests.size, 1);
    const [[id, pending]] = ui.pendingRequests;
    ui.pendingRequests.delete(id);
    const message = JSON.parse(pending.signature);
    assert.equal(message.type, 'collab.getRevision' + type);
    assert.equal(message.expectedStateRevision, type ? 7 : undefined);
    assert.deepEqual(message.payload, { groupId: 'A', seq: 8, ...payload });
    return async (/** @type {object | null} */ data, stateRevision = 7) => {
      pending.resolve(data ? { ok: true, stateRevision, data } :
        { ok: false, error: { code: 'CONFLICT', message: 'private error' } });
      await setImmediate();
    };
  }
  return { ...ui, nodes, click, request, text: (tag = '') => main.text(tag) };
}

test('M09-02 opens only on request, aligns repeated lines and renders untrusted text and visible prerequisite changes', async () => {
  assert.deepEqual([...insightsUi('').nodes.keys()], ['btn-page-back']);
  const ui = insightsUi();
  assert.equal(ui.pendingRequests.size, 0);
  const oldAction = ui.nodes.get('btn-revision-graph').events.get('click');
  ui.click('btn-revision-diff');
  oldAction();
  ui.renderWorkspace();
  assert.equal(ui.state.stack.at(-1).page.kind, 'revisionInsights');
  await ui.request('Diff')({ diff });
  assert.equal(ui.text('del'), '− 边界框\n− xyxy\n');
  assert.equal(ui.text('ins'), '+ 坐标\n+ cxcywh\n+ <img src=x>\n');
  assert.match(ui.text('span'), /  框\n  框\n/);
  assert.match(ui.text(), /v4 → v8.*移除.*旧前置.*新增.*新增前置.*不可见/s);
  ui.persistUiState();
  ui.click('btn-page-back');
  assert.equal(ui.state.stack.length, 1);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M09-02 distinguishes first publication from an unavailable base without revealing a prior version', async () => {
  for (const unavailable of [true, undefined]) {
    const ui = insightsUi();
    ui.click('btn-revision-diff');
    await ui.request('Diff')({ diff: { after, unavailable, added: [], removed: [] } });
    assert.match(ui.text(), unavailable ? /基版不可见/ : /没有基版/);
    assert.match(ui.text(), /cxcywh/);
    assert.doesNotMatch(ui.text(), /v4|xyxy|移除|新增|前置未变/);
  }
});

test('M09-03 switches direction, browses one layer at a time, restores the cursor and opens the selected revision', async () => {
  const ui = insightsUi();
  ui.click('btn-revision-graph');
  const late = ui.request('Graph', { direction: 'up' });
  ui.click('btn-graph-down');
  await ui.request('Graph', { direction: 'down' })({ graph: { items: [item], nextSeq: 10, unavailable: true } });
  await late({ graph: { items: [{ ...item, seq: 1, title: 'late' }] } });
  assert.equal(ui.nodes.get('btn-graph-down').attributes.get('aria-pressed'), 'true');
  assert.match(ui.text(), /后处理.*已替代.*测试验证.*不可见/);
  assert.doesNotMatch(ui.text(), /late/);
  ui.click('btn-next-graph');
  const child = { ...item, seq: 12, status: 'active', title: '转换规则' };
  await ui.request('Graph', { direction: 'down', afterSeq: 10 })({ graph: { items: [child] } });
  ui.click('graph-focus-12');
  await ui.request('Graph', { seq: 12, direction: 'down' })({ graph: { items: [] } });
  assert.match(ui.text(), /v12.*未找到直接依赖项/);
  assert.equal(ui.state.stack.length, 2);
  ui.click('btn-graph-up');
  await ui.request('Graph', { seq: 12, direction: 'up' })({ graph: { items: [item] } });
  assert.match(ui.text(), /直接前置.*后处理/);
  ui.click('btn-graph-parent');
  await ui.request('Graph', { direction: 'down', afterSeq: 10 })({ graph: { items: [child] } });
  assert.match(ui.text(), /转换规则.*生效中.*第 2 页/);
  ui.click('insight-revision-12');
  await ui.request('', { seq: 12 })({ revision: { ...child, groupId: 'A', body: '详情正文' } });
  assert.equal(ui.state.stack.at(-1).page.revision.seq, 12);
  ui.click('btn-page-back');
  assert.match(ui.text(), /转换规则/);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M09-03 marks an active revision with a broken prerequisite chain as blocked', async () => {
  const ui = insightsUi();
  ui.click('btn-revision-graph');
  const blocked = { ...item, seq: 3, status: 'active', blocked: true };
  await ui.request('Graph', { direction: 'up' })({ graph: { items: [blocked] } });
  assert.match(ui.text(), /后处理.*前置失效/);
  assert.doesNotMatch(ui.text(), /生效中/);
});

test('M09-04 distinguishes same-name sessions in a paged sample and keeps the member total', async () => {
  const ui = insightsUi();
  const members = Array.from({ length: 5 }, (_, i) => ({
    name: '成员' + (i === 1 ? 0 : i), sessionId: 'private-id-' + String(i).padStart(6, '0')
  }));
  const impact = { items: [{ seq: 12, title: '回归测试', topic: 'test', memberCount: 7, members }], nextSeq: 12 };
  ui.click('btn-revision-impact');
  await ui.request('Impact')({ impact });
  assert.match(ui.text(), /直接基版.*不会修改依赖或回执.*回归测试.*待核实 7 人.*成员0 #000000、成员0 #000001.*成员4 #000004 等/);
  assert.doesNotMatch(ui.text(), /private-id/);
  ui.persistUiState();
  ui.click('btn-next-impact');
  assert.doesNotMatch(ui.text(), /回归测试|成员0/);
  await ui.request('Impact', { afterSeq: 12 })({ impact: { items: [], unavailable: true } });
  assert.match(ui.text(), /不可见.*第 2 页/);
  assert.doesNotMatch(ui.text(), /未找到|待核实 0 人/);
  ui.click('btn-prev-impact');
  await ui.request('Impact')({ impact });
  assert.match(ui.text(), /回归测试.*第 1 页/);
  assert.equal(ui.state.stateRevision, 7);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M09-02–04 discard stale or mismatched results and ignore replies after navigation', async () => {
  for (const cause of ['conflict', 'revision', 'group', 'version', 'body', 'anchor', 'foreign']) {
    const ui = insightsUi();
    ui.click('btn-revision-diff');
    if (cause === 'revision') ui.state.stateRevision++;
    if (cause === 'group') ui.state.activeGroupId = 'B';
    const target = cause === 'body' ? { ...after, body: '' } : cause === 'anchor' ? { ...after, seq: 999 } :
      cause === 'foreign' ? { ...after, groupId: 'B' } : after;
    await ui.request('Diff')(cause === 'conflict' ? null : { diff: { ...diff, after: target } }, cause === 'version' ? 8 : 7);
    assert.equal(ui.state.stack.length, 0, cause);
    assert.doesNotMatch(ui.text() + JSON.stringify(ui.state.notice), /xyxy|cxcywh|边界框|private error/);
  }
  const ui = insightsUi();
  ui.click('btn-revision-impact');
  const late = ui.request('Impact');
  ui.click('btn-page-back');
  ui.click('btn-revision-graph');
  await ui.request('Graph', { direction: 'up' })({ graph: { items: [], unavailable: true } });
  const visible = ui.text();
  await late(null);
  assert.equal(ui.text(), visible);
  assert.equal(ui.state.notice, null);
});

test('M09-03 rechecks a graph covered by another page while its query was in flight', async () => {
  const ui = insightsUi();
  ui.click('btn-revision-graph');
  const late = ui.request('Graph', { direction: 'up' });
  ui.pushPage({ kind: 'manageGroup' });
  await late({ graph: { items: [{ ...item, seq: 3 }] } });
  ui.popPage();
  assert.doesNotMatch(ui.text(), /后处理/);
  await ui.request('Graph', { direction: 'up' })({ graph: { items: [] } });
  assert.match(ui.text(), /未找到直接前置/);
});
