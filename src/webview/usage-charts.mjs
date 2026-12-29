import { localizedScript } from './localized-script.mjs';

export const usageChartsScript = localizedScript(t => `
    const SVG_NS = document.querySelector('#refresh svg')?.namespaceURI || '';
    let svgGradCounter = 0;

    function svgEl(tag, attrs) {
      const node = document.createElementNS(SVG_NS, tag);
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          if (v !== undefined && v !== null) node.setAttribute(k, String(v));
        }
      }
      return node;
    }

    function buildSmoothLinePath(coords, minY, maxY) {
      if (coords.length === 0) return '';
      if (coords.length === 1) return 'M ' + coords[0].x.toFixed(1) + ' ' + coords[0].y.toFixed(1);
      let d = 'M ' + coords[0].x.toFixed(1) + ' ' + coords[0].y.toFixed(1);
      const clampY = y => Math.max(minY, Math.min(maxY, y));
      for (let i = 0; i < coords.length - 1; i++) {
        const p0 = coords[Math.max(0, i - 1)];
        const p1 = coords[i];
        const p2 = coords[i + 1];
        const p3 = coords[Math.min(coords.length - 1, i + 2)];
        const cp1x = p1.x + (p2.x - p0.x) / 6;
        const cp1y = clampY(p1.y + (p2.y - p0.y) / 6);
        const cp2x = p2.x - (p3.x - p1.x) / 6;
        const cp2y = clampY(p2.y - (p3.y - p1.y) / 6);
        d += ' C ' + cp1x.toFixed(1) + ' ' + cp1y.toFixed(1) +
          ', ' + cp2x.toFixed(1) + ' ' + cp2y.toFixed(1) +
          ', ' + p2.x.toFixed(1) + ' ' + p2.y.toFixed(1);
      }
      return d;
    }

    function mapSeriesToCoords(values, width, topPad, bottomY, maxVal) {
      const n = values.length;
      if (n === 0) return [];
      const usableH = Math.max(1, bottomY - topPad);
      const safeMax = maxVal > 0 ? maxVal : 1;
      if (n === 1) {
        const y = bottomY - (Math.max(0, values[0]) / safeMax) * usableH;
        return [
          { x: 0, y },
          { x: width, y }
        ];
      }
      const step = width / (n - 1);
      return values.map((val, i) => ({
        x: i * step,
        y: bottomY - (Math.max(0, Number(val) || 0) / safeMax) * usableH
      }));
    }

    function buildSparklineSvg(values, colorVar, fixedMax) {
      const width = 180;
      const height = 34;
      const topPad = 4;
      const bottomY = height - 2;
      const svg = svgEl('svg', {
        class: 'metric-spark-svg',
        viewBox: '0 0 ' + width + ' ' + height,
        preserveAspectRatio: 'none',
        'aria-hidden': 'true'
      });

      const clean = values.filter(v => v !== null).map(v => Math.max(0, Number(v) || 0));
      const peak = Math.max(0, ...clean);
      const maxVal = fixedMax !== undefined ? Math.max(fixedMax, peak) : (peak > 0 ? peak * 1.12 : 1);
      const mean = clean.length ? clean.reduce((a, b) => a + b, 0) / clean.length : 0;

      const gradId = 'ext-spk-' + (++svgGradCounter);
      const defs = svgEl('defs');
      const grad = svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' });
      grad.append(
        svgEl('stop', { offset: '0%', 'stop-color': colorVar, 'stop-opacity': '0.26' }),
        svgEl('stop', { offset: '100%', 'stop-color': colorVar, 'stop-opacity': '0.02' })
      );
      defs.append(grad);
      svg.append(defs);

      const meanY = bottomY - (mean / maxVal) * (bottomY - topPad);
      svg.append(svgEl('line', {
        x1: 0, y1: meanY.toFixed(1), x2: width, y2: meanY.toFixed(1),
        stroke: colorVar, 'stroke-opacity': '0.35', 'stroke-width': '1',
        'stroke-dasharray': '2.5 2.5', 'vector-effect': 'non-scaling-stroke'
      }));

      function drawSegment(coords) {
        if (coords.length === 1) {
          svg.append(svgEl('circle', { cx: coords[0].x, cy: coords[0].y, r: 2, fill: colorVar }));
          return;
        }
        const linePath = buildSmoothLinePath(coords, topPad, bottomY);
        const areaPath = linePath +
          ' L ' + coords[coords.length - 1].x.toFixed(1) + ' ' + height +
          ' L ' + coords[0].x.toFixed(1) + ' ' + height + ' Z';
        svg.append(svgEl('path', { d: areaPath, fill: 'url(#' + gradId + ')' }));
        svg.append(svgEl('path', {
          d: linePath, fill: 'none', stroke: colorVar,
          'stroke-width': '1.6', 'stroke-linecap': 'round',
          'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke'
        }));
      }

      if (clean.length < values.length) {
        // Keep empty buckets on the time axis without drawing a line through them.
        const coords = mapSeriesToCoords(values, width, topPad, bottomY, maxVal);
        let start = 0;
        for (let i = 0; i <= values.length; i++) {
          if (i < values.length && values[i] !== null) continue;
          if (i > start) drawSegment(coords.slice(start, i));
          start = i + 1;
        }
      } else if (peak > 0) {
        drawSegment(mapSeriesToCoords(clean, width, topPad, bottomY, maxVal));
      } else {
        svg.append(svgEl('line', {
          x1: 0, y1: bottomY, x2: width, y2: bottomY,
          stroke: colorVar, 'stroke-opacity': '0.45', 'stroke-width': '1.2',
          'vector-effect': 'non-scaling-stroke'
        }));
      }
      return svg;
    }

    function formatShortTick(label, isHourly) {
      if (!label) return '';
      if (isHourly) return label;
      return label.length >= 10 ? label.slice(5) : label;
    }

    function buildTrendCard(points, options) {
      const isHourly = Boolean(options.isHourly);
      const unitLabel = isHourly ? ${t('时', 'hour')} : ${t('天', 'day')};
      const primaryVals = points.map(p => (Number(p.inputTokens) || 0) + (Number(p.cacheReadTokens) || 0));
      const secondaryVals = points.map(p => Number(p.outputTokens) || 0);
      const totalVals = points.map(p => Number(p.tokens) || 0);
      const reqVals = points.map(p => Number(p.requests) || 0);

      // Fallback for legacy summaries without input/output split on DaySummary
      const hasSplit = primaryVals.some(v => v > 0) || secondaryVals.some(v => v > 0);
      const seriesA = hasSplit ? primaryVals : totalVals;
      const seriesB = hasSplit ? secondaryVals : reqVals;

      const peakA = Math.max(0, ...seriesA);
      const peakB = Math.max(0, ...seriesB);
      const sharedMax = hasSplit
        ? Math.max(1, peakA, peakB) * 1.12
        : Math.max(1, peakA) * 1.12;
      const maxB = hasSplit ? sharedMax : Math.max(1, peakB) * 1.12;

      const totalTokens = totalVals.reduce((a, b) => a + b, 0);
      const totalReqs = reqVals.reduce((a, b) => a + b, 0);
      const totalInCache = primaryVals.reduce((a, b) => a + b, 0);
      const totalOut = secondaryVals.reduce((a, b) => a + b, 0);
      const activeCount = Math.max(1, points.filter(p => (p.tokens || p.requests) > 0).length || points.length);
      const avgTokens = Math.round(totalTokens / activeCount);
      const avgReqs = +(totalReqs / activeCount).toFixed(1);
      const peakTokens = Math.max(0, ...totalVals);

      const card = element('section', 'section trend-card');
      const head = element('div', 'trend-head');
      const titleBox = element('div', 'trend-title-box');
      titleBox.append(
        element('div', 'section-title', options.title || ${t('用量趋势', 'Usage trend')}),
        element('div', 'section-note', ${t('峰值 ', 'Peak ')} + compactNumber(peakTokens) + '/' + unitLabel + ' · ' + options.rangeLabel)
      );

      const legend = element('div', 'trend-legend');
      const legA = element('span', 'legend-item');
      legA.append(
        element('span', 'legend-dot primary'),
        element('span', undefined, (hasSplit ? ${t('输入+缓存 ', 'Input + cache ')} : 'Token ') + compactNumber(hasSplit ? totalInCache : totalTokens))
      );
      const legB = element('span', 'legend-item');
      legB.append(
        element('span', 'legend-dot secondary'),
        element('span', undefined, (hasSplit ? ${t('输出 ', 'Output ')} : ${t('请求 ', 'Requests ')}) + compactNumber(hasSplit ? totalOut : totalReqs))
      );
      legend.append(legA, legB);
      head.append(titleBox, legend);
      card.append(head);

      const body = element('div', 'trend-body');
      if (points.length === 0) {
        body.append(element('div', 'field-hint', ${t('当前时间范围暂无用量记录（已按时间桶聚合，无磁盘重扫）。', 'No usage in this date range. Switching dates uses existing totals without rescanning.')}));
        card.append(body);
        return card;
      }

      const width = 400;
      const height = 112;
      const topPad = 10;
      const bottomY = height - 8;
      const svg = svgEl('svg', {
        class: 'trend-svg',
        viewBox: '0 0 ' + width + ' ' + height,
        preserveAspectRatio: 'none',
        role: 'img',
        'aria-label': ${t('用量趋势曲线图', 'Usage trend chart')}
      });

      const gradAId = 'ext-tr-a-' + (++svgGradCounter);
      const gradBId = 'ext-tr-b-' + (++svgGradCounter);
      const defs = svgEl('defs');
      const gA = svgEl('linearGradient', { id: gradAId, x1: '0', y1: '0', x2: '0', y2: '1' });
      gA.append(
        svgEl('stop', { offset: '0%', 'stop-color': 'var(--vscode-charts-blue)', 'stop-opacity': '0.28' }),
        svgEl('stop', { offset: '100%', 'stop-color': 'var(--vscode-charts-blue)', 'stop-opacity': '0.02' })
      );
      const gB = svgEl('linearGradient', { id: gradBId, x1: '0', y1: '0', x2: '0', y2: '1' });
      gB.append(
        svgEl('stop', { offset: '0%', 'stop-color': 'var(--vscode-charts-green)', 'stop-opacity': '0.20' }),
        svgEl('stop', { offset: '100%', 'stop-color': 'var(--vscode-charts-green)', 'stop-opacity': '0.01' })
      );
      defs.append(gA, gB);
      svg.append(defs);

      for (const ratio of [0.25, 0.5, 0.75, 1]) {
        const y = topPad + (bottomY - topPad) * ratio;
        svg.append(svgEl('line', {
          x1: 0, y1: y.toFixed(1), x2: width, y2: y.toFixed(1),
          stroke: 'var(--vscode-widget-border)', 'stroke-opacity': '0.55',
          'stroke-width': '1', 'vector-effect': 'non-scaling-stroke'
        }));
      }

      const meanA = seriesA.reduce((a, b) => a + b, 0) / Math.max(1, seriesA.length);
      const meanAY = bottomY - (meanA / sharedMax) * (bottomY - topPad);
      svg.append(svgEl('line', {
        x1: 0, y1: meanAY.toFixed(1), x2: width, y2: meanAY.toFixed(1),
        stroke: 'var(--vscode-charts-blue)', 'stroke-opacity': '0.42',
        'stroke-width': '1', 'stroke-dasharray': '3 3', 'vector-effect': 'non-scaling-stroke'
      }));

      const coordsA = mapSeriesToCoords(seriesA, width, topPad, bottomY, sharedMax);
      const coordsB = mapSeriesToCoords(seriesB, width, topPad, bottomY, maxB);

      const lineA = buildSmoothLinePath(coordsA, topPad, bottomY);
      const areaA = lineA +
        ' L ' + coordsA[coordsA.length - 1].x.toFixed(1) + ' ' + bottomY +
        ' L ' + coordsA[0].x.toFixed(1) + ' ' + bottomY + ' Z';
      svg.append(svgEl('path', { d: areaA, fill: 'url(#' + gradAId + ')' }));

      const lineB = buildSmoothLinePath(coordsB, topPad, bottomY);
      const areaB = lineB +
        ' L ' + coordsB[coordsB.length - 1].x.toFixed(1) + ' ' + bottomY +
        ' L ' + coordsB[0].x.toFixed(1) + ' ' + bottomY + ' Z';
      svg.append(svgEl('path', { d: areaB, fill: 'url(#' + gradBId + ')' }));

      svg.append(svgEl('path', {
        d: lineA, fill: 'none', stroke: 'var(--vscode-charts-blue)',
        'stroke-width': '1.8', 'stroke-linecap': 'round',
        'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke'
      }));
      svg.append(svgEl('path', {
        d: lineB, fill: 'none', stroke: 'var(--vscode-charts-green)',
        'stroke-width': '1.4', 'stroke-linecap': 'round',
        'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke'
      }));

      if (options.selectedKey) {
        const idx = points.findIndex(p => p.key === options.selectedKey);
        if (idx >= 0) {
          const pt = points.length === 1 ? coordsA[1] : coordsA[idx];
          svg.append(svgEl('line', {
            x1: pt.x.toFixed(1), y1: topPad, x2: pt.x.toFixed(1), y2: bottomY,
            stroke: 'var(--vscode-focusBorder, var(--vscode-charts-blue))',
            'stroke-width': '1', 'stroke-dasharray': '2 2', 'vector-effect': 'non-scaling-stroke'
          }));
        }
      }

      const canvasWrap = element('div', 'trend-canvas-wrap');
      canvasWrap.append(svg);

      // Accessible interactive hit overlay columns for clicking any point
      const hitRow = element('div', 'trend-hit-row');
      for (const pt of points) {
        const btn = element('button', 'trend-hit-btn' + (options.selectedKey === pt.key ? ' active' : ''));
        btn.type = 'button';
        const tip = pt.key + ${t('：', ' · ')} + countWithUnit(compactNumber(pt.tokens), ${t(' Token', ' token')}) +
          ' / ' + countWithUnit(pt.requests, ${t(' 次请求', ' request')});
        btn.title = tip;
        btn.setAttribute('aria-label', tip);
        btn.addEventListener('click', () => options.onSelectPoint(pt.key));
        hitRow.append(btn);
      }
      canvasWrap.append(hitRow);
      body.append(canvasWrap);

      const axis = element('div', 'trend-axis');
      const firstTick = formatShortTick(points[0]?.key, isHourly);
      const midTick = points.length > 2 ? formatShortTick(points[Math.floor(points.length / 2)]?.key, isHourly) : '';
      const lastTick = points.length > 1 ? formatShortTick(points[points.length - 1]?.key, isHourly) : '';
      axis.append(
        element('span', undefined, firstTick),
        element('span', undefined, midTick),
        element('span', undefined, lastTick)
      );
      body.append(axis);

      const selectedPt = options.selectedKey ? points.find(p => p.key === options.selectedKey) : null;
      if (selectedPt) {
        const detailBar = element('div', 'trend-selected');
        detailBar.append(
          element(
            'span',
            undefined,
            selectedPt.key + ' · ' + countWithUnit(compactNumber(selectedPt.tokens), ${t(' Token', ' token')}) +
            ' · ' + countWithUnit(selectedPt.requests, ${t(' 次请求', ' request')}) +
              (hasSplit ? ${t('（输入+缓存 ', ' (input + cache ')} + compactNumber((selectedPt.inputTokens || 0) + (selectedPt.cacheReadTokens || 0)) + ${t(' / 输出 ', ' / output ')} + compactNumber(selectedPt.outputTokens || 0) + ${t('）', ')')} : '')
          )
        );
        body.append(detailBar);
      }

      const footerRow = element('div', 'trend-footer');
      const f1 = element('div', 'trend-stat');
      f1.append(
        element('span', 'trend-stat-label', hasSplit ? ${t('输入+缓存', 'Input + cache')} : ${t('累计 Token', 'Total tokens')}),
        element('span', 'trend-stat-val', compactNumber(hasSplit ? totalInCache : totalTokens))
      );
      const f2 = element('div', 'trend-stat');
      f2.append(
        element('span', 'trend-stat-label', hasSplit ? ${t('输出 Token', 'Output tokens')} : ${t('累计请求', 'Total requests')}),
        element('span', 'trend-stat-val', compactNumber(hasSplit ? totalOut : totalReqs))
      );
      const f3 = element('div', 'trend-stat');
      f3.append(
        element('span', 'trend-stat-label', ${t('窗口均值', 'Average')}),
        element('span', 'trend-stat-val', compactNumber(avgTokens) + '/' + unitLabel + ' · ' + countWithUnit(avgReqs, ${t('次', ' request')}))
      );
      footerRow.append(f1, f2, f3);
      body.append(footerRow);

      card.append(body);
      return card;
    }
`);

export const USAGE_CHARTS_SCRIPT = /* @__PURE__ */ usageChartsScript();
