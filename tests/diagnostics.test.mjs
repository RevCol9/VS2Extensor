import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLineDiagnosticsSink, safeRecord } from '../src/shared/diagnostics';
import { ScanWorkerClient } from '../src/worker/client';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { CollaborationHostController } from '../src/collaboration/host/controller';

const workerPath = resolve('dist/collaboration-worker.cjs');

test('F10 diagnostics discard free text and credentials even in allowed fields', () => {
  const lines = /** @type {string[]} */ ([]);
  const sink = createLineDiagnosticsSink(line => lines.push(line));
  const raw = /** @type {any} */ ({
    stage: 'collab.worker', operation: 'open', code: 'sk-private-secret',
    message: 'private body', path: 'C:\\private\\file', requestId: 'secret-id',
    durationMs: Infinity, count: -1, title: 'secret'
  });
  sink.record(raw);
  safeRecord(sink, { ...raw, operation: 'file:///private' });
  safeRecord(sink, { ...raw, stage: 'Bearer secret' });
  assert.deepEqual(lines.map(line => JSON.parse(line)), [
    { stage: 'collab.worker', operation: 'open', code: 'UNKNOWN' }
  ]);
  assert.doesNotThrow(() => safeRecord({ record() { throw Error('offline'); } }, raw));
});

test('F10 a real Worker reports the schema failure phase without database paths or object names', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-private-'));
  const lines = /** @type {string[]} */ ([]);
  const diagnostics = createLineDiagnosticsSink(line => lines.push(line));
  const client = new CollaborationWorkerClient(workerPath, { diagnostics });
  t.after(async () => {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const projectId = 'a'.repeat(64);
  const first = await client.open(root, projectId);
  assert.ok(first.ok);
  await client.close();
  const db = new DatabaseSync(first.data.databasePath);
  try { db.exec('CREATE TABLE private_session(id INTEGER)'); } finally { db.close(); }
  const bad = await client.open(root, projectId);
  assert.ok(!bad.ok && bad.code === 'SCHEMA_UNKNOWN');
  const event = JSON.parse(lines.at(-1) ?? '{}');
  assert.equal(event.stage, 'collab.migration');
  assert.equal(event.operation, 'preflight');
  assert.equal(event.code, 'SCHEMA_UNKNOWN');
  assert.ok(Number.isSafeInteger(event.requestId) && event.durationMs >= 0);
  assert.doesNotMatch(lines.join(''), /private|sqlite|[\\/]/);
});

test('F10 scan, protocol and project resolution errors use the injected safe sink', async t => {
  const lines = /** @type {string[]} */ ([]);
  const diagnostics = createLineDiagnosticsSink(line => lines.push(line));
  const scan = new ScanWorkerClient('invalid-relative-worker-path', diagnostics);
  const host = new CollaborationHostController({
    diagnostics, workerClient: new CollaborationWorkerClient(workerPath, { diagnostics }),
    getWorkspaceState: () => ({ trusted: true, environmentId: 'local:test',
      roots: [{ id: 'root', label: 'private', fsPath: '/private/repo', scheme: 'file' }] }),
    getDataRoot: () => '/private/data',
    async resolveRealPath() { throw Error('private credentials'); },
    async writeClipboard() {}
  });
  t.after(async () => { scan.dispose(); await host.dispose(); });
  const result = await scan.scan({ dataDirectory: '/private/data', includeCli: false,
    includeCodex: false, includeClaude: false, scope: 'all', workspaceFolders: [], force: false });
  assert.equal(result.ok, false);
  host.bindView('view');
  await host.handleRawMessage({ type: 'private' });
  await host.handleRawMessage({ type: 'collab.createGroup', viewId: 'view', protocol: 1,
    requestId: 'private-id', payload: { name: 'private' } });
  assert.deepEqual(lines.map(line => JSON.parse(line).stage),
    ['scan.worker', 'collab.protocol', 'collab.project.resolve', 'collab.host']);
  assert.doesNotMatch(lines.join(''), /private|credential|invalid-relative|[\\/]/);
});
