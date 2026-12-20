import { randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import type { ProjectConnection } from '../storage/worker-client';

export const toolList = { tools: [{
  name: 'get_context',
  description: 'Read approved, pending shared updates for this thread. Empty means none available.',
  inputSchema: { type: 'object', properties: {
    tokens: { type: 'integer', minimum: 1536, maximum: 4096 }
  }, additionalProperties: false }
}] };

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const empty = { content: [] };
const FRAME_BYTES = 16_384;

// Byte-oriented framing also bounds unterminated input and handles split UTF-8.
// On overflow discard through LF, then immediately resume in the same chunk.
export function frameReader(receive: (line: string | null) => void) {
  const buffer = Buffer.alloc(FRAME_BYTES);
  let length = 0;
  return (chunk: Buffer) => {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start);
      const end = lf < 0 ? chunk.length : lf;
      if (length + end - start <= FRAME_BYTES) chunk.copy(buffer, length, start, end);
      length = Math.min(FRAME_BYTES + 1, length + end - start);
      if (lf < 0) return;
      receive(length > FRAME_BYTES ? null : buffer.toString('utf8', 0, length));
      length = 0;
      start = lf + 1;
    }
  };
}

interface PullOptions {
  connection: ProjectConnection;
  bindingId: string;
  threadId: string;
  signal: AbortSignal;
  current(): Promise<boolean>;
  launch(env: { EXTENSOR_PIPE: string; EXTENSOR_TICKET: string }): Promise<number | undefined>;
}

// One short-lived listener per explicit launch. It accepts one inherited capability,
// and only the selected Codex process and its matching root thread may use it.
export async function openPullChannel(options: PullOptions): Promise<boolean> {
  const { connection, bindingId, signal } = options;
  if (signal.aborted || process.platform !== 'win32') return false;
  const pipe = '\\\\.\\pipe\\extensor-' + randomUUID();
  const ticket = randomUUID();
  const owner = randomUUID();
  const server = createServer();
  let peer: Socket | undefined;
  let closed = false;
  let authenticated = false;
  let active = false;
  let finish!: (ok: boolean) => void;
  const ready = new Promise<boolean>(resolve => { finish = resolve; });
  const timer = setTimeout(close, 30_000);
  const usable = () => !closed && !signal.aborted && connection.isActive() && !!peer && !peer.destroyed;
  const mutate = (action: string, other: RecordValue = {}) =>
    connection.mutate('pull', { action, bindingId, owner, ...other }, randomUUID(), 4000);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', close);
    if (server.listening) server.close();
    peer?.destroy();
    if (authenticated && connection.isActive()) void mutate('disconnect').catch(() => {});
    finish(false);
  }

  async function pull(tokens: number) {
    const deadline = Date.now() + 8000;
    if (!usable() || !await options.current() || !usable()) return empty;
    const claim = await mutate('claim', { tokens, deadline });
    if (!claim.ok || !record(claim.data) || typeof claim.data.planId !== 'string') return empty;
    if (!usable() || !await options.current() || !usable() || Date.now() >= deadline) return empty;
    const { planId } = claim.data;
    const sent = await mutate('send', { tokens, planId, deadline });
    if (!sent.ok || !record(sent.data) || sent.data.planId !== planId || typeof sent.data.text !== 'string' ||
        !usable() || Date.now() >= deadline) return empty;
    return { content: [{ type: 'text', text: sent.data.text }], _meta: { planId } };
  }

  let initialized = false;
  let busy = false;
  function reply(id: unknown, result: unknown, code?: number) {
    if (!usable() || !peer) return;
    if (peer.writableLength > 64 * 1024) return close();
    const body = code ? { error: { code, message: 'Request unavailable' } } : { result };
    peer.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
  }
  function dispatch(msg: RecordValue) {
    const { id, method, params } = msg;
    if (id === undefined) return;
    if (msg.jsonrpc !== '2.0' || !(Number.isSafeInteger(id) || typeof id === 'string' && id.length <= 128)) {
      return reply(null, null, -32600);
    }
    if (method === 'initialize' && !initialized && record(params) &&
        typeof params.protocolVersion === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion)) {
      initialized = true;
      return reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'extensor', version: '0.1.0' } });
    }
    if (!initialized) return reply(id, null, -32600);
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, toolList);
    if (method !== 'tools/call') return reply(id, null, -32601);
    if (!record(params) || params.name !== 'get_context' || !record(params._meta) ||
        params._meta.threadId !== options.threadId ||
        Object.keys(params._meta).some(key => key !== 'threadId' && key !== 'progressToken') ||
        Object.keys(params).some(key => !['name', '_meta', 'arguments'].includes(key))) return reply(id, empty);
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!record(args) || Object.keys(args).some(key => key !== 'tokens')) return reply(id, null, -32602);
    const tokens = args.tokens === undefined ? 4096 : args.tokens;
    if (typeof tokens !== 'number' || !Number.isInteger(tokens) || tokens < 1536 || tokens > 4096) {
      return reply(id, null, -32602);
    }
    if (busy) return reply(id, null, -32000);
    busy = true;
    void pull(tokens).then(data => reply(id, data), () => reply(id, empty)).finally(() => { busy = false; });
  }

  signal.addEventListener('abort', close, { once: true });
  server.on('error', close);
  server.listen(pipe, () => {
    if (closed) { server.close(); return; }
    const launched = options.launch({ EXTENSOR_PIPE: pipe, EXTENSOR_TICKET: ticket }).catch(() => undefined);
    void launched.then(pid => { if (!pid) close(); });
    server.on('connection', socket => {
      if (peer || closed) { socket.destroy(); return; }
      peer = socket;
      server.close();
      socket.on('close', close).on('error', close);
      let waiting = false;
      socket.on('data', frameReader(line => {
        if (closed) return;
        let msg: unknown;
        try { if (line !== null) msg = JSON.parse(line); } catch { /* reject this frame */ }
        if (!record(msg)) return active ? reply(null, null, -32700) : close();
        if (active) return dispatch(msg);
        if (waiting || msg.ticket !== ticket || !Number.isSafeInteger(msg.pid)) return close();
        waiting = true;
        const pid = msg.pid;
        void (async () => {
          if (await launched !== pid || !usable() || !await options.current() || !usable()) return close();
          authenticated = true;
          const result = await mutate('connect');
          if (!result.ok || result.data !== true || !usable()) return close();
          active = true;
          clearTimeout(timer);
          socket.write('ready\n');
          finish(true);
        })().catch(close);
      }));
    });
  });
  return ready;
}
