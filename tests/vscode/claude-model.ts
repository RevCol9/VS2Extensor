// Only the model is scripted. Real Claude Code generates the Hook, MCP frame,
// child identity and the tool_result that comes back to this loopback server.
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { model as modelName, respond as emit } from '../fixtures/claude-response.mjs';
export { modelName };
export const tools = ['mcp__extensor__get_context', 'mcp__extensor__acknowledge'];

export async function scriptedClaude() {
  const key = 'sk-ant-test-' + randomUUID();
  const path = '/' + randomUUID();
  const advertised = new Set<string>();
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.headers['x-api-key'] !== key ||
        req.url?.split('?')[0] !== path + '/v1/messages') return void res.writeHead(404).end();
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk.toString('utf8');
        if (body.length > 1024 * 1024) throw Error();
      }
      const request = JSON.parse(body);
      for (const tool of request.tools ?? []) advertised.add(tool.name);
      const last = request.messages.at(-1).content;
      const result = Array.isArray(last) && last.find(item => item.type === 'tool_result');
      server.emit('step', res, result);
    } catch { res.writeHead(400).end(); }
  });
  const steps = on(server, 'step');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + path;
  let pending: ServerResponse;
  let count = 0;
  async function next(id?: string, requireTool = false): Promise<string> {
    const timer = setTimeout(() => server.emit('error', Error('Model request timeout')), 18_000);
    try {
      const step = await steps.next();
      assert.ok(!step.done);
      count++;
      const [res, result] = step.value;
      pending = res;
      if (!id) return '';
      assert.equal(result?.tool_use_id, id);
      if (requireTool) assert.ok(!result.is_error, 'Child call never reached the MCP tool');
      if (typeof result.content === 'string') return result.content;
      return Array.isArray(result.content) ? result.content.map((item: { text?: string }) => item.text).join('') : '';
    } finally { clearTimeout(timer); }
  }
  function respond(name?: string, input?: object) {
    const id = 'toolu_' + randomUUID().replaceAll('-', '');
    emit(pending, name ? { type: 'tool_use', id, name, input: input ?? {} } : null);
    return id;
  }
  return {
    env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: key },
    hasTool: (name: string) => advertised.has(name),
    next, requests: () => count, finish: () => respond(),
    call: (name: string, input: object = {}) => next(respond(name, input)),
    async child(name: string, input: object = {}) {
      const agent = respond('Agent', { subagent_type: 'probe', description: 'Isolated probe', prompt: 'test' });
      await next();
      const result = await next(respond(name, input), true);
      respond();
      await next(agent);
      return result;
    },
    close() {
      void steps.return?.();
      server.close();
      server.closeAllConnections();
    }
  };
}
