import { randomUUID } from 'node:crypto';
import { buildContextPlan } from '../context/budget';
import { proposalLifetimeMs } from '../domain/proposal';
import { pullDependencyGroups, readAuthorized, type VerifiedTarget } from './store-approvals';
import { localPullRoot, proposalStoreId } from './store-bindings';
import { integer, mode, storeFailure, text, type StoreContext } from './store-helpers';
import { isOpaqueId, isTimestamp, limits, normalizeSequences } from './validation';

interface Channel {
  bindingId: string;
  owner: string;
}

type Settlement = { planId: string; seqs: number[] } & (
  | { action: 'ack' }
  | { action: 'settle'; outcome: 'handedOff' | 'failed' | 'unknown' }
);

interface ProposalGrant {
  membershipId: string;
  expectedStateRevision: number;
  expiresAtMs: number;
}

export type PullAction =
  | Settlement
  | { action: 'connect'; adapterId?: never; proposalGrant?: ProposalGrant & { autoDetect?: true | 'local' } }
  | { action: 'connect'; adapterId: 'claude-code'; proposalGrant?: ProposalGrant }
  | { action: 'disconnect' }
  | { action: 'claim'; tokens: number; deadline: number }
  | { action: 'send'; tokens: number; deadline: number; planId: string };

export type PullCommand = Channel & PullAction;

export function isPullCommand(value: Record<string, unknown>): value is PullCommand & Record<string, unknown> {
  if (!isOpaqueId(value.bindingId) || !isOpaqueId(value.owner)) return false;
  const size = Object.keys(value).length;
  if (value.action === 'connect') {
    const claude = Object.hasOwn(value, 'adapterId');
    if (claude && value.adapterId !== 'claude-code') return false;
    if (!Object.hasOwn(value, 'proposalGrant')) return size === (claude ? 4 : 3);
    const grant = value.proposalGrant;
    if (size !== (claude ? 5 : 4) || !grant || typeof grant !== 'object' || Array.isArray(grant)) return false;
    const auto = 'autoDetect' in grant;
    return (!auto || !claude && (grant.autoDetect === true || grant.autoDetect === 'local')) && Object.keys(grant).length === (auto ? 4 : 3) &&
      'membershipId' in grant && isOpaqueId(grant.membershipId) &&
      'expectedStateRevision' in grant && isTimestamp(grant.expectedStateRevision) &&
      'expiresAtMs' in grant && isTimestamp(grant.expiresAtMs);
  }
  if (value.action === 'disconnect') return size === 3;
  if (value.action === 'ack' || value.action === 'settle') {
    if (!isOpaqueId(value.planId) || !Array.isArray(value.seqs) || !normalizeSequences(value.seqs)) return false;
    return value.action === 'ack' ? size === 5 : size === 6 &&
      (value.outcome === 'handedOff' || value.outcome === 'failed' || value.outcome === 'unknown');
  }
  return Number.isInteger(value.tokens) && Number(value.tokens) >= 1536 && Number(value.tokens) <= 4096 &&
    isTimestamp(value.deadline) && (value.action === 'claim' && size === 5 ||
      value.action === 'send' && size === 6 && isOpaqueId(value.planId));
}

// The connection and current membership were resolved inside the same write transaction.
// A receipt proves an earlier delivery, not permission to read that revision again.
function settle({ database: db }: StoreContext, groupId: string, memberId: string,
  input: Channel & Settlement, adapterId: string): true | null {
  const { seqs, planId, owner, bindingId } = input;
  const scope = `group_id = ? AND member_id = ? AND binding_id = ? AND owner = ? AND plan_id = ?
    AND lease_until_ms IS NULL AND seq IN (${seqs.map(() => '?').join(',')})`;
  const args = [groupId, memberId, bindingId, owner, planId, ...seqs];
  // Validate every submitted sequence against this plan. A Claude revocation can
  // race the channel report; it must not erase evidence for its siblings. Explicit
  // acknowledgements remain all-or-nothing, and expiry does not revoke evidence.
  const grant = adapterId === 'claude-code' ? `EXISTS (
    SELECT 1 FROM approvals a WHERE a.group_id = context_claims.group_id AND a.member_id = context_claims.member_id
      AND a.seq = context_claims.seq AND a.binding_id = context_claims.binding_id)` : '1';
  const matched = db.prepare(`SELECT count(*) AS n, sum(${grant}) AS eligible FROM context_claims WHERE ${scope}
    ${input.action === 'ack' ? "AND outcome IS NOT 'failed'" : ''}`).get(...args);
  if (matched?.n !== seqs.length || !matched.eligible ||
      (input.action === 'ack' && matched.eligible !== seqs.length)) return null;

  if (input.action === 'settle') {
    // First transport report wins. A receipt always takes precedence, even if it arrived first.
    db.prepare(`UPDATE context_claims SET outcome = ? WHERE ${scope} AND outcome IS NULL AND ${grant}
      AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.group_id = context_claims.group_id
        AND r.member_id = context_claims.member_id AND r.seq = context_claims.seq)`).run(input.outcome, ...args);
    return true;
  }

  const inserted = db.prepare(`
    INSERT INTO receipts (group_id, member_id, seq, received_ms, source)
    SELECT group_id, member_id, seq, ?, 'agent' FROM context_claims WHERE ${scope}
    ON CONFLICT(group_id, member_id, seq) DO NOTHING
  `).run(Date.now(), ...args);
  if (inserted.changes) db.exec('UPDATE meta SET state_rev = state_rev + 1 WHERE singleton = 1');
  return true;
}

