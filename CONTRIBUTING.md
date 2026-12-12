# Contributing

1. Create a branch from `main`.
2. Install dependencies with `npm install`.
3. Keep data parsing and webview presentation in separate modules.
4. Add focused tests for parser and aggregation behavior.
5. Run `npm test` and `npm run build` before opening a pull request.

For new usage providers, return the normalized request shape expected by `src/summary.ts` rather than coupling UI code to a vendor database. Core extension and data logic must pass `npm run typecheck`.

Do not commit local databases, credentials, session logs, or generated cache files.
