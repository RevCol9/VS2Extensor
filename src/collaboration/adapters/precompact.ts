import { asRecord } from '../../model/usage';
import { normalizeLifecycleEvent, type LifecycleChannel } from './lifecycle';

// Both gates belong to the trusted Host, never to the notification. A grant
// approves this role and these exact critical revisions for one binding.
interface PreCompactChannel extends LifecycleChannel {
  readonly summaryDelivery?: 'ephemeral' | 'persistent' | 'unknown';
  summaryGrant?(): { bindingId: string; stateRevision: number; seqs: readonly number[] } | undefined;
}

const CALLBACK_MS = 250;

/** Undefined always means continue native compaction without guidance. */
export async function beforeCompaction(
  channel: PreCompactChannel, raw: unknown, verifiedCompactionId?: string
): Promise<string | undefined> {
  const deadline = Date.now() + CALLBACK_MS;
  const { connection } = channel.active;
  const current = () => Date.now() < deadline && connection.isActive() && channel.isCurrent() === true;
  function permission() {
    try {
      if (channel.summaryDelivery === 'ephemeral') return channel.summaryGrant?.();
    } catch {
      // Failure to resolve the optional grant must not skip the local checkpoint.
    }
  }

  async function prepare() {
    const event = await normalizeLifecycleEvent(channel, raw, verifiedCompactionId, CALLBACK_MS);
    if (event?.phase !== 'started' || !current()) return;
    const { sessionId, bindingId, correlationKey } = event;
    // Without a stable key we can still checkpoint, but cannot suppress duplicate output.
    const grant = correlationKey ? permission() : undefined;
    const guide = grant?.bindingId === bindingId && Array.isArray(grant.seqs) && grant.seqs.length <= 3
      ? { stateRevision: grant.stateRevision, seqs: [...grant.seqs] } : undefined;
    const result = await connection.mutate('savePreCompact', {
      sessionId, bindingId, deadline, ...(guide && { guide })
    }, correlationKey ? 'pre:' + correlationKey : undefined, deadline - Date.now());
    if (!guide || !result.ok || result.replayed || typeof result.data !== 'string' || !current()) return;

    // The user can revoke, switch projects, or replace the binding while the Worker runs.
    const check = await connection.query('getBinding', { sessionId }, deadline - Date.now());
    if (!check.ok || check.stateRevision !== result.stateRevision ||
        asRecord(check.data)?.id !== bindingId || !current()) return;
    const latest = permission();
    if (latest?.bindingId === bindingId && latest.stateRevision === guide.stateRevision &&
        latest.seqs.length === guide.seqs.length && latest.seqs.every((seq, i) => seq === guide.seqs[i])) {
      return result.data;
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Include the initial identity lookup in the budget, even for a stalled transport.
    return await Promise.race([prepare(), new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), CALLBACK_MS);
    })]);
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}
