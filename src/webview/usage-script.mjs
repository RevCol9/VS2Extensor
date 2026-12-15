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

    function localDayKey(timestampMs) {
      const d = new Date(timestampMs);
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function filterDayBuckets(days) {
      if (usageDateRange === 'today') {
        const today = localDayKey(Date.now());
        return days.filter(day => day.date === today);
      }
      if (usageDateRange === '7d') {
        return days.slice(-7);
      }
      return days;
    }

    function renderActivity(days) {
      const visibleDays = filterDayBuckets(days);
      const rangeLabel = usageDateRange === 'today' ? 'Today' : usageDateRange === '7d' ? 'Last 7 days' : 'Last ' + days.length + ' days';
      const root = section('Daily activity', rangeLabel);
      const controls = element('div', 'card-body');
      const rangeBar = element('div', 'segmented');
      rangeBar.setAttribute('role', 'group');
      rangeBar.setAttribute('aria-label', '按日视图范围');
      for (const opt of [{ id: 'all', label: '全部' }, { id: '7d', label: '近7日' }, { id: 'today', label: '今日' }]) {
        const btn = element('button', 'scope-button', opt.label);
        btn.type = 'button';
        btn.dataset.dayRange = opt.id;
        btn.setAttribute('aria-pressed', usageDateRange === opt.id ? 'true' : 'false');
        btn.addEventListener('click', () => {
          usageDateRange = opt.id;
          selectedUsageDay = '';
          if (lastGoodPayload && lastGoodPayload.ok) renderData(lastGoodPayload, lastPayload && !lastPayload.ok ? lastPayload : null);
        });
        rangeBar.append(btn);
      }
      controls.append(rangeBar);
      const selectedBucket = selectedUsageDay ? visibleDays.find(day => day.date === selectedUsageDay) : null;
      const totalDayTokens = visibleDays.reduce((sum, day) => sum + (Number(day.tokens) || 0), 0);
      const totalDayReqs = visibleDays.reduce((sum, day) => sum + (Number(day.requests) || 0), 0);
      controls.append(element(
        'div',
        'field-hint',
        selectedBucket
          ? selectedBucket.date + '：' + compactNumber(selectedBucket.tokens) + ' tokens / ' + selectedBucket.requests + ' requests（单日聚合桶）'
          : visibleDays.length > 0
            ? rangeLabel + ' 聚合：' + compactNumber(totalDayTokens) + ' tokens / ' + totalDayReqs + ' requests（点击柱体查看单日）'
            : '当前日期范围暂无记录（已聚合时间桶，无磁盘重扫）。'
      ));
      root.append(controls);

      const chart = element('div', 'chart');
      const max = Math.max(1, ...visibleDays.map(day => day.tokens || day.requests));
      for (const day of visibleDays) {
        const wrap = element('button', 'bar-wrap');
        wrap.type = 'button';
        wrap.style.border = '0';
        wrap.style.background = 'transparent';
        wrap.style.padding = '0';
        wrap.style.cursor = 'pointer';
        wrap.title = day.date + ': ' + compactNumber(day.tokens) + ' tokens / ' + day.requests + ' requests';
        wrap.setAttribute('aria-label', wrap.title);
        wrap.addEventListener('click', () => {
          selectedUsageDay = selectedUsageDay === day.date ? '' : day.date;
          if (lastGoodPayload && lastGoodPayload.ok) renderData(lastGoodPayload, lastPayload && !lastPayload.ok ? lastPayload : null);
        });
        const bar = element('div', 'bar');
        bar.style.height = Math.max(4, Math.round(((day.tokens || day.requests) / max) * 100)) + '%';
        wrap.append(bar);
        chart.append(wrap);
      }
      if (!visibleDays.length) chart.append(element('span', 'section-note', 'No activity recorded in range'));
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

    function renderData(payload, staleFailure) {
      const data = payload.data;
      renderScope(payload);
      if (staleFailure) {
        scopeMeta.textContent = '';
        scopeMeta.title = '';
      }
      const grid = element('div', 'metric-grid');
      grid.append(
        metric('Requests', compactNumber(data.totalRequests), data.totalErrors + ' errors'),
        metric('Tokens', compactNumber(data.totalTokens), compactNumber(data.inputTokens) + ' input / ' + compactNumber(data.outputTokens) + ' output'),
        metric('Cache reuse', formatPercent(data.cacheHitRate), compactNumber(data.cacheReadTokens) + ' cached tokens'),
        metric('Error rate', formatPercent(data.errorRate), data.totalErrors + ' failed requests')
      );
      const nodes = [];
      if (staleFailure) {
        const staleBox = element('div', 'banner warn');
        staleBox.setAttribute('role', 'status');
        staleBox.append(
          element('div', 'banner-title', '用量刷新失败 · 以下为最近可信快照（已过期）'),
          element('div', undefined, staleFailure.message || 'Extensor could not refresh local usage data.')
        );
        const actions = element('div', 'empty-actions');
        const retry = element('button', 'primary-button', 'Retry');
        retry.type = 'button';
        retry.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
        actions.append(retry);
        staleBox.append(actions);
        nodes.push(staleBox);
      }
      nodes.push(
        grid,
        renderProviderHealth(payload.providers || []),
        renderAgents(data.sources, data.totalTokens),
        renderActivity(data.days)
      );
      content.replaceChildren(...nodes);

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

      footer.textContent = payload.providers.length + ' providers / scanned in ' + payload.durationMs + ' ms' +
        ' · Session attribution unavailable (manual edition)';
      footer.title = payload.providers
        .map(provider => provider.label + (provider.path ? ': ' + provider.path : ''))
        .join('\\n');
    }

    function renderUnavailable(payload) {
      if (lastGoodPayload && lastGoodPayload.ok) {
        renderData(lastGoodPayload, payload);
        return;
      }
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
