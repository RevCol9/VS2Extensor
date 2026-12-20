import assert from 'node:assert/strict';

// Seed M05 scenarios on the Host side. Webviews cannot assert native completion.
/** @param {import('../../src/collaboration/storage/worker-client').CollaborationWorkerClient} client */
export function compactionFixture(client) {
  const open = client.open.bind(client);
  /** @type {import('../../src/collaboration/storage/worker-client').ProjectConnection | undefined} */
  let connection;
  client.open = async (...args) => {
    const result = await open(...args);
    if (result.ok) connection = result.data;
    return result;
  };
  /** @param {string} sessionId @param {string} eventId */
  return async (sessionId, eventId) => {
    assert.ok(connection && connection.isActive());
    const result = await connection.mutate('recordCompactionEvent', {
      sessionId, eventId, source: 'synthetic', outcome: 'completed', occurredAtMs: 'now'
    }, eventId);
    assert.ok(result.ok);
    return result;
  };
}
