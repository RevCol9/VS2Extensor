import { localizedScript } from './localized-script.mjs';
import { usageDetailsScript } from './usage-details.mjs';

export const usageClientScript = localizedScript((t, english) => `
    ${usageDetailsScript(english)}

    function setLoading(isLoading) {
      refresh.disabled = isLoading;
      if (!isLoading) return;
      if (lastPayload) return;
      content.replaceChildren();
      const loading = element('div', 'loading');
      loading.append(element('span', 'spinner'), element('span', undefined, ${t('正在扫描本地用量...', 'Scanning local usage…')}));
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
      const card = element('button', 'metric');
      card.type = 'button';
      card.id = 'metric-' + config.key;
      card.title = config.label + ${t(' · 查看详情', ' · View details')};
      card.setAttribute('aria-controls', 'metric-detail');
      card.style.setProperty?.('--metric-color', config.color);
      const top = element('span', 'metric-top');
      const head = element('span', 'metric-head');
      const dot = element('span', 'metric-dot');
      dot.style.background = config.color;
      head.append(dot, element('span', 'metric-label', config.label));
      top.append(
        head,
        element('span', 'metric-value', config.value),
        element('span', 'metric-detail', config.detail)
      );
      const meta = element('span', 'metric-meta');
      meta.append(
        element('span', undefined, ${t('均值 ', 'Average ')} + config.avgText),
        element('span', undefined, ${t('峰值 ', 'Peak ')} + config.peakText)
      );
      top.append(meta);
      card.append(top);
      const spark = element('span', 'metric-spark');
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
      const rangeSuffix = usageDateRange === 'today' ? ${t('今日', 'Today')} : usageDateRange === '7d' ? ${t('近7日', 'Last 7 days')} : ${t('全部', 'All')};
      const requests = rangeData?.totalRequests ?? payload.totalRecords;
      scopeMeta.textContent = payload.scope === 'current'
        ? countWithUnit(payload.workspaceCount, ${t(' 个工作区', ' workspace')}) + ' · ' + countWithUnit(requests, ${t(' 条', ' record')})
        : countWithUnit(requests, ${t(' 条记录', ' record')}) + ${t('（', ' (')} + rangeSuffix + ${t('）', ')')};
      scopeMeta.title = payload.unattributedRecords > 0
        ? ${t('另有 ', 'Unattributed · ')} + countWithUnit(payload.unattributedRecords, ${t(' 条未归属工作区记录', ' record')})
        : '';
    }

    function renderAgents(sources, totalTokens) {
      const root = section(${t('Agent 分布', 'Agent usage')}, sources.length + ${t(' 个活跃', ' active')});
      const list = element('div', 'agent-list');
      if (!sources.length) list.append(element('div', 'card-body', ${t('当前范围暂无 Agent 用量记录。', 'No agent usage in this scope.')}));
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
            countWithUnit(compactNumber(source.tokens), ${t(' Token', ' token')}) + ' · ' + countWithUnit(source.requests, ${t(' 次请求', ' request')})
          )
        );
        list.append(row);
      }
      root.append(list);
      return root;
    }

    function staleSourceLabel(provider) {
      return provider.lastSuccessAtMs === undefined
        ? ${t('上次完整读取时间未知', 'Last complete read unknown')}
        : ${t('上次成功 ', 'Last success ')} + new Date(provider.lastSuccessAtMs).toLocaleString();
    }

    function renderProviderHealth(providers) {
      const issues = providers.filter(provider => provider.status !== 'ok').length;
      const root = section(
        ${t('数据源状态', 'Data sources')},
        issues > 0 ? issues + ${t(' 项异常', ' with issues')} : ${t('全部正常', 'All healthy')}
      );
      const list = element('div', 'provider-list');
      if (!providers.length) {
        list.append(element('div', 'card-body', ${t('未启用任何本地数据源', 'No local sources enabled')}));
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
          : provider.message || countWithUnit(provider.recordCount, ${t(' 条记录', ' record')});
        const detailNode = element('div', 'provider-detail', detail);
        detailNode.title = [detail, provider.stale && provider.message, provider.path].filter(Boolean).join('\\n');
        const stateNode = element(
          'span',
          'provider-state',
          provider.stale ? ${t('已过期', 'Stale')} : provider.status === 'ok' ? ${t('正常', 'OK')} :
            provider.recordCount ? ${t('不完整', 'Incomplete')} : ${t('不可用', 'Unavailable')}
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
        const td = element('td', 'section-note', ${t('当前时间范围暂无记录', 'No records in this date range')});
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
      const node = element('span', 'status ' + (status === 'error' ? 'error' : ''), status === 'error' ? ${t('失败', 'Failed')} : ${t('正常', 'OK')});
      return { node };
    }

    function collapsibleTableSection(key, title, noteText, headers, rows) {
      const collapsed = Boolean(collapsedSections[key]);
      const sec = element('section', 'section');
      const header = element('header', 'section-header' + (collapsed ? ' collapsed' : ''));
      header.append(element('div', 'section-title', title));
      const right = element('div', 'section-header-right');
      const toggleBtn = element('button', 'collapse-toggle', collapsed ? ${t('展开 ▸', 'Expand ▸')} : ${t('收起 ▾', 'Collapse ▾')});
      toggleBtn.id = 'btn-toggle-' + key;
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      toggleBtn.setAttribute('aria-label', (collapsed ? ${t('展开', 'Expand ')} : ${t('收起', 'Collapse ')}) + title);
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
      const active = document.activeElement;
      const restoreFocus = active?.id?.startsWith('metric-') && content.contains?.(active) ? active.id : '';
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
      const cacheSpk = cacheSamples.length ? sparkStats(cacheSamples, formatPercent) : { avg: ${t('未知', 'Unknown')}, peak: ${t('未知', 'Unknown')} };
      const errSpk = sparkStats(errSeries, v => formatPercent(v));

      const {grid, panel} = metricGrid([
        {
          key: 'requests',
          label: ${t('请求数', 'Requests')},
          value: compactNumber(rangeData.totalRequests),
          detail: rangeData.totalErrors > 0 ? rangeData.totalErrors + ${t(' 次失败', ' failed')} :
            rangeData.totalRequests ? ${t('全部成功', 'All successful')} : ${t('暂无请求', 'No requests')},
          color: 'var(--vscode-charts-blue)',
          series: reqSeries,
          avgText: reqSpk.avg,
          peakText: reqSpk.peak
        },
        {
          key: 'tokens',
          label: ${t('Token 总量', 'Total tokens')},
          value: compactNumber(rangeData.totalTokens),
          detail: ${t('入 ', 'In ')} + compactNumber(rangeData.inputTokens) + ${t(' / 出 ', ' / Out ')} + compactNumber(rangeData.outputTokens),
          color: 'var(--vscode-charts-green)',
          series: tokSeries,
          avgText: tokSpk.avg,
          peakText: tokSpk.peak
        },
        {
          key: 'cache',
          label: ${t('缓存复用', 'Cache reuse')},
          value: rangeData.cacheHitRate == null ? ${t('未知', 'Unknown')} : formatPercent(rangeData.cacheHitRate),
          detail: rangeData.cacheHitRate == null ? ${t('暂无输入 Token', 'No input tokens')} : ${t('命中 ', 'Hits ')} + compactNumber(rangeData.cacheReadTokens),
          color: 'var(--vscode-charts-purple, var(--vscode-charts-blue))',
          series: cacheSamples.length ? cacheSeries : null,
          fixedMax: 1,
          avgText: cacheSpk.avg,
          peakText: cacheSpk.peak
        },
        {
          key: 'errors',
          label: ${t('错误率', 'Error rate')},
          value: formatPercent(rangeData.errorRate),
          detail: rangeData.totalErrors + ' / ' + countWithUnit(rangeData.totalRequests, ${t(' 次', ' request')}),
          color: 'var(--vscode-charts-red, var(--vscode-errorForeground))',
          series: errSeries,
          fixedMax: 1,
          avgText: errSpk.avg,
          peakText: errSpk.peak
        }
      ], payload.data, rangeData);

      const rangeLabel = usageDateRange === 'today'
        ? (isHourly ? ${t('今日按小时', 'Today by hour')} : ${t('今日', 'Today')})
        : usageDateRange === '7d'
          ? ${t('近 7 日', 'Last 7 days')}
          : ${t('近 ', 'Last ')} + countWithUnit(Math.max(points.length, 1), ${t(' 日', ' day')});

      const trendCard = buildTrendCard(points, {
        title: ${t('用量趋势', 'Usage trend')},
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
            ? ${t('用量刷新失败 · 以下为最近可信快照（已过期）', 'Refresh failed · Showing the last trusted snapshot (stale)')}
            : ${t('部分数据已过期，统计包含以下来源上次成功读取的结果', 'Some sources are stale. Totals include their last successful reads.')})
        );
        for (const provider of staleSources) {
          staleBox.append(element('div', undefined, provider.label + ' · ' +
            staleSourceLabel(provider) + ' · ' + countWithUnit(provider.recordCount, ${t(' 条记录', ' record')})));
        }
        if (payload.refreshFailure) staleBox.append(element('div', undefined, payload.refreshFailure));
        const actions = element('div', 'empty-actions');
        const retry = element('button', 'primary-button', ${t('重试扫描', 'Retry scan')});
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

      nodes.push(grid, panel, trendCard, lowerSplit);
      content.replaceChildren(...nodes);

      const modelSection = collapsibleTableSection(
        'models',
        ${t('模型分布', 'Models')},
        countWithUnit(rangeData.models.length, ${t(' 个模型', ' model')}),
        [{ label: ${t('模型', 'Model')} }, { label: ${t('请求', 'Requests')}, numeric: true }, { label: 'Token', numeric: true }],
        rangeData.models.slice(0, 8).map(model => [model.model, compactNumber(model.requests), compactNumber(model.tokens)])
      );
      content.append(modelSection);

      const recentSection = collapsibleTableSection(
        'recent',
        ${t('最近请求', 'Recent requests')},
        countWithUnit(rangeData.recent.length, ${t(' 条', ' record')}),
        [{ label: ${t('时间', 'Time')} }, { label: ${t('模型', 'Model')} }, { label: ${t('来源', 'Source')} }, { label: 'Token', numeric: true }, { label: ${t('状态', 'Status')} }],
        rangeData.recent.map(item => [
          formatTime(item.timestampMs),
          item.model,
          item.source,
          compactNumber(item.tokens),
          statusNode(item.status)
        ])
      );
      content.append(recentSection);

      footer.textContent = ${t('已启用 ', 'Enabled · ')} + countWithUnit(payload.providers.length, ${t(' 个数据源', ' source')}) +
        ${t(' · 扫描耗时 ', ' · Scan took ')} + payload.durationMs + ' ms' +
        ${t(' · 手工版暂不支持按会话归属用量', ' · Per-session usage is unavailable')};
      footer.title = payload.providers
        .map(provider => provider.label + (provider.path ? ': ' + provider.path : ''))
        .join('\\n');
      if (restoreFocus) document.getElementById(restoreFocus)?.focus({ preventScroll: true });
    }

    function renderUnavailable(payload) {
      metricView = undefined;
      scopeMeta.textContent = '';
      scopeMeta.title = '';
      footer.title = '';
      const root = section(${t('本地用量暂不可用', 'Local usage unavailable')});
      const empty = element('div', 'empty');
      empty.append(element('h2', 'empty-title', payload.code === 'DATA_DIRECTORY_NOT_FOUND' ? ${t('未找到本地数据目录', 'Local data directory not found')} : ${t('本地用量扫描失败', 'Local usage scan failed')}));
      empty.append(element('p', 'empty-copy', payload.message || ${t('Extensor 无法读取所选本地用量数据。', 'Extensor could not read the selected local usage data.')}));
      empty.append(element('div', 'path', payload.dataDir || ${t('未配置数据目录', 'Data directory not configured')}));
      const actions = element('div', 'empty-actions');
      const retry = element('button', 'primary-button', ${t('重试扫描', 'Retry scan')});
      retry.type = 'button';
      retry.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
      actions.append(retry);
      empty.append(actions);
      root.append(empty);
      content.replaceChildren(root);
      footer.textContent = ${t('点击右上角设置按钮可配置 Antigravity / Codex / Claude Code 本地数据目录。', 'Open Settings in the top right to set local data folders for Antigravity, Codex or Claude Code.')};
    }
`);

export const USAGE_CLIENT_SCRIPT = /* @__PURE__ */ usageClientScript();
