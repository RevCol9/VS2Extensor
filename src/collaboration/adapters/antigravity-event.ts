import { asRecord } from '../../model/usage';
import { normalizeWorkspacePath, type WorkspacePlatform } from '../../workspace/scope';
import { isOpaqueId } from '../storage/validation';

export type AntigravityTarget = {
  surface: 'antigravity-app' | 'agy';
  root: string;
  platform: WorkspacePlatform;
  /** Independently selected absolute data directory for a custom offline fixture. */
  dataDir?: string;
};

type Observation = {
  status: 'observed';
  surface: AntigravityTarget['surface'];
  sessionId: string;
  agentId?: string;
  compaction: 'unknown';
} & (
  | { hookEventName: 'SessionStart' | 'PreInvocation' | 'PostInvocation'; toolCall?: never }
  | { hookEventName: 'PreToolUse' | 'PostToolUse'; toolCall: { id: string; name: string } }
);

const unknownEvent = Object.freeze({ status: 'unknown', compaction: 'unknown' } as const);

export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value) &&
    value !== '00000000-0000-0000-0000-000000000000';
}

// Only accept JSON data fields. In particular, never combine native hooks with
// portable session_id, ACP sessionId, stream conversation_id or a second identity.
function fields(raw: unknown, required: string[], optional: string[]): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype &&
    required.every(key => Object.hasOwn(raw, key)) && Reflect.ownKeys(raw).every(key => {
      if (typeof key !== 'string' || !(required.includes(key) || optional.includes(key))) return false;
      const field = Object.getOwnPropertyDescriptor(raw, key);
      return field?.enumerable && field.value !== undefined;
    });
}

function directory(value: unknown, platform: WorkspacePlatform) {
  if (typeof value !== 'string' || /[\x00-\x1f]/.test(value) ||
      (platform !== 'win32' && platform !== 'posix')) return;
  if (platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(value) || /[. ](?:[\\/]|$)/.test(value))) return;
  const path = normalizeWorkspacePath(value, platform);
  if (path && !/\/\.{1,2}(\/|$)/.test(path)) return path;
}

function matchesRoot(target: AntigravityTarget, path: unknown) {
  const root = directory(target.root, target.platform);
  return !!root && root === directory(path, target.platform);
}

// Paths can contradict a capture. Never open the files or derive a subject from them.
function matchesPaths(target: AntigravityTarget, id: string, hook?: Record<string, unknown>, mcpDir?: unknown) {
  const { platform, surface, dataDir } = target;
  const base = directory(dataDir, platform);
  if (dataDir !== undefined && !base) return false;
  const app = surface === 'agy' ? 'antigravity-cli' : 'antigravity';
  if (base && /\/antigravity(?:-cli|-ide)?$/.test(base) && !base.endsWith('/' + app)) return false;
  const suffix = '/brain/' + id;
  let expected = base && base.replace(/\/$/, '') + suffix;
  // agy 1.6.4 reports transcript_full.jsonl on both --print and ACP.
  const log = surface === 'agy' && typeof hook?.transcriptPath === 'string' &&
    hook.transcriptPath.endsWith('transcript_full.jsonl')
    ? '/.system_generated/logs/transcript_full.jsonl' : '/.system_generated/logs/transcript.jsonl';
  for (const [value, tail] of [[hook?.artifactDirectoryPath, ''], [hook?.transcriptPath, log], [mcpDir, '']] as const) {
    if (value === undefined) continue;
    const path = directory(value, platform);
    if (!path?.endsWith(suffix + tail)) return false;
    const artifact = path.slice(0, path.length - tail.length);
    if (expected ? artifact !== expected : !artifact.endsWith('/' + app + suffix)) return false;
    expected = artifact;
  }
  return true;
}

const identity = ['hookEventName', 'conversationId', 'rootConversationId', 'workspacePaths'];
const common = ['cwd', 'modelName', 'lastUserInput', 'transcriptPath', 'artifactDirectoryPath'];

/**
 * Offline projection of https://antigravity.google/docs/hooks/ (native camelCase).
 * The driver selects the surface. Counters, checkpoint text and tool results
 * establish neither completed compaction nor permission to deliver anything.
 */
