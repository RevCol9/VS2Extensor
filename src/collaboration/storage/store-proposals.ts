import { randomUUID } from 'node:crypto';
import { isDecision, isDecisionValue, isSensitiveDecisionField, type Decision } from '../domain/decision';
import { isProposalInput, proposalLifetimeMs, type PrivateProposal, type ProposalInput } from '../domain/proposal';
import { commandHash } from './command';
import { localCodexRoot, localPullRoot, proposalStoreId } from './store-bindings';
import { integer, prerequisiteColumn, prerequisiteFields, storeFailure, text, type StoreContext } from './store-helpers';
import { revisionPrerequisites } from './store-revisions';
import { isOpaqueId, isTimestamp, limits } from './validation';

interface ProposalEvent {
  bindingId: string;
  owner: string;
  membershipId: string;
  eventId: string;
  expiresAtMs: number;
}

export interface SubmitProposalInput extends ProposalEvent { proposal: ProposalInput }
export interface SubmitDecisionInput extends ProposalEvent { decision: Decision }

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
  WHERE s.id = ? AND m.id = ? AND ${localPullRoot} AND r.status IN ('active', 'replaced')
    AND ${dependencyState} <> 'hidden'`;

// Apply the same visibility rule before both limits. Restoring subscriptions
// can bring back more than one page, so show oldest items first.
// NULL is a manual dismissal. A retracted decision keeps only a replay marker
// so a fresh user declaration can choose that value again with a new review ID.
const retired = '{"withdrawn":true}';
const pendingScope = `${reviewScope} AND p.payload IS NOT NULL AND p.payload <> '${retired}'`;

function readProposal(payload: string) {
  const value: unknown = JSON.parse(payload);
  const detected = value !== null && typeof value === 'object' && 'detected' in value;
  const proposal = detected ? value.detected : value;
  return isProposalInput(proposal) ? { detected, proposal } : undefined;
}

export function listProposals({ database }: StoreContext, sessionId: string, membershipId: string): PrivateProposal[] {
  if (!isOpaqueId(sessionId) || !isOpaqueId(membershipId)) throw storeFailure('INVALID_INPUT', 'Invalid proposal scope.');
  const rows = database.prepare(`
    SELECT p.id, p.payload, p.created_ms, p.base_seq, r.status, r.critical,
      ${prerequisiteColumn}, ${dependencyState} AS dependencies
    ${pendingScope}
    ORDER BY p.created_ms, p.rowid LIMIT ${maxPending}
  `).all(sessionId, membershipId);
  return rows.flatMap(row => {
    const saved = readProposal(text(row.payload));
    if (!saved) return [];
    const { detected, proposal } = saved;
    return [{
      ...(detected && { detected: true as const }),
      ...proposal, risk: row.critical === 1 ? 'critical' : proposal.risk,
      id: text(row.id), baseSeq: integer(row.base_seq), createdAtMs: integer(row.created_ms),
      requiresSeqs: prerequisiteFields(row).requiresSeqs ?? [],
      stale: row.status !== 'active' || row.dependencies !== 'active'
    }];
  });
}

// Resolve across the entire group before applying visibility. Even a withdrawn
// key blocks a namesake title. Revisions of the same key count only once.
const decisionTarget = `r.subject = (
  SELECT MIN(subject) FROM revisions
  WHERE group_id = m.group_id AND (subject = ? OR (title = ? AND status IN ('active', 'review')))
  HAVING COUNT(DISTINCT subject) = 1
)`;

// Resolve one exact declaration. A mention in prose is not evidence.
function previousValue(body: string, subject: string, title: string) {
  if (body.length > 320 || /[\r\n\u2028\u2029]/.test(body)) return;
  const values = new Set<string>();
  const accept = (value?: string) => {
    if (isDecisionValue(value)) values.add(value);
  };
  accept(body);
  accept(/^(?:use\s+|使用\s*|采用\s*)(\S+?)[。.]?$/iu.exec(body)?.[1]);
  for (const key of [subject, title]) {
    if (!body.startsWith(key)) continue;
    accept(/^(?:\s+(?:is|uses)\s+|\s*(?:[:：=]|为|使用|采用)\s*)(\S+?)[。.]?$/iu.exec(body.slice(key.length))?.[1]);
  }
  if (values.size !== 1) return;
  return [...values][0];
}

export function submitDecision(ctx: StoreContext, input: SubmitDecisionInput) {
  if (!isDecision(input.decision) || !/^decision\.[a-f0-9]{64}$/.test(input.eventId)) {
    throw storeFailure('INVALID_INPUT', 'Invalid decision.');
  }
  return save(ctx, input, input.decision);
}

export function submitProposal(ctx: StoreContext, input: SubmitProposalInput): boolean {
  if (!isProposalInput(input.proposal)) throw storeFailure('INVALID_INPUT', 'Invalid proposal.');
  return save(ctx, input, input.proposal) === true;
}

// Resolve the target, check consent, derive a candidate and record its event
// in one transaction. Never write a shared revision, even a review revision.
function save({ database, storeId }: StoreContext, input: ProposalEvent, change: Decision | ProposalInput): boolean | 'withdrawn' | 'corrected' {
  const { bindingId, owner, membershipId, eventId, expiresAtMs } = input;
  if (![bindingId, owner, membershipId, eventId].every(isOpaqueId) || !isTimestamp(expiresAtMs)) {
    throw storeFailure('INVALID_INPUT', 'Invalid proposal event.');
  }
  const now = Date.now();
  if (now >= expiresAtMs || expiresAtMs - now > proposalLifetimeMs) return false;
  const detected = !('topic' in change);
  const automatic = proposalStoreId(storeId, true);
  const base = database.prepare(`
    SELECT b.adapter_id, r.group_id, r.seq, s.id AS session_id, g.expires_ms${detected ? ', r.title, r.subject, r.topic, r.body' : ''}
    ${scope}
    JOIN proposal_grants g ON g.binding_id = b.id AND g.group_id = m.group_id AND g.member_id = m.id
    JOIN revisions r ON r.group_id = m.group_id AND r.topic = t.topic AND r.status = 'active'
    WHERE b.id = ? AND b.pull_owner = ? AND m.id = ? AND g.store_id IN (?, ?)
      AND ${detected ? localCodexRoot : localPullRoot}
      AND ${detected ? decisionTarget : 'r.subject = ? AND r.topic = ?'} AND ${dependencyState} = 'active'
  `).get(bindingId, owner, membershipId, automatic, detected ? proposalStoreId(storeId, 'local') : storeId,
    change.subject, detected ? change.subject : change.topic);
  if (!base || now >= integer(base.expires_ms)) return false;
  const deadline = Math.min(expiresAtMs, integer(base.expires_ms));
  if (detected && (isSensitiveDecisionField(text(base.subject)) || isSensitiveDecisionField(text(base.title)))) return false;

  const grantKey = detected ? commandHash('detection-grant', { storeId, owner, expires: base.expires_ms }) : undefined;
  const pending = grantKey && database.prepare(`
    SELECT id, digest, payload FROM private_proposals
    WHERE binding_id = ? AND group_id = ? AND member_id = ? AND base_seq = ?
      AND json_extract(payload, '$.grantKey') = ?
  `).get(bindingId, base.group_id, membershipId, base.seq, grantKey);
  const previous = pending ? readProposal(text(pending.payload)) : undefined;
  if (pending && !previous?.detected) return false;
  if (detected && change.previousEvent) {
    // Shorthand must point to the very same still-visible candidate. Checking
    // the subject alone could redirect a correction after a base replacement.
    if (!pending || !database.prepare(`
      SELECT 1 FROM proposal_events WHERE binding_id = ? AND proposal_id = ? AND event_key = ?
    `).get(bindingId, pending.id, commandHash('decision-event', { eventId: change.previousEvent }))) return false;
  }
  const before = detected ? previousValue(text(base.body), text(base.subject), text(base.title)) : change.before;
  if (!before || (detected && 'before' in change && change.before !== before &&
      change.before !== previous?.proposal.after)) return false;
  const withdraw = 'withdraw' in change || (detected && change.after === before);
  if (withdraw && !pending) return false;
  const proposal = detected ? {
    decision: 'confirmed', subject: text(base.subject), title: text(base.title), topic: text(base.topic),
    before, after: 'withdraw' in change ? before : change.after,
    evidence: 'Codex · ' + eventId.slice(9, 21), risk: 'critical'
  } : change;
  if (!withdraw && !isProposalInput(proposal)) return false;

  // A Codex turn and a tool call can describe the same change. Remember both
  // events independently so neither can be replayed against a later base.
  const codex = base.adapter_id === 'codex';
  const event = commandHash(detected ? 'decision-event' : 'proposal-event', { eventId });
  const digest = codex ? commandHash('decision-v1', {
    bindingId, membershipId, subject: proposal.subject, before: proposal.before, after: proposal.after
  }) : commandHash('proposal-v1', { bindingId, membershipId, proposal });
  const prior = database.prepare(`
    SELECT p.digest, p.payload IS NOT NULL AND p.payload <> '${retired}' AS pending
    FROM proposal_events e JOIN private_proposals p ON p.id = e.proposal_id
    WHERE e.binding_id = ? AND e.event_key = ?
  `).get(bindingId, event);
  if (prior) return prior.digest === digest && prior.pending === 1;
  // Fail closed when the event budget is exhausted. Evicting old tombstones
  // would let replayed events restore text that the user already dismissed.
  const count = database.prepare('SELECT COUNT(*) AS n FROM proposal_events WHERE binding_id = ?').get(bindingId);
  if (integer(count?.n) >= maxEvents) return false;
  function recordEvent(id: string) {
    database.prepare('INSERT INTO proposal_events (binding_id, event_key, proposal_id) VALUES (?, ?, ?)')
      .run(bindingId, event, id);
    if (Date.now() >= deadline) {
      throw storeFailure('NOT_AUTHORIZED', 'Proposal grant expired.');
    }
  }
  const replaced = pending && pending.digest !== digest;
  if (replaced) {
    database.prepare('UPDATE private_proposals SET payload = ? WHERE id = ?').run(retired, pending.id);
    if (withdraw) {
      recordEvent(text(pending.id));
      return 'withdrawn';
    }
  }
  let existing = database.prepare(`
    SELECT id, payload FROM private_proposals
    WHERE binding_id = ? AND base_seq = ? AND digest = ?
  `).get(bindingId, base.seq, digest);
  if (existing?.payload === retired && !detected) {
    recordEvent(text(existing.id));
    return false;
  }
  if (!existing || existing.payload === retired) {
    if (!replaced && database.prepare(`SELECT 1 ${pendingScope} LIMIT 1 OFFSET ${maxPending - 1}`)
      .get(base.session_id, membershipId)) return false;
    if (existing) {
      database.prepare('UPDATE private_proposals SET digest = ? WHERE id = ?')
        .run(commandHash('retired', { id: existing.id }), existing.id);
      existing = undefined;
    }
  }
  const id = existing ? text(existing.id) : randomUUID();
  if (!existing) {
    database.prepare(`
      INSERT INTO private_proposals (id, binding_id, group_id, member_id, base_seq, digest, payload, created_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, bindingId, base.group_id, membershipId, base.seq, digest,
      JSON.stringify(detected ? { detected: proposal, grantKey } : proposal), now);
  } else if (codex && existing.payload !== null && proposal.risk === 'critical') {
    // Keep the first verified user reference. A tool can raise the risk of a
    // pending tool proposal but cannot replace the evidence or undo dismissal.
    const saved = readProposal(text(existing.payload));
    if (saved && !saved.detected && (detected || saved.proposal.risk === 'normal')) {
      const payload = detected ? { detected: proposal, grantKey } : { ...saved.proposal, risk: 'critical' };
      database.prepare('UPDATE private_proposals SET payload = ? WHERE id = ?').run(JSON.stringify(payload), id);
    }
  }
  recordEvent(id);
  if (replaced) return existing?.payload === null ? 'withdrawn' : 'corrected';
  return !existing || existing.payload !== null;
}

export function dismissProposal({ database }: StoreContext, revision: number, input: DismissProposalInput): boolean {
  const { sessionId, membershipId, id, expectedStateRevision } = input;
  if (![sessionId, membershipId, id].every(isOpaqueId) || !isTimestamp(expectedStateRevision)) {
    throw storeFailure('INVALID_INPUT', 'Invalid proposal target.');
  }
  if (revision !== expectedStateRevision) throw storeFailure('CONFLICT', 'Refresh proposal review.');
  const result = database.prepare(`
    UPDATE private_proposals SET payload = NULL WHERE id = (
      SELECT p.id ${reviewScope} AND p.id = ? AND p.payload IS NOT '${retired}'
    )
  `).run(sessionId, membershipId, id);
  return result.changes === 1;
}
