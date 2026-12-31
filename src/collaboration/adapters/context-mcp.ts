import { createClaudeProofs } from './claude-proof';
import { draftReference, isProposalInput, proposalLifetimeMs, proposalSchema, type ProposalInput } from '../domain/proposal';
import type { PullAction } from '../storage/store-pull';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import type { MutationArgs, OperationData, WorkerQueryResult } from '../storage/worker-protocol';
import { isOpaqueId, isTimestamp, normalizeSequences } from '../storage/validation';

export const toolList = { tools: [{
  name: 'get_context',
  description: 'Read approved updates. First line identifies this plan and its revisions.',
  inputSchema: { type: 'object', properties: {
    tokens: { type: 'integer', minimum: 1536, maximum: 4096 }
  }, additionalProperties: false }
}, {
  name: 'acknowledge',
  description: 'Confirm only revisions received from this plan. Does not imply task completion.',
  inputSchema: { type: 'object', properties: {
    planId: { type: 'string', maxLength: 128 },
    seqs: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: { type: 'integer', minimum: 1 } }
  }, required: ['planId', 'seqs'], additionalProperties: false }
}] };

const proposalTools = { tools: [...toolList.tools, {
  name: 'propose_update',
  description: 'Propose a private group rule once when the user clearly settles a durable project decision. ' +
    'For active rules use update, extend or withdraw (suggest retirement). For a new key use create. ' +
    'To correct or cancel your own pending proposal, use revise or retract with its latest draftRef, ' +
    'same subject, topic and condition. Never guess the target, create a duplicate or use withdraw to cancel a draft. ' +
    'Skip questions, guesses, one-off permissions, repeats, secrets and chat excerpts. Never publishes.',
  inputSchema: proposalSchema
}] };
function proposalReply(owner: string, eventId: string) {
  // Return the same receipt shape even on rejection, a duplicate, or a storage error.
  return { content: [{ type: 'text', text:
    'Private review only. Storage is not guaranteed. The change is not published. ' +
    'draftRef: ' + draftReference(owner, eventId) }] };
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const empty = { content: [] };
const FRAME_BYTES = 16_384;

// Byte-oriented framing also bounds unterminated input and handles split UTF-8.
// On overflow discard through LF, then immediately resume in the same chunk.
export function frameReader(receive: (line: string | null) => void, limit = FRAME_BYTES) {
  const buffer = Buffer.alloc(limit);
  let length = 0;
  return (chunk: Buffer) => {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start);
      const end = lf < 0 ? chunk.length : lf;
      if (length + end - start <= limit) chunk.copy(buffer, length, start, end);
      length = Math.min(limit + 1, length + end - start);
      if (lf < 0) return;
      receive(length > limit ? null : buffer.toString('utf8', 0, length));
      length = 0;
      start = lf + 1;
    }
  };
}

// App Server's direct calls carry threadId. The CLI also sends a turn envelope.
// Treat every identity field as a constraint, never as a choice of recipient.
const turnFields = new Set([
  'session_id', 'thread_id', 'turn_id', 'turn_trigger', 'turn_started_at_unix_ms',
  'model', 'reasoning_effort', 'sandbox', 'sandbox_mode', 'auto_review_enabled',
  'node_repl_auto_review_required', 'node_repl_disabled', 'codex_version'
]);

export function matchesCodexThread(meta: unknown, expected: string): boolean {
  if (!record(meta) || meta.threadId !== expected) return false;
  const turn = meta['x-codex-turn-metadata'];
  if (turn === undefined) return Object.keys(meta).every(k => k === 'threadId' || k === 'progressToken');
  return meta.sessionId === expected && record(turn) &&
    turn.thread_id === expected && turn.session_id === expected &&
    Object.keys(meta).every(k => ['threadId', 'sessionId', 'callId', 'itemId', 'windowId',
      'progressToken', 'x-codex-turn-metadata'].includes(k)) &&
    Object.entries(turn).every(([key, value]) => turnFields.has(key) &&
      (value === null || typeof value !== 'object'));
}

// A direct App Server call only proves a thread ID. For proposals require the
// CLI's complete user-turn envelope and a fresh call on this authenticated peer.
function codexProposalEvent(meta: unknown, threadId: string, seen: Set<string>) {
  if (!record(meta) || !matchesCodexThread(meta, threadId)) return;
  const turn = meta['x-codex-turn-metadata'];
  if (!record(turn) || !isOpaqueId(turn.turn_id) || turn.turn_trigger !== 'user' ||
      !isOpaqueId(meta.callId) || !isOpaqueId(meta.itemId) || !isOpaqueId(meta.windowId) ||
      !isTimestamp(meta.progressToken) || seen.size >= 4096 || seen.has(meta.callId)) return;
  seen.add(meta.callId);
  return {
    id: 'codex.' + createHash('sha256').update(JSON.stringify([turn.turn_id, meta.callId])).digest('hex'),
    turnRef: createHash('sha256').update(JSON.stringify([threadId, turn.turn_id])).digest('hex')
  };
}

