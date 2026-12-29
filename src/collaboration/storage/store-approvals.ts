import { authorizeAccess } from '../domain/access';
import type { DisplayLanguage } from '../../shared/language';
import type { AccessPermissions, AccessPurpose } from '../domain/types';
import { formatHandoffPayload, sanitizeUntrustedSegment } from '../host/sanitize';
import { commandHash, resultRef } from './command';
import { approvalBinding } from './store-bindings';
import { readDeliverableBatch } from './store-revisions';
import { changed, integer, invalidInput, iterateRows, mode, notAuthorized, prerequisiteColumn, prerequisiteFields, text, type StoreContext } from './store-helpers';
import { isOpaqueId, isSequence, isTimestamp, limits, normalizeSequences } from './validation';
import type { DeliverableRevision } from './types';

const APPROVAL_TTL_MS = 15 * 60_000;

interface Target {
  groupId: string;
  membershipId: string;
}

interface ApprovalCommand extends Target {
  requestId: string;
  expectedStateRevision: number;
}

export interface ApproveContextInput extends ApprovalCommand {
  language?: DisplayLanguage;
  bindingId: string;
  seqs: number[];
  criticalSeqs: number[];
  digest: string;
  deadlineMs: number;
}

export interface RevokeApprovalInput extends ApprovalCommand { seq: number }

type SharedItem = Pick<DeliverableRevision, 'seq' | 'subject' | 'topic' | 'title' | 'body' | 'risk' | 'requiresSeqs'>;

// No receipt, mutable clock or project-wide revision in the grant. Bump the policy
// version when the target-context projection or its mandatory checks change.
function itemDigest(target: Target, bindingId: string, policy: string, item: SharedItem) {
  const { groupId, membershipId } = target;
  const { seq, subject, topic, title, body, risk } = item;
  return commandHash(item.requiresSeqs ? 'target-context:v2' : 'target-context:v1', {
    groupId, membershipId, bindingId, policy, seq, subject, topic, title, body, risk,
    ...(item.requiresSeqs ? { requiresSeqs: item.requiresSeqs } : {})
  });
}

export function approveContext(ctx: StoreContext, input: ApproveContextInput) {
  const { groupId, membershipId, bindingId, digest, expectedStateRevision, deadlineMs } = input;
  const seqs = normalizeSequences(input.seqs);
  const critical = Array.isArray(input.criticalSeqs) && input.criticalSeqs.length === 0
    ? [] : normalizeSequences(input.criticalSeqs);
  if (!seqs || !critical || !isOpaqueId(bindingId) || !isTimestamp(expectedStateRevision) ||
      (input.language !== undefined && input.language !== 'zh-CN' && input.language !== 'en') ||
      !isTimestamp(deadlineMs) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
    return invalidInput('Invalid approval.');
  }

  return ctx.executeCommand(input, 'approveContext',
    { groupId, membershipId, bindingId, digest, seqs, critical, expectedStateRevision,
      ...(input.language === 'en' ? { language: input.language } : {}) }, () => {
      const batch = readDeliverableBatch(ctx, groupId, membershipId, seqs);
      const attempted = ctx.database.prepare(`
        SELECT 1 FROM context_claims WHERE group_id = ? AND member_id = ?
          AND seq IN (${seqs.map(() => '?').join(',')}) AND lease_until_ms IS NULL LIMIT 1
      `).get(groupId, membershipId, ...seqs);
      const required = batch.revisions.filter(item => item.risk === 'critical');
      if (batch.binding?.id !== bindingId || batch.mode === 'paused' ||
          attempted || batch.revisions.some(item => item.receivedAtMs !== undefined) ||
          required.length !== critical.length || required.some((item, index) => item.seq !== critical[index]) ||
          formatHandoffPayload(batch, expectedStateRevision, input.language).digest !== digest || Date.now() >= deadlineMs) {
        return notAuthorized('Approval does not match the current preview.');
      }
      const expires = Date.now() + APPROVAL_TTL_MS;
      const grant = ctx.database.prepare(`
        INSERT INTO approvals (group_id, member_id, seq, binding_id, digest, expires_ms)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id, seq, member_id) DO UPDATE SET
          binding_id = excluded.binding_id, digest = excluded.digest, expires_ms = excluded.expires_ms
      `);
      for (const item of batch.revisions) {
        grant.run(groupId, membershipId, item.seq, bindingId, itemDigest(input, bindingId, batch.mode, item), expires);
      }
      return changed(resultRef([expires]));
    });
}

