import { randomUUID } from 'node:crypto';
import { isProposalInput, proposalLifetimeMs, type PrivateProposal, type ProposalInput } from '../domain/proposal';
import { commandHash } from './command';
import { localClaudeRoot } from './store-bindings';
import { integer, prerequisiteColumn, prerequisiteFields, storeFailure, text, type StoreContext } from './store-helpers';
import { revisionPrerequisites } from './store-revisions';
import { isOpaqueId, isTimestamp, limits } from './validation';

export interface SubmitProposalInput {
  bindingId: string;
  owner: string;
  membershipId: string;
  eventId: string;
  expiresAtMs: number;
  proposal: ProposalInput;
}

export interface DismissProposalInput {
  sessionId: string;
  membershipId: string;
  id: string;
  expectedStateRevision: number;
}

const maxPending = 20;
const maxEvents = 4096;

// Never materialize a chain outside the member's subscriptions. A replacement
// makes the review stale, a withdrawn source removes it from view entirely.
const dependencyState = `(
  ${revisionPrerequisites}
  SELECT CASE
    WHEN COUNT(*) >= ${limits.receipts} OR COUNT(sub.member_id) < COUNT(*) THEN 'hidden'
    WHEN MAX(d.status = 'replaced') THEN 'stale'
    ELSE 'active'
  END
  FROM needed n
  LEFT JOIN revisions d ON d.group_id = n.group_id AND d.seq = n.seq AND d.status IN ('active', 'replaced')
  LEFT JOIN subscriptions sub ON sub.group_id = d.group_id AND sub.member_id = m.id AND sub.topic = d.topic
)`;

const scope = `
  FROM bindings b
  JOIN sessions s ON s.id = b.session_id AND s.mode <> 'paused'
  JOIN memberships m ON m.session_id = s.id AND m.left_ms IS NULL
  JOIN subscriptions t ON t.group_id = m.group_id AND t.member_id = m.id`;

const reviewScope = `
  ${scope}
  JOIN private_proposals p ON p.binding_id = b.id AND p.group_id = m.group_id AND p.member_id = m.id
  JOIN revisions r ON r.group_id = p.group_id AND r.seq = p.base_seq AND r.topic = t.topic
  WHERE s.id = ? AND m.id = ? AND ${localClaudeRoot} AND r.status IN ('active', 'replaced')
    AND ${dependencyState} <> 'hidden'`;

// Apply the same visibility rule before both limits. Restoring subscriptions
// can bring back more than one page, so show oldest items first.
const pendingScope = `${reviewScope} AND p.payload IS NOT NULL`;

export function listProposals({ database }: StoreContext, sessionId: string, membershipId: string): PrivateProposal[] {
  if (!isOpaqueId(sessionId) || !isOpaqueId(membershipId)) throw storeFailure('INVALID_INPUT', 'Invalid proposal scope.');
  const rows = database.prepare(`
    SELECT p.id, p.payload, p.created_ms, p.base_seq, r.status, r.critical,
      ${prerequisiteColumn}, ${dependencyState} AS dependencies
    ${pendingScope}
    ORDER BY p.created_ms, p.rowid LIMIT ${maxPending}
  `).all(sessionId, membershipId);
  return rows.flatMap(row => {
    const proposal: unknown = JSON.parse(text(row.payload));
    if (!isProposalInput(proposal)) return [];
    return [{
      ...proposal, risk: row.critical === 1 ? 'critical' : proposal.risk,
      id: text(row.id), baseSeq: integer(row.base_seq), createdAtMs: integer(row.created_ms),
      requiresSeqs: prerequisiteFields(row).requiresSeqs ?? [],
      stale: row.status !== 'active' || row.dependencies !== 'active'
    }];
  });
}

