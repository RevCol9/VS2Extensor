# Extensor

Extensor is a VS Code management panel for local AI coding usage. It starts with Antigravity desktop, `agy` CLI, Codex, and Claude Code usage, then presents a compact dashboard inside the VS Code sidebar.

The first release focuses on inspecting usage data. It does not inject code into the editor UI, change chat history, switch accounts, or proxy network traffic.

## Features

- Request, token, cache, and error totals
- Usage split by Antigravity desktop, `agy` CLI, Codex, and Claude Code
- Current workspace filtering with per-Agent token distribution
- Daily activity chart
- Model, project, and recent-request summaries
- Manual refresh and configurable auto-refresh
- Worker Thread scanning keeps the extension host responsive
- File-stamp caches avoid reparsing unchanged Codex and Claude sessions
- Per-provider health and partial-failure visibility
- Local-only data processing

## Requirements

- VS Code 1.101 or newer
- Node.js 22.13 or newer for development
- Antigravity data under `~/.gemini/antigravity` by default, or a configured path

The extension reads the same local SQLite conversation data used by Antigravity. When the `agy` CLI data directory exists, its usage is included by default.

Codex usage is read from local JSONL session records under `~/.codex/sessions`.

Claude Code usage is read from local project JSONL records under `~/.claude/projects`.

## Development

```powershell
npm install
npm run typecheck
npm run build
```

Open this folder in VS Code and start the `Run Extensor` launch configuration. You can also run:

```powershell
code --extensionDevelopmentPath="D:\NIII\extensor"
```

Run tests with:

```powershell
npm test
```

Extension logic and data aggregation are written in TypeScript. The Webview
template and browser-side rendering intentionally remain JavaScript because
they run inside VS Code's CSP-constrained Webview document.

## Configuration

- `extensor.antigravityDataDir`: override the Antigravity data directory
- `extensor.usageScope`: use current workspace usage or all local usage
- `extensor.codexDataDir`: override the Codex data directory
- `extensor.includeCodex`: include local Codex session usage
- `extensor.claudeDataDir`: override the Claude Code data directory
- `extensor.includeClaude`: include local Claude Code session usage
- `extensor.includeCli`: include `agy` CLI usage
- `extensor.refreshIntervalMinutes`: refresh interval for the visible dashboard

Extensor writes its scan caches under `plugin_data/extensor` inside the selected data directory. It does not write to the original Powertools cache.

## Privacy

Extensor reads local usage records and displays aggregate values in a VS Code webview. The current version does not make network requests.

## Roadmap

- Track a task's goal, progress, constraints, and next step in the current workspace.
- Review Git changes and explicitly select related files without staging or modifying them.
- Record checks manually and flag results that need verification after code changes.
- Preview and copy a Markdown handoff with selected project references. Nothing is sent automatically.
- Keep usage reporting available separately. Budget alerts and deeper usage analysis are deferred.

## Attribution

The initial Antigravity parser is adapted from [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools), licensed under MIT. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

MIT
