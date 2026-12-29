import { HISTORY_STYLES } from './history-styles.mjs';
import { HOME_STYLES } from './home-styles.mjs';

export const WEBVIEW_STYLES = `
    :root {
      color-scheme: light dark;
      font-size: var(--vscode-font-size, 13px);
      --line: var(--vscode-contrastBorder, color-mix(in srgb, var(--vscode-foreground) 14%, transparent));
      --subtle: var(--vscode-descriptionForeground);
      --accent: var(--vscode-textLink-foreground);
      --surface: var(--vscode-editor-background);
      --muted-surface: color-mix(in srgb, var(--vscode-foreground) 5%, var(--vscode-sideBar-background));
      --brand: #ff7850;
      --caption: max(11px, .88rem);
      --label: max(12px, 1rem);
      --pending: color-mix(in srgb, var(--vscode-charts-orange, var(--brand)) 74%, var(--vscode-foreground));
      --positive: color-mix(in srgb, var(--vscode-testing-iconPassed, var(--vscode-charts-green)) 85%, var(--vscode-foreground));
    }
    .vscode-light {
      color-scheme: light;
      --brand: #bc3912;
      --pending: color-mix(in srgb, var(--vscode-charts-orange, var(--brand)) 52%, var(--vscode-foreground));
      --positive: color-mix(in srgb, var(--vscode-testing-iconPassed, var(--vscode-charts-green)) 48%, var(--vscode-foreground));
    }
    .vscode-dark { color-scheme: dark; }
    .vscode-high-contrast, .vscode-high-contrast-light {
      --brand: var(--vscode-foreground);
      --subtle: var(--vscode-foreground);
      --pending: var(--vscode-foreground);
      --positive: var(--vscode-foreground);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 6px 12px 16px;
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      line-height: 1.45;
      overflow-x: hidden;
      overflow-wrap: anywhere;
    }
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
    .toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
    .brand { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .brand-mark { width: 18px; height: 18px; color: var(--brand); flex: none; }
    #project-name { color: var(--subtle); font-size: var(--label); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    #project-name:not(:empty)::before { content: "/"; margin-right: 7px; color: var(--subtle); }
    h1 { margin: 0; font-size: 15px; line-height: 1.25; font-weight: 650; letter-spacing: -.02em; }
    h2 { margin: 0; font-size: 13px; line-height: 1.3; font-weight: 600; }
    h2:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; border-radius: 3px; }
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
    .context-bar { display: grid; gap: 6px; margin-bottom: 5px; }
    .context-bar:empty, #notice-slot:empty, #collab-stats-slot:empty { display: none; }
    .context-row { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0; }
    .select-input, .text-input, .textarea-input {
      width: 100%;
      min-width: 0;
      min-height: 28px;
      padding: 4px 7px;
      border: 1px solid var(--vscode-input-border, var(--line));
      border-radius: 5px;
      font-size: var(--label);
      color: var(--vscode-input-foreground, var(--vscode-foreground));
      background: var(--vscode-input-background, var(--vscode-editor-background));
    }
    .select-input { flex: 1 1 108px; min-width: 0; }
    .context-row > select { flex: 1 1 92px; }
    .context-row .group-select { font-weight: 600; }
    .context-row .secondary-button { background: transparent; border-color: var(--vscode-contrastBorder, transparent); padding-inline: 5px; }
    .context-row .secondary-button:hover { background: var(--vscode-toolbar-hoverBackground); }
    @media (max-width: 349px) { .context-row .project-select { flex-basis: 100%; } }
    .textarea-input { min-height: 76px; resize: vertical; line-height: 1.45; }
    .history-comparison { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 172px), 1fr)); }
    .select-input:focus-visible, .text-input:focus-visible, .textarea-input:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 0;
    }
    .tabs {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr) minmax(0, 1fr);
      margin-bottom: 12px;
      border-bottom: 1px solid var(--line);
    }
    :lang(en) .tabs { grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) minmax(0, 1fr); }
    .tab-button {
      min-height: 34px;
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
      padding: 5px 2px;
      border: none;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--subtle);
      font-size: var(--label);
      font-weight: 500;
      cursor: pointer;
      min-width: 0;
      overflow-wrap: anywhere;
      line-height: 1.3;
    }
    .tab-button:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-foreground); }
    .tab-button[aria-selected="true"] {
      color: var(--vscode-foreground);
      font-weight: 600;
      border-bottom-color: var(--vscode-contrastActiveBorder, var(--brand));
    }
    .tab-count {
      padding: 1px 5px;
      background: var(--muted-surface);
      border-radius: 8px;
      font-size: 10px;
      font-variant-numeric: tabular-nums;
    }
    .tab-button[aria-selected="true"] .tab-count { color: var(--brand); background: color-mix(in srgb, var(--brand) 12%, transparent); }
    .tab-button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .content { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
    #notice-slot:not(:empty) { margin-bottom: 10px; }
    .hidden, [hidden], body[data-usage="false"] .usage-only { display: none !important; }
    .btn-row > button, .empty-actions > button, .page-header > h2, .scope-controls, .segmented {
      min-width: 0;
      max-width: 100%;
      overflow-wrap: anywhere;
    }
    .banner {
      padding: 8px 10px;
      border: 1px solid var(--line);
      border-inline-start-width: 3px;
      border-radius: 6px;
      background: var(--surface);
      font-size: var(--label);
      line-height: 1.45;
      display: grid;
      gap: 6px;
      min-width: 0;
    }
    .banner.warn { border-inline-start-color: var(--vscode-editorWarning-foreground); }
    .banner.error { border-inline-start-color: var(--vscode-errorForeground); }
    .banner.ok { border-inline-start-color: var(--vscode-testing-iconPassed); }
    .banner-title { font-weight: 600; word-break: break-word; }
    .card, .section {
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: var(--surface);
      overflow: hidden;
    }
    .card-body { min-width: 0; padding: 10px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; }
    .section-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 7px 10px;
      border-bottom: 1px solid var(--line);
    }
    .section-header.collapsed { border-bottom: 0; }
    .section-header-right { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
    .collapse-toggle {
      min-height: 20px;
      padding: 1px 6px;
      border: 1px solid var(--vscode-contrastBorder, var(--vscode-widget-border));
      border-radius: 4px;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
      line-height: 1.3;
      cursor: pointer;
    }
    .collapse-toggle:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-foreground); }
    .collapse-toggle:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .section-title { font-size: var(--label); font-weight: 600; min-width: 0; }
    .section-note { color: var(--subtle); font-size: var(--caption); min-width: 0; }
    .row-list { display: grid; grid-template-columns: minmax(0, 1fr); }
    .list-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-width: 0;
      gap: 4px;
      width: 100%;
      padding: 8px 10px;
      border: 0;
      border-bottom: 1px solid var(--line);
      background: transparent;
      text-align: left;
      cursor: pointer;
    }
    .list-row:last-child { border-bottom: 0; }
    .list-row:hover { background: var(--vscode-list-hoverBackground); }
    .list-row:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .static-row {
      display: grid;
      gap: 3px;
      padding: 7px 10px;
      border-bottom: 1px solid var(--line);
    }
    .static-row:last-child { border-bottom: 0; }
    .proposal summary { padding: 8px 10px; cursor: pointer; overflow-wrap: anywhere; }
    .proposal summary:hover { background: var(--vscode-list-hoverBackground); }
    .proposal summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .proposal summary .tag { margin-inline-start: 6px; vertical-align: middle; }
    .proposal summary .field-hint { display: block; margin-top: 3px; }
    .proposal[open] summary { border-bottom: 1px solid var(--line); }
    .proposal .pre-box, .proposal .field-hint { overflow-wrap: anywhere; }
    .proposal .proposal-before { border-inline-start: 3px solid var(--subtle); }
    .proposal .proposal-after { border-inline-start: 3px solid var(--accent); }
    .row-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 8px; min-width: 0; }
    .row-title { font-size: var(--label); font-weight: 600; min-width: 0; word-break: break-word; overflow-wrap: anywhere; }
    .row-sub { color: var(--subtle); font-size: var(--caption); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 8px; min-width: 0; }
    .timeline-source { display: block; overflow-wrap: anywhere; }
    .pending-filters {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 4px;
      padding: 6px;
      border-bottom: 1px solid var(--vscode-widget-border);
    }
    .pending-filters button { padding: 3px 4px; font-variant-numeric: tabular-nums; }
    @media (min-width: 390px) {
      .pending-filters { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    .pending-filters [aria-pressed="true"] {
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      border-color: var(--vscode-contrastActiveBorder, transparent);
    }
    .pending-row .link-button { padding: 0; text-align: left; }
    .pending-row .row-title { color: var(--vscode-foreground); font-size: 12px; }
    .pending-row .secondary-button { min-height: 24px; padding: 2px 6px; }
    .tag {
      display: inline-flex;
      align-items: center;
      max-width: 100%;
      padding: 1px 6px;
      border: 1px solid var(--vscode-contrastBorder, transparent);
      background: var(--muted-surface);
      border-radius: 4px;
      font-size: var(--caption);
      color: var(--subtle);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tag.critical { border-color: var(--vscode-editorWarning-foreground); color: var(--vscode-editorWarning-foreground); }
    .tag.ok { border-color: var(--vscode-testing-iconPassed); color: var(--vscode-testing-iconPassed); }
    .tag.error { border-color: var(--vscode-errorForeground); color: var(--vscode-errorForeground); }
    .btn-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .primary-button, .secondary-button, .link-button {
      min-height: 28px;
      max-width: 100%;
      padding: 4px 10px;
      border-radius: 4px;
      font-size: var(--label);
      line-height: 1.35;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      word-break: break-word;
    }
    .primary-button {
      font-weight: 500;
      border: 1px solid var(--vscode-contrastBorder, transparent);
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
    }
    .primary-button:hover { background: var(--vscode-button-hoverBackground); }
    .primary-button.full { width: 100%; }
    .secondary-button {
      border: 1px solid var(--line);
      color: var(--vscode-foreground);
      background: var(--muted-surface);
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
    .page-header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 4px; min-width: 0; }
    .page-header h2 { min-width: 0; flex: 1 1 120px; word-break: break-word; overflow-wrap: anywhere; }
    .field { display: grid; gap: 4px; min-width: 0; }
    .field-label { font-size: 11px; font-weight: 600; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .field-hint { color: var(--subtle); font-size: var(--caption); line-height: 1.45; }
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
    .search-row { display: flex; gap: 6px; align-items: center; min-width: 0; }
    .scope-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 8px; min-width: 0; }
    .scope-controls { display: flex; flex: 1 1 auto; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
    .segmented {
      display: flex;
      flex: 1 1 auto;
      gap: 2px;
      max-width: 100%;
      min-width: 0;
      padding: 2px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: var(--surface);
    }
    .scope-button {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 25px;
      padding: 2px 7px;
      border: 1px solid transparent;
      border-radius: 4px;
      color: var(--subtle);
      background: transparent;
      font-size: var(--caption);
      cursor: pointer;
    }
    .scope-button:hover { background: var(--vscode-toolbar-hoverBackground); }
    .scope-button[aria-pressed="true"] {
      background: var(--vscode-list-activeSelectionBackground);
      color: var(--vscode-list-activeSelectionForeground);
      border-color: var(--vscode-contrastActiveBorder, transparent);
      font-weight: 600;
    }
    .scope-button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .scope-button[disabled] { opacity: .5; cursor: default; }
    .scope-meta { min-width: 0; color: var(--subtle); font-size: var(--caption); font-variant-numeric: tabular-nums; }

    /* Compact telemetry KPI sparkline cards */
    .metric-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }
    .metric {
      padding: 0;
      cursor: pointer;
      text-align: left;
      color: inherit;
      min-width: 0;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: var(--surface);
      overflow: hidden;
    }
    .metric:hover, .metric[aria-expanded="true"] {
      border-color: var(--vscode-contrastActiveBorder, var(--metric-color));
      background: var(--vscode-list-hoverBackground, var(--vscode-editor-background));
    }
    .metric:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .metric-head::after {
      content: "";
      width: 5px;
      height: 5px;
      flex: 0 0 auto;
      margin: 0 2px 2px auto;
      border-right: 1px solid currentColor;
      border-bottom: 1px solid currentColor;
      transform: rotate(45deg);
      color: var(--vscode-descriptionForeground);
    }
    .metric[aria-expanded="true"] .metric-head::after { transform: rotate(225deg); margin-bottom: -2px; }
    .metric-value, .metric-detail { display: block; }
    .metric-top { padding: 9px 10px 3px; min-width: 0; }
    .metric-head { display: flex; align-items: center; gap: 5px; min-width: 0; }
    .metric-dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; }
    .metric-label { color: var(--subtle); font-size: var(--caption); }
    .metric-value { margin: 3px 0; font-size: 20px; line-height: 1.2; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: -.02em; }
    .metric-detail { color: var(--subtle); font-size: var(--caption); }
    .metric-meta {
      margin-top: 4px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      color: var(--vscode-descriptionForeground);
      flex-wrap: wrap;
      font-size: 10px;
      font-variant-numeric: tabular-nums;
    }
    .metric-meta > span { min-width: 0; }
    .metric-spark { height: 28px; width: 100%; line-height: 0; margin-top: 2px; }
    .metric-spark-svg { display: block; width: 100%; height: 28px; }
    .metric-panel { border-top: 2px solid var(--vscode-contrastActiveBorder, var(--metric-color)); font-variant-numeric: tabular-nums; }
    .metric-intro { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; padding: 8px 10px; }
    .metric-exact { font-size: 18px; font-weight: 600; }
    .metric-caption { width: 100%; font-size: 11px; line-height: 1.5; }
    .metric-groups { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin: 2px 9px 8px; }
    .metric-groups > button { min-width: 0; white-space: normal; padding: 3px; border: 0; border-radius: 4px; font-size: 11px; }
    .metric-rows { list-style: none; padding: 0; margin: 0; }
    .metric-line { padding: 7px 10px; border-top: 1px solid var(--vscode-widget-border); }
    .metric-line .metric-caption { color: var(--vscode-descriptionForeground); font-size: 10.5px; }
    .metric-pair { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 3px 8px; font-size: 11px; }
    .metric-pair strong { font-weight: 600; margin-left: auto; }
    .metric-track { border-radius: 2px; margin: 5px 0; height: 3px; background: var(--line); }
    .metric-track > div { height: 100%; border-radius: inherit; background: var(--metric-color); }
    .metric-pages { display: flex; gap: 4px; align-items: center; justify-content: space-between; flex-wrap: wrap; padding: 6px 9px; }
    .metric-pages button:disabled { opacity: .5; cursor: default; }
    .metric-failures { margin: 0 10px 7px; font-size: 11px; }
    .metric-failures summary { color: var(--vscode-textLink-foreground); cursor: pointer; padding: 4px 0; }
    .metric-failures .metric-line { padding-inline: 0; }
    .metric-rows:focus-visible, .metric-failures summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    @media (max-width: 300px) {
      .metric-groups { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .metric-top { padding: 7px 6px 2px; }
      .metric-value { font-size: 17px; }
      .metric-meta { gap: 2px 4px; }
    }

    /* Dual-series smooth area curve card */
    .trend-head {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 4px 8px;
      padding: 8px 10px 6px;
      border-bottom: 1px solid var(--vscode-widget-border);
    }
    .trend-title-box { display: grid; gap: 1px; min-width: 0; }
    .trend-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 10px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
    .legend-item { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
    .legend-dot { width: 7px; height: 2.5px; border-radius: 2px; display: inline-block; }
    .legend-dot.primary { background: var(--vscode-charts-blue); }
    .legend-dot.secondary { background: var(--vscode-charts-green); }
    .trend-body { padding: 8px 10px 9px; display: grid; gap: 6px; }
    .trend-canvas-wrap { position: relative; width: 100%; height: 104px; }
    .trend-svg { display: block; width: 100%; height: 104px; }
    .trend-hit-row { position: absolute; inset: 0; display: flex; align-items: stretch; }
    .trend-hit-btn {
      flex: 1 1 0;
      min-width: 0;
      border: 0;
      padding: 0;
      background: transparent;
      cursor: pointer;
    }
    .trend-hit-btn:hover { background: var(--vscode-list-hoverBackground); opacity: .28; }
    .trend-hit-btn.active { background: var(--vscode-charts-blue); opacity: .12; }
    .trend-hit-btn:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .trend-axis {
      display: flex;
      justify-content: space-between;
      color: var(--vscode-descriptionForeground);
      font-size: 9.5px;
      font-variant-numeric: tabular-nums;
      opacity: .85;
    }
    .trend-selected {
      padding: 4px 7px;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background);
      font-size: 10px;
      color: var(--vscode-foreground);
      font-variant-numeric: tabular-nums;
    }
    .trend-footer {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
      padding-top: 6px;
      border-top: 1px solid var(--vscode-widget-border);
    }
    .trend-stat { display: grid; gap: 1px; min-width: 0; }
    .trend-stat-label { font-size: 9.5px; color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .trend-stat-val { font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }

    .stats-two-col { display: grid; gap: 10px; }
    .provider-list, .agent-list { display: grid; }
    .provider-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
      min-width: 0;
      padding: 6px 10px;
      border-bottom: 1px solid var(--vscode-widget-border);
    }
    .provider-row:last-child { border-bottom: 0; }
    .provider-main { min-width: 0; }
    .provider-title { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .provider-dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; background: var(--vscode-testing-iconPassed); }
    .provider-row.warning .provider-dot { background: var(--vscode-editorWarning-foreground); }
    .provider-row.error .provider-dot { background: var(--vscode-testing-iconFailed); }
    .provider-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; font-weight: 600; }
    .provider-detail { margin-top: 1px; color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .provider-state { color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; }
    .provider-row.warning .provider-state { color: var(--vscode-editorWarning-foreground); }
    .provider-row.error .provider-state { color: var(--vscode-errorForeground); }
    .agent-row { min-width: 0; padding: 7px 10px; border-bottom: 1px solid var(--vscode-widget-border); }
    .agent-row:last-child { border-bottom: 0; }
    .agent-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; min-width: 0; }
    .agent-name-wrap { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .agent-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; font-weight: 600; }
    .agent-share { color: var(--vscode-descriptionForeground); font-size: 10px; font-variant-numeric: tabular-nums; }
    .agent-track { height: 4px; margin-top: 5px; overflow: hidden; border-radius: 2px; background: var(--line); }
    .agent-fill { height: 100%; border-radius: 2px; background: var(--vscode-charts-blue); }
    .agent-detail { margin-top: 3px; color: var(--vscode-descriptionForeground); font-size: 10px; font-variant-numeric: tabular-nums; }
    .source-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--vscode-charts-blue); flex: 0 0 auto; }
    .source-dot.cli, .agent-fill.cli { background: var(--vscode-charts-green); }
    .source-dot.codex, .agent-fill.codex, .source-dot.t3, .agent-fill.t3 { background: var(--vscode-charts-yellow); }
    .source-dot.claude-code, .agent-fill.claude-code, .source-dot.orca, .agent-fill.orca { background: var(--vscode-charts-orange); }
    .source-dot.acp, .agent-fill.acp { background: var(--vscode-charts-purple); }
    .table-wrap { overflow: auto; max-height: 220px; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { padding: 5px 8px; border-bottom: 1px solid var(--vscode-widget-border); text-align: left; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    th { position: sticky; top: 0; z-index: 1; color: var(--vscode-descriptionForeground); background: var(--vscode-editor-background); font-weight: 500; }
    tr:last-child td { border-bottom: 0; }
    .numeric { text-align: right; font-variant-numeric: tabular-nums; }
    .status { display: inline-flex; align-items: center; gap: 4px; }
    .status::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--vscode-testing-iconPassed); }
    .status.error::before { background: var(--vscode-testing-iconFailed); }
    .empty { padding: 12px; text-align: left; display: grid; gap: 8px; }
    .empty-title { margin: 0; font-size: 13px; font-weight: 600; }
    .empty-copy { margin: 0; color: var(--subtle); font-size: var(--label); line-height: 1.55; }
    .empty-actions { display: flex; flex-wrap: wrap; gap: 6px; }
    .path { padding: 6px 7px; border-radius: 4px; color: var(--vscode-descriptionForeground); background: var(--vscode-textCodeBlock-background); font-family: var(--vscode-editor-font-family); font-size: 10px; word-break: break-all; }
    .footer { margin-top: 8px; color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.45; word-break: break-word; }
    .loading { display: flex; align-items: center; gap: 8px; padding: 10px 2px; color: var(--vscode-descriptionForeground); font-size: 11px; }
    .spinner { width: 12px; height: 12px; border: 1.5px solid var(--vscode-progressBar-background); border-right-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
    @media (min-width: 520px) {
      .metric-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
      .stats-two-col { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
    }
    @media (max-width: 270px) {
      body { padding: 5px 8px 12px; }
      .toolbar { gap: 6px; }
      .tabs { gap: 2px; }
      .tab-button, .scope-button { padding-inline: 3px; white-space: normal; }
      .empty-actions > button { width: 100%; }
      .row-head, .row-sub { flex-direction: column; align-items: flex-start; gap: 3px; }
      .btn-row > button { flex: 1 1 auto; }
      .trend-footer { grid-template-columns: minmax(0, 1fr); }
    }
    @media (max-width: 220px) {
      .metric-grid { grid-template-columns: minmax(0, 1fr); }
    }
    ${HOME_STYLES}
    ${HISTORY_STYLES}
`;