const LEASE_MS = 10_000;

type Items = ReturnType<typeof readAuthorized>;
type Plan = ReturnType<typeof buildContextPlan>;

function planPage(ctx: StoreContext, actor: VerifiedTarget, planId: string, deadline: number,
  render: (items: Items) => Plan | undefined): Plan | 'overflow' | undefined {
  const pull = { planId, now: Date.now() };
  const groups = pullDependencyGroups(ctx, actor, pull, deadline);
  if (!groups) return;
  const candidates = groups.filter(group => group.length <= limits.receipts);
  let overflow = candidates.length < groups.length;
  let chosen: Items = [];
  let plan: Plan | undefined;
  // Read whole groups in bounded batches. Advance past an entirely blocked batch,
  // but don't fetch the remaining backlog once we have a deliverable page.
  for (let i = 0; i < candidates.length && !plan;) {
    if (Date.now() >= deadline) return;
    const start = i;
    let count = 0;
    while (i < candidates.length && count + candidates[i].length <= limits.receipts) {
      count += candidates[i++].length;
    }
    const batch = candidates.slice(start, i);
    const items = readAuthorized(ctx, actor.projectId, actor, { kind: 'request', seqs: batch.flat() }, pull);
    if (items.length === count) {
      plan = render(items);
      if (plan) { chosen = items; break; }
      overflow = true;
    }
    if (batch.length === 1) continue;
    const bySeq = new Map(items.map(item => [item.seq, item]));
    for (const seqs of batch) {
      if (Date.now() >= deadline) return;
      if (!seqs.every(seq => bySeq.has(seq))) continue;
      const group = seqs.map(seq => bySeq.get(seq)!);
      const candidate = render(chosen.concat(group));
      if (!candidate) { overflow = true; continue; }
      chosen.push(...group);
      plan = candidate;
    }
  }

  // Even a group that exceeds the entire budget must stay out of the independent page.
  if (chosen.length === limits.receipts) return plan;
  const singles = readAuthorized(ctx, actor.projectId, actor, { kind: 'list' },
    { ...pull, exclude: groups.flat(), limit: limits.receipts - chosen.length });
  // Signal manual handoff only when no page can be claimed. Do not expose group details.
  if (!singles.length) return plan ?? (overflow ? 'overflow' : undefined);
  const full = render(chosen.concat(singles));
  if (full) return full;
  let low = 0;
  let high = singles.length;
  while (low + 1 < high) {
    if (Date.now() >= deadline) return;
    const mid = Math.floor((low + high) / 2);
    const candidate = render(chosen.concat(singles.slice(0, mid)));
    if (candidate) { low = mid; plan = candidate; }
    else high = mid;
  }
  return plan ?? 'overflow';
}

