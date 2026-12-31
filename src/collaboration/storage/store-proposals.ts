import { randomUUID } from 'node:crypto';
import { isDecision, isDecisionValue, isSensitiveDecisionField, type Decision } from '../domain/decision';
import {
  draftReference, isProposalInput, proposalLifetimeMs, type DraftAction, type PrivateProposal, type ProposalInput, type RuleProposal
} from '../domain/proposal';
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

export interface SubmitProposalInput extends ProposalEvent { proposal: ProposalInput; turnRef?: string }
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
  JOIN private_proposals p ON p.binding_id = b.id AND p.group_id = m.group_id AND p.member_id = m.id AND p.topic = t.topic
  LEFT JOIN revisions r ON r.group_id = p.group_id AND r.seq = p.base_seq AND r.topic = t.topic
  WHERE s.id = ? AND m.id = ? AND ${localPullRoot}
    AND (p.base_seq IS NULL OR (r.status IN ('active', 'replaced') AND ${dependencyState} <> 'hidden'))`;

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
  return isProposalInput(proposal) && !('draftRef' in proposal) && !proposal.sourcePlan ? { detected, proposal } : undefined;
}

export function listProposals({ database }: StoreContext, sessionId: string, membershipId: string): PrivateProposal[] {
  if (!isOpaqueId(sessionId) || !isOpaqueId(membershipId)) throw storeFailure('INVALID_INPUT', 'Invalid proposal scope.');
  const rows = database.prepare(`
    SELECT p.id, p.payload, p.created_ms, p.base_seq, p.plan_matched, r.status, r.critical,
      r.body, r.subject, r.title, ${prerequisiteColumn}, ${dependencyState} AS dependencies,
      (SELECT json_group_array(e.turn_key) FROM proposal_events e
        WHERE e.proposal_id = p.id AND e.turn_key IS NOT NULL) AS turns,
      p.base_seq IS NULL AND EXISTS (
        SELECT 1 FROM revisions occupied WHERE occupied.group_id = p.group_id
          AND occupied.subject = COALESCE(json_extract(p.payload, '$.detected.subject'), json_extract(p.payload, '$.subject'))
      ) AS occupied,
      CASE WHEN p.base_seq IS NULL THEN EXISTS (
        SELECT 1 FROM revisions r
        WHERE r.group_id = p.group_id AND r.topic = p.topic AND r.status = 'active'
          AND lower(trim(r.title)) = lower(trim(COALESCE(json_extract(p.payload, '$.detected.title'), json_extract(p.payload, '$.title'))))
          AND ${dependencyState} = 'active'
      ) END AS similar_title
    ${pendingScope}
    ORDER BY p.created_ms, p.rowid LIMIT ${maxPending}
  `).all(sessionId, membershipId);
  const turns = new Map<string, Set<string>>();
  const items = rows.flatMap<PrivateProposal>(row => {
    const saved = readProposal(text(row.payload));
    if (!saved) return [];
    const { detected, proposal } = saved;
    const id = text(row.id);
    const fresh = row.base_seq === null;
    if (fresh !== (proposal.operation === 'create')) return [];
    turns.set(id, new Set(JSON.parse(text(row.turns))));
    return [{
      ...(detected && { detected: true as const }),
      ...(row.plan_matched === 1 && { planMatched: true as const }),
      ...(row.similar_title === 1 && row.occupied !== 1 && { similarTitle: true as const }),
      ...proposal, risk: row.critical === 1 ? 'critical' : proposal.risk,
      id, baseSeq: fresh ? null : integer(row.base_seq), createdAtMs: integer(row.created_ms),
      requiresSeqs: prerequisiteFields(row).requiresSeqs ?? [],
      stale: fresh ? row.occupied === 1 : row.status !== 'active' || row.dependencies !== 'active' ||
        !matchesBase(row, proposal.before)
    }];
  });
  // Compare visible candidates only. Different conditions can legitimately coexist.
  for (const [i, item] of items.entries()) {
    for (const other of items.slice(i + 1)) {
      if (item.subject !== other.subject || item.baseSeq !== other.baseSeq || item.topic !== other.topic ||
          item.condition !== other.condition || item.stale || other.stale ||
          (item.after === other.after && (item.operation ?? 'update') === (other.operation ?? 'update'))) continue;
      item.compareWithOthers = other.compareWithOthers = true;
      const refs = turns.get(other.id);
      if ([...turns.get(item.id) ?? []].some(key => refs?.has(key))) item.sameTurn = other.sameTurn = true;
    }
  }
  return items;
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

// A tool may report a scalar from a short declaration, or the full original text.
// Older databases can contain proposals accepted without this check.
function matchesBase(row: Record<string, unknown>, before: string | undefined) {
  const body = text(row.body);
  return !!before && (body === before || previousValue(body, text(row.subject), text(row.title)) === before);
}

// Keep the first evidence when two calls describe the same change. For a
// plain update also recognize the original v13 fingerprint, even after dismissal.
function proposalDigests(input: ProposalEvent, proposal: RuleProposal, codex: boolean, scalar?: string) {
  const { bindingId, membershipId } = input;
  const { subject, topic, operation, condition, after } = proposal;
  const before = scalar ?? proposal.before;
  if (operation || condition) {
    const digest = commandHash('proposal-v2', {
      bindingId, membershipId, subject, topic, operation: operation ?? 'update',
      condition: condition ?? null, before: before ?? null, after: after ?? null
    });
    return { digest, legacy: digest };
  }
  const digest = commandHash('decision-v1', { bindingId, membershipId, subject, before, after });
  const legacy = !codex ? commandHash('proposal-v1', { bindingId, membershipId, proposal }) :
    before === proposal.before ? digest :
      commandHash('decision-v1', { bindingId, membershipId, subject, before: proposal.before, after });
  return { digest, legacy };
}

export function submitDecision(ctx: StoreContext, input: SubmitDecisionInput) {
  if (!isDecision(input.decision) || !/^decision\.[a-f0-9]{64}$/.test(input.eventId)) {
    throw storeFailure('INVALID_INPUT', 'Invalid decision.');
  }
  return save(ctx, input, input.decision);
}

export function submitProposal(ctx: StoreContext, input: SubmitProposalInput): boolean {
  if (!isProposalInput(input.proposal) || (input.turnRef !== undefined &&
      (typeof input.turnRef !== 'string' || !/^[a-f0-9]{64}$/.test(input.turnRef)))) {
    throw storeFailure('INVALID_INPUT', 'Invalid proposal.');
  }
  return save(ctx, input, input.proposal, input.turnRef) !== false;
}

// Only the creating call can address its exact version. Replacements get a new
// id, including A -> B -> A. Neither the grant nor the wire reference is stored.
function toolDraftId(storeId: string, input: ProposalEvent, expires: number, ref: string) {
  const { bindingId, membershipId, owner } = input;
  return commandHash('tool-draft-v1', { storeId, bindingId, membershipId, owner, expires, ref });
}

function resolveDraft(database: StoreContext['database'], id: string, sessionId: string, memberId: string, edit: DraftAction) {
  const row = database.prepare(`
    SELECT p.id, p.group_id, p.binding_id, p.digest, p.payload, p.base_seq, p.plan_matched ${pendingScope} AND p.id = ?
  `).get(sessionId, memberId, id);
  if (!row) return;
  const saved = readProposal(text(row.payload));
  // A matching local declaration has independent user evidence. A tool
  // receipt must never grant the ability to replace or erase that evidence.
  if (!saved || saved.detected) return;
  const original = saved.proposal;
  if (original.subject !== edit.subject || original.topic !== edit.topic ||
      original.condition !== edit.condition) return;
  // Never let the tool select a winner among competing suggestions. Other
  // members, bases and conditions must not influence this member’s draft.
  if (database.prepare(`
    SELECT 1 FROM private_proposals
    WHERE binding_id = ? AND group_id = ? AND member_id = ? AND base_seq IS ? AND topic = ?
      AND id <> ? AND payload IS NOT NULL AND payload <> '${retired}'
      AND COALESCE(json_extract(payload, '$.detected.subject'), json_extract(payload, '$.subject')) = ?
      AND json_extract(payload, '$.condition') IS ?
    LIMIT 1
  `).get(row.binding_id, row.group_id, memberId, row.base_seq, edit.topic, id, edit.subject, edit.condition ?? null)) return;
  if (edit.operation === 'retract') return { row, change: original };
  if (original.operation === 'withdraw' || original.after === edit.after) return;
  const change: RuleProposal = {
    ...original, after: edit.after, title: edit.title, evidence: edit.evidence,
    risk: original.risk === 'critical' ? 'critical' : edit.risk
  };
  if (isProposalInput(change)) return { row, change };
}

// Resolve the target, check consent, derive a candidate and record its event
// in one transaction. Never write a shared revision, even a review revision.
function save({ database, storeId }: StoreContext, input: ProposalEvent,
  request: Decision | ProposalInput, turnRef?: string): boolean | 'withdrawn' | 'corrected' {
  const { bindingId, owner, membershipId, eventId, expiresAtMs } = input;
  if (![bindingId, owner, membershipId, eventId].every(isOpaqueId) || !isTimestamp(expiresAtMs)) {
    throw storeFailure('INVALID_INPUT', 'Invalid proposal event.');
  }
  const now = Date.now();
  if (now >= expiresAtMs || expiresAtMs - now > proposalLifetimeMs) return false;
  const local = !('topic' in request);
  const automatic = proposalStoreId(storeId, true);
  const access = database.prepare(`
    SELECT b.adapter_id, m.group_id, s.id AS session_id, g.expires_ms, t.topic
    ${scope}
    JOIN proposal_grants g ON g.binding_id = b.id AND g.group_id = m.group_id AND g.member_id = m.id
    WHERE b.id = ? AND b.pull_owner = ? AND m.id = ? AND g.store_id IN (?, ?)
      AND ${local ? localCodexRoot : localPullRoot}
  `).all(bindingId, owner, membershipId, automatic, local ? proposalStoreId(storeId, 'local') : storeId);
  if (!access.length || now >= integer(access[0].expires_ms)) return false;
  const { group_id: groupId, session_id: sessionId, adapter_id: adapter, expires_ms: expires } = access[0];
  const deadline = Math.min(expiresAtMs, integer(expires));
  const tool = 'draftRef' in request
    ? resolveDraft(database, toolDraftId(storeId, input, integer(expires), request.draftRef), text(sessionId), membershipId, request)
    : undefined;
  const change = tool?.change ?? request;
  if ('draftRef' in change) return false;
  const detected = !('topic' in change);
  const grantKey = detected ? commandHash('detection-grant', { storeId, owner, expires }) : undefined;
  const draft = grantKey && database.prepare(`
    SELECT id, digest, payload FROM private_proposals
    WHERE binding_id = ? AND group_id = ? AND member_id = ? AND base_seq IS NULL
      AND json_extract(payload, '$.grantKey') = ? AND json_extract(payload, '$.detected.subject') = ?
  `).get(bindingId, groupId, membershipId, grantKey, change.subject);
  const creating = detected ? (('create' in change && change.create === true) || !!draft) : change.operation === 'create';
  if (creating && database.prepare(`
    SELECT 1 FROM revisions WHERE group_id = ? AND (subject = ? OR (title = ? AND status IN ('active', 'review')))
  `).get(groupId, change.subject, change.subject)) return false;

  const base = creating ? undefined : database.prepare(`
    SELECT r.seq, r.title, r.subject, r.topic, r.body
    FROM memberships m JOIN revisions r ON r.group_id = m.group_id AND r.status = 'active'
    WHERE m.group_id = ? AND m.id = ? AND ${detected ? decisionTarget : 'r.subject = ? AND r.topic = ?'}
      AND ${dependencyState} = 'active'
  `).get(groupId, membershipId, change.subject, detected ? change.subject : change.topic);
  if (!creating && !base) return false;
  const seq = base ? integer(base.seq) : null;
  if (tool && tool.row.base_seq !== seq) return false;
  const topic = base ? text(base.topic) : detected ? change.subject.split('.')[0] : change.topic;
  if (!access.some(row => row.topic === topic)) return false;
  const subject = base ? text(base.subject) : change.subject;
  const title = base ? text(base.title) : subject;
  if (detected && (isSensitiveDecisionField(subject) || isSensitiveDecisionField(title))) return false;

  // The plan is a reference to a delivery on this connection, never read permission.
  const plan = detected ? undefined : change.sourcePlan;
  if (plan && !database.prepare(`
    SELECT 1 FROM context_claims c
    WHERE c.group_id = ? AND c.member_id = ? AND c.binding_id = ? AND c.owner = ?
      AND c.plan_id = ? AND c.seq = ? AND c.lease_until_ms IS NULL AND c.outcome IS NOT 'failed'
      AND (c.outcome = 'handedOff' OR EXISTS (
        SELECT 1 FROM receipts k WHERE k.group_id = c.group_id AND k.member_id = c.member_id
          AND k.seq = c.seq AND k.source = 'agent'))
  `).get(groupId, membershipId, bindingId, owner, plan, seq)) return false;
  const scalar = base && previousValue(text(base.body), subject, title);
  if (base && !detected) {
    if (change.before !== base.body && change.before !== scalar) return false;
    if (!change.condition && change.operation !== 'withdraw' &&
        (change.after === base.body || change.after === scalar)) return false;
  }
  const pending = tool?.row ?? (creating ? draft : grantKey && database.prepare(`
    SELECT id, digest, payload FROM private_proposals
    WHERE binding_id = ? AND group_id = ? AND member_id = ? AND base_seq = ?
      AND json_extract(payload, '$.grantKey') = ?
  `).get(bindingId, groupId, membershipId, seq, grantKey));
  const previous = pending ? readProposal(text(pending.payload)) : undefined;
  if (pending && !tool && !previous?.detected) return false;
  if (detected && change.previousEvent) {
    // Shorthand must point to the very same still-visible candidate. Checking
    // the subject alone could redirect a correction after a base replacement.
    if (!pending || !database.prepare(`
      SELECT 1 FROM proposal_events WHERE binding_id = ? AND proposal_id = ? AND event_key = ?
    `).get(bindingId, pending.id, commandHash('decision-event', { eventId: change.previousEvent }))) return false;
  }
  const before = detected ? scalar : change.before;
  if ((!creating && !before) || (detected && 'before' in change && change.before !== before &&
      change.before !== previous?.proposal.after)) return false;
  const withdraw = tool ? 'draftRef' in request && request.operation === 'retract'
    : detected && ('withdraw' in change || change.after === before);
  if (withdraw && !pending) return false;
  const proposal: RuleProposal = detected ? {
    decision: 'confirmed', subject, title, topic,
    ...(creating ? { operation: 'create' as const } : { before }),
    after: 'withdraw' in change ? undefined : change.after,
    evidence: 'Codex · ' + eventId.slice(9, 21), risk: 'critical'
  } : { ...change };
  delete proposal.sourcePlan;
  if (proposal.operation === 'update') delete proposal.operation;
  if (proposal.operation === 'withdraw') proposal.risk = 'critical';
  if (!withdraw && !isProposalInput(proposal)) return false;

  // A Codex turn and a tool call can describe the same change. Remember both
  // events independently so neither can be replayed against a later base.
  const codex = adapter === 'codex';
  const event = commandHash(detected ? 'decision-event' : 'proposal-event', { eventId });
  const turn = detected ? eventId.slice(9) : turnRef;
  const turnKey = codex && turn ? commandHash('proposal-turn', { bindingId, membershipId, owner, turn }) : null;
  const { digest, legacy } = proposalDigests(input, proposal, codex, scalar);
  const prior = database.prepare(`
    SELECT p.digest, p.base_seq, p.payload IS NOT NULL AND p.payload <> '${retired}' AS pending
    FROM proposal_events e JOIN private_proposals p ON p.id = e.proposal_id
    WHERE e.binding_id = ? AND e.event_key = ?
  `).get(bindingId, event);
  if (prior) return !tool && (prior.digest === digest || prior.digest === legacy) && prior.pending === 1 && prior.base_seq === seq;
  // Fail closed when the event budget is exhausted. Evicting old tombstones
  // would let replayed events restore text that the user already dismissed.
  const count = database.prepare('SELECT COUNT(*) AS n FROM proposal_events WHERE binding_id = ?').get(bindingId);
  if (integer(count?.n) >= maxEvents) return false;
  function recordEvent(id: string) {
    database.prepare('INSERT INTO proposal_events (binding_id, event_key, proposal_id, turn_key) VALUES (?, ?, ?, ?)')
      .run(bindingId, event, id, turnKey);
    if (Date.now() >= deadline) {
      throw storeFailure('NOT_AUTHORIZED', 'Proposal grant expired.');
    }
  }
  const replaced = pending && (withdraw || pending.digest !== digest);
  let existing = database.prepare(`
    SELECT id, payload FROM private_proposals
    WHERE binding_id = ? AND base_seq IS ? AND digest IN (?, ?)
    ORDER BY payload IS NULL DESC, digest = ? DESC LIMIT 1
  `).get(bindingId, seq, digest, legacy, digest);
  // Reject a collision or manual dismissal BEFORE retiring the current draft.
  if (tool && !withdraw && existing && existing.payload !== retired) return false;
  if (existing?.payload === retired && !tool) {
    // A local observation may arrive after the tool has corrected or cancelled
    // this very turn. Only a genuinely new declaration can reuse that value.
    if (!detected || (turnKey && database.prepare(
      'SELECT 1 FROM proposal_events WHERE proposal_id = ? AND turn_key = ?'
    ).get(existing.id, turnKey))) {
      recordEvent(text(existing.id));
      return false;
    }
  }
  if (replaced) {
    database.prepare('UPDATE private_proposals SET payload = ? WHERE id = ?').run(retired, pending.id);
    if (withdraw) {
      recordEvent(text(pending.id));
      return 'withdrawn';
    }
  }
  if (!existing || existing.payload === retired) {
    if (!replaced && database.prepare(`SELECT 1 ${pendingScope} LIMIT 1 OFFSET ${maxPending - 1}`)
      .get(sessionId, membershipId)) return false;
    if (existing) {
      database.prepare('UPDATE private_proposals SET digest = ? WHERE id = ?')
        .run(commandHash('retired', { id: existing.id }), existing.id);
      existing = undefined;
    }
  }
  const id = existing ? text(existing.id) : detected ? randomUUID()
    : toolDraftId(storeId, input, integer(expires), draftReference(owner, eventId));
  if (!existing) {
    database.prepare(`
      INSERT INTO private_proposals (id, binding_id, group_id, member_id, base_seq, digest, payload, created_ms, topic, plan_matched)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, bindingId, groupId, membershipId, seq, digest,
      JSON.stringify(detected ? { detected: proposal, grantKey } : proposal), now, topic,
      plan || tool?.row.plan_matched === 1 ? 1 : 0);
  } else if (existing.payload !== null && proposal.risk === 'critical') {
    // Keep the first verified user reference. A tool can raise the risk of a
    // pending tool proposal but cannot replace the evidence or undo dismissal.
    const saved = readProposal(text(existing.payload));
    if (saved && !saved.detected && (detected || saved.proposal.risk === 'normal')) {
      const payload = detected ? { detected: proposal, grantKey } : { ...saved.proposal, risk: 'critical' };
      database.prepare('UPDATE private_proposals SET payload = ? WHERE id = ?').run(JSON.stringify(payload), id);
    }
  }
  if (existing && plan && existing.payload !== null) {
    database.prepare('UPDATE private_proposals SET plan_matched = 1 WHERE id = ?').run(id);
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
