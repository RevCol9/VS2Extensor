import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { getWebviewHtml } from '../src/webview.mjs';
import { summarizeRecords } from '../src/summary';

/** @param {Parameters<typeof getWebviewHtml>[1]} options @param {string} [savedTab] */
function open(options, savedTab = 'sessions') {
  const html = getWebviewHtml('nonce', options);
  const source = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(source);
  class Node {
    id = '';
    tagName = '';
    value = '';
    textContent = '';
    hidden = false;
    style = {};
    classList = { add() {}, remove() {} };
    handlers = new Map();
    attrs = new Map();
    dataset = { tab: '', dayRange: '' };
    /** @type {Node[]} */
    childNodes = [];
    /** @returns {Node[]} */
    all() { return [this, ...this.childNodes.flatMap(n => n.all())]; }
    get text() { return this.all().map(n => n.textContent).filter(Boolean).join(' '); }
    /** @param {...Node} children */
    append(...children) { this.childNodes.push(...children); }
    /** @param {...Node} children */
    replaceChildren(...children) { this.childNodes = children; }
    /** @param {string} key @param {string} value */
    setAttribute(key, value) { this.attrs.set(key, value); }
    /** @param {string} key @param {Function} fn */
    addEventListener(key, fn) { this.handlers.set(key, fn); }
    focus() { document.activeElement = this; }
  }
  const body = new Node();
  const header = html.split('<script')[0];
  for (const [, id] of header.matchAll(/ id="([^"]+)"/g)) {
    const node = new Node();
    node.id = id;
    if (id.startsWith('tab-')) node.dataset.tab = id.slice(4);
    body.append(node);
  }
  for (const [, range] of header.matchAll(/ data-day-range="([^"]+)"/g)) {
    const node = new Node();
    node.id = 'show-' + range;
    node.dataset.dayRange = range;
    body.append(node);
  }
  /** @param {string} id */
  const get = id => body.all().find(n => n.id === id);
  const document = {
    body, activeElement: body, createElement: (/** @type {string} */ tagName) => Object.assign(new Node(), { tagName }),
    createElementNS: () => new Node(), getElementById: get,
    querySelector: () => null,
    querySelectorAll: (/** @type {string} */ key) => key === '.tab-button' ? body.childNodes.filter(n => n.dataset.tab) :
      key === '.scope-button[data-day-range]' ? body.childNodes.filter(n => n.dataset.dayRange) : []
  };
  const listeners = new Map();
  /** @type {Array<{type: string, requestId?: string, payload?: object}>} */
  const messages = [];
  new Script(source).runInNewContext({
    document, setTimeout, clearTimeout, crypto,
    window: { addEventListener: listeners.set.bind(listeners), scrollTo() {} },
    acquireVsCodeApi: () => ({
      getState: () => ({ tab: savedTab }), setState() {},
      postMessage(/** @type {typeof messages[number]} */ msg) { messages.push(structuredClone(msg)); }
    })
  });
  /** @param {object} data */
  const receive = data => listeners.get('message')({ data });
  return { html, header, document, messages, get, receive };
}

const now = new Date(2026, 11, 29, 12).getTime();
const request = {
  timestampMs: now, agent: 'codex', projectName: 'Library', model: 'Test model',
  inputTokens: 100, cacheReadTokens: 300, outputTokens: 50, status: /** @type {const} */ ('ok')
};

/** @param {Parameters<typeof summarizeRecords>[0]} records */
function usageSnapshot(records) {
  return { type: 'snapshot', ok: true, scope: 'all', providers: [], data: summarizeRecords(records, { now }) };
}

test('usage cards expose precise totals, switch the open detail and return focus without a scan', () => {
  const ui = open({ collaborationEnabled: false });
  ui.receive(usageSnapshot([request, { ...request, inputTokens: 12500, cacheReadTokens: 0, status: 'error' }]));
  for (const [key, label] of [['requests', '请求数'], ['tokens', 'Token 总量'], ['cache', '缓存复用'], ['errors', '错误率']]) {
    const button = ui.get('metric-' + key);
    assert.equal(button?.tagName, 'button');
    assert.equal(button?.attrs.get('aria-expanded'), 'false');
    assert.equal(button?.attrs.get('aria-controls'), 'metric-detail');
    button?.handlers.get('click')();
    assert.equal(ui.get('metric-detail')?.hidden, false);
    assert.ok(ui.get('metric-detail-title')?.text.includes(label));
    assert.equal(ui.document.activeElement.id, 'metric-detail-title');
    assert.equal(ui.get('content')?.all().filter(node => node.attrs.get('aria-expanded') === 'true' &&
      node.attrs.get('aria-controls') === 'metric-detail').length, 1);
    const detail = ui.get('metric-detail')?.text ?? '';
    if (key === 'tokens') assert.match(detail, /13,000.*12,600.*300.*100/);
    if (key === 'cache') assert.match(detail, /2\.3%.*300.*12,900/);
    if (key === 'errors') assert.match(detail, /50\.0%.*1 \/ 2/);
  }
  ui.get('metric-detail')?.handlers.get('keydown')({ key: 'Escape', preventDefault() {} });
  assert.equal(ui.document.activeElement.id, 'metric-errors');
  assert.equal(ui.get('metric-detail')?.hidden, true);
  assert.equal(ui.get('metric-errors')?.attrs.get('aria-expanded'), 'false');
  ui.get('metric-cache')?.handlers.get('click')();
  ui.get('metric-close')?.handlers.get('click')();
  assert.equal(ui.document.activeElement.id, 'metric-cache');
  assert.deepEqual(ui.messages, [{ type: 'ready' }]);
});

