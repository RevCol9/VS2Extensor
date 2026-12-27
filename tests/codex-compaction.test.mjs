import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexCompaction } from '../src/collaboration/adapters/codex-compaction';

// Synthetic app-server v2 notifications matching the 0.180.0-alpha.5.1 stdio probe.
const threadId = '01900000-0000-7000-8000-000000000001';
const turnId = '01900000-0000-7000-8000-000000000002';
const itemId = '01900000-0000-7000-8000-000000000003';
const turn = {
  id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: 'notLoaded',
  status: 'inProgress', error: null, startedAt: 1, completedAt: null, durationMs: null
};
const item = { type: 'contextCompaction', id: itemId, startedAtMs: 1010, completedAtMs: null };
const begin = { method: 'turn/started', params: { threadId, turn }, emittedAtMs: 1000 };
const start = { method: 'item/started', params: { threadId, turnId, item, startedAtMs: 1010 } };
const complete = { method: 'item/completed', params: {
  threadId, turnId, item: { ...item, completedAtMs: 1900 }, contentTokenCount: null, completedAtMs: 1900
} };
const error = { message: 'synthetic failure', codexErrorInfo: null, additionalDetails: null, misalignment: null };

/** @param {object} [change] */
function end(change = {}) {
  return { method: 'turn/completed', params: {
    threadId, turn: { ...turn, status: 'completed', completedAt: 2, durationMs: 1000, ...change }
  } };
}

function observe() {
  const calls = /** @type {unknown[]} */ ([]);
  const feed = createCodexCompaction(threadId,
    (...args) => calls.push(['started', ...args]), (...args) => calls.push(['finished', ...args]));
  return { feed, calls };
}

const started = ['started', itemId];
const failed = ['finished', undefined];
const success = [started, ['finished', itemId]];

test('M08-05 waits for the successful turn and reports the native item exactly once', () => {
  const { feed, calls } = observe();
  [begin, begin, start, start].forEach(feed);
  assert.deepEqual(calls, [started]);
  [complete, complete, begin, start].forEach(feed);
  assert.deepEqual(calls, [started]);
  [end(), end(), end({ status: 'failed', error }), begin, start, complete, end()].forEach(feed);
  assert.deepEqual(calls, success);
});

test('M08-05 failed, interrupted and erroneous turns cannot be upgraded by a late success', () => {
  const failure = { method: 'error', params: { threadId, turnId, willRetry: false, error } };
  for (const tail of [
    [failure, end({ status: 'failed', error })], [end({ status: 'interrupted' })],
    [complete, failure, end()], [complete, { ...failure, params: { ...failure.params, willRetry: true } }, end()],
    ...[{ status: 'failed' }, { status: 'interrupted' }, { status: 'inProgress' }, { status: undefined },
      { error }, { error: undefined }, { error: false }].map(change => [complete, end(change)])
  ]) {
    const { feed, calls } = observe();
    [begin, start, ...tail, complete, end()].forEach(feed);
    assert.deepEqual(calls, [started, failed]);
  }
});

test('M08-05 requires both starts and an ordered item pair before the terminal notification', () => {
  for (const prefix of [
    [start, complete], [begin, complete, start], [begin, complete], [begin], [],
    [{ ...begin, params: { threadId, turn: { ...turn, status: 'completed' } } }, start, complete]
  ]) {
    const { feed, calls } = observe();
    [...prefix, end(), begin, start, complete, end()].forEach(feed);
    assert.deepEqual(calls, [failed]);
  }
  const { feed, calls } = observe();
  [begin, start, end({ items: [complete.params.item] }), complete, end()].forEach(feed);
  assert.deepEqual(calls, [started, failed]);
});

test('M08-05 a second turn or compaction in the same thread invalidates the entire attempt', () => {
  for (const conflict of [
    { ...begin, params: { threadId, turn: { ...turn, id: 'other' } } }, end({ id: 'other' }),
    ...[start, complete].flatMap(event => [
      { ...event, params: { ...event.params, turnId: 'other' } },
      { ...event, params: { ...event.params, item: { ...item, id: 'other' } } }
    ])
  ]) {
    const { feed, calls } = observe();
    [begin, start, conflict, complete, end()].forEach(feed);
    assert.deepEqual(calls, [started, failed]);
  }
});

test('M08-05 malformed or missing IDs never substitute turn, envelope or payload identifiers', () => {
  for (const id of [undefined, null, 42, '', 'bad\nkey', 'x'.repeat(129), turnId]) {
    const { feed, calls } = observe();
    const params = { threadId, turnId, itemId, item: { ...item, id } };
    [begin, { ...start, params }, { ...complete, params }, end()].forEach(feed);
    assert.deepEqual(calls, [failed]);
  }
  for (const params of [
    { threadId, item }, { threadId, turnId, item: { type: item.type } }, { turnId, item }
  ]) {
    const { feed, calls } = observe();
    [begin, start, { ...complete, params }, end()].forEach(feed);
    assert.deepEqual(calls, [started, failed]);
  }
});

test('M08-05 ignores foreign threads, other item types, legacy events and non-notifications', () => {
  const { feed, calls } = observe();
  const foreign = [begin, start, complete, { method: 'error', params: { turnId, error } }, end()]
    .map(event => ({ ...event, params: { ...event.params, threadId: 'other' } }));
  const noise = [null, [], {}, { method: 'turn/completed', params: null }, { ...start, id: 1 },
    { id: 1, result: {} }, { ...end(), id: null, error }, { method: 'thread/compacted', params: { threadId, turnId } },
    ...[start, complete].map(event => ({ ...event, params: {
      threadId, turnId, item: { type: 'agentMessage', id: 'other', text: 'synthetic content' }
    } }))];
  [...foreign, ...noise, begin, ...noise].forEach(feed);
  assert.deepEqual(calls, []);
  [start, ...foreign, ...noise, complete, ...foreign].forEach(feed);
  assert.deepEqual(calls, [started]);
  feed(end());
  assert.deepEqual(calls, success);
});
