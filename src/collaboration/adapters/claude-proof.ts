import { createHash } from 'node:crypto';
import { isProposalInput, type ProposalInput } from '../domain/proposal';
import { isOpaqueId, isSequence, isTimestamp, limits } from '../storage/validation';

const lifetime = 90_000;
const capacity = 4096;
const prefix = 'mcp__extensor__';
const toolIdKey = 'claudecode/toolUseId';
type ProvenCall = { _meta: { [toolIdKey]: string; progressToken: number } } & (
  { name: 'get_context' | 'acknowledge'; arguments: unknown } |
  { name: 'propose_update'; arguments: ProposalInput }
);

// Claude Code 2.1.358 root PreToolUse. Even null agent_id or agent_type is ambiguous.
const hookFields = ['hook_event_name', 'session_id', 'cwd', 'tool_use_id', 'tool_name', 'tool_input', 'mcp_server'];
const optionalFields = ['transcript_path', 'permission_mode', 'prompt_id', 'effort', 'model', 'context_window'];

function own(value: unknown, key: string): unknown {
  if (value && typeof value === 'object') return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function fields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    required.every(key => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every(key => {
      if (typeof key !== 'string' || !(required.includes(key) || optional.includes(key))) return false;
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && 'value' in field;
    });
}

function toolId(value: unknown): value is string {
  return isOpaqueId(value) && /^toolu_[a-zA-Z0-9_-]+$/.test(value);
}

// Compare local absolute paths without folding case-sensitive directory names or resolving aliases.
function directory(value: unknown) {
  if (typeof value !== 'string' || /[\x00-\x1f]/.test(value)) return;
  const drive = /^[a-z]:[\\/]/i.test(value);
  const path = drive ? value[0].toUpperCase() + value.slice(1).replaceAll('\\', '/') : value;
  if ((!drive && !path.startsWith('/')) || path.includes('//') || /\/\.{1,2}(\/|$)/.test(path)) return;
  return path.length > (drive ? 3 : 1) ? path.replace(/\/$/, '') : path;
}

function digest(session: string, root: string, id: string, name: unknown, input: unknown) {
  let args;
  if (name === 'get_context') {
    if (!fields(input, [], ['tokens'])) return;
    const hasTokens = Object.hasOwn(input, 'tokens');
    if (hasTokens && (!isSequence(input.tokens) || input.tokens < 1536 || input.tokens > 4096)) return;
    args = hasTokens ? [input.tokens] : [];
  } else if (name === 'acknowledge') {
    if (!fields(input, ['planId', 'seqs']) || !isOpaqueId(input.planId)) return;
    const { seqs } = input;
    if (!Array.isArray(seqs) || Object.getPrototypeOf(seqs) !== Array.prototype || !seqs.length ||
        seqs.length > limits.receipts || Reflect.ownKeys(seqs).length !== seqs.length + 1) return;
    // Preserve the exact order before the storage layer sorts the receipt set.
    const values = Array.from({ length: seqs.length }, (_, i) => own(seqs, String(i)));
    if (!values.every(isSequence) || new Set(values).size !== values.length) return;
    args = [input.planId, values];
  } else if (name === 'propose_update') {
    if (!isProposalInput(input)) return;
    // The Hook and the MCP call can serialize the same flat fields in different orders.
    args = Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  } else return;
  return createHash('sha256')
    .update(JSON.stringify(['extensor-claude-v1', session, root, id, name, args])).digest('hex');
}

export function projectClaudeHook(raw: unknown, session: string, cwd: string):
    { id: string; digest?: string } | undefined {
  const id = own(raw, 'tool_use_id');
  if (!toolId(id)) return;
  const root = directory(cwd);
  if (!root || !isOpaqueId(session) || !fields(raw, hookFields, optionalFields) ||
      raw.hook_event_name !== 'PreToolUse' || raw.session_id !== session || directory(raw.cwd) !== root ||
      !fields(raw.mcp_server, ['name', 'source']) || raw.mcp_server.name !== 'extensor' ||
      raw.mcp_server.source !== 'dynamic' || typeof raw.tool_name !== 'string' || !raw.tool_name.startsWith(prefix)) {
    return { id };
  }
  const hash = digest(session, root, id, raw.tool_name.slice(prefix.length), raw.tool_input);
  return hash ? { id, digest: hash } : { id };
}

// One authenticated connection, one outstanding call. Never recycle a rejected or expired ID.
export function createClaudeProofs(thread: string, root: string, now: () => number = Date.now) {
  const cwd = directory(root);
  const seen = new Set<string>();
  let pending: { id: string; at: number; digest?: string } | undefined;

  function reserve(id: string) {
    if (seen.size >= capacity || seen.has(id)) return false;
    seen.add(id);
    return true;
  }

  return {
    remember(proof: unknown): void {
      const previous = pending;
      pending = undefined;
      const id = own(proof, 'id');
      if (!toolId(id) || !reserve(id) || !fields(proof, ['id', 'digest']) ||
          typeof proof.digest !== 'string' || !/^[a-f0-9]{64}$/.test(proof.digest)) return;
      const at = now();
      if (!isTimestamp(at)) return;
      // Keep an overlap ambiguous through the whole burst, even with three or more Hooks.
      pending = { id, at };
      if (!previous || at - previous.at >= lifetime) pending.digest = proof.digest;
    },
    consume(params: unknown): params is ProvenCall {
      const proof = pending;
      pending = undefined;
      const meta = own(params, '_meta');
      const id = own(meta, toolIdKey);
      if (!toolId(id)) return false;
      if (proof?.id !== id) {
        reserve(id); // A later Hook must never authorize a retry of this request.
        return false;
      }
      if (!proof.digest || !cwd || !isOpaqueId(thread) ||
          !fields(params, ['name', 'arguments', '_meta']) || !fields(meta, [toolIdKey, 'progressToken'])) return false;
      const token = meta.progressToken;
      const time = now();
      return typeof token === 'number' && Number.isSafeInteger(token) && token >= 0 &&
        isTimestamp(time) && time >= proof.at && time - proof.at < lifetime &&
        proof.digest === digest(thread, cwd, id, params.name, params.arguments);
    }
  };
}
