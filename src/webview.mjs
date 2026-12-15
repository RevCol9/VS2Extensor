/**
 * Browser-side rendering remains JavaScript because it runs inside the
 * CSP-constrained Webview document rather than the extension host.
 * @param {string} nonce
 * @returns {string}
 */
export function getWebviewHtml(nonce) {
  return `<!doctype html>
<html lang="en">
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
    }
    button, input, select { font: inherit; }
    .toolbar { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
    .eyebrow { color: var(--vscode-descriptionForeground); font-size: 10px; letter-spacing: .08em; text-transform: uppercase; }
    h1 { margin: 2px 0 0; font-size: 18px; line-height: 1.2; font-weight: 600; letter-spacing: 0; }
    .actions { display: flex; gap: 4px; }
    .icon-button {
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
    .scope-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; min-width: 0; }
    .segmented { display: inline-flex; min-width: 0; border: 1px solid var(--vscode-widget-border); border-radius: 5px; overflow: hidden; }
    .scope-button {
      min-width: 72px;
      height: 26px;
      padding: 0 9px;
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
    .content { display: grid; gap: 12px; }
    .metric-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .metric {
      min-width: 0;
      padding: 9px 10px;
      border: 1px solid var(--vscode-widget-border);
      border-radius: 6px;
      background: var(--vscode-editor-background);
    }
    .metric-label { color: var(--vscode-descriptionForeground); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .metric-value { margin-top: 3px; font-size: 18px; line-height: 1.2; font-weight: 600; font-variant-numeric: tabular-nums; }
    .metric-detail { margin-top: 2px; color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .section {
      min-width: 0;
      border: 1px solid var(--vscode-widget-border);
      border-radius: 6px;
      background: var(--vscode-editor-background);
      overflow: hidden;
    }
    .section-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--vscode-widget-border); }
    .section-title { font-size: 12px; font-weight: 600; }
    .section-note { color: var(--vscode-descriptionForeground); font-size: 10px; }
    .provider-list { display: grid; }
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
    .agent-list { display: grid; }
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
    .source-dot.cli { background: var(--vscode-charts-green); }
    .source-dot.codex { background: var(--vscode-charts-yellow); }
    .source-dot.claude-code { background: var(--vscode-charts-orange); }
    .source-dot.t3 { background: var(--vscode-charts-yellow); }
    .source-dot.orca { background: var(--vscode-charts-orange); }
    .source-dot.acp { background: var(--vscode-charts-purple); }
    .agent-fill.cli { background: var(--vscode-charts-green); }
    .agent-fill.codex { background: var(--vscode-charts-yellow); }
    .agent-fill.claude-code { background: var(--vscode-charts-orange); }
    .agent-fill.t3 { background: var(--vscode-charts-yellow); }
    .agent-fill.orca { background: var(--vscode-charts-orange); }
    .agent-fill.acp { background: var(--vscode-charts-purple); }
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
    .empty { padding: 18px 12px; text-align: left; }
    .empty-title { margin: 0 0 5px; font-size: 13px; font-weight: 600; }
    .empty-copy { margin: 0; color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.5; }
    .empty-actions { display: flex; gap: 6px; margin-top: 10px; }
    .primary-button {
      min-height: 28px;
      padding: 0 10px;
      border: 1px solid transparent;
      border-radius: 4px;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      cursor: pointer;
    }
    .primary-button:hover { background: var(--vscode-button-hoverBackground); }
    .primary-button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .path { margin-top: 8px; padding: 6px 7px; border-radius: 4px; color: var(--vscode-descriptionForeground); background: var(--vscode-textCodeBlock-background); font-family: var(--vscode-editor-font-family); font-size: 10px; word-break: break-all; }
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
      <div class="eyebrow">Local agent usage</div>
      <h1>Extensor</h1>
    </div>
    <div class="actions">
      <button class="icon-button" id="refresh" type="button" title="Refresh usage data" aria-label="Refresh usage data">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.35 5.65" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M20 4v7h-7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button class="icon-button" id="settings" type="button" title="Open Extensor settings" aria-label="Open Extensor settings">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" stroke="currentColor" stroke-width="1.7"/><path d="M19 13.2a7.8 7.8 0 0 0 0-2.4l2-1.55-2-3.46-2.35.95a8 8 0 0 0-2.08-1.2L14.2 3h-4.4l-.37 2.54a8 8 0 0 0-2.08 1.2L5 5.79 3 9.25l2 1.55a7.8 7.8 0 0 0 0 2.4l-2 1.55 2 3.46 2.35-.95a8 8 0 0 0 2.08 1.2L9.8 21h4.4l.37-2.54a8 8 0 0 0 2.08-1.2l2.35.95 2-3.46-2-1.55Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>
      </button>
    </div>
  </header>
  <div class="scope-bar">
    <div class="segmented" role="group" aria-label="Usage scope">
      <button class="scope-button" type="button" data-scope="current" aria-pressed="false">Workspace</button>
      <button class="scope-button" type="button" data-scope="all" aria-pressed="false">All</button>
    </div>
    <span id="scope-meta" class="scope-meta"></span>
  </div>
  <main id="content" class="content">
    <div class="loading"><span class="spinner"></span><span>Scanning local usage...</span></div>
  </main>
  <div id="footer" class="footer"></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const content = document.getElementById('content');
    const footer = document.getElementById('footer');
    const refresh = document.getElementById('refresh');
    const scopeMeta = document.getElementById('scope-meta');
    const scopeButtons = Array.from(document.querySelectorAll('.scope-button'));
    let lastPayload = null;

    document.getElementById('settings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
    refresh.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
    for (const button of scopeButtons) {
      button.addEventListener('click', () => {
        vscode.postMessage({ type: 'setScope', scope: button.dataset.scope });
      });
    }

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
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
        const state = element(
          'span',
          'provider-state',
          provider.status === 'error' ? 'Error' : provider.status === 'warning' ? 'Limited' : 'OK'
        );
        main.append(title, detailNode);
        row.append(main, state);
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
      const table = element('table');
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
      table.append(thead, tbody);
      wrap.append(table);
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
      if (message?.type === 'loading') return setLoading(true);
      if (message?.type === 'snapshot') {
        lastPayload = message;
        setLoading(false);
        if (message.ok) renderData(message);
        else renderUnavailable(message);
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
