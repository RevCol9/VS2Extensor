# Contributing to Extensor

See the [roadmap](ROADMAP.md) for planned work and the [change log](CHANGELOG.md) for changes already in the code. When working on a listed task, include its ID in the pull request.

## Set up

Use Node.js 22.13.0 or later and VS Code 1.101.0 or later. Create a branch from `main`.

Run `npm ci`, then prepare the empty data roots for the isolated **Run Extensor** launch profile. Run this once at the repository root.

```bash
node -e "for (const name of ['antigravity/conversations','antigravity-cli/conversations','codex/sessions','claude/projects']) require('node:fs').mkdirSync('.vscode-test/providers/'+name,{recursive:true})"
```

Press F5, choose **Run Extensor**, then open a trusted local folder in the new window. **Run Extensor (User Data)** reads your actual tool directories. Use the isolated profile for screenshots and reproductions.

## Find the right code

| If you want to change… | Start here |
| --- | --- |
| Activation, commands or sidebar messaging | [Extension host](src/extension.ts) and [Webview entry](src/webview.mjs) |
| Usage sources, workspace attribution or refresh | [Providers](src/providers/), [workspace filters](src/workspace/) and [scan Worker](src/worker/) |
| Revision selection, handoff or restore | [Context selection](src/collaboration/context/) and [preview controllers](src/collaboration/host/) |
| Persistence, migrations or cross-window consistency | [Collaboration storage](src/collaboration/storage/) and [Worker protocol](src/collaboration/storage/worker-protocol.ts) |
| A new coding tool | [Adapter evidence and requirements](src/collaboration/adapters/README.md) |

## Test a change

Write a focused reproduction for a bug or a behavior test for a feature. Worker tests use compiled files in `dist/`. For example, to exercise usage snapshots and rendering after changing the scan code, run the following commands.

```bash
npm run build
node --import tsx --test tests/provider-snapshot.test.mjs tests/usage-view.test.mjs
```

Run `npm test` for the full suite. It runs the type check and build first. Run `npm run check` to check the five compiled entry points. [CI](.github/workflows/ci.yml) runs the suite on Windows and Ubuntu with Node.js 22 and 24 in UTC and Asia/Shanghai.

| Area | What to verify |
| --- | --- |
| Usage | Return normalized records from [providers](src/providers/). Keep parsing separate from rendering. Cover a successful scan, a missing or failing source, recovery and workspace changes. For date changes, test midnight and a time zone with daylight saving transitions. |
| Collaboration | Check permissions, stale views, concurrent writes and retries. Preserve runtime checks at the [Worker boundary](src/collaboration/storage/worker-protocol.ts) even when TypeScript checks the caller. |
| SQLite | Declare each migration's schema changes alongside its implementation in [migrations.ts](src/collaboration/storage/migrations.ts). Use temporary databases to test upgrades, backups, failed migrations and reopening. |
| Tool adapters | Record the tool version, environment and entry point in the [capability matrix](src/collaboration/adapters/README.md#能力矩阵). Distinguish synthetic tests from observed behavior. Verify identity, revocation and receipts separately. |
| Webview and host | Run `npm run test:host -- "<path to VS Code executable>"`. Describe any interactions that required a separate manual check. |
| Packaging and README | Run `npm run package` and then `python3 scripts/check-vsix.py` with a single generated VSIX in the repository root. Check the packaged README and the [artwork](media/readme/) in both color themes. |

## Additional checks

Run the checks that cover your change. Commands using `node scripts/...` expect a fresh `npm run build`. The Windows terminal tests require the specific local executables described in each adapter guide.

| Command | What it exercises |
| --- | --- |
| `npm run typecheck` or `npm run watch` | Check types or rebuild during development |
| `node scripts/test-m04-host.mjs "<Code.exe>" --no-clipboard` | First use without providers, an untrusted folder, and an empty window |
| `node scripts/test-m04-host.mjs "<Code.exe>" --modules-only` | Four module combinations, an English handoff and restore, a language change and a storage round trip in an isolated profile |
| `npm run test:codex -- "<Code.exe>" "<codex.exe>" --compact` | [Codex handoff and explicit compaction](src/collaboration/adapters/README.md#如何复验) |
| `npm run test:claude -- "<Code.exe>" "<claude.exe>" "<Git bash.exe>"` | [Claude Code root sessions and subagent boundaries](src/collaboration/adapters/README.md#如何复验-claude-code) |
| `npm run test:agy -- "<agy.exe>"` | [Offline agy CLI and ACP identity checks](src/collaboration/adapters/README.md#antigravity-与-agy-cli-验收) |
| `npm run bench:collaboration` | Synthetic SQLite workloads |
| `npm run bench:collaboration -- --history` | Compare first and repeated operations on fixed histories, including permission and receipt checks |
| `npm run verify:real` | Opt-in check using real local usage data. Keep the results private. |
| `node --import tsx/esm scripts/test-vsix-install.mjs "<Code.exe>" . extensor-0.1.0.vsix` | Install the package in an isolated profile, exercise the sidebar and uninstall it |

## Documentation and artwork

Update [中文](README.md) and [English](README.en.md) together. Keep detailed workflows in the [Chinese](guides/zh-CN.md) and [English](guides/en.md) guides. The local `docs/` folder is ignored by Git. Link to tracked files from public pages.

The [banner](media/readme/hero.svg) is an editable SVG. Export the matching PNG at 2160 × 516 for the README. The workspace, timeline and statistics PNGs are captures of the extension running against a synthetic project. Check the screenshots for private paths, identifiers and account details.

## Open a pull request

Describe the user-visible behavior, the checks you ran and any unverified platforms or tool versions. Update the [README](README.md) and [change log](CHANGELOG.md) for user-visible changes. Update the roadmap when a milestone changes.

Use synthetic fixtures. Keep databases, tokens, session logs, private paths and generated caches out of commits and public reports. Follow the [security policy](SECURITY.md) for sensitive findings.
