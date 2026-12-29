import { collabContextPagesScript } from './webview/collab-context-pages.mjs';
import { collabCoreScript } from './webview/collab-core-script.mjs';
import { collabHandoffPagesScript } from './webview/collab-handoff-pages.mjs';
import { collabHistoryScript } from './webview/collab-history.mjs';
import { collabHomeScript } from './webview/collab-home-script.mjs';
import { collabInsightsPagesScript } from './webview/collab-insights-pages.mjs';
import { collabProposalsScript } from './webview/collab-proposals.mjs';
import { collabSessionPagesScript } from './webview/collab-session-pages.mjs';
import { collabTransferPageScript } from './webview/collab-transfer-page.mjs';
import { WEBVIEW_STYLES } from './webview/styles.mjs';
import { usageChartsScript } from './webview/usage-charts.mjs';
import { usageClientScript } from './webview/usage-script.mjs';

/**
 * Browser-side rendering remains JavaScript because it runs inside the
 * CSP-constrained Webview document rather than the extension host.
 * @param {string} nonce
 * @param {{ language?: 'zh-CN' | 'en', usageEnabled?: boolean, collaborationEnabled?: boolean }} [options]
 * @returns {string}
 */
export function getWebviewHtml(nonce, options = {}) {
  const en = options.language === 'en';
  const collaboration = options.collaborationEnabled !== false;
  const usage = options.usageEnabled !== false;
  /** @param {string} zh @param {string} english */
  const t = (zh, english) => en ? english : zh;
  const settings = t('打开 Extensor 设置', 'Open Extensor settings');
  const heading = collaboration ? t('多 Agent 协作与本地用量', 'Agent collaboration and local usage') : t('本地用量', 'Local usage');
  const noUsageHeading = collaboration ? t('多 Agent 协作', 'Agent collaboration') : t('设置', 'Settings');
  const refresh = collaboration ? t('刷新协作与用量数据', 'Refresh collaboration and usage') : t('刷新用量数据', 'Refresh usage');
  const refreshCollab = t('刷新协作数据', 'Refresh collaboration');
  const stats = t('统计', 'Statistics');
  const progress = t('进度', 'Progress');
  return `<!doctype html>
<html lang="${en ? 'en' : 'zh-CN'}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <title>Extensor</title>
  <style>${WEBVIEW_STYLES}</style>
</head>
<body data-usage="${usage}">
  <header class="toolbar">
    <div class="brand">
      <svg class="brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 19v-7m6 7V8m6 11V4m6 15v-5" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>
      <h1>Extensor<span id="module-heading" class="sr-only">${usage ? heading : noUsageHeading}</span></h1>
      ${collaboration ? '<span id="project-name"></span>' : ''}
    </div>
    <div class="actions">
      <button class="icon-button" id="refresh" type="button" title="${usage ? refresh : refreshCollab}" aria-label="${usage ? refresh : refreshCollab}"${!usage && !collaboration ? ' hidden' : ''}>
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.35 5.65" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M20 4v7h-7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button class="icon-button" id="settings" type="button" title="${settings}" aria-label="${settings}">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" stroke="currentColor" stroke-width="1.7"/><path d="M19 13.2a7.8 7.8 0 0 0 0-2.4l2-1.55-2-3.46-2.35.95a8 8 0 0 0-2.08-1.2L14.2 3h-4.4l-.37 2.54a8 8 0 0 0-2.08 1.2L5 5.79 3 9.25l2 1.55a7.8 7.8 0 0 0 0 2.4l-2 1.55 2 3.46 2.35-.95a8 8 0 0 0 2.08 1.2L9.8 21h4.4l.37-2.54a8 8 0 0 0 2.08-1.2l2.35.95 2-3.46-2-1.55Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>
      </button>
    </div>
  </header>

  ${collaboration ? `<div id="context-bar" class="context-bar"></div>

  <nav class="tabs" role="tablist" aria-label="${t('Extensor 视图', 'Extensor views')}">
    <button class="tab-button" id="tab-sessions" type="button" role="tab" data-tab="sessions" aria-selected="true" aria-controls="collab-main">${t('会话', 'Sessions')}</button>
    <button class="tab-button" id="tab-memory" type="button" role="tab" data-tab="memory" aria-selected="false" aria-controls="collab-main" tabindex="-1">${t('共享记忆', 'Shared memory')}</button>
    <button class="tab-button" id="tab-stats" type="button" role="tab" data-tab="stats" aria-selected="false" aria-controls="stats-main" tabindex="-1">${usage ? stats : progress}</button>
  </nav>

  <div id="live-status" class="sr-only" aria-live="polite"></div>
  <div id="notice-slot"></div>

  <main id="collab-main" class="content" role="tabpanel" aria-labelledby="tab-sessions"></main>` : `
  <section id="modules-off" class="section empty"${usage ? ' hidden' : ''}>
    <h2 class="empty-title">${t('协作和统计均已关闭', 'Collaboration and usage are off')}</h2>
    <p class="empty-copy">${t('在设置中启用项目协作或用量统计，随时可以单独使用其中一项。', 'Enable collaboration, usage tracking or both in settings.')}</p>
    <button class="primary-button" type="button" id="btn-enable-modules">${t('打开设置', 'Open settings')}</button>
  </section>`}

  <section id="stats-main" class="content${collaboration ? ' hidden' : ''}"${collaboration ? ' role="tabpanel" aria-labelledby="tab-stats"' : ''}>
    ${collaboration ? '<div id="collab-stats-slot"></div>' : ''}
    <div id="usage-main" class="content"${usage ? '' : ' hidden'}>
    <div class="scope-bar">
      <div class="scope-controls">
        <div class="segmented" role="group" aria-label="${t('用量范围', 'Usage scope')}">
          <button class="scope-button" type="button" data-scope="current" aria-pressed="false">${t('当前工作区', 'Current workspace')}</button>
          <button class="scope-button" type="button" data-scope="all" aria-pressed="false">${t('全局', 'All projects')}</button>
        </div>
        <div class="segmented" role="group" aria-label="${t('统计时段', 'Date range')}">
          <button class="scope-button" type="button" data-day-range="all" aria-pressed="true">${t('全部', 'All dates')}</button>
          <button class="scope-button" type="button" data-day-range="7d" aria-pressed="false">${t('近7日', 'Last 7 days')}</button>
          <button class="scope-button" type="button" data-day-range="today" aria-pressed="false">${t('今日', 'Today')}</button>
        </div>
      </div>
      <span id="scope-meta" class="scope-meta"></span>
    </div>
    <div id="content" class="content"></div>
    <div id="footer" class="footer"></div>
    </div>
  </section>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const collaborationEnabled = ${collaboration};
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

    ${collabCoreScript(en)}
    ${collaboration ? [collabHomeScript(en), collabSessionPagesScript(en), collabHandoffPagesScript(en),
      collabInsightsPagesScript(en), collabTransferPageScript(en), collabContextPagesScript(en),
      collabHistoryScript(en), collabProposalsScript(en)].join('\n') : ''}
    ${usageChartsScript(en)}
    ${usageClientScript(en)}

    function applyUsageMode(enabled) {
      usageEnabled = enabled;
      document.body?.setAttribute('data-usage', String(enabled));
      document.getElementById('usage-main').hidden = !enabled;
      document.getElementById('module-heading').textContent = enabled ? ${JSON.stringify(heading)} : ${JSON.stringify(noUsageHeading)};
      refresh.hidden = !enabled && !collaborationEnabled;
      refresh.title = enabled ? ${JSON.stringify(refresh)} : ${JSON.stringify(refreshCollab)};
      refresh.setAttribute('aria-label', refresh.title);
      if (collaborationEnabled) {
        document.getElementById('tab-stats').textContent = enabled ? ${JSON.stringify(stats)} : ${JSON.stringify(progress)};
        renderCollabStats();
      } else {
        document.getElementById('modules-off').hidden = enabled;
      }
      if (!enabled) {
        lastPayload = null;
        metricView = undefined;
        selectedUsageDay = '';
        scopeMeta.textContent = scopeMeta.title = footer.textContent = footer.title = '';
        content.replaceChildren();
        refresh.disabled = false;
      }
    }

    const openSettings = () => vscode.postMessage({ type: 'openSettings' });
    document.getElementById('settings').addEventListener('click', openSettings);
    document.getElementById('btn-enable-modules')?.addEventListener('click', openSettings);
    refresh.addEventListener('click', () => {
      if (usageEnabled || collaborationEnabled) vscode.postMessage({ type: 'refresh' });
    });
    for (const button of scopeButtons) {
      button.addEventListener('click', () => {
        if (usageEnabled) vscode.postMessage({ type: 'setScope', scope: button.dataset.scope });
      });
    }
    for (const button of dayRangeButtons) {
      button.addEventListener('click', () => {
        if (!usageEnabled) return;
        usageDateRange = button.dataset.dayRange || 'all';
        if (metricView) metricView.page = 0;
        selectedUsageDay = '';
        persistUiState();
        if (lastPayload?.ok) {
          renderData(lastPayload);
        } else {
          for (const b of dayRangeButtons) {
            b.setAttribute('aria-pressed', b.dataset.dayRange === usageDateRange ? 'true' : 'false');
          }
        }
      });
    }
    for (const button of tabButtons) {
      button.addEventListener('click', () => switchTab(button.dataset.tab));
      button.addEventListener('keydown', event => {
        const i = tabButtons.indexOf(button);
        const last = tabButtons.length - 1;
        const target = event.key === 'ArrowRight' ? (i + 1) % tabButtons.length
          : event.key === 'ArrowLeft' ? (i + last) % tabButtons.length
          : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1;
        if (target < 0) return;
        event.preventDefault();
        if (target === i) return;
        tabButtons[target].focus();
        switchTab(tabButtons[target].dataset.tab);
      });
    }

    applyUsageMode(${usage});
    restoreUiState(collaborationEnabled);

    window.addEventListener('message', event => {
      const message = event.data;
      if (!message) return;
      if (message.type === 'usageEnabled' && typeof message.enabled === 'boolean') {
        applyUsageMode(message.enabled);
        if (usageEnabled && !lastPayload) {
          setLoading(true);
          refresh.disabled = false;
        }
        return;
      }
      if (!usageEnabled && ['usageReset', 'loading', 'snapshot'].includes(message.type)) return;
      if (message.type === 'usageReset') {
        lastPayload = null;
        metricView = undefined;
        selectedUsageDay = '';
        scopeMeta.textContent = scopeMeta.title = '';
        footer.textContent = footer.title = '';
      }
      if (message.type === 'loading' || message.type === 'usageReset') {
        setLoading(true);
        // Automatic usage scans must leave manual collaboration refresh available.
        refresh.disabled = message.type === 'loading' && message.force;
        return;
      }
      if (message.type === 'snapshot') {
        lastPayload = message;
        setLoading(false);
        if (message.ok) {
          renderData(message);
        } else {
          renderUnavailable(message);
        }
        return;
      }
      if (!collaborationEnabled || message.protocol !== 1) return;
      if (message.type === 'collab.init') return initCollaboration(message);
      if (!currentViewId || message.viewId !== currentViewId) return;
      if (message.type === 'collab.refresh') return refreshCollaboration({ preserveEditing: true });
      if (message.type === 'collab.pullStatus') return applyPullStatus(message);
      if (message.type === 'collab.response') {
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
