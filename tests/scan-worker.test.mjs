import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScanWorkerClient } from '../src/worker/client';

const workerPath = join(process.cwd(), 'dist', 'scan-worker.cjs');
const hangingWorkerPath = fileURLToPath(
  new URL('./fixtures/hanging-worker.cjs', import.meta.url)
);
const exitingWorkerPath = fileURLToPath(
  new URL('./fixtures/exiting-worker.cjs', import.meta.url)
);

test('runs a scan through the built worker', async () => {
  assert.ok(existsSync(workerPath), `Built scan worker missing at ${workerPath}. Run npm run build first.`);
  const dataDirectory = await mkdtemp(join(tmpdir(), 'extensor-worker-'));
  await mkdir(join(dataDirectory, 'conversations'));
  const client = new ScanWorkerClient(workerPath);

  try {
    const snapshot = await client.scan({
      dataDirectory,
      includeCli: false,
      includeCodex: false,
      includeClaude: false,
      force: true,
      scope: 'all',
      workspaceFolders: []
    }, 10_000);

    if (!snapshot.ok) assert.fail(snapshot.message);
    assert.equal(snapshot.data.totalRequests, 0);
    assert.equal(snapshot.scope, 'all');
  } finally {
    client.dispose();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test('R1 reports synchronous worker startup failures as snapshots', async () => {
  const client = new ScanWorkerClient('invalid-relative-worker-path');
  try {
    const snapshot = await client.scan({});
    if (snapshot.ok) assert.fail('invalid worker path should fail');
    assert.equal(snapshot.code, 'WORKER_FAILED');
  } finally {
    client.dispose();
  }
});

test('times out a worker that never responds', async () => {
  const client = new ScanWorkerClient(hangingWorkerPath);

  try {
    const snapshot = await client.scan({
      dataDirectory: 'D:\\data',
      includeCli: false,
      includeCodex: false,
      includeClaude: false,
      force: true,
      scope: 'all',
      workspaceFolders: []
    }, 50);

    if (snapshot.ok) assert.fail('worker should time out');
    assert.equal(snapshot.code, 'WORKER_TIMEOUT');
  } finally {
    client.dispose();
  }
});

test('fails quickly when a worker exits without returning a result', async () => {
  const client = new ScanWorkerClient(exitingWorkerPath);

  try {
    const snapshot = await client.scan({
      dataDirectory: 'D:\\data',
      includeCli: false,
      includeCodex: false,
      includeClaude: false,
      force: true,
      scope: 'all',
      workspaceFolders: []
    }, 10_000);

    if (snapshot.ok) assert.fail('worker should fail');
    assert.equal(snapshot.code, 'WORKER_FAILED');
  } finally {
    client.dispose();
  }
});
