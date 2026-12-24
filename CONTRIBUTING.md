# Contributing to Extensor

See the [roadmap](ROADMAP.md) for planned work and the [change log](CHANGELOG.md) for changes already in the code. When working on a listed task, include its ID in the pull request. S03 and architecture task 10 cover the same Worker contract change.

## Set up

Use Node.js 22.13.0 or later and VS Code 1.101.0 or later. Create a branch from `main` and run `npm ci`. For manual testing, press F5 and choose **Run Extensor** to use isolated data directories. **Run Extensor (User Data)** reads your local tool data.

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
| Packaging and README | Run `npm run package` and then `python3 scripts/check-vsix.py` with a single generated VSIX in the repository root. Keep the SVG sources and PNG fallbacks in [media/readme](media/readme/) in sync. |

## Open a pull request

Describe the user-visible behavior, the checks you ran and any unverified platforms or tool versions. Update the [README](README.md) and [change log](CHANGELOG.md) for user-visible changes. Update the roadmap when a milestone changes.

Use synthetic fixtures. Keep databases, tokens, session logs, private paths and generated caches out of commits and public reports. Follow the [security policy](SECURITY.md) for sensitive findings.