export function revokeApproval(ctx: StoreContext, input: RevokeApprovalInput) {
  const { groupId, membershipId, seq } = input;
  if (!isTimestamp(input.expectedStateRevision) || !isSequence(seq)) return invalidInput('Invalid revocation.');
  return ctx.executeCommand(input, 'revokeApproval', {
    groupId, membershipId, seq, expectedStateRevision: input.expectedStateRevision
  }, () => {
    const result = ctx.database.prepare(
      'DELETE FROM approvals WHERE group_id = ? AND member_id = ? AND seq = ?'
    ).run(groupId, membershipId, seq);
    return result.changes === 1 ? changed(resultRef([seq])) : notAuthorized('Approval not available.');
  });
}

// Supplied by a trusted transport only after it authenticates the live caller.
// A stored binding alone is never sufficient. No external transport is enabled yet.
export interface VerifiedTarget extends Target {
  trusted: boolean;
  projectId: string;
  sessionId: string;
  environmentId: string;
  bindingId: string;
  purpose: AccessPurpose;
  permissions: AccessPermissions;
}

export type TargetQuery =
  | { kind: 'list' }
  | { kind: 'id'; seq: number }
  | { kind: 'search'; term: string }
  | { kind: 'request'; seqs: number[] };

// All read paths share one snapshot and return only the safe projection. Never return
// the manager's state revision, raw matches, omissions, totals or hidden cursors.
export function authorizedContext(ctx: StoreContext, projectId: string, actor: VerifiedTarget, query: TargetQuery): SharedItem[] {
  const result = ctx.read(() => readAuthorized(ctx, projectId, actor, query));
  return result.ok ? result.data : [];
}

// A lease expiring mid-claim must not make a new item appear after the index scan.
interface PullSnapshot { planId: string; now: number }

function approvalScope(actor: VerifiedTarget, pull?: PullSnapshot) {
  const { groupId, membershipId, bindingId, sessionId, environmentId } = actor;
  const now = pull?.now ?? Date.now();
  const pending = pull ? `
    AND NOT EXISTS (SELECT 1 FROM receipts rc WHERE rc.group_id = a.group_id
      AND rc.member_id = a.member_id AND rc.seq = a.seq)
    AND NOT EXISTS (SELECT 1 FROM context_claims c WHERE c.group_id = a.group_id
      AND c.member_id = a.member_id AND c.seq = a.seq
      AND (c.lease_until_ms IS NULL OR (c.lease_until_ms > ? AND c.plan_id <> ?)))
  ` : '';
  // Keep approvals before revisions in SQLite's join order so the sequence index
  // can stream the page without sorting every approved body first.
  const from = `
    FROM approvals a
    JOIN bindings b ON b.id = a.binding_id
    JOIN memberships m ON m.group_id = a.group_id AND m.id = a.member_id AND m.session_id = b.session_id
    JOIN sessions s ON s.id = m.session_id
    CROSS JOIN revisions r ON r.group_id = a.group_id AND r.seq = a.seq
    JOIN subscriptions t ON t.group_id = m.group_id AND t.member_id = m.id AND t.topic = r.topic
    WHERE a.group_id = ? AND a.member_id = ? AND a.binding_id = ? AND b.session_id = ?
      AND b.environment_id = ? AND ${approvalBinding} AND m.left_ms IS NULL AND a.expires_ms > ?
      AND r.status = 'active' AND (r.author_member IS NULL OR r.author_member <> m.id)
      ${pending}
  `;
  const args = [groupId, membershipId, bindingId, sessionId, environmentId, now];
  if (pull) args.push(now, pull.planId);
  return { from, args };
}

// Inspect only linked sequence numbers before paging. Edges always point backwards,
// so a missing prerequisite also excludes every dependent further down the chain.
export function pullDependencyGroups(ctx: StoreContext, actor: VerifiedTarget, pull: PullSnapshot, deadline: number) {
  const { from, args } = approvalScope(actor, pull);
  const rows = iterateRows(ctx.database.prepare(`
    SELECT a.seq, ${prerequisiteColumn} ${from}
      AND (EXISTS (SELECT 1 FROM revision_dependencies d WHERE d.group_id = a.group_id AND d.seq = a.seq)
        OR EXISTS (SELECT 1 FROM revision_dependencies d WHERE d.group_id = a.group_id AND d.required_seq = a.seq))
    ORDER BY a.seq
  `), ...args);
  const links = new Map<number, number[]>();
  for (const row of rows) {
    if (Date.now() >= deadline) return;
    const seq = integer(row.seq);
    const required = prerequisiteFields(row).requiresSeqs ?? [];
    if (required.some(id => !links.has(id))) continue;
    links.set(seq, required);
    for (const id of required) links.get(id)!.push(seq);
  }

  // A shared prerequisite joins all of its consumers, including across approval batches.
  const groups: number[][] = [];
  for (const [seq, neighbors] of links) {
    if (!neighbors.length) continue;
    const group = new Set([seq]);
    for (const id of group) {
      for (const other of links.get(id)!) group.add(other);
      links.delete(id);
    }
    groups.push([...group]);
  }
  return groups;
}

