export const USAGE_CLIENT_SCRIPT = `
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
`;
