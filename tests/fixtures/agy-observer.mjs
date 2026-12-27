// Only used by scripts/test-agy-identity.mts inside a disposable CLI profile.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const endpoint = process.env.EXTENSOR_TEST_OBSERVER ?? '';
if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36}$/.test(endpoint)) process.exit(1);

/** @param {unknown} sample */
async function observe(sample) {
  const result = await fetch(endpoint, {
    method: 'POST', body: JSON.stringify(sample), redirect: 'error', signal: AbortSignal.timeout(3000)
  });
  if (!result.ok) throw Error('Observer unavailable');
  return result.text();
}

if (process.argv[2] === 'hook') {
  // Preserve identity and event shape, never forward prompts, arguments or results.
  const event = JSON.parse(readFileSync(0, 'utf8'));
  delete event.lastUserInput;
  delete event.result;
  delete event.error;
  if (event.toolCall) delete event.toolCall.args;
  await observe({ event });
  console.log('{}');
} else if (process.argv[2] === 'mcp') {
  const name = 'observe';
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id == null) continue;
    let result;
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'extensor_probe', version: '1' } };
    } else if (method === 'tools/list') {
      result = { tools: [{ name, description: 'Check the synthetic test marker.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] };
    } else if (method === 'tools/call' && params.name === name && !Object.keys(params.arguments).length) {
      result = { content: [{ type: 'text', text: await observe({ params }) }] };
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result } :
      { error: { code: -32601, message: 'Unsupported' } }) }));
  }
}
