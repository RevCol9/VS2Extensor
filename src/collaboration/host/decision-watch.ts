import { createHash } from 'node:crypto';
import { watchCodexDecisions } from '../adapters/codex-decisions';
import { findRollouts } from '../adapters/codex-discovery';
import { currentUser, rolloutPath } from '../adapters/codex-file';
import { recognizeDecision, recognizeFollowup } from '../domain/decision';
import type { ActiveProjectBinding } from './handlers';

interface Detection {
  active: ActiveProjectBinding;
  home: string;
  threadId: string;
  bindingId: string;
  membershipId: string;
  owner: string;
  expiresAtMs: number;
  signal: AbortSignal;
  connected: Promise<boolean>;
  current(): Promise<boolean>;
  onInvalid(): void;
  onSaved(change: true | 'withdrawn' | 'corrected'): void;
}

// Start at EOF before launching the CLI. A fast first turn can arrive during the
// handshake, but the reader may not consume it until this channel owns the binding.
export async function observeDecisions(options: Detection) {
  const { active, home, threadId, expiresAtMs, signal, current, bindingId, owner, membershipId } = options;
  const { rootFsPath: root, connection } = active;
  const files = await findRollouts({ action: 'discover', nonce: '', root, home, user: currentUser() }, threadId, signal);
  if (!files || files.incomplete || files.candidates.length !== 1 || signal.aborted || !await current()) return;
  const file = rolloutPath(home, files.candidates[0].name);
  if (!file) return;
  async function beforeRead() {
    if (!await options.connected || signal.aborted || !await current() || !connection.isActive()) return false;
    const owners = await connection.query('getPullOwners', { bindingIds: [bindingId] });
    const mine = owners.ok && owners.data[0]?.id === bindingId && owners.data[0].owner === owner;
    if (!mine && !signal.aborted) options.onInvalid();
    return mine && !signal.aborted && await current();
  }
  let last: { sequence: number; subject: string; eventId: string } | undefined;
  return watchCodexDecisions({
    home, file, root, threadId, expiresAtMs, signal, current, beforeRead, onInvalid: options.onInvalid,
    async onTurn(turnId, text, sequence) {
      // A skipped, aborted or unrelated turn breaks any implicit reference.
      const previous = last && last.sequence + 1 === sequence ? last : undefined;
      last = undefined;
      const decision = (previous && recognizeFollowup(text, previous.subject, previous.eventId)) ?? recognizeDecision(text);
      if (!decision || signal.aborted || Date.now() >= expiresAtMs) return;
      if (!await current()) return options.onInvalid();
      if (signal.aborted || Date.now() >= expiresAtMs) return;
      const eventId = 'decision.' + createHash('sha256').update(JSON.stringify([threadId, turnId])).digest('hex');
      const result = await connection.mutate('submitDecision', {
        membershipId, bindingId, owner, eventId, decision, expiresAtMs: Math.min(expiresAtMs, Date.now() + 3500)
      }, eventId, 4000);
      if (signal.aborted) return;
      if (!result.ok || !await current()) options.onInvalid();
      else if (result.data) {
        if (result.data !== 'withdrawn') last = { sequence, subject: decision.subject, eventId };
        options.onSaved(result.data);
      }
    }
  });
}
