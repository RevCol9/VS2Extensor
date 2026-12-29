import test from 'node:test';
import assert from 'node:assert/strict';
import { handleScanRequest } from '../src/worker/task';

/** @typedef {import('../src/worker/task').SnapshotReader} SnapshotReader */
/** @typedef {import('../src/worker/types').ScanWorkerRequest} ScanWorkerRequest */

test('wraps a snapshot scan in the worker response protocol', async () => {
  /** @type {ScanWorkerRequest} */
  const request = {
    type: 'scan',
    requestId: 'request-1',
    options: {
      dataDirectory: 'D:\\data',
      includeCli: false,
      includeCodex: false,
      includeClaude: false,
      force: true,
      scope: 'all',
      workspaceFolders: ['D:\\NIII\\extensor']
    }
  };
  /** @type {SnapshotReader} */
  const snapshotReader = async options => ({
    ok: true,
    dataDir: options?.dataDirectory || '',
    durationMs: 12,
    scope: 'all',
    workspaceCount: 1,
    totalRecords: 0,
    unattributedRecords: 0,
    providers: [],
    data: {
      generatedAt: 1,
      updatedAtMs: 0,
      totalRequests: 0,
      totalErrors: 0,
      totalAborted: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheHitRate: null,
      errorRate: 0,
      sources: [],
      models: [],
      projects: [],
      days: [],
      historyDays: [],
      recentErrors: [],
      recent: []
    }
  });

  const response = await handleScanRequest(request, snapshotReader);

  assert.equal(response.type, 'result');
  assert.equal(response.requestId, 'request-1');
  assert.equal(response.snapshot.ok, true);
  assert.equal(response.snapshot.data.cacheHitRate, null);
  assert.equal(response.snapshot.durationMs, 12);
});