export function probeAntigravityEvent(target: AntigravityTarget, raw: unknown): Observation | typeof unknownEvent {
  const { surface } = target;
  if (surface !== 'antigravity-app' && surface !== 'agy') return unknownEvent;
  const event = asRecord(raw);
  const hookEventName: unknown = event && Object.getOwnPropertyDescriptor(event, 'hookEventName')?.value;
  const invocation = hookEventName === 'PreInvocation' || hookEventName === 'PostInvocation';
  const tool = hookEventName === 'PreToolUse' || hookEventName === 'PostToolUse';
  if (!invocation && !tool && hookEventName !== 'SessionStart') return unknownEvent;
  const extra = invocation ? ['invocationNum', 'initialNumSteps'] : tool ? ['toolCall', 'stepIdx'] : [];
  if (hookEventName === 'PostToolUse') extra.push('result', 'error');
  if (!fields(event, identity, [...common, ...extra])) return unknownEvent;
  const { rootConversationId: sessionId, conversationId, workspacePaths } = event;
  if (!isConversationId(sessionId) || !isConversationId(conversationId) ||
      !Array.isArray(workspacePaths) || workspacePaths.length !== 1 || Reflect.ownKeys(workspacePaths).length !== 2 ||
      !matchesRoot(target, Object.getOwnPropertyDescriptor(workspacePaths, '0')?.value) ||
      !matchesPaths(target, conversationId, event)) return unknownEvent;
  for (const key of ['cwd', 'modelName', 'lastUserInput', 'result', 'error']) {
    if (key in event && typeof event[key] !== 'string') return unknownEvent;
  }
  for (const key of ['invocationNum', 'initialNumSteps', 'stepIdx']) {
    const n = event[key];
    if (n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)) return unknownEvent;
  }
  const subject = {
    status: 'observed', surface, sessionId, compaction: 'unknown',
    ...(conversationId !== sessionId && { agentId: conversationId })
  } as const;
  if (!tool) return { ...subject, hookEventName };
  const call = event.toolCall;
  if (!fields(call, ['id', 'name'], ['args']) || !isOpaqueId(call.id) || !isOpaqueId(call.name) ||
      ('args' in call && !asRecord(call.args))) return unknownEvent;
  return { ...subject, hookEventName, toolCall: { id: call.id, name: call.name } };
}

const current = 'antigravity.google/conversation_id';
const root = 'antigravity.google/root_conversation_id';
const parent = 'antigravity.google/parent_conversation_id';
const artifacts = 'antigravity.google/artifacts_dir';

/**
 * agy 1.6.4 tools/call params, matched only by conversation. No call ID was
 * observed on MCP. A progress token, name or argument cannot link the exact call.
 * Only two complete, coherent but different subjects yield a mismatch. A stream
 * init alone cannot corroborate a child. Deeper ancestry remains unverified.
 * https://antigravity.google/docs/cli/headless/ documents init, not the MCP keys.
 */
export function probeAntigravityMcp(
  target: AntigravityTarget, params: unknown, evidence: { hook?: unknown; init?: unknown }
): 'matched' | 'mismatch' | 'unknown' {
  if (target.surface !== 'agy' || !fields(params, ['_meta'], ['name', 'arguments']) ||
      ('name' in params && !isOpaqueId(params.name)) || ('arguments' in params && !asRecord(params.arguments)) ||
      !fields(evidence, [], ['hook', 'init'])) return 'unknown';
  const meta = params._meta;
  if (!fields(meta, [current, root], [parent, artifacts, 'progressToken'])) return 'unknown';
  const id = meta[current];
  const sessionId = meta[root];
  if (!isConversationId(id) || !isConversationId(sessionId) ||
      (id === sessionId ? parent in meta : meta[parent] !== sessionId) ||
      !matchesPaths(target, id, undefined, meta[artifacts])) return 'unknown';

  let expectedRoot: string | undefined;
  const { init, hook } = evidence;
  if (init !== undefined) {
    if (!fields(init, ['event', 'conversation_id', 'init'], []) || init.event !== 'init' ||
        !isConversationId(init.conversation_id) ||
        !fields(init.init, ['cwd'], ['model', 'agent', 'permission_mode', 'tools', 'json_schema']) ||
        !matchesRoot(target, init.init.cwd)) return 'unknown';
    expectedRoot = init.conversation_id;
  }
  if (hook === undefined) {
    if (!expectedRoot || id !== sessionId) return 'unknown';
    return expectedRoot === sessionId ? 'matched' : 'mismatch';
  }
  const observed = probeAntigravityEvent(target, hook);
  if (observed.status !== 'observed' || (expectedRoot && expectedRoot !== observed.sessionId)) return 'unknown';
  if (observed.sessionId !== sessionId || (observed.agentId ?? observed.sessionId) !== id) return 'mismatch';
  return matchesPaths(target, id, asRecord(hook), meta[artifacts]) ? 'matched' : 'unknown';
}
