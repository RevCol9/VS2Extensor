// Disposable stdio peer. Echo only the thread label observed on a synthetic tools/call.
import { createInterface } from 'node:readline';

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  let result;
  if (method === 'initialize') {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'extensor-probe', version: '1' } };
  } else if (method === 'tools/list') {
    result = { tools: [{ name: 'diagnose', description: 'Check synthetic thread routing',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] };
  } else if (method === 'tools/call' && params.name === 'diagnose') {
    const text = JSON.stringify({ _meta: { threadId: params._meta?.threadId } });
    result = { content: [{ type: 'text', text }] };
  } else if (method === 'ping') {
    result = {};
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id,
    ...(result ? { result } : { error: { code: -32601, message: 'Unknown probe method' } }) }));
}
