import { localizedScript } from './localized-script.mjs';

export const usageDetailsScript = localizedScript(t => `
    // Keep only the selection. All numbers come from the currently displayed snapshot.
    let metricView;
    const exactCount = value => value.toLocaleString('en-US');
    const metricPageSize = 8;

    function metricReading(key, row) {
      const { requests, tokens, errors = 0, inputTokens = 0, cacheReadTokens = 0, outputTokens = 0 } = row;
      const inputs = inputTokens + cacheReadTokens;
      if (key === 'tokens') return {
        value: exactCount(tokens),
        detail: ${t('普通输入 ', 'Uncached input ')} + exactCount(inputTokens) +
          ${t(' · 缓存读取 ', ' · Cache reads ')} + exactCount(cacheReadTokens) +
          ${t(' · 输出 ', ' · Output ')} + exactCount(outputTokens)
      };
      if (key === 'cache') return {
        value: inputs ? formatPercent(cacheReadTokens / inputs) : ${t('未知', 'Unknown')},
        detail: ${t('缓存读取 ', 'Cache reads ')} + exactCount(cacheReadTokens) + ' / ' +
          ${t('全部输入 ', 'Total input ')} + exactCount(inputs)
      };
      if (key === 'errors') return {
        value: formatPercent(requests ? errors / requests : 0),
        detail: ${t('失败 / 请求 ', 'Failed / requests ')} + exactCount(errors) + ' / ' + exactCount(requests)
      };
      return {
        value: exactCount(requests),
        detail: ${t('成功 ', 'Successful ')} + exactCount(requests - errors) + ${t(' · 失败 ', ' · Failed ')} + exactCount(errors)
      };
    }

    function metricRows(data, range, total) {
      const { group, key } = metricView;
      if (group === 'time') {
        const periods = usageDateRange === 'today' ? data.todayHours :
          usageDateRange === 'all' ? data.historyDays ?? range.days : range.days;
        const rows = (periods ?? []).filter(row => row.requests).reverse();
        // Include undated records and any days outside the worker's bounded detail window.
        const remaining = { date: ${t('更早或时间未知', 'Earlier or undated')} };
        for (const field of ['requests', 'errors', 'aborted', 'tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens']) {
          remaining[field] = (total[field] ?? 0) - rows.reduce((sum, row) => sum + (row[field] ?? 0), 0);
        }
        if (remaining.requests > 0) rows.push(remaining);
        return rows;
      }
      const field = key === 'cache' ? 'cacheReadTokens' : key;
      const rows = group === 'model' ? range.models : group === 'project' ? range.projects : range.sources;
      return [...(rows ?? [])].sort((a, b) => b[field] - a[field] || b.requests - a.requests);
    }

    function metricGroupRow(key, row, total) {
      const line = element('li', 'metric-line');
      const data = metricReading(key, row);
      if (key === 'errors' && row.aborted) {
        data.detail += ${t(' · 其中中断关联 ', ' · On aborted turns ')} + exactCount(row.aborted);
      }
      const name = row.label ?? row.model ?? row.name ?? row.date ?? row.hour;
      const share = key === 'requests' || key === 'tokens';
      const numerator = key === 'cache' ? row.cacheReadTokens : row[key];
      const denominator = share ? total[key] : key === 'cache' ? row.inputTokens + row.cacheReadTokens : row.requests;
      const ratio = denominator > 0 ? numerator / denominator : 0;
      const head = element('div', 'metric-pair');
      head.append(element('bdi', 'metric-name', name), element('strong', undefined, data.value));
      const track = element('div', 'metric-track');
      const fill = element('div');
      fill.style.width = Math.min(100, ratio * 100) + '%';
      track.append(fill);
      track.setAttribute('aria-hidden', 'true');
      line.append(head, track, element('div', 'metric-caption',
        (share ? ${t('占比 ', 'Share ')} + formatPercent(ratio) + ' · ' : '') + data.detail));
      return line;
    }

    function recentFailures(items) {
      const block = element('details', 'metric-failures');
      block.id = 'metric-failures';
      block.open = Boolean(metricView.showFailures);
      const summary = element('summary', undefined, ${t('最近失败请求', 'Recent failed requests')} + ' · ' + items.length);
      summary.id = 'metric-failure-toggle';
      const view = metricView;
      block.addEventListener('toggle', () => { if (block.isConnected) view.showFailures = block.open; });
      block.append(summary);
      for (const item of items) {
        const line = element('div', 'metric-line');
        const label = item.aborted ? ${t('中断轮次', 'Aborted turn')} : ${t('失败', 'Failed')};
        const time = item.timestampMs > 0 ? formatTime(item.timestampMs, true) : ${t('时间未知', 'Time unknown')};
        line.append(element('div', undefined, item.source + ' · ' + item.model),
          element('div', 'metric-caption', time + ' · ' + label + ' · ' + exactCount(item.tokens) + ' Token'));
        block.append(line);
      }
      return block;
    }

    function metricNote(key, range) {
      const notes = [];
      if (key === 'errors') {
        notes.push(${t('失败包含 Codex 中断轮次中的请求。仅凭中断记录无法判断原因。', 'Failures include requests in aborted Codex turns. The log does not establish what caused the interruption.')});
      }
      if (usageDateRange === 'all' && range.totalRequests > range.days.reduce((sum, day) => sum + day.requests, 0)) {
        notes.push(range.days.length
          ? ${t('上方数值统计全部记录。曲线的均值和峰值仅覆盖最近 ', 'The total covers all records. The chart average and peak cover the last ')} +
            countWithUnit(range.days.length, ${t(' 个有记录日', ' active day')}) + ${t('。', '.')}
          : ${t('没有可用于绘图的日期。', 'No dates available for the chart.')});
      }
      return notes.join(' ');
    }

    function metricGrid(configs, data, range) {
      const grid = element('div', 'metric-grid');
      const panel = element('section', 'section metric-panel');
      panel.id = 'metric-detail';
      const buttons = new Map();

      function close() {
        if (!metricView) return;
        const button = buttons.get(metricView.key);
        metricView = undefined;
        paint();
        button.focus();
      }

      function escape(event) {
        if (event.key !== 'Escape' || !metricView) return;
        event.preventDefault();
        close();
      }
      panel.addEventListener('keydown', escape);
      grid.addEventListener('keydown', escape);
      for (const config of configs) {
        const button = metricCard(config);
        buttons.set(config.key, button);
        button.addEventListener('click', () => {
          if (config.key === metricView?.key) return close();
          metricView = { key: config.key, group: metricView?.group ?? 'source', page: 0 };
          paint();
          document.getElementById('metric-detail-title').focus({ preventScroll: true });
          panel.scrollIntoView?.({ block: 'nearest' });
        });
        grid.append(button);
      }

      function paint() {
        for (const [key, button] of buttons) {
          button.setAttribute('aria-expanded', String(metricView?.key === key));
        }
        panel.replaceChildren();
        panel.hidden = !metricView;
        if (!metricView) return;
        const config = configs.find(item => item.key === metricView.key);
        panel.setAttribute('aria-labelledby', 'metric-detail-title');
        panel.style.setProperty?.('--metric-color', config.color);
        const header = element('header', 'section-header');
        const title = element('h2', 'section-title', config.label + ${t('详情', ' details')});
        title.id = 'metric-detail-title';
        title.tabIndex = -1;
        const collapse = element('button', 'collapse-toggle', ${t('收起', 'Close')});
        collapse.id = 'metric-close';
        collapse.type = 'button';
        collapse.addEventListener('click', close);
        header.append(title, collapse);
        const total = {
          ...range, requests: range.totalRequests, tokens: range.totalTokens,
          errors: range.totalErrors, aborted: range.totalAborted
        };
        const headline = metricReading(config.key, total);
        const intro = element('div', 'metric-intro');
        const dates = usageDateRange === 'today' ? ${t('今日', 'Today')} :
          usageDateRange === '7d' ? ${t('近 7 日', 'Last 7 days')} : ${t('全部日期', 'All dates')};
        intro.append(element('strong', 'metric-exact', headline.value), element('span', 'section-note', dates),
          element('div', 'metric-caption', headline.detail));
        if (config.key === 'errors' && total.errors) {
          const breakdown = ${t('中断关联 ', 'On aborted turns ')} + exactCount(total.aborted ?? 0) +
            ${t(' · 其他失败 ', ' · Other failures ')} + exactCount(total.errors - (total.aborted ?? 0));
          intro.append(element('div', 'metric-caption', breakdown));
        }
        const note = metricNote(config.key, range);
        if (note) intro.append(element('div', 'metric-caption section-note', note));
        panel.append(header, intro);
        if (config.key === 'errors' && range.recentErrors?.length) panel.append(recentFailures(range.recentErrors));
        const controls = element('div', 'metric-groups');
        controls.setAttribute('role', 'group');
        controls.setAttribute('aria-label', ${t('分组方式', 'Group by')});
        const groups = {
          source: ${t('来源', 'Source')}, model: ${t('模型', 'Model')}, project: ${t('项目', 'Project')},
          time: usageDateRange === 'today' ? ${t('小时', 'Hour')} : ${t('日期', 'Date')}
        };
        for (const [key, label] of Object.entries(groups)) {
          const button = element('button', 'scope-button', label);
          button.id = 'metric-by-' + key;
          button.type = 'button';
          button.setAttribute('aria-pressed', String(metricView.group === key));
          button.addEventListener('click', () => {
            metricView.group = key;
            metricView.page = 0;
            paint();
            document.getElementById(button.id).focus({ preventScroll: true });
          });
          controls.append(button);
        }
        panel.append(controls);
        const rows = metricRows(data, range, total);
        const pages = Math.max(1, Math.ceil(rows.length / metricPageSize));
        const page = metricView.page = Math.min(metricView.page, pages - 1);
        const start = page * metricPageSize;
        const list = element('ul', 'metric-rows');
        list.id = 'metric-rows';
        list.tabIndex = -1;
        list.setAttribute('aria-label', groups[metricView.group]);
        for (const row of rows.slice(start, start + metricPageSize)) list.append(metricGroupRow(config.key, row, total));
        if (!rows.length) list.append(element('li', 'card-body section-note', ${t('当前范围暂无请求', 'No requests in this range')}));
        panel.append(list);
        if (pages > 1) {
          const pagination = element('div', 'metric-pages');
          const pageButton = (id, label, index) => {
            const button = element('button', 'collapse-toggle', label);
            button.type = 'button';
            button.id = id;
            button.disabled = index < 0 || index >= pages;
            button.addEventListener('click', () => {
              metricView.page = index;
              paint();
              document.getElementById('metric-rows').focus();
            });
            return button;
          };
          pagination.append(
            pageButton('metric-previous', ${t('上一页', 'Previous')}, page - 1),
            element('span', 'section-note', (page + 1) + ' / ' + pages),
            pageButton('metric-next', ${t('下一页', 'Next')}, page + 1)
          );
          panel.append(pagination);
        }
      }
      paint();
      return { grid, panel };
    }
`);
