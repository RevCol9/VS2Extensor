import test from 'node:test';
import assert from 'node:assert/strict';
import { RefreshQueue } from '../src/worker/refresh-queue';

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
