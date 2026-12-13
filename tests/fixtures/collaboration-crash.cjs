// Test-only wrapper. The shipped worker and its message protocol have no fault switches.
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');

if (isMainThread) {
  // A dedicated process lets the test kill the SQLite owner without running any cleanup.
  const worker = new Worker(__filename, { workerData: 'barrier' });
  process.on('message', request => worker.postMessage(request));
  worker.on('message', message => process.send(message));
  worker.on('exit', () => process.exit(1));
  process.on('disconnect', () => process.exit(1));
} else {
  let boundary;
  parentPort.on('message', request => {
    if (request.type === 'mutate') boundary = request.requestId;
  });

  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (!boundary) return exec.call(this, sql);
    if (sql === 'BEGIN IMMEDIATE' && workerData === 'barrier') {
      // Spill uncommitted frames so recovery also exercises a non-empty WAL before COMMIT.
      exec.call(this, 'PRAGMA cache_size = 1; PRAGMA cache_spill = ON; PRAGMA wal_autocheckpoint = 0');
    }
    if (sql !== 'COMMIT') return exec.call(this, sql);
    if (!this.prepare('SELECT 1 FROM commands WHERE request_id = ?').get(boundary)) {
      throw new Error('Not at the requested command boundary');
    }
    if (boundary === 'after') exec.call(this, sql);
    if (workerData !== 'barrier') process.exit(boundary === 'before' ? 71 : 72);
    parentPort.postMessage({ boundary });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
    process.exit(73);
  };
  require('../../dist/collaboration-worker.cjs');
}
