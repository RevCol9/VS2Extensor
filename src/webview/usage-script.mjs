export const USAGE_CLIENT_SCRIPT = `
    function setLoading(isLoading) {
      refresh.disabled = isLoading;
      if (!isLoading) return;
      if (lastPayload) return;
      content.replaceChildren();
      const loading = element('div', 'loading');
      loading.append(element('span', 'spinner'), element('span', undefined, '正在扫描本地用量...'));
      content.append(loading);
    }

    function selectActiveRangeData(payloadData) {
      if (payloadData?.ranges && payloadData.ranges[usageDateRange]) {
        return payloadData.ranges[usageDateRange];
      }
      return payloadData;
    }

    function seriesPointsForRange(payloadData, rangeData) {
      if (usageDateRange === 'today' && Array.isArray(payloadData?.todayHours) && payloadData.todayHours.length > 0) {
        return {
          isHourly: true,
          points: payloadData.todayHours.map(h => ({
            key: h.hour,
            requests: h.requests || 0,
            tokens: h.tokens || 0,
            inputTokens: h.inputTokens || 0,
            cacheReadTokens: h.cacheReadTokens || 0,
            outputTokens: h.outputTokens || 0,
            errors: h.errors || 0
          }))
        };
      }
      const days = Array.isArray(rangeData?.days) ? rangeData.days : [];
      return {
        isHourly: false,
        points: days.map(day => ({
          key: day.date,
          requests: day.requests || 0,
          tokens: day.tokens || 0,
          inputTokens: day.inputTokens || 0,
          cacheReadTokens: day.cacheReadTokens || 0,
          outputTokens: day.outputTokens || 0,
          errors: day.errors || 0
        }))
      };
    }

    function sparkStats(values, formatter) {
      const clean = values.map(v => Math.max(0, Number(v) || 0));
      if (!clean.length) return { avg: formatter(0), peak: formatter(0) };
      const sum = clean.reduce((a, b) => a + b, 0);
      const peak = Math.max(...clean);
      return { avg: formatter(sum / clean.length), peak: formatter(peak) };
    }

    function metricCard(config) {
      const card = element('section', 'metric');
      const top = element('div', 'metric-top');
      const head = element('div', 'metric-head');
      const dot = element('span', 'metric-dot');
      dot.style.background = config.color;
      head.append(dot, element('span', 'metric-label', config.label));
      top.append(
        head,
        element('div', 'metric-value', config.value),
        element('div', 'metric-detail', config.detail)
      );
      const meta = element('div', 'metric-meta');
      meta.append(
        element('span', undefined, '均值 ' + config.avgText),
        element('span', undefined, '峰值 ' + config.peakText)
      );
      top.append(meta);
      card.append(top);
      const spark = element('div', 'metric-spark');
      if (config.series) spark.append(buildSparklineSvg(config.series, config.color, config.fixedMax));
      card.append(spark);
      return card;
    }

    function renderScope(payload, rangeData) {
      for (const button of scopeButtons) {
        const selected = button.dataset.scope === payload.scope;
        button.setAttribute('aria-pressed', selected ? 'true' : 'false');
        if (button.dataset.scope === 'current') button.disabled = payload.workspaceCount === 0;
      }
      for (const button of dayRangeButtons) {
        const selected = button.dataset.dayRange === usageDateRange;
        button.setAttribute('aria-pressed', selected ? 'true' : 'false');
      }
      const rangeSuffix = usageDateRange === 'today' ? '今日' : usageDateRange === '7d' ? '近7日' : '全部';
      scopeMeta.textContent = payload.scope === 'current'
        ? payload.workspaceCount + ' 个工作区 · ' + (rangeData?.totalRequests ?? payload.totalRecords) + ' 条'
        : (rangeData?.totalRequests ?? payload.totalRecords) + ' 条记录（' + rangeSuffix + '）';
      scopeMeta.title = payload.unattributedRecords > 0
        ? '另有 ' + payload.unattributedRecords + ' 条未归属工作区记录'
        : '';
    }

    function renderAgents(sources, totalTokens) {
      const root = section('Agent 分布', sources.length + ' 个活跃');
      const list = element('div', 'agent-list');
      if (!sources.length) list.append(element('div', 'card-body', '当前范围暂无 Agent 用量记录。'));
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
            compactNumber(source.tokens) + ' Token · ' + source.requests + ' 次请求'
          )
        );
        list.append(row);
      }
      root.append(list);
      return root;
    }

    function staleSourceLabel(provider) {
      return provider.lastSuccessAtMs === undefined
        ? '上次完整读取时间未知'
        : '上次成功 ' + new Date(provider.lastSuccessAtMs).toLocaleString();
    }

    function renderProviderHealth(providers) {
      const issues = providers.filter(provider => provider.status !== 'ok').length;
      const root = section(
        '数据源状态',
        issues > 0 ? issues + ' 项异常' : '全部正常'
      );
      const list = element('div', 'provider-list');
      if (!providers.length) {
        list.append(element('div', 'card-body', '未启用任何本地数据源'));
      }
      for (const provider of providers) {
        const row = element('div', 'provider-row ' + provider.status);
        const main = element('div', 'provider-main');
        const title = element('div', 'provider-title');
        title.append(
          element('span', 'provider-dot'),
          element('span', 'provider-name', provider.label)
        );
        const detail = provider.stale
          ? staleSourceLabel(provider)
          : provider.message || (provider.recordCount + ' 条记录');
        const detailNode = element('div', 'provider-detail', detail);
        detailNode.title = [detail, provider.stale && provider.message, provider.path].filter(Boolean).join('\\n');
        const stateNode = element(
          'span',
          'provider-state',
          provider.stale ? '已过期' : provider.status === 'ok' ? '正常' :
            provider.recordCount ? '不完整' : '不可用'
        );
        main.append(title, detailNode);
        row.append(main, stateNode);
        list.append(row);
      }
      root.append(list);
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
      if (!rows.length) {
        const tr = element('tr');
        const td = element('td', 'section-note', '当前时间范围暂无记录');
        td.colSpan = headers.length;
        tr.append(td);
        tbody.append(tr);
      } else {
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
      }
      tbl.append(thead, tbody);
      wrap.append(tbl);
      return wrap;
    }

    function statusNode(status) {
      const node = element('span', 'status ' + (status === 'error' ? 'error' : ''), status === 'error' ? '失败' : '正常');
      return { node };
    }

    function collapsibleTableSection(key, title, noteText, headers, rows) {
      const collapsed = Boolean(collapsedSections[key]);
      const sec = element('section', 'section');
      const header = element('header', 'section-header' + (collapsed ? ' collapsed' : ''));
      header.append(element('div', 'section-title', title));
      const right = element('div', 'section-header-right');
      const toggleBtn = element('button', 'collapse-toggle', collapsed ? '展开 ▸' : '收起 ▾');
      toggleBtn.id = 'btn-toggle-' + key;
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      toggleBtn.setAttribute('aria-label', (collapsed ? '展开' : '收起') + title);
      toggleBtn.addEventListener('click', () => {
        collapsedSections[key] = !collapsedSections[key];
        persistUiState();
        if (lastPayload?.ok) renderData(lastPayload);
      });
      right.append(toggleBtn, element('div', 'section-note', noteText));
      header.append(right);
      sec.append(header);
      if (!collapsed) {
        sec.append(table(headers, rows));
      }
      return sec;
    }

    function renderData(payload) {
      const rangeData = selectActiveRangeData(payload.data);
      renderScope(payload, rangeData);
      const staleSources = payload.providers.filter(provider => provider.stale);

      const { isHourly, points } = seriesPointsForRange(payload.data, rangeData);
      const reqSeries = points.map(p => p.requests);
      const tokSeries = points.map(p => p.tokens);
      const cacheSeries = points.map(p => {
        const eligible = p.inputTokens + p.cacheReadTokens;
        return eligible > 0 ? p.cacheReadTokens / eligible : null;
      });
      const cacheSamples = cacheSeries.filter(rate => rate !== null);
      const errSeries = points.map(p => p.requests > 0 ? (p.errors || 0) / p.requests : 0);

      const reqSpk = sparkStats(reqSeries, v => compactNumber(Math.round(v)));
      const tokSpk = sparkStats(tokSeries, v => compactNumber(Math.round(v)));
      const cacheSpk = cacheSamples.length ? sparkStats(cacheSamples, formatPercent) : { avg: '未知', peak: '未知' };
      const errSpk = sparkStats(errSeries, v => formatPercent(v));

      const grid = element('div', 'metric-grid');
      grid.append(
        metricCard({
          label: '请求数',
          value: compactNumber(rangeData.totalRequests),
          detail: rangeData.totalErrors > 0 ? rangeData.totalErrors + ' 次失败' : '全部成功',
          color: 'var(--vscode-charts-blue)',
          series: reqSeries,
          avgText: reqSpk.avg,
          peakText: reqSpk.peak
        }),
        metricCard({
          label: 'Token 总量',
          value: compactNumber(rangeData.totalTokens),
          detail: '入 ' + compactNumber(rangeData.inputTokens) + ' / 出 ' + compactNumber(rangeData.outputTokens),
          color: 'var(--vscode-charts-green)',
          series: tokSeries,
          avgText: tokSpk.avg,
          peakText: tokSpk.peak
        }),
        metricCard({
          label: '缓存复用',
          value: rangeData.cacheHitRate == null ? '未知' : formatPercent(rangeData.cacheHitRate),
          detail: rangeData.cacheHitRate == null ? '暂无输入 Token' : '命中 ' + compactNumber(rangeData.cacheReadTokens),
          color: 'var(--vscode-charts-purple, var(--vscode-charts-blue))',
          series: cacheSamples.length ? cacheSeries : null,
          fixedMax: 1,
          avgText: cacheSpk.avg,
          peakText: cacheSpk.peak
        }),
        metricCard({
          label: '错误率',
          value: formatPercent(rangeData.errorRate),
          detail: rangeData.totalErrors + ' / ' + rangeData.totalRequests + ' 次',
          color: 'var(--vscode-charts-red, var(--vscode-errorForeground))',
          series: errSeries,
          fixedMax: 1,
          avgText: errSpk.avg,
          peakText: errSpk.peak
        })
      );

      const rangeLabel = usageDateRange === 'today'
        ? (isHourly ? '今日按小时' : '今日')
        : usageDateRange === '7d'
          ? '近 7 日'
          : '近 ' + Math.max(points.length, 1) + ' 日';

      const trendCard = buildTrendCard(points, {
        title: '用量趋势',
        rangeLabel,
        isHourly,
        selectedKey: selectedUsageDay,
        onSelectPoint: key => {
          selectedUsageDay = selectedUsageDay === key ? '' : key;
          if (lastPayload?.ok) renderData(lastPayload);
        }
      });

      const nodes = [];
      if (payload.refreshFailure || staleSources.length) {
        const staleBox = element('div', 'banner warn');
        staleBox.setAttribute('role', 'status');
        staleBox.append(
          element('div', 'banner-title', payload.refreshFailure
            ? '用量刷新失败 · 以下为最近可信快照（已过期）'
            : '部分数据已过期，统计包含以下来源上次成功读取的结果')
        );
        for (const provider of staleSources) {
          staleBox.append(element('div', undefined, provider.label + ' · ' +
            staleSourceLabel(provider) + ' · ' + provider.recordCount + ' 条记录'));
        }
        if (payload.refreshFailure) staleBox.append(element('div', undefined, payload.refreshFailure));
        const actions = element('div', 'empty-actions');
        const retry = element('button', 'primary-button', '重试扫描');
        retry.type = 'button';
        retry.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
        actions.append(retry);
        staleBox.append(actions);
        nodes.push(staleBox);
      }

      const lowerSplit = element('div', 'stats-two-col');
      lowerSplit.append(
        renderAgents(rangeData.sources, rangeData.totalTokens),
        renderProviderHealth(payload.providers || [])
      );

      nodes.push(grid, trendCard, lowerSplit);
      content.replaceChildren(...nodes);

      const modelSection = collapsibleTableSection(
        'models',
        '模型分布',
        rangeData.models.length + ' 个模型',
        [{ label: '模型' }, { label: '请求', numeric: true }, { label: 'Token', numeric: true }],
        rangeData.models.slice(0, 8).map(model => [model.model, compactNumber(model.requests), compactNumber(model.tokens)])
      );
      content.append(modelSection);

      const recentSection = collapsibleTableSection(
        'recent',
        '最近请求',
        rangeData.recent.length + ' 条',
        [{ label: '时间' }, { label: '模型' }, { label: '来源' }, { label: 'Token', numeric: true }, { label: '状态' }],
        rangeData.recent.map(item => [
          formatTime(item.timestampMs),
          item.model,
          item.source,
          compactNumber(item.tokens),
          statusNode(item.status)
        ])
      );
      content.append(recentSection);

      footer.textContent = '已启用 ' + payload.providers.length + ' 个数据源 · 扫描耗时 ' + payload.durationMs + ' ms' +
        ' · 手工版暂不支持按会话归属用量';
      footer.title = payload.providers
        .map(provider => provider.label + (provider.path ? ': ' + provider.path : ''))
        .join('\\n');
    }

    function renderUnavailable(payload) {
      scopeMeta.textContent = '';
      scopeMeta.title = '';
      footer.title = '';
      const root = section('本地用量暂不可用');
      const empty = element('div', 'empty');
      empty.append(element('h2', 'empty-title', payload.code === 'DATA_DIRECTORY_NOT_FOUND' ? '未找到本地数据目录' : '本地用量扫描失败'));
      empty.append(element('p', 'empty-copy', payload.message || 'Extensor 无法读取所选本地用量数据。'));
      empty.append(element('div', 'path', payload.dataDir || '未配置数据目录'));
      const actions = element('div', 'empty-actions');
      const retry = element('button', 'primary-button', '重试扫描');
      retry.type = 'button';
      retry.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
      actions.append(retry);
      empty.append(actions);
      root.append(empty);
      content.replaceChildren(root);
      footer.textContent = '点击右上角设置按钮可配置 Antigravity / Codex / Claude Code 本地数据目录。';
    }
`;
