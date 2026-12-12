import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { AntigravityProvider } from '../src/providers/antigravity';
import { asRecord, nonNegativeNumber } from '../src/model/usage';
import { summarizeRecords } from '../src/summary-records';
import { filterUsageRecordsByScope } from '../src/workspace/scope';
import { ScanWorkerClient } from '../src/worker/client';
import { usageDashboard } from '../vendor/agy-core/analytics.mjs';

const dataDirectory = resolve(
  process.env.EXTENSOR_DATA_DIR ||
  join(homedir(), '.gemini', 'antigravity')
);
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
  worker: workerResult
}));