test('metric breakdowns follow sources, models, projects and dates and stay local on refresh', () => {
  const ui = open({ language: 'en', collaborationEnabled: false });
  const snapshot = usageSnapshot([request, { ...request, agent: 'claude-code', projectName: 'Archive', model: '<b>archived</b>',
    timestampMs: now - 12 * 86400000, status: 'error', inputTokens: 0, cacheReadTokens: 0 }]);
  ui.receive(snapshot);
  const rows = () => ui.get('metric-rows')?.text ?? '';
  ui.get('metric-errors')?.handlers.get('click')();
  assert.match(rows(), /Claude Code.*100\.0%.*1 \/ 1.*Codex.*0\.0%.*0 \/ 1/);
  ui.get('metric-by-model')?.handlers.get('click')();
  assert.match(rows(), /<b>archived<\/b>.*Test model/);
  assert.equal(ui.document.activeElement.id, 'metric-by-model');
  ui.get('metric-by-project')?.handlers.get('click')();
  assert.match(rows(), /Archive.*Library/);
  ui.get('metric-cache')?.handlers.get('click')();
  assert.match(rows(), /Library.*75\.0%.*Archive.*Unknown/);
  ui.get('show-7d')?.handlers.get('click')();
  assert.doesNotMatch(rows(), /Archive/);
  assert.match(rows(), /Library.*300.*400/);
  ui.get('metric-by-time')?.handlers.get('click')();
  assert.match(rows(), /2026-12-29/);
  ui.get('show-today')?.handlers.get('click')();
  assert.match(rows(), /12:00/);
  ui.receive(usageSnapshot([{ ...request, cacheReadTokens: 100 }]));
  assert.match(rows(), /12:00.*50\.0%/);
  assert.equal(ui.get('metric-by-time')?.attrs.get('aria-pressed'), 'true');
  ui.receive({ type: 'usageReset' });
  assert.equal(ui.get('metric-detail'), undefined);
  ui.receive(snapshot);
  assert.equal(ui.get('metric-detail')?.hidden, true);
  assert.deepEqual(ui.messages, [{ type: 'ready' }]);
});

test('error details distinguish aborted requests and show failures older than the sparkline', () => {
  const ui = open({ collaborationEnabled: false });
  const records = Array.from({ length: 15 }, (_, i) => ({ ...request, timestampMs: now - i * 86400000 }));
  const failure = { ...request, status: /** @type {const} */ ('error'), model: '模型甲',
    timestampMs: now - 15 * 86400000, error: 'private failure', projectPath: '/redacted/path' };
  ui.receive(usageSnapshot([...records, failure, { ...failure, timestampMs: 0, model: '模型乙', aborted: true }]));
  ui.get('metric-errors')?.handlers.get('click')();
  const detail = () => ui.get('metric-detail')?.text ?? '';
  assert.match(detail(), /11\.8%.*2 \/ 17.*中断关联 1.*其他失败 1/);
  assert.match(detail(), /14 个有记录日/);
  assert.match(ui.get('metric-failures')?.text ?? '', /模型甲.*模型乙.*中断/);
  assert.doesNotMatch(detail(), /private failure|redacted/);
  ui.get('metric-by-time')?.handlers.get('click')();
  assert.equal(ui.get('metric-rows')?.childNodes.length, 8);
  assert.doesNotMatch(ui.get('metric-rows')?.text ?? '', /2026-12-14/);
  ui.get('metric-next')?.handlers.get('click')();
  assert.match(ui.get('metric-rows')?.text ?? '', /2026-12-14.*100\.0%.*1 \/ 1/);
  ui.get('metric-next')?.handlers.get('click')();
  assert.match(ui.get('metric-rows')?.text ?? '', /更早或时间未知.*100\.0%.*1 \/ 1.*中断关联 1/);
  ui.get('metric-previous')?.handlers.get('click')();
  assert.match(ui.get('metric-rows')?.text ?? '', /2026-12-14/);
  ui.get('show-today')?.handlers.get('click')();
  assert.doesNotMatch(detail(), /模型甲|模型乙|中断关联 1|14 个有记录日/);
  assert.equal(ui.get('metric-next'), undefined);
  ui.receive({ type: 'usageEnabled', enabled: false });
  assert.equal(ui.get('metric-detail'), undefined);
});

