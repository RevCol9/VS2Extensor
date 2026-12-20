import { asRecord } from '../../model/usage';
import type { ActiveProjectBinding } from '../host/handlers';
import { commandHash } from '../storage/command';
import { isNativeSource } from '../storage/store-bindings';
import { isOpaqueId } from '../storage/validation';

/** Captured by the authenticated adapter. Never deserialize this from a Hook or Webview. */
export interface LifecycleChannel {
  readonly active: Pick<ActiveProjectBinding, 'projectId' | 'rootFsPath' | 'connection'>;
  readonly sessionId: string;
  readonly bindingId: string;
  isCurrent(): boolean;
}

type Signal =
  | { phase: 'completed'; correlationKey: string }
  | { phase: 'started' | 'cancelled' | 'failed' | 'continue' | 'check'; correlationKey?: string };

export type LifecycleEvent = Signal & {
  projectId: string;
  sessionId: string;
  bindingId: string;
};

// Narrow internal projection. A version-specific decoder must establish root (explicit
// null) or child identity and map terminal failures before passing a notification on.
function parseHook(raw: unknown, root: string) {
  const event = asRecord(raw);
  if (!event || Object.getPrototypeOf(event) !== Object.prototype || event.cwd !== root ||
      !isOpaqueId(event.session_id) || !(event.agent_id === null || isOpaqueId(event.agent_id))) return;
  const name = event.hook_event_name;
  if (name === 'SessionStart' && event.source !== 'compact') return;
  for (const key in event) {
    if (key === 'cwd' || key === 'session_id' || key === 'agent_id' || key === 'hook_event_name') continue;
    if (key === 'source' && name === 'SessionStart') continue;
    if (key === 'compact_summary' && name === 'PostCompact' && typeof event[key] === 'string') continue;
    if (key === 'prompt' && name === 'UserPromptSubmit' && typeof event[key] === 'string') continue;
    return;
  }
  if (typeof name === 'string' && Object.hasOwn(phases, name)) {
    return { name, thread: event.session_id, agent: event.agent_id };
  }
}

const phases = {
  PreCompact: 'started',
  CompactCancelled: 'cancelled',
  CompactFailed: 'failed',
  PostCompact: 'completed',
  SessionStart: 'check',
  UserPromptSubmit: 'continue',
  PreInvocation: 'continue'
} as const;

function classify(adapter: string, name: string, key?: string): Signal | undefined {
  // No verified checkpoint source for either surface yet.
  if (adapter === 'agy' || adapter === 'antigravity-app') {
    return name === 'PreInvocation' ? { phase: 'continue' } : undefined;
  }
  if ((adapter !== 'codex' && adapter !== 'claude-code') || name === 'PreInvocation') return;
  const phase = phases[name as keyof typeof phases];
  if (phase === 'completed') return key ? { phase, correlationKey: key } : { phase: 'check' };
  return key ? { phase, correlationKey: key } : { phase };
}

/**
 * Only the trusted driver can supply a stable identifier for ONE compaction, never
 * a delivery/turn ID. No state change here. Consumers must recheck the binding in
 * their transaction and only pass 'completed' to the epoch reducer.
 */
export async function normalizeLifecycleEvent(
  channel: LifecycleChannel, raw: unknown, verifiedCompactionId?: string, timeoutMs?: number
): Promise<LifecycleEvent | undefined> {
  const { active: { connection, projectId, rootFsPath }, bindingId, sessionId } = channel;
  const hook = parseHook(raw, rootFsPath);
  if (!hook || !isOpaqueId(sessionId) || !isOpaqueId(bindingId) || projectId !== connection.projectId ||
      (verifiedCompactionId !== undefined && !isOpaqueId(verifiedCompactionId))) return;

  const current = () => connection.isActive() && channel.isCurrent();
  try {
    if (!current()) return;
    const result = await connection.query('getBinding', { sessionId }, timeoutMs);
    if (!result.ok || !current()) return;
    const binding = asRecord(result.data);
    if (!binding || binding.id !== bindingId) return;
    const { id, ...source } = binding;
    if (!isNativeSource(source) || source.environmentId !== 'local:' + process.platform ||
        source.nativeSessionId !== hook.thread || source.nativeAgentId !== hook.agent) return;

    const key = verifiedCompactionId && commandHash('compaction:v1', { projectId, bindingId, verifiedCompactionId });
    const signal = classify(source.adapterId, hook.name, key);
    if (signal) return { projectId, sessionId, bindingId, ...signal };
  } catch {
    // A closed channel or unavailable Worker must not interrupt the native tool.
    return;
  }
}
