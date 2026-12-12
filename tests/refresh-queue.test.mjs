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
