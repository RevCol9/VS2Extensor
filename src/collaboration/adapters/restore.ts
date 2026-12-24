import { randomUUID } from 'node:crypto';
import { asRecord } from '../../model/usage';
import { isOpaqueId, isSequence, normalizeSequences } from '../storage/validation';
import { normalizeLifecycleEvent, type LifecycleChannel } from './lifecycle';

interface RestoreGrant {
  bindingId: string;
  stateRevision: number;
  seqs: readonly number[];
  tokens: number;
}

interface Receipt { epoch: number; restoreId: string }

interface RestoreChannel extends LifecycleChannel {
  // Set only for a verified non-persistent continuation surface. Absence means manual.
  readonly timing?: 'same-turn' | 'next-input';
  restoreGrant?(): RestoreGrant | undefined;
  handoff?(payload: Receipt & { text: string; restoreRefs: number[] }): boolean;
}

const CALLBACK_MS = 1000;

// One instance per authenticated connection. A reconnect cannot acknowledge
// another connection's handoff, even if the same native thread resumes.
export function createRestoreAdapter(channel: RestoreChannel) {
  const owner = randomUUID();
  const { active: { connection }, sessionId, bindingId } = channel;
  const current = () => connection.isActive() && channel.isCurrent() === true;
  const target = { sessionId, bindingId };

  async function report(action: 'ack' | 'handoff', receipt: Receipt, timeout = CALLBACK_MS) {
    try {
      if (!current() || !isOpaqueId(receipt.restoreId) || !isSequence(receipt.epoch)) return false;
      const result = await connection.mutate('nativeRestore', {
        ...target, action, owner, restoreId: receipt.restoreId, epoch: receipt.epoch
      }, undefined, Math.max(1, timeout));
      return result.ok && result.data === true;
    } catch {
      return false;
    }
  }

  async function handle(raw: unknown, verifiedCompactionId?: string) {
    const deadline = Date.now() + CALLBACK_MS;
    const usable = () => Date.now() < deadline && current();
    try {
      const event = await normalizeLifecycleEvent(channel, raw, verifiedCompactionId, CALLBACK_MS);
      if (!event || !usable()) return;
      const timing = channel.timing;
      const supported = (timing === 'same-turn' || timing === 'next-input') &&
        channel.handoff && channel.restoreGrant;
      if (event.phase === 'completed') {
        const result = await connection.mutate('nativeRestore', {
          ...target, action: 'complete', key: event.correlationKey
        }, undefined, deadline - Date.now());
        if (result.ok && !result.replayed && usable()) return supported ? timing : 'manual';
        return;
      }
      const key = event.correlationKey;
      // SessionStart(compact) is only an opportunity to check a matching completion.
      if (event.phase === 'check') {
        if (!key || !supported || timing !== 'same-turn') return;
      } else if (event.phase !== 'continue' || !supported) return;

      const grant = channel.restoreGrant?.();
      if (grant?.bindingId !== bindingId || !Array.isArray(grant.seqs) ||
          (grant.seqs.length && !normalizeSequences(grant.seqs))) return;
      const { stateRevision, tokens } = grant;
      const seqs = [...grant.seqs];
      const prepared = await connection.mutate('nativeRestore', {
        ...target, action: 'prepare', owner, ...(key && { key }), stateRevision, tokens, seqs, deadline
      }, undefined, deadline - Date.now());
      if (!prepared.ok || !usable()) return;
      if (prepared.data === 'overflow') return 'overflow';
      const data = asRecord(prepared.data);
      if (!data || !isOpaqueId(data.restoreId) || !isSequence(data.epoch) || typeof data.text !== 'string' ||
          !Array.isArray(data.restoreRefs) || !data.restoreRefs.every(seq => seqs.includes(seq))) return;
      const { restoreId, epoch, text, restoreRefs } = data;

      // Check again after the Worker commits the single-use reservation. Withhold
      // on uncertainty. No asynchronous gap between the final check and dispatch.
      const check = await connection.query('getBinding', { sessionId }, deadline - Date.now());
      const latest = channel.restoreGrant?.();
      if (!check.ok || check.stateRevision !== stateRevision || asRecord(check.data)?.id !== bindingId ||
          latest?.bindingId !== bindingId || latest.stateRevision !== stateRevision ||
          latest.tokens !== tokens || latest.seqs.length !== seqs.length ||
          !seqs.every((seq, i) => latest.seqs[i] === seq) || channel.timing !== timing || !usable()) return;
      if (channel.handoff?.({ restoreId, epoch, text, restoreRefs }) !== true) return 'unknown';
      return await report('handoff', { restoreId, epoch }, deadline - Date.now()) ? 'handed-off' : 'unknown';
    } catch {
      return;
    }
  }

  return { handle, acknowledge: (receipt: Receipt) => report('ack', receipt) };
}