interface PullOptions {
  connection: {
    isActive(): boolean;
    mutate(...args: Extract<MutationArgs, ['pull', ...unknown[]]>): Promise<WorkerQueryResult<OperationData<'pull'>>>;
  };
  bindingId: string;
  threadId: string;
  claudeRoot?: string;
  proposalGrant?: {
    membershipId: string;
    expectedStateRevision: number;
    expiresAtMs: number;
    autoDetect?: true | 'local';
    submit(eventId: string, proposal: ProposalInput, turnRef?: string): Promise<boolean>;
  };
  owner?: string;
  signal: AbortSignal;
  current(): Promise<boolean>;
  onClose?(): void;
  launch(env: { EXTENSOR_PIPE: string; EXTENSOR_TICKET: string }, close: () => void): Promise<number | undefined>;
}

// Expiration is final even if the system clock moves backwards. No timer or polling.
function proposalWindow(grant: PullOptions['proposalGrant']) {
  if (!grant || !isOpaqueId(grant.membershipId) || !isTimestamp(grant.expectedStateRevision) ||
      !isTimestamp(grant.expiresAtMs) || typeof grant.submit !== 'function') return () => undefined;
  const { membershipId, expectedStateRevision, expiresAtMs } = grant;
  const scope = { membershipId, expectedStateRevision, expiresAtMs, ...(grant.autoDetect && { autoDetect: grant.autoDetect }) };
  let last = Date.now();
  const remaining = expiresAtMs - last;
  const deadline = performance.now() + remaining;
  let valid = remaining > 0 && remaining <= proposalLifetimeMs;
  return () => {
    const now = Date.now();
    valid = valid && now >= last && now < expiresAtMs && performance.now() < deadline;
    last = now;
    return valid ? scope : undefined;
  };
}

