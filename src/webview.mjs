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
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 12px;
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      overflow-x: hidden;
      overflow-wrap: anywhere;
    }
    @media (max-width: 270px) { body { padding: 8px; } }
    button, input, select, textarea { font: inherit; color: inherit; }
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    .toolbar { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
    .eyebrow { color: var(--vscode-descriptionForeground); font-size: 10px; letter-spacing: .08em; text-transform: uppercase; }
    h1 { margin: 2px 0 0; font-size: 16px; line-height: 1.25; font-weight: 600; }
    h2 { margin: 0; font-size: 13px; line-height: 1.3; font-weight: 600; }
    h2:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; border-radius: 3px; }
    .actions { display: flex; gap: 4px; flex: 0 0 auto; }
    .icon-button {
      min-width: 28px;
      min-height: 28px;
      width: 28px;
      height: 28px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1px solid transparent;
      border-radius: 5px;
      color: var(--vscode-icon-foreground);
      background: transparent;
      cursor: pointer;
    }
    .icon-button:hover { background: var(--vscode-toolbar-hoverBackground); border-color: var(--vscode-toolbar-hoverOutline); }
    .icon-button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .icon-button[disabled] { opacity: .5; cursor: default; }
    .icon-button svg { width: 16px; height: 16px; }
    .context-bar { display: grid; gap: 6px; margin-bottom: 10px; }
    .context-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
    .select-input, .text-input, .textarea-input {
      width: 100%;
      min-height: 28px;
      padding: 5px 8px;
      border: 1px solid var(--vscode-input-border, var(--vscode-widget-border));
      border-radius: 4px;
      color: var(--vscode-input-foreground, var(--vscode-foreground));
      background: var(--vscode-input-background, var(--vscode-editor-background));
    }
    .select-input { flex: 1 1 120px; min-width: 0; }
    .textarea-input { min-height: 76px; resize: vertical; line-height: 1.45; }
    .select-input:focus-visible, .text-input:focus-visible, .textarea-input:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 0;
    }
    .tabs {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 4px;
      margin-bottom: 12px;
      border-bottom: 1px solid var(--vscode-widget-border);
      padding-bottom: 6px;
    }
    .tab-button {
      min-height: 28px;
      padding: 4px 6px;
      border: 1px solid transparent;
      border-radius: 4px;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tab-button:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-foreground); }
    .tab-button[aria-selected="true"] {
      color: var(--vscode-foreground);
      font-weight: 600;
      border-color: var(--vscode-widget-border);
      background: var(--vscode-editor-background);
    }
    .tab-button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .content { display: grid; gap: 12px; }
    .hidden { display: none !important; }
    .banner {
      padding: 8px 10px;
      border: 1px solid var(--vscode-widget-border);
      border-radius: 6px;
      background: var(--vscode-editor-background);
      font-size: 11px;
      line-height: 1.45;
      display: grid;
      gap: 6px;
    }
    .banner.warn { border-color: var(--vscode-editorWarning-foreground); }
    .banner.error { border-color: var(--vscode-errorForeground); }
    .banner.ok { border-color: var(--vscode-testing-iconPassed); }
    .banner-title { font-weight: 600; }
    .card, .section {
      min-width: 0;
      border: 1px solid var(--vscode-widget-border);
      border-radius: 6px;
      background: var(--vscode-editor-background);
      overflow: hidden;
    }
    .card-body { padding: 10px; display: grid; gap: 8px; }
    .section-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 8px 10px;
      border-bottom: 1px solid var(--vscode-widget-border);
    }
    .section-title { font-size: 12px; font-weight: 600; }
    .section-note { color: var(--vscode-descriptionForeground); font-size: 10px; }
    .row-list { display: grid; }
    .list-row {
      display: grid;
      gap: 4px;
      width: 100%;
      padding: 8px 10px;
      border: 0;
      border-bottom: 1px solid var(--vscode-widget-border);
      background: transparent;
      text-align: left;
      cursor: pointer;
    }
    .list-row:last-child { border-bottom: 0; }
    .list-row:hover { background: var(--vscode-list-hoverBackground); }
    .list-row:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .row-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 8px; min-width: 0; }
    .row-title { font-size: 12px; font-weight: 600; min-width: 0; word-break: break-word; }
    .row-sub { color: var(--vscode-descriptionForeground); font-size: 11px; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 8px; }
    .tag {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border: 1px solid var(--vscode-widget-border);
      border-radius: 999px;
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
      white-space: nowrap;
    }
    .tag.critical { border-color: var(--vscode-editorWarning-foreground); color: var(--vscode-editorWarning-foreground); }
    .tag.ok { border-color: var(--vscode-testing-iconPassed); color: var(--vscode-testing-iconPassed); }
    .tag.error { border-color: var(--vscode-errorForeground); color: var(--vscode-errorForeground); }
    .btn-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .primary-button, .secondary-button, .link-button {
      min-height: 28px;
      padding: 4px 10px;
      border-radius: 4px;
      font-size: 11px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
    }
    .primary-button {
      border: 1px solid transparent;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
    }
    .primary-button:hover { background: var(--vscode-button-hoverBackground); }
    .primary-button.full { width: 100%; }
    .secondary-button {
      border: 1px solid var(--vscode-widget-border);
      color: var(--vscode-foreground);
      background: transparent;
    }
    .secondary-button:hover { background: var(--vscode-toolbar-hoverBackground); }
    .secondary-button.danger { border-color: var(--vscode-errorForeground); color: var(--vscode-errorForeground); }
    .link-button {
      min-height: 24px;
      padding: 2px 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--vscode-textLink-foreground);
    }
    .link-button:hover { text-decoration: underline; }
    .primary-button:focus-visible, .secondary-button:focus-visible, .link-button:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 1px;
    }
    .primary-button[disabled], .secondary-button[disabled], .link-button[disabled] { opacity: .5; cursor: default; }
    .page-header { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
    .field { display: grid; gap: 4px; }
    .field-label { font-size: 11px; font-weight: 600; }
    .field-hint { color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.4; }
    .check-grid { display: flex; flex-wrap: wrap; gap: 6px 10px; }
    .check-item { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; min-height: 24px; cursor: pointer; }
    .check-row {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      align-items: flex-start;
      gap: 8px;
      padding: 8px 10px;
      border-bottom: 1px solid var(--vscode-widget-border);
      cursor: pointer;
    }
    .check-row:last-child { border-bottom: 0; }
    .pre-box {
      margin: 0;
      padding: 8px;
      border: 1px solid var(--vscode-widget-border);
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background);
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
      line-height: 1.45;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 260px;
      overflow: auto;
    }
    .filter-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .scope-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
    .segmented { display: inline-flex; min-width: 0; border: 1px solid var(--vscode-widget-border); border-radius: 5px; overflow: hidden; }
    .scope-button {
      min-width: 64px;
      height: 26px;
      padding: 0 8px;
      border: 0;
      border-right: 1px solid var(--vscode-widget-border);
      color: var(--vscode-foreground);
      background: transparent;
      font-size: 10px;
      cursor: pointer;
    }
    .scope-button:last-child { border-right: 0; }
    .scope-button:hover { background: var(--vscode-toolbar-hoverBackground); }
    .scope-button[aria-pressed="true"] { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    .scope-button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .scope-button[disabled] { opacity: .5; cursor: default; }
    .scope-meta { min-width: 0; color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .metric-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .metric {
      min-width: 0;
      padding: 9px 10px;
      border: 1px solid var(--vscode-widget-border);
      border-radius: 6px;
      background: var(--vscode-editor-background);
    }
    .metric-label { color: var(--vscode-descriptionForeground); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .metric-value { margin-top: 3px; font-size: 17px; line-height: 1.2; font-weight: 600; font-variant-numeric: tabular-nums; }
    .metric-detail { margin-top: 2px; color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .provider-list, .agent-list { display: grid; }
    .provider-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
      min-width: 0;
      padding: 7px 10px;
      border-bottom: 1px solid var(--vscode-widget-border);
    }
    .provider-row:last-child { border-bottom: 0; }
    .provider-main { min-width: 0; }
    .provider-title { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .provider-dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; background: var(--vscode-testing-iconPassed); }
    .provider-row.warning .provider-dot { background: var(--vscode-editorWarning-foreground); }
    .provider-row.error .provider-dot { background: var(--vscode-testing-iconFailed); }
    .provider-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; font-weight: 600; }
    .provider-detail { margin-top: 2px; color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .provider-state { color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; }
    .provider-row.warning .provider-state { color: var(--vscode-editorWarning-foreground); }
    .provider-row.error .provider-state { color: var(--vscode-errorForeground); }
    .agent-row { min-width: 0; padding: 8px 10px; border-bottom: 1px solid var(--vscode-widget-border); }
    .agent-row:last-child { border-bottom: 0; }
    .agent-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; min-width: 0; }
    .agent-name-wrap { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .agent-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; font-weight: 600; }
    .agent-share { color: var(--vscode-descriptionForeground); font-size: 10px; font-variant-numeric: tabular-nums; }
    .agent-track { height: 4px; margin-top: 6px; overflow: hidden; border-radius: 2px; background: var(--vscode-progressBar-background); opacity: .55; }
    .agent-fill { height: 100%; min-width: 2px; border-radius: 2px; background: var(--vscode-charts-blue); }
    .agent-detail { margin-top: 4px; color: var(--vscode-descriptionForeground); font-size: 10px; font-variant-numeric: tabular-nums; }
    .source-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--vscode-charts-blue); flex: 0 0 auto; }
    .source-dot.cli, .agent-fill.cli { background: var(--vscode-charts-green); }
    .source-dot.codex, .agent-fill.codex, .source-dot.t3, .agent-fill.t3 { background: var(--vscode-charts-yellow); }
    .source-dot.claude-code, .agent-fill.claude-code, .source-dot.orca, .agent-fill.orca { background: var(--vscode-charts-orange); }
    .source-dot.acp, .agent-fill.acp { background: var(--vscode-charts-purple); }
    .chart { display: flex; align-items: flex-end; gap: 3px; height: 72px; padding: 10px; }
    .bar-wrap { display: flex; flex: 1 1 0; min-width: 2px; height: 100%; align-items: flex-end; }
    .bar { width: 100%; min-height: 3px; border-radius: 2px 2px 0 0; background: var(--vscode-charts-blue); opacity: .82; }
    .bar:hover { opacity: 1; }
    .table-wrap { overflow: auto; max-height: 220px; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { padding: 6px 8px; border-bottom: 1px solid var(--vscode-widget-border); text-align: left; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    th { position: sticky; top: 0; z-index: 1; color: var(--vscode-descriptionForeground); background: var(--vscode-editor-background); font-weight: 500; }
    tr:last-child td { border-bottom: 0; }
    .numeric { text-align: right; font-variant-numeric: tabular-nums; }
    .status { display: inline-flex; align-items: center; gap: 4px; }
    .status::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--vscode-testing-iconPassed); }
    .status.error::before { background: var(--vscode-testing-iconFailed); }
    .empty { padding: 14px 12px; text-align: left; display: grid; gap: 8px; }
    .empty-title { margin: 0; font-size: 13px; font-weight: 600; }
    .empty-copy { margin: 0; color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.5; }
    .empty-actions { display: flex; flex-wrap: wrap; gap: 6px; }
    .path { padding: 6px 7px; border-radius: 4px; color: var(--vscode-descriptionForeground); background: var(--vscode-textCodeBlock-background); font-family: var(--vscode-editor-font-family); font-size: 10px; word-break: break-all; }
    .footer { margin-top: 10px; color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.45; word-break: break-word; }
    .loading { display: flex; align-items: center; gap: 8px; padding: 10px 2px; color: var(--vscode-descriptionForeground); font-size: 11px; }
    .spinner { width: 12px; height: 12px; border: 1.5px solid var(--vscode-progressBar-background); border-right-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
  </style>
</head>
<body>
  <header class="toolbar">
    <div>
      <div class="eyebrow">Multi-agent collaboration &amp; usage</div>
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
      <div class="segmented" role="group" aria-label="用量范围">
        <button class="scope-button" type="button" data-scope="current" aria-pressed="false">Workspace</button>
        <button class="scope-button" type="button" data-scope="all" aria-pressed="false">All</button>
      </div>
      <span id="scope-meta" class="scope-meta"></span>
    </div>
    <div id="content" class="content">
      <div class="loading"><span class="spinner"></span><span>Scanning local usage...</span></div>
    </div>
    <div id="footer" class="footer"></div>
  </section>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const TOPICS = [
      { id: 'model', label: '模型设计' },
      { id: 'api', label: '接口协议' },
      { id: 'implementation', label: '工程实现' },
      { id: 'test', label: '测试验证' },
      { id: 'data', label: '数据实验' }
    ];
    const AGENTS = ['Antigravity', 'Codex', 'Claude Code', 'Gemini CLI', '其他'];

    const content = document.getElementById('content');
    const footer = document.getElementById('footer');
    const refresh = document.getElementById('refresh');
    const scopeMeta = document.getElementById('scope-meta');
    const scopeButtons = Array.from(document.querySelectorAll('.scope-button'));
    const tabButtons = Array.from(document.querySelectorAll('.tab-button'));
    const contextBar = document.getElementById('context-bar');
    const noticeSlot = document.getElementById('notice-slot');
    const liveStatus = document.getElementById('live-status');
    const collabMain = document.getElementById('collab-main');
    const statsMain = document.getElementById('stats-main');
    const collabStatsSlot = document.getElementById('collab-stats-slot');

    let lastPayload = null;
    let currentViewId = '';
    let requestCounter = 0;
    const pendingRequests = new Map();

    const state = {
      tab: 'sessions',
      context: { status: 'no_project', roots: [] },
      stateRevision: 0,
      groups: [],
      nextGroupCursor: undefined,
      independentSessions: [],
      nextIndependentCursor: undefined,
      activeGroupId: undefined,
      activeGroup: undefined,
      revisions: [],
      revisionsCursor: undefined,
      revisionsFilter: 'active',
      revisionsTopic: 'all',
      collabLoading: false,
      notice: null,
      stack: [],
      draftDirty: false,
      pendingSwitch: null
    };

    document.getElementById('settings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
    refresh.addEventListener('click', () => {
      vscode.postMessage({ type: 'refresh' });
      if (currentViewId) void refreshCollaboration();
    });
    for (const button of scopeButtons) {
      button.addEventListener('click', () => {
        vscode.postMessage({ type: 'setScope', scope: button.dataset.scope });
      });
    }
    for (const button of tabButtons) {
      button.addEventListener('click', () => {
        switchTab(button.dataset.tab);
      });
    }

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function announce(text) {
      liveStatus.textContent = '';
      setTimeout(() => { liveStatus.textContent = text; }, 10);
    }

    function setNotice(kind, title, message) {
      state.notice = kind ? { kind, title, message } : null;
      renderNotice();
      if (title) announce(title + (message ? '：' + message : ''));
    }

    function renderNotice() {
      noticeSlot.replaceChildren();
      if (!state.notice) return;
      const box = element('div', 'banner ' + state.notice.kind);
      if (state.notice.title) box.append(element('div', 'banner-title', state.notice.title));
      if (state.notice.message) box.append(element('div', undefined, state.notice.message));
      const row = element('div', 'btn-row');
      const dismiss = element('button', 'link-button', '关闭提示');
      dismiss.type = 'button';
      dismiss.addEventListener('click', () => setNotice(null));
      row.append(dismiss);
      box.append(row);
      noticeSlot.append(box);
    }

    function nextRequestId(prefix) {
      requestCounter += 1;
      return (prefix || 'req') + '-' + Date.now() + '-' + requestCounter;
    }

    function sendCollab(type, payload, options) {
      if (!currentViewId) {
        return Promise.resolve({ ok: false, error: { code: 'INVALID_VIEW', message: '视图尚未就绪。' } });
      }
      const requestId = options?.requestId || nextRequestId('req');
      const message = {
        protocol: 1,
        type,
        requestId,
        viewId: currentViewId,
        ...(options?.expectedStateRevision !== undefined ? { expectedStateRevision: options.expectedStateRevision } : {}),
        payload: payload || {}
      };
      return new Promise(resolve => {
        pendingRequests.set(requestId, { viewId: currentViewId, resolve });
        vscode.postMessage(message);
      });
    }

    function topicLabel(id) {
      return TOPICS.find(item => item.id === id)?.label || id;
    }

    function modeLabel(mode) {
      if (mode === 'auto') return '下轮自动（当前手工）';
      if (mode === 'paused') return '暂停接收';
      return '每次确认';
    }

    function revisionStatusLabel(status) {
      if (status === 'active') return '生效中';
      if (status === 'replaced') return '已替代';
      if (status === 'withdrawn') return '已撤回';
      return '待复核';
    }

    function inboxStateLabel(itemState) {
      if (itemState === 'received') return '已接收 · 手工核实';
      if (itemState === 'paused') return '暂停接收';
      if (itemState === 'approval') return '待确认';
      return '可手工领取';
    }

    function shortId(id) {
      return id && id.length > 6 ? id.slice(-6) : String(id || '');
    }

    function compactNumber(value) {
      const number = Number(value) || 0;
      if (number < 1000) return String(number);
      if (number < 1e6) return (number / 1000).toFixed(number < 1e4 ? 1 : 0) + 'K';
      if (number < 1e9) return (number / 1e6).toFixed(number < 1e7 ? 1 : 0) + 'M';
      return (number / 1e9).toFixed(1) + 'B';
    }

    function formatPercent(value) {
      return (Math.max(0, Math.min(1, Number(value) || 0)) * 100).toFixed(1) + '%';
    }

    function formatTime(timestampMs) {
      if (!timestampMs) return 'Unknown';
      return new Date(timestampMs).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    }

    function switchTab(nextTab) {
      state.tab = nextTab;
      state.stack = [];
      state.draftDirty = false;
      state.pendingSwitch = null;
      for (const button of tabButtons) {
        button.setAttribute('aria-selected', button.dataset.tab === nextTab ? 'true' : 'false');
      }
      if (nextTab === 'memory' && state.activeGroupId && state.revisions.length === 0) {
        void loadRevisions(false);
      }
      renderWorkspace();
    }

    function pushPage(page, triggerEl) {
      state.stack.push({
        page,
        scrollY: window.scrollY,
        triggerId: triggerEl?.id || ''
      });
      state.draftDirty = false;
      renderWorkspace(true);
    }

    function popPage() {
      const popped = state.stack.pop();
      state.draftDirty = false;
      state.pendingSwitch = null;
      renderWorkspace();
      if (popped) {
        window.scrollTo(0, popped.scrollY || 0);
        if (popped.triggerId) {
          const target = document.getElementById(popped.triggerId);
          if (target) target.focus();
        }
      }
    }

    function requestContextChange(action) {
      if (!state.draftDirty) {
        state.stack = [];
        state.pendingSwitch = null;
        action();
        return;
      }
      state.pendingSwitch = action;
      renderContextBar();
    }

    async function refreshCollaboration(options) {
      if (!currentViewId) return;
      state.collabLoading = true;
      const res = await sendCollab('collab.snapshot', {
        ...(options?.groupId !== undefined ? { groupId: options.groupId } : state.activeGroupId ? { groupId: state.activeGroupId } : {}),
        ...(options?.groupAfter ? { groupAfter: options.groupAfter } : {}),
        ...(options?.memberAfter ? { memberAfter: options.memberAfter } : {}),
        ...(options?.independentAfter ? { independentAfter: options.independentAfter } : {})
      });
      state.collabLoading = false;
      if (!res.ok) {
        setNotice('error', '协作状态读取失败', res.error?.message || '请重试。');
        renderWorkspace();
        return;
      }
      state.stateRevision = res.stateRevision;
      const data = res.data;
      state.context = data.context;
      state.groups = options?.appendGroups ? state.groups.concat(data.groups) : data.groups;
      state.nextGroupCursor = data.nextGroupCursor;
      state.independentSessions = options?.appendIndependent
        ? state.independentSessions.concat(data.independentSessions)
        : data.independentSessions;
      state.nextIndependentCursor = data.nextIndependentCursor;
      if (options?.appendMembers && state.activeGroup && data.activeGroup &&
        state.activeGroup.group.id === data.activeGroup.group.id) {
        state.activeGroup = {
          ...data.activeGroup,
          members: state.activeGroup.members.concat(data.activeGroup.members)
        };
      } else {
        state.activeGroup = data.activeGroup;
      }
      state.activeGroupId = data.activeGroup?.group.id || state.groups[0]?.id;
      updateTabCounts();
      if (state.tab === 'memory' && state.activeGroupId && !options?.skipRevisions) {
        await loadRevisions(false);
        return;
      }
      renderWorkspace();
    }

    async function loadRevisions(append) {
      if (!state.activeGroupId) {
        state.revisions = [];
        state.revisionsCursor = undefined;
        renderWorkspace();
        return;
      }
      const res = await sendCollab('collab.listRevisions', {
        groupId: state.activeGroupId,
        ...(append && state.revisionsCursor ? { beforeSeq: state.revisionsCursor } : {})
      });
      if (!res.ok) {
        setNotice('error', '读取共享记忆失败', res.error?.message || '');
        return;
      }
      state.stateRevision = res.stateRevision;
      state.revisions = append ? state.revisions.concat(res.data.revisions) : res.data.revisions;
      state.revisionsCursor = res.data.nextCursor;
      renderWorkspace();
    }

    function updateTabCounts() {
      const sessionsTab = document.getElementById('tab-sessions');
      const memoryTab = document.getElementById('tab-memory');
      const memberCount = state.activeGroup ? state.activeGroup.members.length : 0;
      const activeRevs = state.activeGroup ? state.activeGroup.activeRevisionCount : 0;
      sessionsTab.textContent = memberCount > 0 ? '会话 ' + memberCount : '会话';
      memoryTab.textContent = activeRevs > 0 ? '共享记忆 ' + activeRevs : '共享记忆';
    }

    function renderContextBar() {
      contextBar.replaceChildren();
      const ctx = state.context;
      const row = element('div', 'context-row');

      if (ctx.roots && ctx.roots.length > 1) {
        const rootSelect = element('select', 'select-input');
        rootSelect.setAttribute('aria-label', '选择项目工作区');
        if (!ctx.selectedRootId) {
          const placeholder = element('option', undefined, '选择项目工作区...');
          placeholder.value = '';
          rootSelect.append(placeholder);
        }
        for (const root of ctx.roots) {
          const opt = element('option', undefined, root.label);
          opt.value = root.id;
          if (root.id === ctx.selectedRootId) opt.selected = true;
          rootSelect.append(opt);
        }
        rootSelect.addEventListener('change', () => {
          const nextRoot = rootSelect.value;
          if (!nextRoot || nextRoot === state.context.selectedRootId) return;
          requestContextChange(async () => {
            const res = await sendCollab('collab.selectRoot', { rootId: nextRoot });
            if (!res.ok) {
              setNotice('error', '切换项目失败', res.error?.message || '');
              return;
            }
            state.stateRevision = res.stateRevision;
            state.context = res.data.context;
            state.groups = res.data.groups;
            state.nextGroupCursor = res.data.nextGroupCursor;
            state.independentSessions = res.data.independentSessions;
            state.nextIndependentCursor = res.data.nextIndependentCursor;
            state.activeGroup = res.data.activeGroup;
            state.activeGroupId = res.data.activeGroup?.group.id || state.groups[0]?.id;
            state.revisions = [];
            state.revisionsCursor = undefined;
            setNotice(null);
            updateTabCounts();
            renderWorkspace();
          });
        });
        row.append(rootSelect);
      } else if (ctx.projectLabel) {
        row.append(element('span', 'tag', ctx.projectLabel));
      }

      if (ctx.status === 'ready') {
        if (state.groups.length > 0) {
          const groupSelect = element('select', 'select-input');
          groupSelect.setAttribute('aria-label', '选择协作组');
          for (const group of state.groups) {
            const opt = element('option', undefined, group.name);
            opt.value = group.id;
            if (group.id === state.activeGroupId) opt.selected = true;
            groupSelect.append(opt);
          }
          groupSelect.addEventListener('change', () => {
            const nextGroupId = groupSelect.value;
            if (!nextGroupId || nextGroupId === state.activeGroupId) return;
            requestContextChange(async () => {
              state.activeGroupId = nextGroupId;
              state.revisions = [];
              state.revisionsCursor = undefined;
              await refreshCollaboration({ groupId: nextGroupId });
            });
          });
          row.append(groupSelect);
        }
        const addGroupBtn = element('button', 'secondary-button', '+ 组');
        addGroupBtn.id = 'btn-new-group-top';
        addGroupBtn.type = 'button';
        addGroupBtn.title = '新建协作组';
        addGroupBtn.addEventListener('click', () => pushPage({ kind: 'createGroup' }, addGroupBtn));
        row.append(addGroupBtn);
      }

      if (row.childNodes.length > 0) contextBar.append(row);

      if (state.pendingSwitch) {
        const confirmBox = element('div', 'banner warn');
        confirmBox.append(
          element('div', 'banner-title', '当前表单有未保存草稿'),
          element('div', undefined, '切换项目或协作组会丢弃未提交草稿，并清空旧预览。')
        );
        const actions = element('div', 'btn-row');
        const discard = element('button', 'secondary-button danger', '放弃草稿并切换');
        discard.type = 'button';
        discard.addEventListener('click', () => {
          const run = state.pendingSwitch;
          state.pendingSwitch = null;
          state.draftDirty = false;
          state.stack = [];
          if (run) run();
        });
        const keep = element('button', 'secondary-button', '留在当前编辑');
        keep.type = 'button';
        keep.addEventListener('click', () => {
          state.pendingSwitch = null;
          renderContextBar();
        });
        actions.append(discard, keep);
        confirmBox.append(actions);
        contextBar.append(confirmBox);
      }
    }

    function renderWorkspace(focusHeading) {
      renderContextBar();
      renderNotice();
      renderCollabStats();

      if (state.tab === 'stats' && state.stack.length === 0) {
        collabMain.classList.add('hidden');
        statsMain.classList.remove('hidden');
        return;
      }

      statsMain.classList.add('hidden');
      collabMain.classList.remove('hidden');
      collabMain.replaceChildren();

      if (state.stack.length > 0) {
        const current = state.stack[state.stack.length - 1].page;
        renderSubPage(current, focusHeading);
        return;
      }

      if (state.context.status !== 'ready') {
        renderBlockedContext(state.context);
        return;
      }

      if (state.tab === 'sessions') renderSessionsHome();
      else if (state.tab === 'memory') renderMemoryHome();
    }

    function renderBlockedContext(ctx) {
      const card = element('section', 'section');
      const empty = element('div', 'empty');
      if (ctx.status === 'untrusted') {
        empty.append(
          element('h2', 'empty-title', '工作区未受信任，协作已暂停'),
          element('p', 'empty-copy', '受限模式下 Extensor 不会打开项目协作库或读取外部工具数据。原本地用量入口仍可在「统计」页签查看。')
        );
      } else if (ctx.status === 'no_project') {
        empty.append(
          element('h2', 'empty-title', '打开项目后可建立协作组'),
          element('p', 'empty-copy', '当前没有已打开的本地工作区根目录。协作功能需要绑定明确的项目根；本地用量仍可在「统计」页签查看。')
        );
      } else if (ctx.status === 'select_root') {
        empty.append(
          element('h2', 'empty-title', '请先选择项目根目录'),
          element('p', 'empty-copy', '多根工作区需要明确选定一个本地目录作为协作项目边界。')
        );
        const list = element('div', 'btn-row');
        for (const root of ctx.roots) {
          const btn = element('button', 'primary-button', root.label);
          btn.type = 'button';
          btn.addEventListener('click', async () => {
            const res = await sendCollab('collab.selectRoot', { rootId: root.id });
            if (!res.ok) {
              setNotice('error', '无法打开所选项目', res.error?.message || '');
              return;
            }
            state.stateRevision = res.stateRevision;
            state.context = res.data.context;
            state.groups = res.data.groups;
            state.nextGroupCursor = res.data.nextGroupCursor;
            state.independentSessions = res.data.independentSessions;
            state.nextIndependentCursor = res.data.nextIndependentCursor;
            state.activeGroup = res.data.activeGroup;
            state.activeGroupId = res.data.activeGroup?.group.id || state.groups[0]?.id;
            updateTabCounts();
            renderWorkspace();
          });
          list.append(btn);
        }
        empty.append(list);
      } else {
        empty.append(
          element('h2', 'empty-title', '本地协作存储暂不可用'),
          element('p', 'empty-copy', ctx.error?.message || '无法打开项目协作数据库，原库文件已保留。本地用量统计仍可使用。')
        );
      }
      const actions = element('div', 'empty-actions');
      const toStats = element('button', 'secondary-button', '查看本地用量');
      toStats.type = 'button';
      toStats.addEventListener('click', () => switchTab('stats'));
      actions.append(toStats);
      if (ctx.status === 'unavailable') {
        const retryBtn = element('button', 'primary-button', '重试打开');
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', () => void refreshCollaboration());
        actions.append(retryBtn);
      }
      empty.append(actions);
      card.append(empty);
      collabMain.append(card);
    }

    function renderSessionsHome() {
      if (!state.activeGroup) {
        const card = element('section', 'section');
        const empty = element('div', 'empty');
        empty.append(
          element('h2', 'empty-title', '尚未创建协作组'),
          element('p', 'empty-copy', '无需配置 Hook 或模型接口即可离线创建协作组、添加会话档案、发布更新并预览手工交接。')
        );
        const actions = element('div', 'empty-actions');
        const createGroupBtn = element('button', 'primary-button', '新建协作组');
        createGroupBtn.id = 'btn-empty-create-group';
        createGroupBtn.type = 'button';
        createGroupBtn.addEventListener('click', () => pushPage({ kind: 'createGroup' }, createGroupBtn));
        const createSessionBtn = element('button', 'secondary-button', '添加独立会话');
        createSessionBtn.id = 'btn-empty-create-session';
        createSessionBtn.type = 'button';
        createSessionBtn.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: null }, createSessionBtn));
        actions.append(createGroupBtn, createSessionBtn);
        empty.append(actions);
        card.append(empty);
        collabMain.append(card);
      } else {
        const overview = state.activeGroup;
        const counts = overview.counts;
        const pendingActionable = counts.approval + counts.ready;
        const latestActive = overview.recentRevisions.find(rev => rev.status === 'active');

        const hero = element('section', 'card');
        const heroBody = element('div', 'card-body');
        const heroHead = element('div', 'row-head');
        heroHead.append(
          element('div', 'row-title', latestActive ? latestActive.title : '当前组尚无生效更新'),
          element('span', 'tag' + (latestActive?.risk === 'critical' ? ' critical' : ''), latestActive ? 'v' + latestActive.seq : overview.group.name)
        );
        const summaryParts = [];
        if (counts.approval > 0) summaryParts.push(counts.approval + ' 项待确认');
        if (counts.ready > 0) summaryParts.push(counts.ready + ' 项可手工领取');
        if (counts.paused > 0) summaryParts.push(counts.paused + ' 项已暂停');
        if (summaryParts.length === 0) summaryParts.push(counts.total > 0 ? '当前无待收项' : '发布变更后会按订阅生成交接清单');
        heroBody.append(heroHead, element('div', 'field-hint', summaryParts.join(' · ')));

        const heroActions = element('div', 'btn-row');
        if (pendingActionable > 0) {
          const syncBtn = element('button', 'primary-button full', '预览同步清单 · ' + pendingActionable + ' 项');
          syncBtn.id = 'btn-open-sync';
          syncBtn.type = 'button';
          syncBtn.addEventListener('click', () => pushPage({ kind: 'syncChecklist', groupId: overview.group.id }, syncBtn));
          heroActions.append(syncBtn);
        }
        const pubBtn = element('button', pendingActionable > 0 ? 'secondary-button' : 'primary-button full', '发布更新');
        pubBtn.id = 'btn-hero-publish';
        pubBtn.type = 'button';
        pubBtn.addEventListener('click', () => pushPage({ kind: 'publish', groupId: overview.group.id }, pubBtn));
        heroActions.append(pubBtn);
        heroBody.append(heroActions);
        hero.append(heroBody);
        collabMain.append(hero);

        const membersSec = section('组内会话', overview.members.length + ' 个成员');
        const addBtn = element('button', 'link-button', '+ 添加会话');
        addBtn.id = 'btn-add-member';
        addBtn.type = 'button';
        addBtn.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: overview.group.id }, addBtn));
        membersSec.firstChild.append(addBtn);

        const nameCounts = new Map();
        for (const member of overview.members) {
          nameCounts.set(member.name, (nameCounts.get(member.name) || 0) + 1);
        }

        const list = element('div', 'row-list');
        if (overview.members.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', '组内还没有会话。可新建会话档案或将独立会话加入本组。'));
          list.append(emptyNote);
        } else {
          for (const member of overview.members) {
            const row = element('button', 'list-row');
            row.id = 'member-row-' + member.membershipId;
            row.type = 'button';
            row.addEventListener('click', () => openSessionDetail(member.sessionId, row));
            const head = element('div', 'row-head');
            const displayName = (nameCounts.get(member.name) || 0) > 1
              ? member.name + ' #' + shortId(member.sessionId)
              : member.name;
            head.append(element('span', 'row-title', displayName), element('span', 'tag', member.agent));
            const sub = element('div', 'row-sub');
            const stateBits = [];
            if (member.mode === 'paused') stateBits.push('暂停接收');
            else {
              if (member.counts.approval > 0) stateBits.push(member.counts.approval + ' 待确认');
              if (member.counts.ready > 0) stateBits.push(member.counts.ready + ' 可领取');
              if (stateBits.length === 0) stateBits.push('暂无待收');
            }
            if (member.hasGap) stateBits.push('存在更早缺口');
            sub.append(element('span', undefined, member.role), element('span', undefined, stateBits.join(' · ')));
            row.append(head, sub);
            list.append(row);
          }
        }
        membersSec.append(list);
        if (overview.nextMemberCursor) {
          const moreWrap = element('div', 'card-body');
          const moreBtn = element('button', 'secondary-button', '加载更多成员');
          moreBtn.type = 'button';
          moreBtn.addEventListener('click', () => void refreshCollaboration({
            groupId: overview.group.id,
            memberAfter: overview.nextMemberCursor,
            appendMembers: true,
            skipRevisions: true
          }));
          moreWrap.append(moreBtn);
          membersSec.append(moreWrap);
        }
        collabMain.append(membersSec);

        const recentSec = section('最近变更', '');
        const allBtn = element('button', 'link-button', '全部');
        allBtn.type = 'button';
        allBtn.addEventListener('click', () => switchTab('memory'));
        recentSec.firstChild.append(allBtn);
        const revList = element('div', 'row-list');
        if (overview.recentRevisions.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', '暂无发布记录。'));
          revList.append(emptyNote);
        } else {
          for (const rev of overview.recentRevisions) {
            const row = element('button', 'list-row');
            row.id = 'recent-rev-' + rev.seq;
            row.type = 'button';
            row.addEventListener('click', () => openRevisionDetail(rev.groupId, rev.seq, row));
            const head = element('div', 'row-head');
            head.append(
              element('span', 'row-title', 'v' + rev.seq + ' · ' + rev.title),
              element('span', 'tag' + (rev.risk === 'critical' ? ' critical' : ''), revisionStatusLabel(rev.status))
            );
            row.append(head, element('div', 'row-sub', topicLabel(rev.topic) + ' · ' + rev.subject));
            revList.append(row);
          }
        }
        recentSec.append(revList);
        collabMain.append(recentSec);
      }

      if (state.independentSessions.length > 0 || state.activeGroup) {
        const indSec = section('独立会话', state.independentSessions.length + ' 个');
        const addInd = element('button', 'link-button', '+ 独立档案');
        addInd.id = 'btn-add-independent';
        addInd.type = 'button';
        addInd.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: null }, addInd));
        indSec.firstChild.append(addInd);
        const list = element('div', 'row-list');
        if (state.independentSessions.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', '暂无独立会话。独立会话仅维护私有进度，入组前不接收组内变更。'));
          list.append(emptyNote);
        } else {
          for (const sess of state.independentSessions) {
            const row = element('button', 'list-row');
            row.id = 'ind-session-' + sess.id;
            row.type = 'button';
            row.addEventListener('click', () => openSessionDetail(sess.id, row));
            const head = element('div', 'row-head');
            head.append(element('span', 'row-title', sess.name + ' #' + shortId(sess.id)), element('span', 'tag', sess.agent));
            row.append(head, element('div', 'row-sub', sess.role + ' · 未入组'));
            list.append(row);
          }
        }
        indSec.append(list);
        if (state.nextIndependentCursor) {
          const moreWrap = element('div', 'card-body');
          const moreBtn = element('button', 'secondary-button', '加载更多独立会话');
          moreBtn.type = 'button';
          moreBtn.addEventListener('click', () => void refreshCollaboration({
            independentAfter: state.nextIndependentCursor,
            appendIndependent: true,
            skipRevisions: true
          }));
          moreWrap.append(moreBtn);
          indSec.append(moreWrap);
        }
        collabMain.append(indSec);
      }
    }

    function renderMemoryHome() {
      if (!state.activeGroupId) {
        const card = element('section', 'section');
        const empty = element('div', 'empty');
        empty.append(
          element('h2', 'empty-title', '请先创建协作组'),
          element('p', 'empty-copy', '共享记忆按协作组隔离管理。创建协作组后即可发布和追踪修订。')
        );
        const btn = element('button', 'primary-button', '新建协作组');
        btn.type = 'button';
        btn.addEventListener('click', () => pushPage({ kind: 'createGroup' }, btn));
        empty.append(btn);
        card.append(empty);
        collabMain.append(card);
        return;
      }

      const bar = element('div', 'filter-bar');
      const statusSel = element('select', 'select-input');
      statusSel.setAttribute('aria-label', '按状态筛选');
      for (const opt of [{ v: 'active', l: '现行修订' }, { v: 'all', l: '全部历史' }]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        if (state.revisionsFilter === opt.v) node.selected = true;
        statusSel.append(node);
      }
      statusSel.addEventListener('change', () => {
        state.revisionsFilter = statusSel.value;
        renderWorkspace();
      });

      const topicSel = element('select', 'select-input');
      topicSel.setAttribute('aria-label', '按主题筛选');
      const allOpt = element('option', undefined, '全部主题');
      allOpt.value = 'all';
      topicSel.append(allOpt);
      for (const topic of TOPICS) {
        const node = element('option', undefined, topic.label);
        node.value = topic.id;
        if (state.revisionsTopic === topic.id) node.selected = true;
        topicSel.append(node);
      }
      topicSel.addEventListener('change', () => {
        state.revisionsTopic = topicSel.value;
        renderWorkspace();
      });

      const publishBtn = element('button', 'primary-button', '发布更新');
      publishBtn.id = 'btn-memory-publish';
      publishBtn.type = 'button';
      publishBtn.addEventListener('click', () => pushPage({ kind: 'publish', groupId: state.activeGroupId }, publishBtn));
      bar.append(statusSel, topicSel, publishBtn);
      collabMain.append(bar);

      const filtered = state.revisions.filter(rev => {
        if (state.revisionsFilter === 'active' && rev.status !== 'active') return false;
        if (state.revisionsTopic !== 'all' && rev.topic !== state.revisionsTopic) return false;
        return true;
      });

      const sec = section('共享记忆', filtered.length + ' 条可见');
      const list = element('div', 'row-list');
      if (filtered.length === 0) {
        const note = element('div', 'card-body');
        note.append(element('div', 'field-hint', '当前筛选条件下没有修订。'));
        list.append(note);
      } else {
        for (const rev of filtered) {
          const row = element('button', 'list-row');
          row.id = 'mem-rev-' + rev.seq;
          row.type = 'button';
          row.addEventListener('click', () => openRevisionDetail(rev.groupId, rev.seq, row));
          const head = element('div', 'row-head');
          head.append(
            element('span', 'row-title', 'v' + rev.seq + ' · ' + rev.title),
            element('span', 'tag' + (rev.risk === 'critical' ? ' critical' : ''), revisionStatusLabel(rev.status))
          );
          const sub = element('div', 'row-sub');
          sub.append(
            element('span', undefined, topicLabel(rev.topic) + ' · ' + rev.subject),
            element('span', undefined, formatTime(rev.publishedAtMs))
          );
          row.append(head, sub);
          list.append(row);
        }
      }
      sec.append(list);
      if (state.revisionsCursor) {
        const moreWrap = element('div', 'card-body');
        const moreBtn = element('button', 'secondary-button', '加载更早历史');
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', () => void loadRevisions(true));
        moreWrap.append(moreBtn);
        sec.append(moreWrap);
      }
      collabMain.append(sec);
    }

    function renderCollabStats() {
      collabStatsSlot.replaceChildren();
      if (state.context.status !== 'ready' || !state.activeGroup) return;
      const counts = state.activeGroup.counts;
      const sec = section('协作同步进度 · ' + state.activeGroup.group.name, '当前订阅分母');
      const body = element('div', 'card-body');
      if (counts.total === 0) {
        body.append(element('div', 'field-hint', '暂无可分发项（不随用量日期变化）。'));
      } else {
        body.append(
          element('div', 'row-title', counts.received + ' / ' + counts.total + ' 已手工核实接收'),
          element('div', 'field-hint',
            '待确认 ' + counts.approval + ' · 可手工领取 ' + counts.ready + ' · 暂停接收 ' + counts.paused + '（不随下方用量范围变化）')
        );
      }
      sec.append(body);
      collabStatsSlot.append(sec);
    }

    function pageHeader(title, focusHeading) {
      const wrap = element('div', 'page-header');
      const back = element('button', 'secondary-button', '← 返回');
      back.type = 'button';
      back.addEventListener('click', () => popPage());
      const heading = element('h2', undefined, title);
      heading.tabIndex = -1;
      wrap.append(back, heading);
      if (focusHeading) setTimeout(() => heading.focus(), 0);
      return wrap;
    }

    function renderSubPage(page, focusHeading) {
      if (page.kind === 'createGroup') return renderCreateGroupPage(focusHeading);
      if (page.kind === 'createSession') return renderCreateSessionPage(page, focusHeading);
      if (page.kind === 'sessionDetail') return renderSessionDetailPage(page, focusHeading);
      if (page.kind === 'publish') return renderPublishPage(page, focusHeading);
      if (page.kind === 'syncChecklist') return renderSyncChecklistPage(page, focusHeading);
      if (page.kind === 'revisionDetail') return renderRevisionDetailPage(page, focusHeading);
    }

    function renderCreateGroupPage(focusHeading) {
      collabMain.append(pageHeader('新建协作组', focusHeading));
      const card = element('section', 'card');
      const form = element('form', 'card-body');
      const field = element('label', 'field');
      field.append(element('span', 'field-label', '协作组名称'));
      const input = element('input', 'text-input');
      input.maxLength = 32;
      input.required = true;
      input.placeholder = '例如：算法研发组';
      input.addEventListener('input', () => { state.draftDirty = true; });
      field.append(input, element('span', 'field-hint', '最多 32 个字符，组间共享记忆相互隔离。'));

      const submit = element('button', 'primary-button full', '创建协作组');
      submit.type = 'submit';
      let requestId = nextRequestId('grp');

      form.addEventListener('submit', async event => {
        event.preventDefault();
        submit.disabled = true;
        const res = await sendCollab('collab.createGroup', { name: input.value }, { requestId });
        submit.disabled = false;
        if (!res.ok) {
          if (res.error?.outcome !== 'unknown') requestId = nextRequestId('grp');
          setNotice('error', '创建协作组失败', res.error?.message || '');
          return;
        }
        state.draftDirty = false;
        state.activeGroupId = res.data.groupId;
        state.stack = [];
        setNotice('ok', '已创建协作组', input.value.trim());
        await refreshCollaboration({ groupId: res.data.groupId });
      });

      form.append(field, submit);
      card.append(form);
      collabMain.append(card);
    }

    function renderCreateSessionPage(page, focusHeading) {
      collabMain.append(pageHeader(page.groupId ? '添加会话到当前组' : '添加独立会话', focusHeading));
      const info = element('div', 'banner');
      info.append(
        element('div', 'banner-title', '手动创建档案 · 未绑定自动通道'),
        element('div', undefined, '选择 Agent 仅作标签，不授予读取或自动注入权限。')
      );
      collabMain.append(info);

      const card = element('section', 'card');
      const form = element('form', 'card-body');

      const agentField = element('label', 'field');
      agentField.append(element('span', 'field-label', 'Agent 工具'));
      const agentSel = element('select', 'select-input');
      for (const agent of AGENTS) {
        const opt = element('option', undefined, agent);
        opt.value = agent;
        agentSel.append(opt);
      }
      agentField.append(agentSel);

      const nameField = element('label', 'field');
      nameField.append(element('span', 'field-label', '会话显示名'));
      const nameInput = element('input', 'text-input');
      nameInput.maxLength = 36;
      nameInput.required = true;
      nameInput.placeholder = '例如：后处理与后端';
      nameInput.addEventListener('input', () => { state.draftDirty = true; });
      nameField.append(nameInput);

      const roleField = element('label', 'field');
      roleField.append(element('span', 'field-label', '私有职责'));
      const roleInput = element('input', 'text-input');
      roleInput.maxLength = 28;
      roleInput.required = true;
      roleInput.placeholder = '例如：后端工程师';
      roleInput.addEventListener('input', () => { state.draftDirty = true; });
      roleField.append(roleInput);

      const modeField = element('label', 'field');
      modeField.append(element('span', 'field-label', '接收模式'));
      const modeSel = element('select', 'select-input');
      for (const opt of [
        { v: 'confirm', l: '每次确认（推荐）' },
        { v: 'auto', l: '下轮自动（无自动通道时仍手工）' },
        { v: 'paused', l: '暂停接收' }
      ]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        modeSel.append(node);
      }
      modeField.append(modeSel);

      form.append(agentField, nameField, roleField, modeField);

      const topicChecks = [];
      if (page.groupId) {
        const topicsField = element('div', 'field');
        topicsField.append(element('span', 'field-label', '关注主题'));
        const grid = element('div', 'check-grid');
        for (const topic of TOPICS) {
          const label = element('label', 'check-item');
          const box = element('input');
          box.type = 'checkbox';
          box.value = topic.id;
          box.checked = topic.id === 'model' || topic.id === 'api';
          topicChecks.push(box);
          label.append(box, element('span', undefined, topic.label));
          grid.append(label);
        }
        topicsField.append(grid);
        form.append(topicsField);
      }

      const submit = element('button', 'primary-button full', page.groupId ? '创建并加入协作组' : '创建独立会话');
      submit.type = 'submit';
      let createReqId = nextRequestId('ses');
      let joinReqId = nextRequestId('join');

      form.addEventListener('submit', async event => {
        event.preventDefault();
        submit.disabled = true;
        const created = await sendCollab('collab.createSession', {
          agent: agentSel.value,
          name: nameInput.value,
          role: roleInput.value,
          mode: modeSel.value
        }, { requestId: createReqId });
        if (!created.ok) {
          submit.disabled = false;
          if (created.error?.outcome !== 'unknown') createReqId = nextRequestId('ses');
          setNotice('error', '创建会话失败', created.error?.message || '');
          return;
        }
        if (page.groupId) {
          const selectedTopics = topicChecks.filter(box => box.checked).map(box => box.value);
          const joined = await sendCollab('collab.join', {
            sessionId: created.data.sessionId,
            groupId: page.groupId,
            topics: selectedTopics
          }, { requestId: joinReqId });
          if (!joined.ok) {
            submit.disabled = false;
            if (joined.error?.outcome !== 'unknown') joinReqId = nextRequestId('join');
            setNotice('warn', '会话已创建但入组失败', joined.error?.message || '');
            await refreshCollaboration();
            return;
          }
        }
        submit.disabled = false;
        state.draftDirty = false;
        state.stack = [];
        setNotice('ok', '已创建会话档案', nameInput.value.trim());
        await refreshCollaboration();
      });

      form.append(submit);
      card.append(form);
      collabMain.append(card);
    }

    async function openSessionDetail(sessionId, triggerEl) {
      const res = await sendCollab('collab.getSession', { sessionId });
      if (!res.ok) {
        setNotice('error', '读取会话详情失败', res.error?.message || '');
        return;
      }
      state.stateRevision = res.stateRevision;
      pushPage({
        kind: 'sessionDetail',
        detail: res.data.detail,
        inbox: res.data.inbox,
        confirmLeave: false
      }, triggerEl);
    }

    function renderSessionDetailPage(page, focusHeading) {
      const { session, membership } = page.detail;
      collabMain.append(pageHeader(session.name + ' #' + shortId(session.id), focusHeading));

      const idBanner = element('div', 'banner');
      idBanner.append(
        element('div', 'banner-title', session.agent + ' · 未绑定 · 手动交接'),
        element('div', undefined, membership
          ? '所属协作组：' + membership.groupName + ' · 接收模式：' + modeLabel(session.mode)
          : '独立会话（未加入协作组，不接收组内消息）')
      );
      collabMain.append(idBanner);

      const card = element('section', 'card');
      const form = element('form', 'card-body');

      const nameField = element('label', 'field');
      nameField.append(element('span', 'field-label', '会话名称'));
      const nameInput = element('input', 'text-input');
      nameInput.maxLength = 36;
      nameInput.value = session.name;
      nameInput.addEventListener('input', () => { state.draftDirty = true; });
      nameField.append(nameInput);

      const roleField = element('label', 'field');
      roleField.append(element('span', 'field-label', '私有职责'));
      const roleInput = element('input', 'text-input');
      roleInput.maxLength = 28;
      roleInput.value = session.role;
      roleInput.addEventListener('input', () => { state.draftDirty = true; });
      roleField.append(roleInput);

      const fileField = element('label', 'field');
      fileField.append(element('span', 'field-label', '角色文件名标签（可选，仅内部标签）'));
      const fileInput = element('input', 'text-input');
      fileInput.maxLength = 50;
      fileInput.placeholder = '例如：backend-role.md（不写入磁盘）';
      fileInput.value = session.fileLabel || '';
      fileInput.addEventListener('input', () => { state.draftDirty = true; });
      fileField.append(fileInput, element('span', 'field-hint', '仅允许单个 .md 文件名，禁止目录路径；不会触碰仓库 AGENTS.md。'));

      const rulesField = element('label', 'field');
      rulesField.append(element('span', 'field-label', '私有会话规则（仅本会话可见）'));
      const rulesInput = element('textarea', 'textarea-input');
      rulesInput.maxLength = 1200;
      rulesInput.value = session.rules;
      rulesInput.addEventListener('input', () => { state.draftDirty = true; });
      rulesField.append(rulesInput);

      const workField = element('label', 'field');
      workField.append(element('span', 'field-label', '私有进度与下一步（L2 工作笔记）'));
      const workInput = element('textarea', 'textarea-input');
      workInput.maxLength = 8000;
      workInput.value = session.workNote;
      workInput.addEventListener('input', () => { state.draftDirty = true; });
      workField.append(workInput, element('span', 'field-hint', '不会默认进入发布表单，也不共享给其他会话。'));

      const modeField = element('label', 'field');
      modeField.append(element('span', 'field-label', '接收模式'));
      const modeSel = element('select', 'select-input');
      for (const opt of [
        { v: 'confirm', l: '每次确认' },
        { v: 'auto', l: '下轮自动（手工通道仍需操作）' },
        { v: 'paused', l: '暂停接收' }
      ]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        if (session.mode === opt.v) node.selected = true;
        modeSel.append(node);
      }
      modeSel.addEventListener('change', () => { state.draftDirty = true; });
      modeField.append(modeSel);

      form.append(nameField, roleField, fileField, rulesField, workField, modeField);

      const topicBoxes = [];
      if (membership) {
        const topicsField = element('div', 'field');
        topicsField.append(element('span', 'field-label', '订阅主题（全不选即退订全部）'));
        const grid = element('div', 'check-grid');
        for (const topic of TOPICS) {
          const label = element('label', 'check-item');
          const box = element('input');
          box.type = 'checkbox';
          box.value = topic.id;
          box.checked = membership.topics.includes(topic.id);
          box.addEventListener('change', () => { state.draftDirty = true; });
          topicBoxes.push(box);
          label.append(box, element('span', undefined, topic.label));
          grid.append(label);
        }
        topicsField.append(grid);
        form.append(topicsField);
      }

      const saveBtn = element('button', 'primary-button full', '保存角色与设置');
      saveBtn.type = 'submit';
      let saveReqId = nextRequestId('prof');

      form.addEventListener('submit', async event => {
        event.preventDefault();
        saveBtn.disabled = true;
        const trimmedFile = fileInput.value.trim();
        const payload = {
          sessionId: session.id,
          name: nameInput.value,
          role: roleInput.value,
          rules: rulesInput.value,
          workNote: workInput.value,
          fileLabel: trimmedFile ? trimmedFile : null,
          mode: modeSel.value,
          ...(membership ? {
            groupId: membership.groupId,
            membershipId: membership.membershipId,
            topics: topicBoxes.filter(box => box.checked).map(box => box.value)
          } : {})
        };
        const res = await sendCollab('collab.saveProfile', payload, {
          requestId: saveReqId,
          expectedStateRevision: state.stateRevision
        });
        saveBtn.disabled = false;
        if (!res.ok) {
          if (res.error?.outcome !== 'unknown') saveReqId = nextRequestId('prof');
          setNotice('error', '保存失败', res.error?.message || '');
          return;
        }
        state.draftDirty = false;
        state.stateRevision = res.stateRevision;
        setNotice('ok', '已保存会话档案', '私有角色与订阅已更新。');
        const reloaded = await sendCollab('collab.getSession', { sessionId: session.id });
        if (reloaded.ok) {
          page.detail = reloaded.data.detail;
          page.inbox = reloaded.data.inbox;
        }
        await refreshCollaboration({ skipRevisions: true });
      });

      form.append(saveBtn);
      card.append(form);
      collabMain.append(card);

      // Membership management
      const memSec = section('协作组归属', membership ? membership.groupName : '独立');
      const memBody = element('div', 'card-body');
      if (!membership) {
        if (state.groups.length === 0) {
          memBody.append(element('div', 'field-hint', '请先新建协作组，再将此独立会话加入。'));
        } else {
          const targetSel = element('select', 'select-input');
          targetSel.setAttribute('aria-label', '选择目标协作组');
          for (const g of state.groups) {
            const opt = element('option', undefined, g.name);
            opt.value = g.id;
            targetSel.append(opt);
          }
          const joinBtn = element('button', 'secondary-button', '加入所选协作组');
          joinBtn.type = 'button';
          joinBtn.addEventListener('click', async () => {
            const res = await sendCollab('collab.join', {
              sessionId: session.id,
              groupId: targetSel.value,
              topics: ['model', 'api']
            });
            if (!res.ok) {
              setNotice('error', '加入失败', res.error?.message || '');
              return;
            }
            setNotice('ok', '已加入协作组', '默认订阅模型设计与接口协议。');
            state.stack = [];
            await refreshCollaboration({ groupId: targetSel.value });
          });
          memBody.append(targetSel, joinBtn);
        }
      } else {
        const otherGroups = state.groups.filter(g => g.id !== membership.groupId);
        if (otherGroups.length > 0) {
          const switchRow = element('div', 'btn-row');
          const switchSel = element('select', 'select-input');
          switchSel.setAttribute('aria-label', '切换目标组');
          for (const g of otherGroups) {
            const opt = element('option', undefined, g.name);
            opt.value = g.id;
            switchSel.append(opt);
          }
          const switchBtn = element('button', 'secondary-button', '换组');
          switchBtn.type = 'button';
          switchBtn.addEventListener('click', async () => {
            const res = await sendCollab('collab.switchGroup', {
              groupId: membership.groupId,
              membershipId: membership.membershipId,
              targetGroupId: switchSel.value,
              topics: membership.topics
            }, { expectedStateRevision: state.stateRevision });
            if (!res.ok) {
              setNotice('error', '换组失败', res.error?.message || '');
              return;
            }
            setNotice('ok', '已完成换组', '旧组许可已失效，新组成员已建立。');
            state.stack = [];
            await refreshCollaboration({ groupId: switchSel.value });
          });
          switchRow.append(switchSel, switchBtn);
          memBody.append(switchRow);
        }

        if (!page.confirmLeave) {
          const leaveBtn = element('button', 'secondary-button danger', '移出当前组');
          leaveBtn.type = 'button';
          leaveBtn.addEventListener('click', () => {
            page.confirmLeave = true;
            renderWorkspace();
          });
          memBody.append(leaveBtn);
        } else {
          const warn = element('div', 'banner warn');
          warn.append(
            element('div', 'banner-title', '确认移出协作组？'),
            element('div', undefined, '移出后：私有职责与工作笔记保留；已发布的组内历史保留；该组后续读取和接收许可立即失效，再次入组不继承旧许可。')
          );
          const row = element('div', 'btn-row');
          const confirmBtn = element('button', 'secondary-button danger', '确认移出');
          confirmBtn.type = 'button';
          confirmBtn.addEventListener('click', async () => {
            const res = await sendCollab('collab.leave', {
              groupId: membership.groupId,
              membershipId: membership.membershipId
            }, { expectedStateRevision: state.stateRevision });
            if (!res.ok) {
              setNotice('error', '移出失败', res.error?.message || '');
              return;
            }
            setNotice('ok', '已移出协作组', '会话转为独立档案，私有职责已保留。');
            state.stack = [];
            await refreshCollaboration();
          });
          const cancelBtn = element('button', 'secondary-button', '取消');
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => {
            page.confirmLeave = false;
            renderWorkspace();
          });
          row.append(confirmBtn, cancelBtn);
          warn.append(row);
          memBody.append(warn);
        }
      }
      memSec.append(memBody);
      collabMain.append(memSec);

      // Member Inbox
      if (membership && page.inbox) {
        const inbox = page.inbox;
        const inboxSec = section('接收记录', inbox.counts.received + '/' + inbox.counts.total + ' 已接收');
        const pendingItems = inbox.items.filter(item => item.state !== 'received');
        if (pendingItems.length > 0 && session.mode !== 'paused') {
          const previewBtn = element('button', 'link-button', '预览交接');
          previewBtn.type = 'button';
          previewBtn.addEventListener('click', () => pushPage({
            kind: 'syncChecklist',
            groupId: membership.groupId,
            initialMemberId: membership.membershipId
          }, previewBtn));
          inboxSec.firstChild.append(previewBtn);
        }
        const list = element('div', 'row-list');
        if (inbox.items.length === 0) {
          const note = element('div', 'card-body');
          note.append(element('div', 'field-hint', '当前订阅下暂无生效修订。'));
          list.append(note);
        } else {
          for (const item of inbox.items) {
            const row = element('button', 'list-row');
            row.type = 'button';
            row.addEventListener('click', () => openRevisionDetail(membership.groupId, item.seq, row));
            const head = element('div', 'row-head');
            head.append(
              element('span', 'row-title', 'v' + item.seq + ' · ' + item.title),
              element('span', 'tag' + (item.state === 'received' ? ' ok' : item.risk === 'critical' ? ' critical' : ''), inboxStateLabel(item.state))
            );
            row.append(head, element('div', 'row-sub', topicLabel(item.topic)));
            list.append(row);
          }
        }
        inboxSec.append(list);
        collabMain.append(inboxSec);
      }
    }

    function renderPublishPage(page, focusHeading) {
      const replacing = page.baseSeq !== undefined;
      collabMain.append(pageHeader(replacing ? '替代修订 v' + page.baseSeq : '发布共享更新', focusHeading));

      const card = element('section', 'card');
      const form = element('form', 'card-body');

      if (!page.draft) {
        page.draft = {
          sourceMemberId: '',
          topic: page.topic || 'api',
          subject: page.subject || 'note.' + Date.now().toString(36),
          title: page.title || '',
          body: page.body || '',
          risk: page.risk || 'normal'
        };
      }

      if (page.conflictMessage) {
        const conflict = element('div', 'banner error');
        conflict.append(
          element('div', 'banner-title', '检测到版本或基线冲突（草稿已保留）'),
          element('div', undefined, page.conflictMessage)
        );
        const refreshBtn = element('button', 'secondary-button', '刷新最新状态');
        refreshBtn.type = 'button';
        refreshBtn.addEventListener('click', async () => {
          await refreshCollaboration({ groupId: page.groupId });
        });
        conflict.append(refreshBtn);
        form.append(conflict);
      }

      const sourceField = element('label', 'field');
      sourceField.append(element('span', 'field-label', '内容来源'));
      const sourceSel = element('select', 'select-input');
      const mgrOpt = element('option', undefined, '项目管理者直接发布');
      mgrOpt.value = '';
      sourceSel.append(mgrOpt);
      for (const m of (state.activeGroup?.members || [])) {
        const opt = element('option', undefined, '代表会话：' + m.name + ' (' + m.role + ')');
        opt.value = m.membershipId;
        if (page.draft.sourceMemberId === m.membershipId) opt.selected = true;
        sourceSel.append(opt);
      }
      sourceSel.addEventListener('change', () => { page.draft.sourceMemberId = sourceSel.value; state.draftDirty = true; });
      sourceField.append(sourceSel, element('span', 'field-hint', '发起会话不会收到自己发布的待收项。'));

      const topicField = element('label', 'field');
      topicField.append(element('span', 'field-label', '主题'));
      const topicSel = element('select', 'select-input');
      for (const topic of TOPICS) {
        const opt = element('option', undefined, topic.label);
        opt.value = topic.id;
        if (page.draft.topic === topic.id) opt.selected = true;
        topicSel.append(opt);
      }
      topicSel.addEventListener('change', () => { page.draft.topic = topicSel.value; state.draftDirty = true; });
      topicField.append(topicSel);

      const subjectField = element('label', 'field');
      subjectField.append(element('span', 'field-label', '业务键（稳定标识）'));
      const subjectInput = element('input', 'text-input');
      subjectInput.maxLength = 128;
      subjectInput.required = true;
      subjectInput.value = page.draft.subject;
      if (replacing) subjectInput.readOnly = true;
      subjectInput.addEventListener('input', () => { page.draft.subject = subjectInput.value; state.draftDirty = true; });
      subjectField.append(subjectInput, element('span', 'field-hint', replacing ? '替代修订保持相同业务键，基于 v' + page.baseSeq + ' 提交。' : '例如 model.output 或 api.threshold；不同键可并存。'));

      const riskField = element('label', 'field');
      riskField.append(element('span', 'field-label', '变更风险'));
      const riskSel = element('select', 'select-input');
      for (const opt of [{ v: 'normal', l: '普通更新' }, { v: 'critical', l: '关键变更（始终逐项确认）' }]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        if (page.draft.risk === opt.v) node.selected = true;
        riskSel.append(node);
      }
      riskSel.addEventListener('change', () => { page.draft.risk = riskSel.value; state.draftDirty = true; });
      riskField.append(riskSel);

      const titleField = element('label', 'field');
      titleField.append(element('span', 'field-label', '标题'));
      const titleInput = element('input', 'text-input');
      titleInput.maxLength = 64;
      titleInput.required = true;
      titleInput.placeholder = '例如：模型输出改为多标签 [B,8]';
      titleInput.value = page.draft.title;
      titleInput.addEventListener('input', () => { page.draft.title = titleInput.value; state.draftDirty = true; });
      titleField.append(titleInput);

      const bodyField = element('label', 'field');
      bodyField.append(element('span', 'field-label', '变更正文与依据'));
      const bodyInput = element('textarea', 'textarea-input');
      bodyInput.maxLength = 800;
      bodyInput.required = true;
      bodyInput.placeholder = '写清已确认事实、变更内容及待确认项（最多 800 字符）';
      bodyInput.value = page.draft.body;
      bodyInput.addEventListener('input', () => { page.draft.body = bodyInput.value; state.draftDirty = true; });
      bodyField.append(bodyInput);

      const submit = element('button', 'primary-button full', replacing ? '确认发布替代版本' : '发布到协作组');
      submit.type = 'submit';
      let publishReqId = nextRequestId('pub');

      form.addEventListener('submit', async event => {
        event.preventDefault();
        submit.disabled = true;
        const res = await sendCollab('collab.publish', {
          groupId: page.groupId,
          ...(sourceSel.value ? { sourceMemberId: sourceSel.value } : {}),
          subject: subjectInput.value,
          ...(replacing ? { baseSeq: page.baseSeq } : {}),
          topic: topicSel.value,
          title: titleInput.value,
          body: bodyInput.value,
          risk: riskSel.value
        }, {
          requestId: publishReqId,
          expectedStateRevision: state.stateRevision
        });
        submit.disabled = false;
        if (!res.ok) {
          if (res.error?.outcome !== 'unknown') publishReqId = nextRequestId('pub');
          if (res.error?.code === 'REVISION_CONFLICT' || res.error?.code === 'CONFLICT') {
            page.conflictMessage = res.error.message;
            renderWorkspace();
          } else {
            setNotice('error', '发布失败', res.error?.message || '');
          }
          return;
        }
        state.draftDirty = false;
        state.stack = [];
        state.revisions = [];
        state.revisionsCursor = undefined;
        setNotice('ok', '已发布 v' + res.data.seq, titleInput.value.trim());
        await refreshCollaboration({ groupId: page.groupId });
      });

      form.append(sourceField, topicField, subjectField, riskField, titleField, bodyField, submit);
      card.append(form);
      collabMain.append(card);
    }

    async function loadMemberInboxForChecklist(page) {
      if (!page.selectedMemberId) return;
      const member = (state.activeGroup?.members || []).find(m => m.membershipId === page.selectedMemberId);
      if (!member) return;
      const res = await sendCollab('collab.getSession', { sessionId: member.sessionId });
      if (!res.ok) {
        setNotice('error', '读取接收清单失败', res.error?.message || '');
        return;
      }
      state.stateRevision = res.stateRevision;
      page.memberInbox = res.data.inbox;
      page.selectedSeqs = new Set();
      page.preview = null;
      page.copied = false;
      renderWorkspace();
    }

    function renderSyncChecklistPage(page, focusHeading) {
      collabMain.append(pageHeader('同步清单与手工交接', focusHeading));
      const members = state.activeGroup?.members || [];
      if (members.length === 0) {
        collabMain.append(element('div', 'banner', '当前组内没有活跃成员。'));
        return;
      }

      const activeReceivers = members.filter(m => m.mode !== 'paused');
      const pausedReceivers = members.filter(m => m.mode === 'paused');

      if (!page.selectedMemberId) {
        const preferred = members.find(m => m.membershipId === page.initialMemberId) ||
          activeReceivers.find(m => (m.counts.approval + m.counts.ready) > 0) ||
          activeReceivers[0] || members[0];
        page.selectedMemberId = preferred.membershipId;
        void loadMemberInboxForChecklist(page);
        collabMain.append(element('div', 'loading', '正在加载待发清单...'));
        return;
      }

      const selCard = element('section', 'card');
      const selBody = element('div', 'card-body');
      const label = element('label', 'field');
      label.append(element('span', 'field-label', '选择接收会话（单目标交接）'));
      const select = element('select', 'select-input');
      for (const m of members) {
        const pending = m.counts.approval + m.counts.ready;
        const suffix = m.mode === 'paused' ? ' [暂停接收]' : ' (' + pending + ' 项待处理)';
        const opt = element('option', undefined, m.name + ' · ' + m.agent + suffix);
        opt.value = m.membershipId;
        if (m.membershipId === page.selectedMemberId) opt.selected = true;
        select.append(opt);
      }
      select.addEventListener('change', () => {
        page.selectedMemberId = select.value;
        page.preview = null;
        page.copied = false;
        void loadMemberInboxForChecklist(page);
      });
      label.append(select);
      selBody.append(label);
      if (pausedReceivers.length > 0) {
        selBody.append(element('div', 'field-hint', '已暂停接收：' + pausedReceivers.map(m => m.name).join('、') + '（暂停期间不生成自动传递）。'));
      }
      selCard.append(selBody);
      collabMain.append(selCard);

      const currentMember = members.find(m => m.membershipId === page.selectedMemberId);
      if (!page.memberInbox) {
        collabMain.append(element('div', 'loading', '正在加载接收清单...'));
        return;
      }

      const pendingItems = page.memberInbox.items.filter(item => item.state !== 'received');
      const selectedSeqs = page.selectedSeqs || new Set();
      page.selectedSeqs = selectedSeqs;

      const listSec = section('待交接修订', pendingItems.length + ' 项未接收');
      if (currentMember?.mode === 'paused') {
        const note = element('div', 'card-body');
        note.append(element('div', 'field-hint', '该会话当前处于「暂停接收」，请先在会话详情恢复接收后再生成交接。'));
        listSec.append(note);
        collabMain.append(listSec);
        return;
      }

      if (pendingItems.length === 0) {
        const note = element('div', 'card-body');
        note.append(element('div', 'field-hint', '该会话当前无待接收修订。'));
        listSec.append(note);
        collabMain.append(listSec);
        return;
      }

      const normalPending = pendingItems.filter(item => item.risk === 'normal');
      if (normalPending.length > 0) {
        const selectNormalBtn = element('button', 'link-button', '勾选全部普通项');
        selectNormalBtn.type = 'button';
        selectNormalBtn.addEventListener('click', () => {
          for (const item of normalPending) selectedSeqs.add(item.seq);
          page.preview = null;
          page.copied = false;
          renderWorkspace();
        });
        listSec.firstChild.append(selectNormalBtn);
      }

      const listWrap = element('div', 'row-list');
      for (const item of pendingItems) {
        const row = element('label', 'check-row');
        const box = element('input');
        box.type = 'checkbox';
        box.checked = selectedSeqs.has(item.seq);
        box.addEventListener('change', () => {
          if (box.checked) selectedSeqs.add(item.seq);
          else selectedSeqs.delete(item.seq);
          page.preview = null;
          page.copied = false;
          renderWorkspace();
        });
        const info = element('div');
        const head = element('div', 'row-head');
        head.append(
          element('span', 'row-title', 'v' + item.seq + ' · ' + item.title),
          element('span', 'tag' + (item.risk === 'critical' ? ' critical' : ''), item.risk === 'critical' ? '关键变更 · 逐条勾选' : '普通更新')
        );
        info.append(head, element('div', 'row-sub', topicLabel(item.topic) + ' · ' + inboxStateLabel(item.state)));
        row.append(box, info);
        listWrap.append(row);
      }
      listSec.append(listWrap);

      const actionWrap = element('div', 'card-body');
      const genBtn = element('button', 'primary-button full', '生成交接预览（已选 ' + selectedSeqs.size + ' 项）');
      genBtn.type = 'button';
      genBtn.disabled = selectedSeqs.size === 0;
      genBtn.addEventListener('click', async () => {
        genBtn.disabled = true;
        const res = await sendCollab('collab.preview', {
          groupId: page.groupId,
          membershipId: page.selectedMemberId,
          seqs: Array.from(selectedSeqs).sort((a, b) => a - b)
        });
        genBtn.disabled = false;
        if (!res.ok) {
          setNotice('error', '生成预览失败', res.error?.message || '');
          return;
        }
        state.stateRevision = res.stateRevision;
        page.preview = res.data;
        page.copied = false;
        renderWorkspace();
      });
      actionWrap.append(genBtn);
      listSec.append(actionWrap);
      collabMain.append(listSec);

      if (page.preview) {
        const preview = page.preview;
        const pSec = section('受控交接预览', preview.redactions > 0 ? '已脱敏 ' + preview.redactions + ' 处凭证' : '不可信参考帧已包裹');
        const pBody = element('div', 'card-body');
        pBody.append(
          element('div', 'field-hint', '目标：' + preview.targetName + ' (' + preview.targetRole + ') · 版本 r' + preview.stateRevision + ' · ' + preview.byteLength + ' B'),
          element('pre', 'pre-box', preview.text)
        );
        const btnRow = element('div', 'btn-row');
        const copyBtn = element('button', 'primary-button', '复制交接内容（' + preview.seqs.length + ' 项）');
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', async () => {
          copyBtn.disabled = true;
          const res = await sendCollab('collab.copy', { previewId: preview.previewId });
          copyBtn.disabled = false;
          if (!res.ok) {
            if (res.error?.code === 'PREVIEW_STALE') {
              page.preview = null;
              page.copied = false;
              setNotice('warn', '预览已过期', res.error.message);
              renderWorkspace();
            } else {
              setNotice('error', '复制失败', res.error?.message || '');
            }
            return;
          }
          page.copied = true;
          setNotice('ok', '已复制，接收待确认', '复制不会自动记为已接收；将内容交给目标会话后，请独立点击「核实已收到」。');
          renderWorkspace();
        });
        btnRow.append(copyBtn);

        const confirmBtn = element('button', 'secondary-button', '核实已收到（' + preview.seqs.length + ' 项）');
        confirmBtn.type = 'button';
        let confirmReqId = nextRequestId('rcpt');
        confirmBtn.addEventListener('click', async () => {
          confirmBtn.disabled = true;
          const res = await sendCollab('collab.confirmReceipt', {
            groupId: preview.groupId,
            membershipId: preview.membershipId,
            seqs: preview.seqs
          }, {
            requestId: confirmReqId,
            expectedStateRevision: state.stateRevision
          });
          confirmBtn.disabled = false;
          if (!res.ok) {
            if (res.error?.outcome !== 'unknown') confirmReqId = nextRequestId('rcpt');
            setNotice('error', '核实接收失败', res.error?.message || '');
            return;
          }
          state.stateRevision = res.stateRevision;
          page.preview = null;
          page.copied = false;
          setNotice('ok', '已记录手工接收回执', '已确认 ' + preview.seqs.map(s => 'v' + s).join(', ') + '（不代表已完成适配或测试通过）。');
          await refreshCollaboration({ groupId: page.groupId, skipRevisions: true });
          await loadMemberInboxForChecklist(page);
        });
        btnRow.append(confirmBtn);
        pBody.append(btnRow);
        if (page.copied) {
          pBody.append(element('div', 'field-hint', '状态：已复制到剪贴板，等待用户独立核实接收。'));
        }
        pSec.append(pBody);
        collabMain.append(pSec);
      }
    }

    async function openRevisionDetail(groupId, seq, triggerEl) {
      const res = await sendCollab('collab.getRevision', { groupId, seq });
      if (!res.ok) {
        setNotice('error', '读取修订详情失败', res.error?.message || '');
        return;
      }
      state.stateRevision = res.stateRevision;
      pushPage({ kind: 'revisionDetail', revision: res.data.revision, confirmAction: null }, triggerEl);
    }

    function renderRevisionDetailPage(page, focusHeading) {
      const rev = page.revision;
      collabMain.append(pageHeader('v' + rev.seq + ' · ' + rev.title, focusHeading));

      const card = element('section', 'card');
      const body = element('div', 'card-body');
      const tags = element('div', 'btn-row');
      tags.append(
        element('span', 'tag', revisionStatusLabel(rev.status)),
        element('span', 'tag' + (rev.risk === 'critical' ? ' critical' : ''), rev.risk === 'critical' ? '关键变更' : '普通更新'),
        element('span', 'tag', topicLabel(rev.topic))
      );
      body.append(
        tags,
        element('div', 'field-hint', '业务键：' + rev.subject + (rev.baseSeq ? ' · 替代 v' + rev.baseSeq : '') + ' · 发布于 ' + formatTime(rev.publishedAtMs)),
        element('pre', 'pre-box', rev.body || '（正文已清除）')
      );

      const actions = element('div', 'btn-row');
      if (rev.status === 'active') {
        const replaceBtn = element('button', 'primary-button', '替代为新版本');
        replaceBtn.type = 'button';
        replaceBtn.addEventListener('click', () => pushPage({
          kind: 'publish',
          groupId: rev.groupId,
          baseSeq: rev.seq,
          subject: rev.subject,
          topic: rev.topic,
          title: rev.title,
          body: rev.body,
          risk: rev.risk
        }, replaceBtn));
        actions.append(replaceBtn);

        const withdrawBtn = element('button', 'secondary-button', '撤回修订');
        withdrawBtn.type = 'button';
        withdrawBtn.addEventListener('click', () => {
          page.confirmAction = 'withdraw';
          renderWorkspace();
        });
        actions.append(withdrawBtn);
      }

      const deleteBtn = element('button', 'secondary-button danger', '清除正文');
      deleteBtn.type = 'button';
      deleteBtn.addEventListener('click', () => {
        page.confirmAction = 'delete';
        renderWorkspace();
      });
      actions.append(deleteBtn);
      body.append(actions);

      if (page.confirmAction) {
        const isDelete = page.confirmAction === 'delete';
        const warn = element('div', 'banner warn');
        warn.append(
          element('div', 'banner-title', isDelete ? '确认清除此版本正文？' : '确认撤回此修订？'),
          element('div', undefined, isDelete
            ? '清除后标题、业务键和正文会替换为墓碑且不可恢复；Extensor 无法抹除用户已经复制或外部工具已接收的内容。'
            : '撤回后该修订停止分发且不会自动复活旧版本；Extensor 无法抹除用户已经复制或外部工具已接收的内容。')
        );
        const row = element('div', 'btn-row');
        const okBtn = element('button', 'secondary-button danger', isDelete ? '确认清除' : '确认撤回');
        okBtn.type = 'button';
        okBtn.addEventListener('click', async () => {
          const res = await sendCollab(isDelete ? 'collab.deleteContent' : 'collab.withdraw', {
            groupId: rev.groupId,
            seq: rev.seq
          }, { expectedStateRevision: state.stateRevision });
          if (!res.ok) {
            setNotice('error', '操作失败', res.error?.message || '');
            return;
          }
          state.stack = [];
          state.revisions = [];
          state.revisionsCursor = undefined;
          setNotice('ok', isDelete ? '已清除正文' : '已撤回修订', 'v' + rev.seq + ' 已停止分发。');
          await refreshCollaboration({ groupId: rev.groupId });
        });
        const cancelBtn = element('button', 'secondary-button', '取消');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
          page.confirmAction = null;
          renderWorkspace();
        });
        row.append(okBtn, cancelBtn);
        warn.append(row);
        body.append(warn);
      }

      card.append(body);
      collabMain.append(card);
    }

    // ---- Existing local Usage rendering (kept isolated inside #stats-main) ----

    function setLoading(isLoading) {
      refresh.disabled = isLoading;
      if (!isLoading) return;
      if (lastPayload) return;
      content.replaceChildren();
      const loading = element('div', 'loading');
      loading.append(element('span', 'spinner'), element('span', undefined, 'Scanning local usage...'));
      content.append(loading);
    }

    function metric(label, value, detail) {
      const card = element('section', 'metric');
      card.append(element('div', 'metric-label', label));
      card.append(element('div', 'metric-value', value));
      if (detail) card.append(element('div', 'metric-detail', detail));
      return card;
    }

    function section(title, note) {
      const root = element('section', 'section');
      const header = element('header', 'section-header');
      header.append(element('div', 'section-title', title));
      if (note) header.append(element('div', 'section-note', note));
      root.append(header);
      return root;
    }

    function renderScope(payload) {
      for (const button of scopeButtons) {
        const selected = button.dataset.scope === payload.scope;
        button.setAttribute('aria-pressed', selected ? 'true' : 'false');
        if (button.dataset.scope === 'current') button.disabled = payload.workspaceCount === 0;
      }
      scopeMeta.textContent = payload.scope === 'current'
        ? payload.workspaceCount + (payload.workspaceCount === 1 ? ' workspace' : ' workspaces')
        : payload.totalRecords + ' records';
      scopeMeta.title = payload.unattributedRecords > 0
        ? payload.unattributedRecords + ' unattributed records'
        : '';
    }

    function renderAgents(sources, totalTokens) {
      const root = section('Agents', sources.length + ' active');
      const list = element('div', 'agent-list');
      if (!sources.length) list.append(element('span', 'section-note', 'No usage recorded'));
      for (const source of sources) {
        const total = Math.max(1, Number(totalTokens) || 0);
        const share = Math.max(0, Math.min(1, source.tokens / total));
        const row = element('div', 'agent-row');
        const head = element('div', 'agent-head');
        const nameWrap = element('div', 'agent-name-wrap');
        const dot = element('span', 'source-dot ' + source.id);
        nameWrap.append(dot, element('span', 'agent-name', source.label));
        head.append(nameWrap, element('span', 'agent-share', formatPercent(share)));
        const track = element('div', 'agent-track');
        const fill = element('div', 'agent-fill ' + source.id);
        fill.style.width = Math.max(2, Math.round(share * 100)) + '%';
        track.append(fill);
        row.append(
          head,
          track,
          element(
            'div',
            'agent-detail',
            compactNumber(source.tokens) + ' tokens / ' + source.requests + ' requests'
          )
        );
        list.append(row);
      }
      root.append(list);
      return root;
    }

    function renderProviderHealth(providers) {
      const issues = providers.filter(provider => provider.status !== 'ok').length;
      const root = section(
        'Data sources',
        issues > 0 ? issues + (issues === 1 ? ' issue' : ' issues') : 'healthy'
      );
      const list = element('div', 'provider-list');
      if (!providers.length) {
        list.append(element('div', 'section-note', 'No providers enabled'));
      }
      for (const provider of providers) {
        const row = element('div', 'provider-row ' + provider.status);
        const main = element('div', 'provider-main');
        const title = element('div', 'provider-title');
        title.append(
          element('span', 'provider-dot'),
          element('span', 'provider-name', provider.label)
        );
        const detail = provider.message ||
          (provider.recordCount + (provider.recordCount === 1 ? ' record' : ' records'));
        const detailNode = element('div', 'provider-detail', detail);
        detailNode.title = [detail, provider.path].filter(Boolean).join('\\n');
        const stateNode = element(
          'span',
          'provider-state',
          provider.status === 'error' ? 'Error' : provider.status === 'warning' ? 'Limited' : 'OK'
        );
        main.append(title, detailNode);
        row.append(main, stateNode);
        list.append(row);
      }
      root.append(list);
      return root;
    }

    function renderActivity(days) {
      const root = section('Daily activity', 'Last ' + days.length + ' days');
      const chart = element('div', 'chart');
      const max = Math.max(1, ...days.map(day => day.tokens || day.requests));
      for (const day of days) {
        const wrap = element('div', 'bar-wrap');
        wrap.title = day.date + ': ' + compactNumber(day.tokens) + ' tokens / ' + day.requests + ' requests';
        const bar = element('div', 'bar');
        bar.style.height = Math.max(4, Math.round(((day.tokens || day.requests) / max) * 100)) + '%';
        wrap.append(bar);
        chart.append(wrap);
      }
      if (!days.length) chart.append(element('span', 'section-note', 'No activity recorded yet'));
      root.append(chart);
      return root;
    }

    function table(headers, rows) {
      const wrap = element('div', 'table-wrap');
      const tbl = element('table');
      const thead = element('thead');
      const headRow = element('tr');
      for (const header of headers) headRow.append(element('th', header.numeric ? 'numeric' : '', header.label));
      thead.append(headRow);
      const tbody = element('tbody');
      for (const row of rows) {
        const tr = element('tr');
        row.forEach((cell, index) => {
          const td = element('td', headers[index]?.numeric ? 'numeric' : '');
          if (cell?.node) td.append(cell.node);
          else td.textContent = String(cell ?? '');
          tr.append(td);
        });
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      wrap.append(tbl);
      return wrap;
    }

    function statusNode(status) {
      const node = element('span', 'status ' + (status === 'error' ? 'error' : ''), status === 'error' ? 'Error' : 'OK');
      return { node };
    }

    function renderData(payload) {
      const data = payload.data;
      renderScope(payload);
      const grid = element('div', 'metric-grid');
      grid.append(
        metric('Requests', compactNumber(data.totalRequests), data.totalErrors + ' errors'),
        metric('Tokens', compactNumber(data.totalTokens), compactNumber(data.inputTokens) + ' input / ' + compactNumber(data.outputTokens) + ' output'),
        metric('Cache reuse', formatPercent(data.cacheHitRate), compactNumber(data.cacheReadTokens) + ' cached tokens'),
        metric('Error rate', formatPercent(data.errorRate), data.totalErrors + ' failed requests')
      );
      content.replaceChildren(
        grid,
        renderProviderHealth(payload.providers || []),
        renderAgents(data.sources, data.totalTokens),
        renderActivity(data.days)
      );

      const modelSection = section('Models', data.models.length + ' detected');
      modelSection.append(table(
        [{ label: 'Model' }, { label: 'Requests', numeric: true }, { label: 'Tokens', numeric: true }],
        data.models.slice(0, 8).map(model => [model.model, compactNumber(model.requests), compactNumber(model.tokens)])
      ));
      content.append(modelSection);

      const recentSection = section('Recent requests', data.recent.length + ' shown');
      recentSection.append(table(
        [{ label: 'Time' }, { label: 'Model' }, { label: 'Source' }, { label: 'Tokens', numeric: true }, { label: 'Status' }],
        data.recent.map(item => [
          formatTime(item.timestampMs),
          item.model,
          item.source,
          compactNumber(item.tokens),
          statusNode(item.status)
        ])
      ));
      content.append(recentSection);

      footer.textContent = payload.providers.length + ' providers / scanned in ' + payload.durationMs + ' ms';
      footer.title = payload.providers
        .map(provider => provider.label + (provider.path ? ': ' + provider.path : ''))
        .join('\\n');
    }

    function renderUnavailable(payload) {
      scopeMeta.textContent = '';
      scopeMeta.title = '';
      footer.title = '';
      const root = section('Usage data unavailable');
      const empty = element('div', 'empty');
      empty.append(element('h2', 'empty-title', payload.code === 'DATA_DIRECTORY_NOT_FOUND' ? 'Antigravity data not found' : 'Scan failed'));
      empty.append(element('p', 'empty-copy', payload.message || 'Extensor could not read the selected usage data.'));
      empty.append(element('div', 'path', payload.dataDir || 'No data directory selected'));
      const actions = element('div', 'empty-actions');
      const retry = element('button', 'primary-button', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
      actions.append(retry);
      empty.append(actions);
      root.append(empty);
      content.replaceChildren(root);
      footer.textContent = 'Open Extensor settings to configure provider data directories.';
    }

    window.addEventListener('message', event => {
      const message = event.data;
      if (!message) return;
      if (message.type === 'loading') return setLoading(true);
      if (message.type === 'snapshot') {
        lastPayload = message;
        setLoading(false);
        if (message.ok) renderData(message);
        else renderUnavailable(message);
        return;
      }
      if (message.type === 'collab.init' && message.protocol === 1) {
        currentViewId = message.viewId;
        state.context = message.context;
        if (!state.draftDirty) {
          state.stack = [];
        }
        if (message.context.status === 'ready') {
          void refreshCollaboration();
        } else {
          state.groups = [];
          state.independentSessions = [];
          state.activeGroup = undefined;
          state.activeGroupId = undefined;
          state.revisions = [];
          updateTabCounts();
          renderWorkspace();
        }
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