export function readAuthorized(ctx: StoreContext, projectId: string, actor: VerifiedTarget, query: TargetQuery,
  pull?: PullSnapshot & { exclude?: number[]; limit?: number }): SharedItem[] {
  if (actor?.trusted !== true || actor.projectId !== projectId || actor.purpose !== 'target-context' ||
      ![actor.groupId, actor.membershipId, actor.bindingId, actor.sessionId, actor.environmentId].every(isOpaqueId)) return [];
  let seqs: number[] = [];
  let term = '';
  switch (query?.kind) {
    case 'list': break;
    case 'id':
      if (!isSequence(query.seq)) return [];
      seqs = [query.seq];
      break;
    case 'request': {
      const selected = normalizeSequences(query.seqs);
      if (!selected) return [];
      seqs = selected;
      break;
    }
    case 'search':
      if (typeof query.term !== 'string' || query.term.length > 128 || !query.term.trim()) return [];
      term = query.term.trim().toLowerCase();
      break;
    default: return [];
  }

  const { from, args } = approvalScope(actor, pull);
  const { bindingId } = actor;
  const limit = pull?.limit ?? limits.receipts;
  const rows = iterateRows(ctx.database.prepare(`
    SELECT r.seq, r.subject, r.topic, r.title, r.body, r.critical, s.mode, a.digest, a.expires_ms, ${prerequisiteColumn}
    ${from}
      ${seqs.length ? 'AND a.seq IN (' + seqs.map(() => '?').join(',') + ')' : ''}
      ${pull && query.kind === 'list' ? `AND NOT EXISTS (SELECT 1 FROM revision_dependencies d
        WHERE d.group_id = a.group_id AND d.seq = a.seq)` : ''}
      ${pull?.exclude?.length ? 'AND a.seq NOT IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY a.seq ${pull ? 'ASC' : 'DESC'}
  `), ...args, ...seqs, ...(pull?.exclude?.length ? [JSON.stringify(pull.exclude)] : []));
  const items: SharedItem[] = [];
  const included = new Set<number>();
  for (const row of rows) {
    const item: SharedItem = {
      ...prerequisiteFields(row),
      seq: integer(row.seq), risk: row.critical === 1 ? 'critical' : 'normal',
      topic: text(row.topic), subject: text(row.subject), title: text(row.title), body: text(row.body)
    };
    // The joins above prove the membership, subscription and exact binding.
    if (integer(row.expires_ms) <= Date.now() || row.digest !== itemDigest(actor, bindingId, text(row.mode), item) ||
        !authorizeAccess({
          actor: 'member', scope: 'shared', trusted: true, projectMatches: true, purpose: actor.purpose,
          groupMatches: true, bindingMatches: true, membershipActive: true, subscribed: true,
          revisionStatus: 'active', isAuthor: false, wasReceived: false, mode: mode(row.mode),
          permissions: actor.permissions, risk: item.risk, approval: 'approved'
        }).allowed) continue;
    item.title = sanitizeUntrustedSegment(item.title).text;
    item.subject = sanitizeUntrustedSegment(item.subject).text;
    item.body = sanitizeUntrustedSegment(item.body).text;
    if (term && ![item.title, item.subject, item.body].some(value => value.toLowerCase().includes(term))) continue;
    // A receipt or prior send never substitutes for an authorized prerequisite.
    if (pull && item.requiresSeqs?.some(seq => !included.has(seq))) continue;
    included.add(item.seq);
    items.push(item);
    if (items.length === limit) break;
  }
  if (pull) return items;
  // Other reads preserve newest-first order, but never expose a dependent on its own.
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].requiresSeqs?.some(seq => !included.has(seq))) included.delete(items[i].seq);
  }
  return items.filter(item => included.has(item.seq));
}