// One authenticated MCP peer per explicit launch. Claude also sends a bounded
// identity projection before each call, never a body or an authorization grant.
export async function openPullChannel(options: PullOptions): Promise<boolean> {
  const { connection, bindingId, signal } = options;
  if (signal.aborted || process.platform !== 'win32') return false;
  const pipe = '\\\\.\\pipe\\extensor-' + randomUUID();
  const ticket = randomUUID();
  const proofs = options.claudeRoot === undefined ? undefined : createClaudeProofs(options.threadId, options.claudeRoot);
  const grant = proofs && options.proposalGrant?.autoDetect ? undefined : options.proposalGrant;
  const currentGrant = proposalWindow(grant);
  const codexCalls = !proofs && grant && grant.autoDetect !== 'local' ? new Set<string>() : undefined;
  const hookTicket = proofs && randomUUID();
  const hookPeers = new Set<Socket>();
  const owner = options.owner ?? randomUUID();
  const server = createServer();
  const interrupted = new Set<() => void>();
  let peer: Socket | undefined;
  let closed = false;
  let connecting = false;
  let active = false;
  let finish!: (ok: boolean) => void;
  const ready = new Promise<boolean>(resolve => { finish = resolve; });
  const timer = setTimeout(close, 30_000);
  const usable = () => !closed && !signal.aborted && connection.isActive() && !!peer && !peer.destroyed;
  const mutate = async (command: PullAction) =>
    connection.mutate('pull', { bindingId, owner, ...command }, randomUUID(), 4000);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', close);
    if (server.listening) server.close();
    for (const hook of hookPeers) hook.destroy();
    // The Worker only accepts delivery reports while this owner is still connected.
    for (const interrupt of interrupted) interrupt();
    peer?.destroy();
    if (connecting && connection.isActive()) void mutate({ action: 'disconnect' }).catch(() => {});
    finish(false);
    options.onClose?.();
  }

  async function connect() {
    // Queue a matching disconnect even if the terminal closes before the Worker replies.
    connecting = true;
    const proposalGrant = currentGrant();
    const result = await mutate(proofs
      ? { action: 'connect', adapterId: 'claude-code', ...(proposalGrant && { proposalGrant }) }
      : { action: 'connect', ...(proposalGrant && { proposalGrant }) });
    return result.ok && result.data === true;
  }

  function receiveProof(socket: Socket) {
    if (!proofs || !hookTicket || !active || !initialized || !usable() || hookPeers.size >= 8) {
      socket.destroy();
      return;
    }
    hookPeers.add(socket);
    const drop = () => socket.destroy();
    socket.on('error', drop).once('close', () => hookPeers.delete(socket));
    const timer = setTimeout(drop, 2000);
    socket.once('close', () => clearTimeout(timer));
    socket.on('data', frameReader(line => {
      if (!usable() || !hookPeers.delete(socket)) return drop();
      try {
        const message = line && JSON.parse(line);
        if (!record(message) || message.token !== hookTicket) return drop();
        proofs.remember(message.proof);
        socket.end('ok\n');
      } catch { drop(); }
    }, 512));
  }

  async function pull(id: unknown, tokens: number) {
    const deadline = Date.now() + 8000;
    if (!usable() || !await options.current() || !usable()) return reply(id, empty);
    const claim = await mutate({ action: 'claim', tokens, deadline });
    if (!claim.ok || !claim.data || !usable() || !await options.current() || !usable() ||
        Date.now() >= deadline) return reply(id, empty);
    if (claim.data === 'overflow') {
      const text = tokens < 4096
        ? '完整的修订批次超出限制。可将 tokens 提高到 4096 后重试，或改用手工交接。'
        : '完整的修订批次超出限制。请改用手工交接。';
      return reply(id, { isError: true, content: [{ type: 'text', text }] });
    }
    if (!record(claim.data) || !isOpaqueId(claim.data.planId)) return reply(id, empty);
    const { planId } = claim.data;
    const sent = await mutate({ action: 'send', tokens, planId, deadline });
    if (closed || !sent.ok || !record(sent.data) || !('seqs' in sent.data) || !('text' in sent.data) ||
        sent.data.planId !== planId || typeof sent.data.text !== 'string' ||
        !Array.isArray(sent.data.seqs) || !normalizeSequences(sent.data.seqs)) return reply(id, empty);
    const { seqs, text } = sent.data;
    let writing = false;
    const interrupt = () => report(writing ? 'unknown' : 'failed');
    const report = (outcome: 'handedOff' | 'failed' | 'unknown') => {
      if (!interrupted.delete(interrupt) || !connection.isActive()) return;
      // Lost reports leave the committed sending marker visible as unknown.
      void mutate({ action: 'settle', planId, seqs, outcome }).catch(() => {});
    };
    interrupted.add(interrupt);
    try {
      writing = usable() && await options.current() && usable() && Date.now() < deadline;
    } finally {
      if (!writing) report('failed');
    }
    if (!writing) return reply(id, empty);
    reply(id, { content: [{ type: 'text', text }], _meta: { planId, seqs } }, undefined, report);
  }

  async function acknowledge(id: unknown, planId: string, seqs: number[]) {
    if (!usable() || !await options.current() || !usable()) return reply(id, empty);
    const result = await mutate({ action: 'ack', planId, seqs });
    if (!result.ok || result.data !== true) return reply(id, null, -32000);
    reply(id, { content: [{ type: 'text', text: 'Acknowledged' }] });
  }

  let initialized = false;
  let busy = false;
  async function propose(id: unknown, eventId: string, proposal: ProposalInput, turnRef?: string) {
    if (busy || !grant || grant.autoDetect === 'local' || !currentGrant() || !usable()) return reply(id, empty);
    busy = true;
    try {
      if (!await options.current() || !usable() || !currentGrant()) return reply(id, empty);
      // Never disclose whether the subject exists, the base revision, or the storage outcome.
      try {
        if (turnRef) await grant.submit(eventId, proposal, turnRef);
        else await grant.submit(eventId, proposal);
      } catch { /* Same reply on storage failure. */ }
      if (!usable() || !await options.current() || !usable() || !currentGrant()) return reply(id, empty);
      reply(id, proposalReply(owner, eventId));
    } finally {
      busy = false;
    }
  }

  function reply(id: unknown, result: unknown, code?: number,
    report?: (outcome: 'handedOff' | 'failed' | 'unknown') => void) {
    if (!usable() || !peer || peer.writableLength > 64 * 1024) {
      report?.('failed');
      return close();
    }
    const body = code ? { error: { code, message: 'Request unavailable' } } : { result };
    try {
      peer.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n',
        report && (error => report(error ? 'unknown' : 'handedOff')));
    } catch {
      report?.('unknown');
      close();
    }
  }
  async function dispatch(msg: RecordValue) {
    const { id, method, params } = msg;
    if (id === undefined) return;
    if (msg.jsonrpc !== '2.0' || !(Number.isSafeInteger(id) || typeof id === 'string' && id.length <= 128)) {
      return reply(null, null, -32600);
    }
    if (method === 'initialize' && !initialized && record(params) &&
        typeof params.protocolVersion === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion)) {
      if (proofs) {
        // Claude identifies its client only after the relay receives ready. Do not replace
        // the previous owner on a bad version, a stalled initialize or a closed prompt.
        const info = params.clientInfo;
        if (!record(info) || info.name !== 'claude-code' || info.version !== '2.1.358' || busy) return close();
        busy = true;
        if (!await options.current() || !usable() || !await connect() || !usable()) return close();
        busy = false;
        clearTimeout(timer);
        finish(true);
      }
      initialized = true;
      return reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'extensor', version: '0.1.0' } });
    }
    if (!initialized) return reply(id, null, -32600);
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, currentGrant() && grant?.autoDetect !== 'local' ? proposalTools : toolList);
    if (method !== 'tools/call') return reply(id, null, -32601);
    if (proofs) {
      if (!proofs.consume(params)) return reply(id, empty);
      if (params.name === 'propose_update') {
        return propose(id, params._meta['claudecode/toolUseId'], params.arguments);
      }
    }
    if (codexCalls && record(params) && params.name === 'propose_update') {
      const event = codexProposalEvent(params._meta, options.threadId, codexCalls);
      if (!event || Object.keys(params).length !== 3 || !isProposalInput(params.arguments)) return reply(id, empty);
      return propose(id, event.id, params.arguments, event.turnRef);
    }
    if (!record(params) || (params.name !== 'get_context' && params.name !== 'acknowledge') ||
        (!proofs && !matchesCodexThread(params._meta, options.threadId)) ||
        Object.keys(params).some(key => !['name', '_meta', 'arguments'].includes(key))) return reply(id, empty);
    const args = params.arguments === undefined ? {} : params.arguments;
    if (busy) return reply(id, null, -32000);
    if (!record(args)) return reply(id, null, -32602);
    let pending: Promise<void>;
    if (params.name === 'acknowledge') {
      const seqs = Array.isArray(args.seqs) && normalizeSequences(args.seqs);
      if (Object.keys(args).length !== 2 || !isOpaqueId(args.planId) || !seqs) return reply(id, null, -32602);
      pending = acknowledge(id, args.planId, seqs);
    } else {
      const tokens = args.tokens === undefined ? 4096 : args.tokens;
      if (Object.keys(args).some(key => key !== 'tokens') ||
          typeof tokens !== 'number' || !Number.isInteger(tokens) || tokens < 1536 || tokens > 4096) {
        return reply(id, null, -32602);
      }
      pending = pull(id, tokens);
    }
    busy = true;
    void pending.catch(() => reply(id, null, -32000)).finally(() => { busy = false; });
  }

  async function launch() {
    try {
      const pid = await options.launch({ EXTENSOR_PIPE: pipe, EXTENSOR_TICKET: ticket,
        ...(hookTicket && { EXTENSOR_HOOK_TICKET: hookTicket }) }, close);
      if (pid) return pid;
    } catch { /* Terminal creation or PID lookup failed. */ }
    close();
  }

  signal.addEventListener('abort', close, { once: true });
  server.on('error', close);
  server.listen(pipe, () => {
    if (closed) { server.close(); return; }
    const launched = launch();
    server.on('connection', socket => {
      if (closed) return void socket.destroy();
      if (peer) return receiveProof(socket);
      peer = socket;
      if (!proofs) server.close();
      socket.on('close', close).on('error', close);
      let waiting = false;
      socket.on('data', frameReader(line => {
        if (closed) return;
        let msg: unknown;
        try { if (line !== null) msg = JSON.parse(line); } catch { /* reject this frame */ }
        if (!record(msg)) return active ? reply(null, null, -32700) : close();
        if (active) return void dispatch(msg).catch(close);
        if (waiting || msg.ticket !== ticket || !Number.isSafeInteger(msg.pid) ||
            (proofs ? msg.claudeSession !== options.threadId : 'claudeSession' in msg)) return close();
        waiting = true;
        const pid = msg.pid;
        void (async () => {
          if (await launched !== pid || !usable() || !await options.current() || !usable()) return close();
          if (!proofs && (!await connect() || !usable())) return close();
          active = true;
          socket.write('ready\n');
          if (!proofs) {
            clearTimeout(timer);
            finish(true);
          }
        })().catch(close);
      }));
    });
  });
  return ready;
}
