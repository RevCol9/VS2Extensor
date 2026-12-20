import { randomUUID } from 'node:crypto';
import { buildContextPlan } from '../context/budget';
import { readAuthorized, type VerifiedTarget } from './store-approvals';
import { integer, mode, storeFailure, text, type StoreContext } from './store-helpers';
import { isOpaqueId, isTimestamp } from './validation';

interface Channel {
  bindingId: string;
  owner: string;
}

export type PullCommand = Channel & (
  | { action: 'connect' | 'disconnect' }
  | { action: 'claim'; tokens: number; deadline: number }
  | { action: 'send'; tokens: number; deadline: number; planId: string }
);

export function isPullCommand(value: Record<string, unknown>): value is PullCommand & Record<string, unknown> {
  if (!isOpaqueId(value.bindingId) || !isOpaqueId(value.owner)) return false;
  const size = Object.keys(value).length;
  if (value.action === 'connect' || value.action === 'disconnect') return size === 3;
  return Number.isInteger(value.tokens) && Number(value.tokens) >= 1536 && Number(value.tokens) <= 4096 &&
    isTimestamp(value.deadline) && (value.action === 'claim' && size === 5 ||
      value.action === 'send' && size === 6 && isOpaqueId(value.planId));
}

const LEASE_MS = 10_000;

// Runs entirely in the collaboration Worker under BEGIN IMMEDIATE. The two
// transactions are separated by a Host lifecycle/trust check, never by model work.
export function runPull(ctx: StoreContext, projectId: string, revision: number, input: PullCommand):
  true | null | { planId: string } | { planId: string; text: string } {
  const { database: db } = ctx;
  const { bindingId, owner } = input;
  if (!isPullCommand({ ...input })) throw storeFailure('INVALID_INPUT', 'Invalid pull command.');
  if (input.action === 'disconnect') {
    db.prepare('UPDATE bindings SET pull_owner = NULL WHERE id = ? AND pull_owner = ?').run(bindingId, owner);
    return null;
  }
  const row = db.prepare(`
    SELECT b.session_id, b.environment_id, b.pull_owner, m.group_id, m.id AS member_id,
      s.mode, COALESCE(e.epoch, 0) AS epoch
    FROM bindings b
    JOIN sessions s ON s.id = b.session_id
    JOIN memberships m ON m.session_id = s.id AND m.left_ms IS NULL
    LEFT JOIN session_epochs e ON e.session_id = s.id
    WHERE b.id = ? AND b.adapter_id = 'codex' AND b.native_agent_id = ''
      AND b.environment_id = ? AND s.agent = 'Codex' AND s.mode <> 'paused'
  `).get(bindingId, 'local:' + process.platform);
  if (!row) return null;
  if (input.action === 'connect') {
    db.prepare('UPDATE bindings SET pull_owner = ? WHERE id = ?').run(owner, bindingId);
    return true;
  }
  if (!('tokens' in input) || row.pull_owner !== owner || Date.now() >= input.deadline) return null;
  const actor: VerifiedTarget = {
    bindingId, trusted: true, projectId, sessionId: text(row.session_id), environmentId: text(row.environment_id),
    membershipId: text(row.member_id), groupId: text(row.group_id),
    permissions: { global: ['target-context'] }, purpose: 'target-context'
  };
  const { groupId, membershipId } = actor;
  const sending = input.action === 'send';
  const planId = sending ? input.planId : randomUUID();
  const claims = sending ? db.prepare(`
    SELECT seq, binding_id, owner, digest, lease_until_ms FROM context_claims WHERE plan_id = ? ORDER BY seq DESC
  `).all(planId) : [];
  if (sending && (!claims.length || claims.some(c => c.binding_id !== bindingId ||
      c.owner !== owner || integer(c.lease_until_ms) <= Date.now()))) return null;

  const items = readAuthorized(ctx, projectId, actor,
    sending ? { kind: 'request', seqs: claims.map(c => integer(c.seq)) } : { kind: 'list' }, { planId });
  if (items.length === 0 || (sending && items.length !== claims.length)) return null;
  const render = (count: number) => {
    const selected = items.slice(0, count);
    return buildContextPlan({
      purpose: 'target-context', hasPullChannel: true,
      target: {
        projectId, groupId, membershipId, sessionId: actor.sessionId, agent: 'Codex', role: '', rules: '',
        sessionName: '', trusted: true, bindingMatches: true, projectMatches: true, groupMatches: true,
        membershipActive: true, permissions: actor.permissions, mode: mode(row.mode),
        contextEpoch: integer(row.epoch), stateRevision: revision, policyVersion: 'target-context:v1'
      },
      revisions: selected.map(item => ({ ...item, status: 'active', isAuthor: false,
        wasReceived: false, subscribed: true, approval: 'approved' })),
      allowedNewSeqs: selected.map(item => item.seq),
      budget: { toolTokenLimit: input.tokens, maxUtf8Bytes: 12_288 }
    });
  };
  // The M05 planner never truncates a required item. Find a whole page that fits.
  let count = items.length;
  let plan = render(count);
  if (!sending && plan.status !== 'ready') {
    let low = 0;
    let high = count;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = render(mid);
      if (candidate.status === 'ready') { low = mid; plan = candidate; }
      else high = mid;
    }
    count = low;
  }
  if (!count || plan.status !== 'ready' || plan.includedNewSeqs.length !== count ||
      Date.now() >= input.deadline) return null;

  if (sending) {
    if (claims.some(c => c.digest !== plan.digest)) return null;
    // NULL is the irreversible sending barrier. A crash after COMMIT, even
    // before the first byte leaves the pipe, must not result in automatic retry.
    const written = db.prepare(`
      UPDATE context_claims SET lease_until_ms = NULL
      WHERE plan_id = ? AND owner = ? AND binding_id = ? AND digest = ? AND lease_until_ms > ?
        AND EXISTS (SELECT 1 FROM approvals a WHERE a.group_id = context_claims.group_id
          AND a.member_id = context_claims.member_id AND a.seq = context_claims.seq
          AND a.binding_id = context_claims.binding_id AND a.expires_ms > ?)
    `).run(planId, owner, bindingId, plan.digest, Date.now(), Date.now());
    if (written.changes !== count) throw storeFailure('CONFLICT', 'Lease expired.');
    return { planId, text: plan.text };
  }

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
