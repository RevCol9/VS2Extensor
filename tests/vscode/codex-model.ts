// Only the model is scripted. Codex generates the MCP frames, identity metadata
// and tool outputs in the two real integrated terminals.
import { randomUUID } from 'node:crypto';
import { once, on } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { strict as assert } from 'node:assert';

interface ToolResult {
  call_id: string;
  output: string | { text: string }[];
}

export async function scriptedModel(signal: AbortSignal) {
  const route = '/' + randomUUID() + '/v1';
  let requests = 0;
  let proposalAdvertised = false;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== route + '/responses') return void res.writeHead(404).end();
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw Error();
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString();
      proposalAdvertised ||= body.includes('propose_update');
      if (process.env.EXTENSOR_TEST_COMPACT === '1') assert.doesNotMatch(body, /PRIVATE_ALGORITHM|PRIVATE_BACKEND|extensor-context/);
      const { input } = JSON.parse(body);
      if (!Array.isArray(input)) throw Error();
      requests++;
      server.emit('responseReady', res, input.filter(i => i.type === 'function_call_output'));
    } catch {
      res.writeHead(400).end();
    }
  });
  const incoming = on(server, 'responseReady', { signal });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + route;
  let response: ServerResponse;
  async function next(): Promise<ToolResult[]> {
    const event = await incoming.next();
    assert.ok(!event.done);
    response = event.value[0];
    return event.value[1];
  }
  function emit(item: object) {
    const id = 'resp_' + randomUUID();
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function event(type: string, fields: object) {
      response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    }
    event('response.created', { response: { id, status: 'in_progress', output: [] } });
    event('response.output_item.added', { output_index: 0, item });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { id, status: 'completed', output: [item] } });
    response.end();
  }
  return {
    url, next, requests: () => requests, proposalAdvertised: () => proposalAdvertised,
    async call(name: 'get_context' | 'acknowledge' | 'propose_update', args: object = {}) {
      const callId = 'call_' + randomUUID();
      emit({ type: 'function_call', name, namespace: 'mcp__extensor', call_id: callId,
        arguments: JSON.stringify(args), id: 'fc_' + randomUUID() });
      const result = (await next()).find(item => item.call_id === callId);
      assert.ok(result, 'Codex did not report the requested tool result');
      const raw = typeof result.output === 'string' ? result.output : result.output.map(part => part.text).join('');
      return raw.replace(/^Wall time:[^\n]*\nOutput:\s*/, '').trim();
    },
    rejectRequest() {
      response.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"fixture rejection"}}');
    },
    finish() {
      emit({ type: 'message', role: 'assistant', id: 'msg_' + randomUUID(),
        content: [{ type: 'output_text', text: 'End of synthetic test.' }] });
    },
    close() {
      void incoming.return?.();
      server.close();
      server.closeAllConnections();
    }
  };
}
