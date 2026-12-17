import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { getWebviewHtml } from '../src/webview.mjs';
import { COLLAB_CONTEXT_PAGES_SCRIPT } from '../src/webview/collab-context-pages.mjs';
import { COLLAB_CORE_SCRIPT } from '../src/webview/collab-core-script.mjs';

test('concurrent Webview retries keep the original waiter and reject changed payloads', async () => {
  const sent = [];
  const { sendCollab, pendingRequests } = new Script(COLLAB_CORE_SCRIPT +
    "\ncurrentViewId = 'v1'; ({ sendCollab, pendingRequests })").runInNewContext({
    vscode: { postMessage: (/** @type {unknown} */ message) => sent.push(message) }
  });
  const options = { requestId: 'same' };
  const first = sendCollab('collab.createGroup', { name: 'A' }, options);
  const second = sendCollab('collab.createGroup', { name: 'A' }, options);
  assert.equal(first, second);
  const conflict = await sendCollab('collab.createGroup', { name: 'B' }, options);
  assert.equal(conflict.error.code, 'IDEMPOTENCY_MISMATCH');
  assert.equal(sent.length, 1);
  pendingRequests.get('same').resolve({ ok: true });
  assert.ok((await first).ok);
});

/** @param {'success' | 'conflict' | 'unrecorded' | 'replacement'} scenario */
function restorePage(scenario) {
  /** @type {Map<string, () => Promise<void>>} */
  const clicks = new Map();
  const element = () => ({
    id: '', append() {}, setAttribute() {},
    addEventListener(/** @type {string} */ event, /** @type {() => Promise<void>} */ fn) {
      if (event === 'click') clicks.set(this.id, fn);
    }
  });
  const page = { sessionId: 's1', preview: {
    warnings: scenario === 'replacement' ? [{ kind: 'subject_pending_update', message: '新版未纳入' }] : [],
    previewId: 'p1', sessionId: 's1', digest: 'd'.repeat(64), epoch: 2,
    stateRevision: 7, includedSeqs: [], omissions: [], text: 'restore', byteLength: 7
  }};
  const contextState = { epoch: 2, needsRestore: true };
  const parent = { kind: 'sessionDetail', detail: { session: { id: 's1' } }, contextState };
  const state = { stateRevision: 7, stack: [{ page: parent }, { page }] };
  const seen = { confirmations: 0, title: '', refreshes: 0 };
  const render = new Script(COLLAB_CONTEXT_PAGES_SCRIPT + '\nrenderRestorePreviewPage')
    .runInNewContext({
      state, element, section: element, pageHeader: element, collabMain: element(),
      nextRequestId: () => 'req', popPage: () => state.stack.pop(),
      setNotice(/** @type {string} */ kind, /** @type {string} */ title) { seen.title = title; },
      renderWorkspace() { clicks.clear(); render(page); },
      sendCollab(/** @type {string} */ type, /** @type {unknown} */ payload,
        /** @type {{expectedStateRevision: number}} */ options) {
        if (type === 'collab.restorePreview') {
          assert.equal(JSON.stringify(payload), '{"sessionId":"s1"}');
          seen.refreshes++;
          return { ok: true, stateRevision: 9, data: { digest: 'e'.repeat(64), includedSeqs: [2], warnings: [] } };
        }
        if (type === 'collab.copyRestore') {
          if (scenario === 'unrecorded') return { ok: false, error: { clipboardWritten: true, outcome: 'unknown' } };
          return { ok: true, stateRevision: 8 };
        }
        assert.equal(type, 'collab.confirmRestore');
        assert.equal(options.expectedStateRevision, 8);
        seen.confirmations++;
        return scenario === 'conflict' ? { ok: false, error: { code: 'CONFLICT' } } : { ok: true, stateRevision: 9 };
      }
    });
  render(page);
  return { state, contextState, clicks, seen };
}

test('replacement warning offers a fresh preview without approving the update or confirming restore', async () => {
  const { clicks, seen, state } = restorePage('replacement');
  await clicks.get('btn-refresh-restore')?.();
  assert.equal(seen.refreshes, 1);
  assert.equal(seen.confirmations, 0);
  assert.equal(state.stateRevision, 9);
  assert.equal(clicks.has('btn-refresh-restore'), false);
});

test('restore buttons use the recorded version and require a separate confirmation', async () => {
  const { state, contextState, clicks, seen } = restorePage('success');
  await clicks.get('btn-copy-restore')?.();
  assert.equal(state.stateRevision, 8);
  assert.equal(contextState.needsRestore, true);
  assert.equal(seen.confirmations, 0);
  await clicks.get('btn-confirm-restore')?.();
  assert.equal(state.stateRevision, 9);
  assert.equal(contextState.needsRestore, false);
  assert.equal(state.stack.length, 1);
});

test('an unrelated snapshot refresh cannot authorize an older restore preview', async () => {
  const { state, clicks, seen } = restorePage('conflict');
  await clicks.get('btn-copy-restore')?.();
  state.stateRevision = 10;
  await clicks.get('btn-confirm-restore')?.();
  assert.equal(seen.confirmations, 1);
  assert.equal(state.stateRevision, 10);
  assert.equal(clicks.has('btn-confirm-restore'), false);
});

test('an uncertain record write warns that the clipboard already changed', async () => {
  const { state, clicks, seen } = restorePage('unrecorded');
  await clicks.get('btn-copy-restore')?.();
  assert.match(seen.title, /已复制.*结果未知/);
  assert.equal(state.stateRevision, 7);
  assert.equal(clicks.has('btn-confirm-restore'), false);
});

test('generates a webview with a syntactically valid inline client', () => {
  const html = getWebviewHtml('testNonce');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];

  assert.equal(scripts.length, 1);
  for (const [, source] of scripts) {
    assert.doesNotThrow(
      () => new Script(source, { filename: 'generated-webview.js' })
    );
  }
});

test('keeps the webview content security policy restrictive', () => {
  const html = getWebviewHtml('testNonce');

  assert.match(html, /default-src 'none'/);
  assert.match(html, /style-src 'unsafe-inline'/);
  assert.match(html, /script-src 'nonce-testNonce'/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /\binnerHTML\b/);
});

test('renders untrusted values through text content and exposes retry', () => {
  const html = getWebviewHtml('testNonce');

  assert.match(html, /node\.textContent = text/);
  assert.match(html, /function renderUnavailable/);
  assert.match(html, /重试扫描/);
  assert.match(html, /vscode\.postMessage\(\{ type: 'ready' \}\)/);
});

test('exposes M04 three-tab sidebar without prototype demo controls or modal dialogs', () => {
  const html = getWebviewHtml('testNonce');

  assert.match(html, /data-tab="sessions"/);
  assert.match(html, /data-tab="memory"/);
  assert.match(html, /data-tab="stats"/);
  assert.match(html, /aria-live="polite"/);
  assert.doesNotMatch(html, /模拟下一轮|重置示例|选择侧栏宽度/);
  assert.doesNotMatch(html, /\bwindow\.(?:confirm|alert|prompt)\b/);
});
