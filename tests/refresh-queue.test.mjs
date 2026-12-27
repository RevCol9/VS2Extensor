import test from 'node:test';
import assert from 'node:assert/strict';
import { FileRefreshScheduler, RefreshQueue } from '../src/worker/refresh-queue';

test('file refresh debounces idle bursts and bounds the wait for an unbroken stream', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const files = new FileRefreshScheduler(() => { runs++; });
  files.changed();
  t.mock.timers.tick(200);
  files.changed();
  t.mock.timers.tick(249);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);
  for (let i = 0; i < 20; i++) {
    files.changed();
    t.mock.timers.tick(100);
  }
  assert.equal(runs, 2);
  t.mock.timers.tick(2_000);
  assert.equal(runs, 2);
});

test('a scan consumes prior file changes, retains later writes and starts cooldown at completion', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const files = new FileRefreshScheduler(() => { runs++; });
  files.changed();
  files.scanStarted();
  files.changed();
  t.mock.timers.tick(10_000);
  assert.equal(runs, 0);
  files.scanFinished();
  t.mock.timers.tick(1_999);
  files.changed();
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);
  files.changed();
  files.scanStarted();
  files.scanFinished();
  t.mock.timers.tick(3_000);
  assert.equal(runs, 1);
});

test('coalesces refresh requests and runs only the latest pending payload', async () => {
  const queue = new RefreshQueue();
  /** @type {boolean[]} */
  const started = [];
  /** @type {((value?: unknown) => void) | undefined} */
  let releaseFirst;
  const firstRun = new Promise(resolve => {
    releaseFirst = resolve;
  });

  /** @param {boolean} value */
  const run = async value => {
    started.push(value);
    if (started.length === 1) await firstRun;
  };

  const first = queue.request(false, run);
  await Promise.resolve();
  await queue.request(false, run);
  await queue.request(true, run);
  assert.ok(releaseFirst);
  releaseFirst();
  await first;

  assert.deepEqual(started, [false, true]);
});

test('does not let a later normal refresh erase a queued force refresh', async () => {
  const queue = new RefreshQueue((queued, incoming) => queued || incoming);
  /** @type {boolean[]} */
  const started = [];
  /** @type {((value?: unknown) => void) | undefined} */
  let releaseFirst;
  const firstRun = new Promise(resolve => {
    releaseFirst = resolve;
  });

  /** @param {boolean} value */
  const run = async value => {
    started.push(value);
    if (started.length === 1) await firstRun;
  };

  const first = queue.request(false, run);
  await Promise.resolve();
  await queue.request(true, run);
  await queue.request(false, run);
  assert.ok(releaseFirst);
  releaseFirst();
  await first;

  assert.deepEqual(started, [false, true]);
});

test('coalesces a burst into one follow-up scan', async () => {
  const queue = new RefreshQueue((queued, incoming) => queued || incoming);
  /** @type {boolean[]} */
  const started = [];
  /** @type {((value?: unknown) => void) | undefined} */
  let releaseFirst;
  const firstRun = new Promise(resolve => {
    releaseFirst = resolve;
  });

  /** @param {boolean} value */
  const run = async value => {
    started.push(value);
    if (started.length === 1) await firstRun;
  };

  const first = queue.request(false, run);
  await Promise.resolve();
  for (let index = 0; index < 100; index += 1) {
    await queue.request(index === 50, run);
  }
  assert.ok(releaseFirst);
  releaseFirst();
  await first;

  assert.deepEqual(started, [false, true]);
});
