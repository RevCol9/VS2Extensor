import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AntigravityProvider } from '../src/providers/antigravity';
import { ClaudeCodeProvider } from '../src/providers/claude-code';
import { CodexProvider } from '../src/providers/codex';
import {
  readUsageSnapshot, resolveClaudeDataDirectory, resolveCodexDataDirectory, resolveDataDirectory
} from '../src/provider';
import { asRecord, nonNegativeNumber } from '../src/model/usage';
import { summarizeRecords } from '../src/summary-records';
import { filterUsageRecordsByScope } from '../src/workspace/scope';
import { ScanWorkerClient } from '../src/worker/client';
import { usageDashboard } from '../vendor/agy-core/analytics.mjs';

// Preserve the original script override only if the extension's variable is absent.
const dataDirectory = resolveDataDirectory(process.env.ANTIGRAVITY_APP_DATA_DIR ? '' : process.env.EXTENSOR_DATA_DIR);
const codexDataDirectory = resolveCodexDataDirectory();
const claudeDataDirectory = resolveClaudeDataDirectory();
/** @type {import('../vendor/agy-core/analytics.mjs').UsageDashboardResult | undefined} */
let raw;
const provider = new AntigravityProvider({
  dataDirectory,
  includeCli: true,
  dashboardReader(appDataDir, options) {
    raw = usageDashboard(appDataDir, options);
    return raw;
  }
});
const result = await provider.scan({
  workspaceFolders: [process.cwd()],
  timeRange: {
    preset: 'all',
    startMs: 0,
    endMs: Number.MAX_SAFE_INTEGER
  },
  force: false,
  env: process.env
});

if (!result.ok) throw new Error(result.error);
if (!raw) throw new Error('Dashboard reader did not return data.');

const summary = summarizeRecords(result.records);
/** @type {Record<string, unknown>[]} */
const requests = (Array.isArray(raw.requests) ? raw.requests : [])
  .map(asRecord)
  .filter(record => record !== undefined);
/** @type {{ requests: number; input: number; cache: number; output: number; errors: number }} */
const initialTotals = { requests: 0, input: 0, cache: 0, output: 0, errors: 0 };
const expected = requests.reduce(
  /**
   * @param {{ requests: number; input: number; cache: number; output: number; errors: number }} total
   * @param {Record<string, unknown>} request
   */
  (total, request) => {
    total.requests += 1;
    total.input += nonNegativeNumber(request.inputTokens);
    total.cache += nonNegativeNumber(request.cacheReadTokens);
    total.output += nonNegativeNumber(request.outputTokens);
    if (request.error || request.status === 'error') total.errors += 1;
    return total;
  },
  initialTotals
);
const actual = {
  requests: summary.totalRequests,
  input: summary.inputTokens,
  cache: summary.cacheReadTokens,
  output: summary.outputTokens,
  errors: summary.totalErrors
};

/** @type {import('../src/workspace/scope').WorkspacePlatform} */
const platform = process.platform === 'win32' ? 'win32' : 'posix';
const workspacePath = resolve(process.env.EXTENSOR_WORKSPACE || process.cwd());
const scoped = filterUsageRecordsByScope(result.records, {
  mode: 'current',
  workspaceFolders: [{ path: workspacePath }],
  platform
});
const scopedSummary = summarizeRecords(scoped.records);
/** @type {Map<string, number>} */
const projectPaths = new Map();
/** @type {Map<string, number>} */
const projectNames = new Map();
for (const record of result.records) {
  if (record.projectPath) {
    projectPaths.set(record.projectPath, (projectPaths.get(record.projectPath) || 0) + 1);
  }
  if (record.projectName) {
    projectNames.set(record.projectName, (projectNames.get(record.projectName) || 0) + 1);
  }
}

assert.deepEqual(actual, expected);
const workerPath = join(process.cwd(), 'dist', 'scan-worker.cjs');
/** @type {{ available: boolean; requests?: number; tokens?: number }} */
let workerResult = { available: false };
if (existsSync(workerPath)) {
  const client = new ScanWorkerClient(workerPath);
  try {
    const snapshot = await client.scan({
      dataDirectory,
      includeCli: true,
      includeCodex: false,
      includeClaude: false,
      force: false,
      scope: 'all',
      workspaceFolders: []
    });
    if (!snapshot.ok) throw new Error(snapshot.message);
    assert.deepEqual({
      requests: snapshot.data.totalRequests,
      input: snapshot.data.inputTokens,
      cache: snapshot.data.cacheReadTokens,
      output: snapshot.data.outputTokens,
      errors: snapshot.data.totalErrors
    }, actual);
    workerResult = {
      available: true,
      requests: snapshot.data.totalRequests,
      tokens: snapshot.data.totalTokens
    };
  } finally {
    client.dispose();
  }
}