test('Usage alone ignores a saved memory tab and collaboration messages, and can be disabled and reopened', () => {
  const ui = open({ collaborationEnabled: false }, 'memory');
  assert.doesNotMatch(ui.header, /id="(?:tab-sessions|tab-memory|context-bar|collab-main)"/);
  assert.equal(ui.get('usage-main')?.hidden, false);
  ui.receive({ type: 'collab.init', protocol: 1, viewId: 'old', context: { status: 'ready', roots: [] } });
  assert.deepEqual(ui.messages, [{ type: 'ready' }]);
  ui.receive({ type: 'usageEnabled', enabled: false });
  assert.equal(ui.get('usage-main')?.hidden, true);
  assert.equal(ui.get('modules-off')?.hidden, false);
  assert.equal(ui.get('refresh')?.hidden, true);
  ui.receive({ type: 'snapshot', ok: true });
  ui.get('btn-enable-modules')?.handlers.get('click')();
  assert.deepEqual(ui.messages.at(-1), { type: 'openSettings' });
  ui.receive({ type: 'usageEnabled', enabled: true });
  assert.equal(ui.get('usage-main')?.hidden, false);
  assert.equal(ui.get('modules-off')?.hidden, true);
});

test('English collaboration keeps group data and an unsaved form intact across live usage changes', async () => {
  const ui = open({ language: 'en', usageEnabled: false });
  assert.match(ui.header, /<html lang="en">/);
  assert.equal(ui.get('tab-stats')?.textContent, 'Progress');
  assert.equal(ui.get('usage-main')?.hidden, true);
  const context = { status: 'ready', selectedRootId: 'root', roots: [] };
  ui.receive({ type: 'collab.init', protocol: 1, viewId: 'view', context });
  const request = ui.messages.at(-1);
  assert.equal(request?.type, 'collab.snapshot');
  ui.receive({ type: 'collab.response', protocol: 1, viewId: 'view', requestId: request?.requestId,
    ok: true, stateRevision: 0, data: { context, groups: [], independentSessions: [] } });
  await setImmediate();
  const button = ui.get('btn-empty-create-group');
  assert.equal(button?.textContent, 'Create group');
  button?.handlers.get('click')();
  const form = ui.get('collab-main')?.all().find(n => n.handlers.has('submit'));
  const input = form?.all().find(n => n.handlers.has('input'));
  assert.ok(form && input);
  assert.ok(form.all().some(n => n.textContent === 'Group name'));
  input.value = '共享记忆';
  input.handlers.get('input')();
  ui.receive({ type: 'usageEnabled', enabled: true });
  assert.equal(ui.get('tab-stats')?.textContent, 'Statistics');
  ui.receive({ type: 'usageEnabled', enabled: false });
  assert.equal(ui.get('collab-main')?.all().find(n => n.handlers.has('input')), input);
  void form.handlers.get('submit')({ preventDefault() {} });
  assert.deepEqual(ui.messages.at(-1)?.payload, { name: '共享记忆' });
});

test('English sidebar provides keyboard tab navigation and an accessible all-off state', () => {
  const off = open({ language: 'en', usageEnabled: false, collaborationEnabled: false }, 'stats');
  assert.equal(off.get('modules-off')?.hidden, false);
  assert.equal(off.get('refresh')?.hidden, true);
  assert.match(off.header, />Open settings<\/button>/);
  const ui = open({ language: 'en' });
  assert.match(ui.html, /script-src 'nonce-nonce'/);
  assert.doesNotMatch(ui.html, /\binnerHTML\b|https?:\/\//);
  ui.get('tab-sessions')?.handlers.get('keydown')({ key: 'ArrowLeft', preventDefault() {} });
  assert.equal(ui.document.activeElement.id, 'tab-stats');
  assert.equal(ui.get('tab-stats')?.attrs.get('aria-selected'), 'true');
  ui.get('tab-stats')?.handlers.get('keydown')({ key: 'Home', preventDefault() {} });
  assert.equal(ui.document.activeElement.id, 'tab-sessions');
  assert.equal(ui.get('tab-sessions')?.attrs.get('aria-selected'), 'true');
});

test('English statistics use singular and plural counts without changing model names', () => {
  const ui = open({ language: 'en', collaborationEnabled: false });
  for (const totalRequests of [1, 2]) {
    ui.receive({ type: 'snapshot', ok: true, scope: 'current', workspaceCount: 1, durationMs: 10,
      providers: [{ label: 'Codex', status: 'ok', recordCount: totalRequests }], data: {
        totalRequests, totalTokens: 15, totalErrors: 0, inputTokens: 10, cacheReadTokens: 0, outputTokens: 5,
        cacheHitRate: 0, errorRate: 0, days: [], recent: [], sources: [],
        models: [{ model: '共享记忆', requests: totalRequests, tokens: 15 }]
      } });
    assert.equal(ui.get('scope-meta')?.textContent, '1 workspace · ' + (totalRequests === 1 ? '1 record' : '2 records'));
    assert.ok(ui.get('content')?.all().some(n => n.textContent === '共享记忆'));
    assert.match(ui.get('footer')?.textContent || '', /1 source\b/);
  }
});