// Called under BEGIN IMMEDIATE. Never substitute a backend-generated review
// revision: doing so would supersede the active version and revoke approvals.
export function submitProposal({ database, storeId }: StoreContext, input: SubmitProposalInput): boolean {
  const { bindingId, owner, membershipId, eventId, expiresAtMs, proposal } = input;
  if (![bindingId, owner, membershipId, eventId].every(isOpaqueId) || !isTimestamp(expiresAtMs) ||
      !isProposalInput(proposal)) throw storeFailure('INVALID_INPUT', 'Invalid proposal.');
  const now = Date.now();
  if (now >= expiresAtMs || expiresAtMs - now > proposalLifetimeMs) return false;
  const base = database.prepare(`
    SELECT r.group_id, r.seq, s.id AS session_id, g.expires_ms
    ${scope}
    JOIN proposal_grants g ON g.binding_id = b.id AND g.group_id = m.group_id AND g.member_id = m.id
    JOIN revisions r ON r.group_id = m.group_id AND r.topic = t.topic AND r.status = 'active'
    WHERE b.id = ? AND b.pull_owner = ? AND m.id = ? AND g.store_id = ? AND ${localClaudeRoot}
      AND r.subject = ? AND r.topic = ? AND ${dependencyState} = 'active'
  `).get(bindingId, owner, membershipId, storeId, proposal.subject, proposal.topic);
  if (!base || now >= integer(base.expires_ms)) return false;

  // Multiple distinct tool calls can describe the same update. Remember each
  // event even when coalescing it, so a retry cannot target a later base.
  const event = commandHash('proposal-event', { eventId });
  const digest = commandHash('proposal-v1', { bindingId, membershipId, proposal });
  const prior = database.prepare(`
    SELECT p.digest, p.payload IS NOT NULL AS pending
    FROM proposal_events e JOIN private_proposals p ON p.id = e.proposal_id
    WHERE e.binding_id = ? AND e.event_key = ?
  `).get(bindingId, event);
  if (prior) return prior.digest === digest && prior.pending === 1;
  // Fail closed when the event budget is exhausted. Evicting old tombstones
  // would let replayed events restore text that the user already dismissed.
  const count = database.prepare('SELECT COUNT(*) AS n FROM proposal_events WHERE binding_id = ?').get(bindingId);
  if (integer(count?.n) >= maxEvents) return false;
  const existing = database.prepare(`
    SELECT id, payload IS NOT NULL AS pending FROM private_proposals
    WHERE binding_id = ? AND base_seq = ? AND digest = ?
  `).get(bindingId, base.seq, digest);
  const id = existing ? text(existing.id) : randomUUID();
  if (!existing) {
    const full = database.prepare(`SELECT 1 ${pendingScope} LIMIT 1 OFFSET ${maxPending - 1}`)
      .get(base.session_id, membershipId);
    if (full) return false;
    database.prepare(`
      INSERT INTO private_proposals (id, binding_id, group_id, member_id, base_seq, digest, payload, created_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, bindingId, base.group_id, membershipId, base.seq, digest, JSON.stringify(proposal), now);
  }
  database.prepare('INSERT INTO proposal_events (binding_id, event_key, proposal_id) VALUES (?, ?, ?)')
    .run(bindingId, event, id);
  if (Date.now() >= Math.min(expiresAtMs, integer(base.expires_ms))) {
    throw storeFailure('NOT_AUTHORIZED', 'Proposal grant expired.');
  }
  return !existing || existing.pending === 1;
}

export function dismissProposal({ database }: StoreContext, revision: number, input: DismissProposalInput): boolean {
  const { sessionId, membershipId, id, expectedStateRevision } = input;
  if (![sessionId, membershipId, id].every(isOpaqueId) || !isTimestamp(expectedStateRevision)) {
    throw storeFailure('INVALID_INPUT', 'Invalid proposal target.');
  }
  if (revision !== expectedStateRevision) throw storeFailure('CONFLICT', 'Refresh proposal review.');
  const result = database.prepare(`
    UPDATE private_proposals SET payload = NULL WHERE id = (
      SELECT p.id ${reviewScope} AND p.id = ?
    )
  `).run(sessionId, membershipId, id);
  return result.changes === 1;
}
