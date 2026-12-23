import { formatCompactGuidance } from '../host/sanitize';
import { resultRef } from './command';
import { invalidInput, invalidState, notAuthorized, prerequisiteColumn, prerequisiteFields, text, unchanged, type StoreContext } from './store-helpers';
import { isOpaqueId, isTimestamp, normalizeSequences } from './validation';
import type { StorageResult } from './types';

export interface SavePreCompactInput {
  requestId: string;
  sessionId: string;
  bindingId: string;
  deadline: number;
  guide?: { stateRevision: number; seqs: number[] };
}

// At most three primary-key lookups. Only an actual receipt on this generation
// qualifies. A pull grant, a manual receipt or a prior binding is insufficient.
function guidance({ database }: StoreContext, input: SavePreCompactInput, role: string, revision: unknown) {
  const { guide, sessionId, bindingId } = input;
  if (!guide || guide.stateRevision !== revision || guide.seqs.length > 3) return;
  const seqs = guide.seqs.length ? normalizeSequences(guide.seqs) : [];
  if (!seqs) return;
  const constraints: string[] = [];
  if (seqs.length) {
    const lookup = database.prepare(`
      SELECT r.body, ${prerequisiteColumn} FROM memberships m
      JOIN revisions r ON r.group_id = m.group_id AND r.seq = ?
      JOIN subscriptions t ON t.group_id = m.group_id AND t.member_id = m.id AND t.topic = r.topic
      JOIN receipts rc ON rc.group_id = m.group_id AND rc.member_id = m.id AND rc.seq = r.seq
      JOIN context_claims c ON c.group_id = m.group_id AND c.member_id = m.id AND c.seq = r.seq
      WHERE m.session_id = ? AND m.left_ms IS NULL AND r.status = 'active' AND r.critical = 1
        AND rc.source = 'agent' AND c.binding_id = ? AND c.lease_until_ms IS NULL
    `);
    for (const seq of seqs) {
      const row = lookup.get(seq, sessionId, bindingId);
      if (!row || prerequisiteFields(row).requiresSeqs?.some(required => !seqs.includes(required))) return;
      constraints.push(text(row.body));
    }
  }
  return formatCompactGuidance(role, constraints);
}

/** Checkpoint the authoritative L2 rows in place. Never write a stale Host copy
 * over a newer note, blocker list, epoch or pending restore. */
export function savePreCompact(ctx: StoreContext, input: SavePreCompactInput): StorageResult<string | null> {
  const { sessionId, bindingId, deadline } = input;
  if (!isOpaqueId(sessionId) || !isOpaqueId(bindingId) || !isTimestamp(deadline)) {
    return invalidInput('Invalid pre-compact checkpoint.');
  }
  let hint: string | undefined;
  const result = ctx.executeCommand(input, 'savePreCompact', { sessionId }, () => {
    const row = ctx.database.prepare(`
      SELECT s.role, meta.state_rev FROM sessions s JOIN bindings b ON b.session_id = s.id
      JOIN meta ON meta.singleton = 1
      WHERE s.id = ? AND s.mode <> 'paused' AND b.adapter_id IN ('codex', 'claude-code')
        AND b.environment_id = ?
    `).get(sessionId, 'local:' + process.platform);
    if (!row) return notAuthorized('Unavailable pre-compact target.');
    if (input.requestId.startsWith('pre:') && ctx.database.prepare(
      'SELECT 1 FROM commands WHERE actor_id = ? AND request_id = ?'
    ).get('binding:' + bindingId, 'post:' + input.requestId.slice(4))) {
      return invalidState('Compaction already completed.');
    }
    if (Date.now() >= deadline) return invalidState('Checkpoint expired.');
    hint = guidance(ctx, input, text(row.role), row.state_rev);
    const saved = Date.now();
    if (saved >= deadline) return invalidState('Checkpoint expired.');
    ctx.database.prepare(`
      INSERT INTO session_epochs (session_id, last_saved_ms) VALUES (?, ?)
      ON CONFLICT(session_id) DO UPDATE SET last_saved_ms = excluded.last_saved_ms
    `).run(sessionId, saved);
    // A timestamp is audit metadata. Advancing state_rev here would invalidate
    // unrelated in-flight pull digests and user previews.
    return unchanged(resultRef([saved]));
  }, bindingId);
  // executeCommand checks the binding inside BEGIN IMMEDIATE, including on replay.
  // Never persist the guidance in the command ledger or return it a second time.
  return result.ok ? { ...result, data: hint ?? null } : result;
}
