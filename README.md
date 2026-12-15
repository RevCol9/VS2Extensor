# Extensor

Extensor is a local VS Code sidebar panel for AI coding usage and offline multi-session manual handoff. It reads local usage records from Antigravity desktop, `agy` CLI, Codex, and Claude Code, and adds per-project local collaboration groups with controlled handoff preview, clipboard copy, and manual receipt confirmation.

The current manual edition runs completely offline with zero network requests. It does not inject prompts into third-party chats, modify repository files or Git state, detect context compaction automatically, attribute usage to individual collaboration sessions, or report token-savings claims.

## Features

- Local collaboration groups, independent session profiles, private per-session rules/notes, topic subscriptions, and revision replacement/withdrawal
- Controlled manual handoff preview and clipboard copy with untrusted reference framing, forged-tag neutralization, and local credential redaction; copy never auto-confirms receipt
- Separate manual receipt confirmation, per-member gap detection, and Workspace Trust restricted-mode isolation
- Request, token, cache, and error totals across Antigravity desktop, `agy` CLI, Codex, and Claude Code
- Current workspace vs. all-local usage scope, aggregated daily activity buckets (all / last 7 days / today / single day), and stale-snapshot fallback on scan failure
- Worker Thread scanning and SQLite collaboration storage keep the extension host responsive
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

The initial Antigravity parser is adapted from [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools), licensed under MIT. See `THIRD_PARTY_NOTICES.md`.

## License

MIT
