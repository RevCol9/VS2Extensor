export const HOME_STYLES = `
    /* Handoff summary and first-time setup */
    .handoff-summary .card-body { gap: 6px; padding: 7px 11px 11px; }
    .handoff-summary .row-title { font-size: max(14px, 1rem); }
    .summary-label { font-size: var(--caption); color: var(--subtle); }
    #btn-open-pending { font-size: var(--caption); padding: 0; }
    #btn-open-pending::after {
      content: "";
      width: 5px;
      height: 5px;
      transform: rotate(45deg);
      border-top: 1px solid currentColor;
      border-right: 1px solid currentColor;
      margin-right: 2px;
    }
    .summary-actions { margin-top: 4px; gap: 8px; }
    .summary-actions button { min-height: 30px; }
    .summary-actions .primary-button { flex: 1 1 auto; }
    .receipt-summary, .session-state, .revision-state {
      color: var(--subtle);
      font-size: var(--caption);
      font-variant-numeric: tabular-nums;
    }
    :is(.receipt-summary, .session-state).pending { color: var(--pending); }
    :is(.receipt-summary, .session-state).blocked, .revision-state.critical, .version.critical { color: var(--vscode-errorForeground); }
    :is(.receipt-summary, .session-state):is(.pending, .blocked)::before, .revision-state.active::before {
      display: inline-block;
      content: "";
      width: 5px;
      height: 5px;
      background: currentColor;
      border-radius: 50%;
      margin: 0 5px 2px 0;
    }
    .start-panel .empty { gap: 10px; padding: 14px 12px; }
    .start-panel .empty-title { font-size: 15px; }
    .start-panel .empty-actions button { flex: 1 1 auto; }
    .start-history { padding: 10px 12px 12px; border-top: 1px solid var(--line); }
    .start-history .empty-copy { margin-top: 3px; }
    #btn-empty-view-stats { justify-self: start; }

    /* Flat, keyboard-navigable lists on the two collaboration tabs */
    .section.home-list { background: transparent; border: 0; border-radius: 0; overflow: visible; }
    .home-list .section-header {
      justify-content: flex-start;
      min-height: 32px;
      gap: 2px 8px;
      padding: 0 1px 5px;
    }
    .home-list .section-title { font-size: max(13px, 1rem); }
    .home-list .section-header > :last-child { margin-inline-start: auto; }
    .home-list .section-header .link-button { padding-inline: 2px; }
    .home-list .section-header .link-button, .history-shortcut { font-size: var(--caption); }
    .home-list .list-row, .home-list .card-body { padding: 10px 2px; }
    .home-list .list-row:hover { background: var(--vscode-list-hoverBackground); }
    .home-list .list-row:focus-visible { outline-offset: 0; }
    .session-actions { display: flex; gap: 4px 8px; align-items: center; flex-wrap: wrap; }
    .history-shortcut { position: relative; padding-left: 0; }
    .history-shortcut::before {
      content: "";
      width: 11px;
      height: 11px;
      border: 1.3px solid currentColor;
      border-radius: 50%;
      background: linear-gradient(currentColor, currentColor) 50% 2px / 1px 4px no-repeat,
        linear-gradient(currentColor, currentColor) 5px 5px / 4px 1px no-repeat;
    }
    .session-row { grid-template-columns: 30px minmax(0, 1fr); align-items: center; column-gap: 10px; }
    .session-info { min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; }
    .session-info .row-head { gap: 2px 7px; }
    .session-role { color: var(--subtle); font-size: var(--caption); }
    .tool-mark {
      display: grid;
      place-items: center;
      height: 30px;
      border-radius: 7px;
      color: var(--vscode-charts-blue);
      background: color-mix(in srgb, currentColor 12%, transparent);
      border: 1px solid var(--vscode-contrastBorder, transparent);
      font: 600 14px var(--vscode-editor-font-family, monospace);
    }
    .tool-mark::before { content: ">_"; }
    .tool-mark[data-tool="Claude Code"] { color: var(--vscode-charts-orange, var(--brand)); }
    .tool-mark[data-tool="Claude Code"]::before {
      content: "";
      width: 16px;
      height: 16px;
      background: repeating-conic-gradient(currentColor 0 14deg, transparent 14deg 30deg);
      border-radius: 50%;
    }
    .tool-mark[data-tool="Antigravity"] { color: var(--vscode-charts-purple, var(--accent)); }
    .tool-mark[data-tool="Antigravity"]::before {
      content: "";
      width: 18px;
      height: 14px;
      background: currentColor;
      clip-path: polygon(0 100%, 40% 0, 60% 0, 100% 100%, 78% 100%, 50% 34%, 22% 100%);
    }
    .tool-mark[data-tool="agy CLI"] { color: var(--vscode-charts-green); }
    .tool-mark[data-tool="agy CLI"]::before { content: "$_"; }
    .revision-title { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: baseline; gap: 7px; }
    .version {
      display: inline-block;
      padding: 1px 5px;
      border-radius: 4px;
      color: var(--accent);
      background: color-mix(in srgb, currentColor 10%, transparent);
      font: 500 var(--caption)/1.4 var(--vscode-editor-font-family, monospace);
      font-variant-numeric: tabular-nums;
    }
    .version:empty { display: none; }
    .revision-state.active { color: var(--positive); }
    .revision-state { max-width: 9em; }
    .memory-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
    .memory-actions button { flex: 1 1 auto; }
    .memory-filters { display: grid; grid-template-columns: minmax(0, 1fr); gap: 7px; }
    .memory-filters .filter-bar { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    :lang(en) .memory-filters .filter-bar { grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr); }
    #btn-memory-labels { padding-inline: 1px; font-size: var(--caption); }
    #btn-memory-labels::after {
      content: "";
      width: 5px;
      height: 5px;
      margin-inline: 4px;
      border-bottom: 1px solid currentColor;
      border-right: 1px solid currentColor;
      transform: translateY(-1px) rotate(45deg);
    }
    #btn-memory-labels[aria-expanded="true"]::after { transform: translateY(1px) rotate(225deg); }
    #memory-search-input {
      padding-left: 28px;
      background-image: radial-gradient(circle at 12px 45%, transparent 4px, var(--subtle) 4.6px, var(--subtle) 5.2px, transparent 6px),
        linear-gradient(45deg, transparent 40%, var(--subtle) 45% 55%, transparent 60%);
      background-size: 100% 100%, 5px 5px;
      background-position: center, 16px calc(45% + 5px);
      background-repeat: no-repeat;
    }
    .handoff-progress { display: grid; gap: 6px; }
    .progress-value { font-size: var(--label); font-variant-numeric: tabular-nums; }
    .receipt-meter { appearance: none; width: 100%; height: 5px; border: none; }
    .receipt-meter::-webkit-progress-bar { background: var(--line); border-radius: 4px; }
    .receipt-meter::-webkit-progress-value { background: var(--vscode-testing-iconPassed, var(--vscode-progressBar-background)); border-radius: 4px; }
    @media (max-width: 290px) {
      .session-info .row-head { flex-direction: row; align-items: baseline; }
      .home-list .section-header .session-actions { flex-basis: 100%; justify-content: space-between; }
      .summary-actions button { flex: 1 1 auto; }
      .revision-state { max-width: 6em; }
      :lang(en) .memory-filters .filter-bar { grid-template-columns: minmax(0, 1fr); }
    }
`;