const codexStartedAt = Date.now();
const codexResult = await new CodexProvider({
  dataDirectory: codexDataDirectory
}).scan({
  workspaceFolders: [workspacePath],
  timeRange: {
    preset: 'all',
    startMs: 0,
    endMs: Number.MAX_SAFE_INTEGER
  },
  force: false,
  env: process.env
});
if (!codexResult.ok) throw new Error(codexResult.error);
if (existsSync(join(codexDataDirectory, 'sessions'))) {
  assert.ok(codexResult.records.length > 0, 'Codex sessions should produce usage records.');
}
const codexSummary = summarizeRecords(codexResult.records);
const claudeStartedAt = Date.now();
const claudeResult = await new ClaudeCodeProvider({
  dataDirectory: claudeDataDirectory
}).scan({
  workspaceFolders: [workspacePath],
  timeRange: {
    preset: 'all',
    startMs: 0,
    endMs: Number.MAX_SAFE_INTEGER
  },
  force: false,
  env: process.env
});
if (!claudeResult.ok) throw new Error(claudeResult.error);
const claudeSummary = summarizeRecords(claudeResult.records);
const snapshotStartedAt = Date.now();
const combinedSnapshot = await readUsageSnapshot({
  dataDirectory,
  codexDataDirectory,
  claudeDataDirectory,
  includeCli: true,
  includeCodex: true,
  includeClaude: true,
  scope: 'all',
  workspaceFolders: []
});
if (!combinedSnapshot.ok) throw new Error(combinedSnapshot.message);
const currentSnapshotStartedAt = Date.now();
const currentSnapshot = await readUsageSnapshot({
  dataDirectory,
  codexDataDirectory,
  claudeDataDirectory,
  includeCli: true,
  includeCodex: true,
  includeClaude: true,
  scope: 'current',
  workspaceFolders: [workspacePath]
});
if (!currentSnapshot.ok) throw new Error(currentSnapshot.message);

console.log(JSON.stringify({
  dataDirectory,
  all: { actual, expected },
  current: {
    workspacePath,
    totalRecords: scoped.totalRecords,
    matchedRecords: scoped.matchedRecords,
    unattributedRecords: scoped.unattributedRecords,
    requests: scopedSummary.totalRequests,
    tokens: scopedSummary.totalTokens
  },
  projectFields: {
    withProjectPath: [...projectPaths.values()].reduce((sum, count) => sum + count, 0),
    withProjectName: [...projectNames.values()].reduce((sum, count) => sum + count, 0),
    projectPaths: [...projectPaths.entries()].slice(0, 10),
    projectNames: [...projectNames.entries()].slice(0, 10)
  },
  worker: workerResult,
  codex: {
    dataDirectory: codexDataDirectory,
    durationMs: Date.now() - codexStartedAt,
    records: codexResult.records.length,
    requests: codexSummary.totalRequests,
    tokens: codexSummary.totalTokens,
    models: codexSummary.models.slice(0, 5),
    warning: codexResult.warning || null
  },
  claude: {
    dataDirectory: claudeDataDirectory,
    durationMs: Date.now() - claudeStartedAt,
    records: claudeResult.records.length,
    requests: claudeSummary.totalRequests,
    tokens: claudeSummary.totalTokens,
    models: claudeSummary.models.slice(0, 5),
    warning: claudeResult.warning || null
  },
  snapshot: {
    durationMs: Date.now() - snapshotStartedAt,
    requests: combinedSnapshot.data.totalRequests,
    tokens: combinedSnapshot.data.totalTokens,
    providers: combinedSnapshot.providers
  },
  currentSnapshot: {
    durationMs: Date.now() - currentSnapshotStartedAt,
    workspacePath: process.cwd(),
    scope: currentSnapshot.scope,
    workspaceCount: currentSnapshot.workspaceCount,
    unattributedRecords: currentSnapshot.unattributedRecords,
    requests: currentSnapshot.data.totalRequests,
    tokens: currentSnapshot.data.totalTokens,
    agents: currentSnapshot.data.sources,
    providers: currentSnapshot.providers
  }
}));
