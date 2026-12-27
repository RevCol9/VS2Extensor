import { asRecord } from '../../model/usage';
import { isOpaqueId } from '../storage/validation';
import { normalizeWorkspacePath, type WorkspacePlatform } from '../../workspace/scope';
import { isConversationId, probeAntigravityEvent, type AntigravityTarget } from './antigravity-event';

export { probeAntigravityEvent, probeAntigravityMcp, type AntigravityTarget } from './antigravity-event';

type Subject = { sessionId: string; agentId?: string };
type Observation = Subject & {
  event: unknown;
  /** Optional synthetic Claude log metadata for cross-checking an independent Hook. */
  transcript?: unknown;
};
type Surface = AntigravityTarget['surface'] | 'codex-app-server' | 'claude-code';

function same(a: Subject, b: Subject): boolean {
  return a.sessionId === b.sessionId && a.agentId === b.agentId;
}

// A conversation cannot be both a root and a child, or belong to two roots.
function consistentRoots(subjects: readonly Subject[]) {
  for (const { sessionId, agentId } of subjects) {
    if (!isConversationId(sessionId)) return false;
    if (agentId === undefined) continue;
    if (!isConversationId(agentId) || subjects.some(other => other.sessionId === agentId ||
        (other.agentId === agentId && other.sessionId !== sessionId))) return false;
  }
  return true;
}

// Compare one kind of native hook per A/B/A trace. Missing or contradictory
// evidence anywhere takes precedence over an earlier, well-formed mismatch.
function googleSeparation(target: AntigravityTarget, samples: readonly Observation[]) {
  if (!consistentRoots(samples) || samples.some(sample => sample.transcript !== undefined)) return 'unknown';
  const events = samples.map(sample => probeAntigravityEvent(target, sample.event));
  if (!events.every(event => event.status === 'observed') || !consistentRoots(events) ||
      events.some(event => event.hookEventName !== events[0].hookEventName)) return 'unknown';
  return events.every((event, i) => same(samples[i], event)) ? 'supported' : 'unsupported';
}

function claudeSubject(event: Record<string, unknown>, transcript: unknown): Subject | undefined {
  const { hook_event_name: name, session_id: sessionId, agent_id: agentId } = event;
  if ('agentId' in event || 'isSidechain' in event) return;
  if (!isOpaqueId(sessionId) || (agentId !== undefined && !isOpaqueId(agentId))) return;
  if (name === 'SubagentStart' || name === 'SubagentStop') {
    if (!agentId) return;
  } else if (name !== 'SessionStart' && name !== 'PreToolUse') return;

  // A log can contradict a Hook. It cannot supply a missing identity.
  if (transcript !== undefined) {
    const log = asRecord(transcript);
    if (log?.sessionId !== sessionId || log.isSidechain !== Boolean(agentId) ||
        log.agentId !== agentId) return;
  }
  return { sessionId, agentId };
}

/**
 * Diagnostic only. The expected A/B/A subjects come from the test driver.
 * A matching trace says nothing about caller authentication, grants or receipt.
 */
export function probeSessionSeparation(
  target: { surface: Surface; root: string; platform: WorkspacePlatform; dataDir?: string },
  samples: readonly [Observation, Observation, Observation]
): 'supported' | 'unsupported' | 'unknown' {
  const { surface, platform } = target;
  if (!Array.isArray(samples) || samples.length !== 3 || !asRecord(samples[0]) ||
      !asRecord(samples[1]) || !asRecord(samples[2]) ||
      same(samples[0], samples[1]) || !same(samples[0], samples[2])) return 'unknown';
  if (surface === 'antigravity-app' || surface === 'agy') {
    return googleSeparation({ ...target, surface }, samples);
  }
  const root = normalizeWorkspacePath(target.root, platform);
  const matchesRoot = (path: unknown) =>
    typeof path === 'string' && normalizeWorkspacePath(path, platform) === root;
  if (!root) return 'unknown';

  for (const sample of samples) {
    if (!isOpaqueId(sample.sessionId) || (sample.agentId !== undefined && !isOpaqueId(sample.agentId))) return 'unknown';
    const event = asRecord(sample.event);
    if (!event) return 'unknown';
    let observed: Subject | undefined;
    switch (surface) {
      case 'claude-code':
        if (!matchesRoot(event.cwd)) return 'unknown';
        observed = claudeSubject(event, sample.transcript);
        break;
      case 'codex-app-server': {
        // The driver independently verifies thread.cwd and parentThreadId at thread/start.
        const threadId = asRecord(event._meta)?.threadId;
        if (!isOpaqueId(threadId) || sample.agentId !== undefined) return 'unknown';
        observed = { sessionId: threadId };
        break;
      }
    }
    if (!observed) return 'unknown';
    if (!same(sample, observed)) return 'unsupported';
  }
  return 'supported';
}