// Runs entirely in the collaboration Worker under BEGIN IMMEDIATE. The two
// transactions are separated by a Host lifecycle/trust check, never by model work.
export function runPull(ctx: StoreContext, projectId: string, revision: number, input: PullCommand):
  true | null | 'overflow' | { planId: string } | { planId: string; text: string; seqs: number[] } {
  const { database: db } = ctx;
  const { bindingId, owner } = input;
  if (!isPullCommand({ ...input })) throw storeFailure('INVALID_INPUT', 'Invalid pull command.');
  if (input.action === 'disconnect') {
    const lost = db.prepare('UPDATE bindings SET pull_owner = NULL WHERE id = ? AND pull_owner = ?').run(bindingId, owner);
    if (lost.changes === 1) db.prepare('DELETE FROM proposal_grants WHERE binding_id = ?').run(bindingId);
    return null;
  }
  const row = db.prepare(`
    SELECT b.session_id, b.environment_id, b.adapter_id, b.pull_owner, m.group_id, m.id AS member_id,
      s.agent, s.mode, COALESCE(e.epoch, 0) AS epoch
    FROM bindings b
    JOIN sessions s ON s.id = b.session_id
    JOIN memberships m ON m.session_id = s.id AND m.left_ms IS NULL
    LEFT JOIN session_epochs e ON e.session_id = s.id
    WHERE b.id = ? AND s.mode <> 'paused' AND ${localPullRoot}
  `).get(bindingId);
  if (!row) return null;
  if (input.action === 'connect') {
    if (row.adapter_id !== (input.adapterId ?? 'codex')) return null;
    const grant = input.proposalGrant;
    const now = Date.now();
    if (grant && (grant.membershipId !== row.member_id || grant.expectedStateRevision !== revision ||
        grant.expiresAtMs <= now || grant.expiresAtMs - now > proposalLifetimeMs)) return null;
    // Rotate the capability together with the owner. A later ordinary pull
    // connection can never inherit its predecessor's proposal permission.
    db.prepare('DELETE FROM proposal_grants WHERE binding_id = ?').run(bindingId);
    if (grant) {
      db.prepare('INSERT INTO proposal_grants (binding_id, store_id, group_id, member_id, expires_ms) VALUES (?, ?, ?, ?, ?)')
        .run(bindingId, proposalStoreId(ctx.storeId, !input.adapterId && input.proposalGrant?.autoDetect),
          row.group_id, grant.membershipId, grant.expiresAtMs);
    }
    db.prepare('UPDATE bindings SET pull_owner = ? WHERE id = ?').run(owner, bindingId);
    return true;
  }
  if (row.pull_owner !== owner) return null;
  if (input.action === 'ack' || input.action === 'settle') {
    return settle(ctx, text(row.group_id), text(row.member_id), input, text(row.adapter_id));
  }
  if (!('tokens' in input) || Date.now() >= input.deadline) return null;
  const actor: VerifiedTarget = {
    bindingId, trusted: true, projectId, sessionId: text(row.session_id), environmentId: text(row.environment_id),
    membershipId: text(row.member_id), groupId: text(row.group_id),
    permissions: { global: ['target-context'] }, purpose: 'target-context'
  };
  const { groupId, membershipId } = actor;
  const sending = input.action === 'send';
  const planId = sending ? input.planId : randomUUID();
  // Model clients may hide MCP _meta. Reserve the visible receipt header in both limits.
  const header = (seqs: number[]) => JSON.stringify({ planId, seqs }) + '\n';
  const render = (selected: Items) => {
    const seqs = selected.map(item => item.seq);
    const overhead = Buffer.byteLength(header(seqs));
    const plan = buildContextPlan({
      purpose: 'target-context', hasPullChannel: true,
      target: {
        projectId, groupId, membershipId, sessionId: actor.sessionId, agent: text(row.agent), role: '', rules: '',
        sessionName: '', trusted: true, bindingMatches: true, projectMatches: true, groupMatches: true,
        membershipActive: true, permissions: actor.permissions, mode: mode(row.mode),
        contextEpoch: integer(row.epoch), stateRevision: revision, policyVersion: 'target-context:v1'
      },
      revisions: selected.map(item => ({ ...item, status: 'active', isAuthor: false,
        wasReceived: false, subscribed: true, approval: 'approved' })),
      allowedNewSeqs: seqs,
      budget: { toolTokenLimit: input.tokens - Math.ceil(overhead / 3.2), maxUtf8Bytes: 12_288 - overhead }
    });
    if (plan.status === 'ready' && plan.includedNewSeqs.length === selected.length) return plan;
  };

  if (sending) {
    const claims = db.prepare(`
      SELECT seq, binding_id, owner, digest, lease_until_ms FROM context_claims WHERE plan_id = ?
    `).all(planId);
    if (!claims.length || claims.some(c => c.binding_id !== bindingId ||
        c.owner !== owner || integer(c.lease_until_ms) <= Date.now())) return null;
    const items = readAuthorized(ctx, projectId, actor,
      { kind: 'request', seqs: claims.map(c => integer(c.seq)) }, { planId, now: Date.now() });
    if (items.length !== claims.length) return null;
    const plan = render(items);
    if (!plan || claims.some(c => c.digest !== plan.digest) || Date.now() >= input.deadline) return null;
    // NULL is the irreversible sending barrier. A crash after COMMIT, even
    // before the first byte leaves the pipe, must not result in automatic retry.
    const written = db.prepare(`
      UPDATE context_claims SET lease_until_ms = NULL
      WHERE plan_id = ? AND owner = ? AND binding_id = ? AND digest = ? AND lease_until_ms > ?
        AND EXISTS (SELECT 1 FROM approvals a WHERE a.group_id = context_claims.group_id
          AND a.member_id = context_claims.member_id AND a.seq = context_claims.seq
          AND a.binding_id = context_claims.binding_id AND a.expires_ms > ?)
    `).run(planId, owner, bindingId, plan.digest, Date.now(), Date.now());
    if (written.changes !== claims.length) throw storeFailure('CONFLICT', 'Lease expired.');
    const seqs = plan.includedNewSeqs;
    return { planId, seqs, text: header(seqs) + plan.text };
  }

  const plan = planPage(ctx, actor, planId, input.deadline, render);
  if (!plan || Date.now() >= input.deadline) return null;
  if (plan === 'overflow') return plan;
  const claim = db.prepare(`
    INSERT INTO context_claims (group_id, member_id, seq, binding_id, plan_id, owner, digest, lease_until_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id, member_id, seq) DO UPDATE SET binding_id = excluded.binding_id,
      plan_id = excluded.plan_id, owner = excluded.owner, digest = excluded.digest,
      lease_until_ms = excluded.lease_until_ms
    WHERE context_claims.lease_until_ms <= ?
  `);
  const now = Date.now();
  for (const seq of plan.includedNewSeqs) {
    const result = claim.run(groupId, membershipId, seq, bindingId, planId, owner, plan.digest, now + LEASE_MS, now);
    if (result.changes !== 1) throw storeFailure('CONFLICT', 'Item already claimed.');
  }
  return { planId };
}
