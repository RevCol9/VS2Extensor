import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityProvider } from '../src/providers/antigravity';

/** @typedef {import('../src/providers/types').ProviderContext} ProviderContext */
/** @typedef {import('../src/providers/antigravity').AntigravityDashboardReader} AntigravityDashboardReader */

/** @type {ProviderContext} */
const context = {
  workspaceFolders: ['D:\\NIII\\extensor'],
  timeRange: { preset: 'today', startMs: 0, endMs: 2000 },
  force: true,
  env: { TEST_ENV: '1' }
};

test('reads and normalizes Antigravity requests through the provider contract', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'extensor-antigravity-'));
  /** @type {import('../vendor/agy-core/analytics.mjs').UsageDashboardOptions | undefined} */
  let receivedOptions;
  /** @type {AntigravityDashboardReader} */
  const dashboardReader = (_dataDirectory, options) => {
    receivedOptions = options;
    return {
      requests: [
        {
          id: 'r1',
          timestampMs: 1000,
          model: 'Gemini 4 Carbon',
          source: 'app',
          projectName: 'extensor',
          inputTokens: 100,
          cacheReadTokens: 50,
          outputTokens: 25
        },
        {
          id: 'r2',
          timestampMs: 1100,
          model: 'Claude Sonnet',
          source: 'cli',
          projectName: 'extensor',
          inputTokens: 200,
          cacheReadTokens: 0,
          outputTokens: 40,
          status: 'error',
          error: 'rate limited'
        }
      ]
    };
  };

  try {
    const provider = new AntigravityProvider({
      dataDirectory,
      includeCli: true,
      dashboardReader
    });
    const result = await provider.scan(context);

    assert.equal(result.ok, true);
    if (!result.ok) assert.fail('provider should succeed');
    assert.deepEqual(result.records.map(record => record.agent), [
      'antigravity',
      'agy-cli'
    ]);
    assert.equal(result.records[1].status, 'error');
    assert.ok(receivedOptions);
    assert.equal(receivedOptions.force, true);
    assert.equal(receivedOptions.maxAgeMs, 0);
    assert.equal(receivedOptions.includeCli, true);
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('reports a stable error code when the data directory is missing', async () => {
  const dataDirectory = join(tmpdir(), `extensor-missing-${Date.now()}`);
  const provider = new AntigravityProvider({ dataDirectory });
  const result = await provider.scan(context);

  assert.equal(result.ok, false);
  if (result.ok) assert.fail('provider should fail');
  assert.equal(result.code, 'DATA_DIRECTORY_NOT_FOUND');
});
