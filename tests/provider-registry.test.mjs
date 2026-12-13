import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderRegistry } from '../src/providers/registry';

/** @typedef {import('../src/providers/types').ProviderContext} ProviderContext */
/** @typedef {import('../src/providers/types').ProviderPayload} ProviderPayload */
/** @typedef {import('../src/providers/types').UsageProvider} UsageProvider */
/** @typedef {import('../src/model/usage').UsageRecord} UsageRecord */

/** @type {ProviderContext} */
const context = {
  workspaceFolders: ['D:\\NIII\\extensor'],
  timeRange: { preset: 'today', startMs: 0, endMs: 2000 },
  force: false,
  env: {}
};

test('R1 aggregates large batches without exceeding the call stack', async () => {
  const registry = new ProviderRegistry();
  const records = Array(150_000).fill(record('large'));
  registry.register(provider('large', async () => ({ ok: true, records })));
  assert.equal((await registry.scan(context)).records.length, records.length);
});

/**
 * @param {string} id
 * @param {string} [agent]
 * @returns {UsageRecord}
 */
function record(id, agent = 'test') {
  return {
    id,
    agent,
    sessionId: `session-${id}`,
    timestampMs: 1000,
    model: 'Test Model',
    inputTokens: 10,
    cacheReadTokens: 5,
    outputTokens: 2,
    status: 'ok'
  };
}

/**
 * @param {string} id
 * @param {(context: ProviderContext) => Promise<ProviderPayload>} scan
 * @returns {UsageProvider}
 */
function provider(id, scan) {
  return {
    descriptor: {
      id,
      label: id.toUpperCase(),
      description: `${id} provider`
    },
    scan
  };
}

test('scans providers in registration order and aggregates records', async () => {
  /** @type {string[]} */
  const events = [];
  const registry = new ProviderRegistry();
  registry.register(provider('first', async () => {
    events.push('first');
    return { ok: true, records: [record('r1')] };
  }));
  registry.register(provider('second', async () => {
    events.push('second');
    return { ok: true, records: [record('r2')], warning: 'partial cache' };
  }));

  const result = await registry.scan(context);

  assert.equal(result.ok, true);
  assert.equal(result.successCount, 2);
  assert.equal(result.failureCount, 0);
  assert.deepEqual(result.records.map(item => item.id), ['r1', 'r2']);
  assert.deepEqual(result.results.map(item => item.providerId), ['first', 'second']);
  assert.deepEqual(events, ['first', 'second']);
  const second = result.results[1];
  assert.equal(second.ok, true);
  if (!second.ok) assert.fail('second provider should succeed');
  assert.equal(second.warning, 'partial cache');
});

test('keeps successful records when another provider fails or throws', async () => {
  const registry = new ProviderRegistry();
  registry.register(provider('good-one', async () => ({
    ok: true,
    records: [record('r1')]
  })));
  registry.register(provider('throws', async () => {
    throw new Error('sqlite unavailable');
  }));
  registry.register(provider('reports-failure', async () => ({
    ok: false,
    error: 'data directory missing'
  })));
  registry.register(provider('good-two', async () => ({
    ok: true,
    records: [record('r2')]
  })));

  const result = await registry.scan(context);

  assert.equal(result.ok, false);
  assert.equal(result.successCount, 2);
  assert.equal(result.failureCount, 2);
  assert.deepEqual(result.records.map(item => item.id), ['r1', 'r2']);
  const thrown = result.results[1];
  const reported = result.results[2];
  assert.equal(thrown.ok, false);
  assert.equal(reported.ok, false);
  if (thrown.ok || reported.ok) assert.fail('expected two provider failures');
  assert.equal(thrown.error, 'sqlite unavailable');
  assert.equal(reported.error, 'data directory missing');
});

test('rejects duplicate provider ids and supports unregister', () => {
  const registry = new ProviderRegistry();
  /** @type {(context: ProviderContext) => Promise<ProviderPayload>} */
  const scan = async () => ({ ok: true, records: [] });
  registry.register(provider('codex', scan));

  assert.throws(
    () => registry.register(provider('codex', scan)),
    /already registered/
  );
  assert.equal(registry.list().length, 1);
  assert.equal(registry.unregister('codex'), true);
  assert.equal(registry.unregister('codex'), false);
  assert.equal(registry.list().length, 0);
});

test('returns a successful empty aggregate when no providers are registered', async () => {
  const result = await new ProviderRegistry().scan(context);

  assert.equal(result.ok, true);
  assert.equal(result.successCount, 0);
  assert.equal(result.failureCount, 0);
  assert.deepEqual(result.results, []);
  assert.deepEqual(result.records, []);
});
