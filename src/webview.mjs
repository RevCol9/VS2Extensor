import { COLLAB_CONTEXT_PAGES_SCRIPT } from './webview/collab-context-pages.mjs';
import { COLLAB_CORE_SCRIPT } from './webview/collab-core-script.mjs';
import { COLLAB_HANDOFF_PAGES_SCRIPT } from './webview/collab-handoff-pages.mjs';
import { COLLAB_HOME_SCRIPT } from './webview/collab-home-script.mjs';
import { COLLAB_SESSION_PAGES_SCRIPT } from './webview/collab-session-pages.mjs';
import { WEBVIEW_STYLES } from './webview/styles.mjs';
import { USAGE_CHARTS_SCRIPT } from './webview/usage-charts.mjs';
import { USAGE_CLIENT_SCRIPT } from './webview/usage-script.mjs';

/**
 * Browser-side rendering remains JavaScript because it runs inside the
 * CSP-constrained Webview document rather than the extension host.
 * @param {string} nonce
 * @returns {string}
 */
export function getWebviewHtml(nonce) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <title>Extensor</title>
  <style>${WEBVIEW_STYLES}</style>
</head>
<body>
  <header class="toolbar">
    <div>
      <div class="eyebrow">多 Agent 协作与本地用量</div>
      <h1>Extensor</h1>
    </div>
    <div class="actions">
      <button class="icon-button" id="refresh" type="button" title="刷新协作与用量数据" aria-label="刷新协作与用量数据">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.35 5.65" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M20 4v7h-7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button class="icon-button" id="settings" type="button" title="打开 Extensor 设置" aria-label="打开 Extensor 设置">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" stroke="currentColor" stroke-width="1.7"/><path d="M19 13.2a7.8 7.8 0 0 0 0-2.4l2-1.55-2-3.46-2.35.95a8 8 0 0 0-2.08-1.2L14.2 3h-4.4l-.37 2.54a8 8 0 0 0-2.08 1.2L5 5.79 3 9.25l2 1.55a7.8 7.8 0 0 0 0 2.4l-2 1.55 2 3.46 2.35-.95a8 8 0 0 0 2.08 1.2L9.8 21h4.4l.37-2.54a8 8 0 0 0 2.08-1.2l2.35.95 2-3.46-2-1.55Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>
      </button>
    </div>
  </header>

  <div id="context-bar" class="context-bar"></div>

  <nav class="tabs" role="tablist" aria-label="Extensor 视图">
    <button class="tab-button" id="tab-sessions" type="button" role="tab" data-tab="sessions" aria-selected="true">会话</button>
    <button class="tab-button" id="tab-memory" type="button" role="tab" data-tab="memory" aria-selected="false">共享记忆</button>
    <button class="tab-button" id="tab-stats" type="button" role="tab" data-tab="stats" aria-selected="false">统计</button>
  </nav>

  <div id="live-status" class="sr-only" aria-live="polite"></div>
  <div id="notice-slot"></div>

  <main id="collab-main" class="content"></main>

  <section id="stats-main" class="content hidden">
    <div id="collab-stats-slot"></div>
    <div class="scope-bar">
      <div class="scope-controls">
        <div class="segmented" role="group" aria-label="用量范围">
          <button class="scope-button" type="button" data-scope="current" aria-pressed="false">当前工作区</button>
          <button class="scope-button" type="button" data-scope="all" aria-pressed="false">全局</button>
        </div>
        <div class="segmented" role="group" aria-label="统计时段">
          <button class="scope-button" type="button" data-day-range="all" aria-pressed="true">全部</button>
          <button class="scope-button" type="button" data-day-range="7d" aria-pressed="false">近7日</button>
          <button class="scope-button" type="button" data-day-range="today" aria-pressed="false">今日</button>
        </div>
      </div>
      <span id="scope-meta" class="scope-meta"></span>
    </div>
    <div id="content" class="content">
      <div class="loading"><span class="spinner"></span><span>正在扫描本地用量...</span></div>
    </div>
    <div id="footer" class="footer"></div>
  </section>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const content = document.getElementById('content');
    const footer = document.getElementById('footer');
    const refresh = document.getElementById('refresh');
    const scopeMeta = document.getElementById('scope-meta');
    const scopeButtons = Array.from(document.querySelectorAll('.scope-button[data-scope]'));
    const dayRangeButtons = Array.from(document.querySelectorAll('.scope-button[data-day-range]'));
    const tabButtons = Array.from(document.querySelectorAll('.tab-button'));
    const contextBar = document.getElementById('context-bar');
    const noticeSlot = document.getElementById('notice-slot');
    const liveStatus = document.getElementById('live-status');
    const collabMain = document.getElementById('collab-main');
    const statsMain = document.getElementById('stats-main');
    const collabStatsSlot = document.getElementById('collab-stats-slot');

    ${COLLAB_CORE_SCRIPT}
    ${COLLAB_HOME_SCRIPT}
    ${COLLAB_SESSION_PAGES_SCRIPT}
    ${COLLAB_HANDOFF_PAGES_SCRIPT}
    ${COLLAB_CONTEXT_PAGES_SCRIPT}
    ${USAGE_CHARTS_SCRIPT}
    ${USAGE_CLIENT_SCRIPT}

    document.getElementById('settings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
    refresh.addEventListener('click', () => {
      vscode.postMessage({ type: 'refresh' });
      if (currentViewId) void refreshCollaboration();
    });
    for (const button of scopeButtons) {
      button.addEventListener('click', () => vscode.postMessage({ type: 'setScope', scope: button.dataset.scope }));
    }
    for (const button of dayRangeButtons) {
      button.addEventListener('click', () => {
        usageDateRange = button.dataset.dayRange || 'all';
        selectedUsageDay = '';
        persistUiState();
        if (lastGoodPayload && lastGoodPayload.ok) {
          renderData(lastGoodPayload, lastPayload && !lastPayload.ok ? lastPayload : null);
        } else {
          for (const b of dayRangeButtons) {
            b.setAttribute('aria-pressed', b.dataset.dayRange === usageDateRange ? 'true' : 'false');
          }
        }
      });
    }
    for (const button of tabButtons) {
      button.addEventListener('click', () => switchTab(button.dataset.tab));
    }

    restoreUiState();

    window.addEventListener('message', event => {
      const message = event.data;
      if (!message) return;
      if (message.type === 'loading') return setLoading(true);
      if (message.type === 'snapshot') {
        lastPayload = message;
        setLoading(false);
        if (message.ok) {
          lastGoodPayload = message;
          renderData(message);
        } else {
          renderUnavailable(message);
        }
        return;
      }
      if (message.type === 'collab.init' && message.protocol === 1) {
        currentViewId = message.viewId;
        state.context = message.context;
        if (message.context.status !== 'ready') {
          state.stack = [];
          state.draftDirty = false;
          state.pendingSwitch = null;
          state.groups = [];
          state.independentSessions = [];
          state.activeGroup = undefined;
          state.activeGroupId = undefined;
          state.revisions = [];
          updateTabCounts();
          renderWorkspace();
          return;
        }
        const savedGroup = state.activeGroupByRoot[message.context.selectedRootId || 'default'];
        if (savedGroup) state.activeGroupId = savedGroup;
        if (!state.draftDirty) state.stack = [];
        void refreshCollaboration({ preserveEditing: true });
        return;
      }
      if (message.type === 'collab.response' && message.protocol === 1) {
        if (message.viewId !== currentViewId) return;
        const waiter = pendingRequests.get(message.requestId);
        if (!waiter || waiter.viewId !== currentViewId) return;
        pendingRequests.delete(message.requestId);
        waiter.resolve(message);
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
