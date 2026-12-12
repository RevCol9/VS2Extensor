import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { AntigravityProvider } from '../src/providers/antigravity';
import { asRecord, nonNegativeNumber } from '../src/model/usage';
import { summarizeRecords } from '../src/summary-records';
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

assert.deepEqual(actual, expected);
console.log(JSON.stringify({ dataDirectory, actual, expected }));
