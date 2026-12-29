export const HISTORY_STYLES = `
    .history-sources {
      display: grid;
      grid-template-columns: auto auto auto auto;
      gap: 2px;
      padding: 2px;
      border: 1px solid var(--line);
      border-radius: 5px;
      background: var(--surface);
    }
    .history-source {
      min-width: 0;
      min-height: 27px;
      padding: 3px 4px;
      border: 1px solid transparent;
      border-radius: 3px;
      background: transparent;
      color: var(--subtle);
      font-size: 11px;
      cursor: pointer;
      overflow-wrap: anywhere;
    }
    .history-source:hover { background: var(--vscode-list-hoverBackground); color: var(--vscode-foreground); }
    .history-source[aria-pressed="true"] {
      color: var(--vscode-list-activeSelectionForeground);
      background: var(--vscode-list-activeSelectionBackground);
      border-color: var(--vscode-contrastActiveBorder, transparent);
      font-weight: 600;
    }
    .history-source:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
    @media (max-width: 310px) {
      .history-sources { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    .history-project .section-header { justify-content: flex-start; }
    .history-project .section-title { min-width: 0; overflow-wrap: anywhere; }
    .history-project .section-note { font-variant-numeric: tabular-nums; }
    .history-project .section-header .link-button { margin-inline-start: auto; padding-inline: 0; }
    .history-row { min-width: 0; gap: 3px; }
    .history-row-head { display: flex; align-items: center; justify-content: space-between; gap: 3px 8px; flex-wrap: wrap; }
    .history-row .row-title { flex: 1 1 94px; }
    .history-preview-action { color: var(--accent); font-size: 11px; margin-inline-start: auto; }
    .history-preview-action::after {
      content: "";
      display: inline-block;
      margin: 0 2px 1px 5px;
      width: 5px;
      height: 5px;
      border-top: 1px solid currentColor;
      border-right: 1px solid currentColor;
      transform: rotate(45deg);
    }
    .history-meta, .history-linked, .history-reason {
      min-width: 0;
      font-size: 11px;
      line-height: 1.45;
      color: var(--subtle);
    }
    .history-meta { display: flex; flex-wrap: wrap; gap: 2px 10px; align-items: baseline; font-variant-numeric: tabular-nums; }
    .history-id { font-family: var(--vscode-editor-font-family, monospace); overflow-wrap: anywhere; }
    .history-linked { color: var(--vscode-foreground); }
    .history-unavailable .row-title { color: var(--subtle); font-weight: 500; }
    .history-reason { color: var(--vscode-foreground); }
    .history-identity { display: grid; min-width: 0; gap: 3px; }
    .history-target { color: var(--vscode-foreground); font-size: 11px; font-weight: 600; }
    .history-turn { padding: 8px 10px; min-width: 0; }
    .history-turn + .history-turn { border-top: 1px solid var(--line); }
    .history-assistant { color: var(--accent); }
    .history-turn .link-button { padding-inline: 0; }
    .history-turn .history-message {
      display: block;
      width: 100%;
      min-width: 0;
      height: 9em;
      margin-top: 4px;
      padding: 3px 0;
      border-color: transparent;
      background: transparent;
      color: var(--vscode-foreground);
      font: inherit;
      line-height: 1.55;
      overflow-wrap: anywhere;
    }
    @supports (field-sizing: content) {
      .history-turn .history-message { field-sizing: content; min-height: 2.2em; height: auto; max-height: 16em; }
    }
`;
