import { randomUUID } from 'node:crypto';
import { asRecord } from '../../model/usage';
import { buildContextPlan, type ContextRevisionCandidate } from '../context';
import { supportedBinding } from './store-bindings';
import { readContextStateInternal } from './store-context';
import { integer, mode, prerequisiteColumn, prerequisiteFields, revisionStatus, storeFailure, text, type StoreContext } from './store-helpers';
import { isOpaqueId, isSequence, isTimestamp, normalizeSequences } from './validation';

type Target = { sessionId: string; bindingId: string };
type Prepare = Target & {
  action: 'prepare';
  owner: string;
  key?: string;
  stateRevision: number;
  seqs: number[];
  tokens: number;
  deadline: number;
};
type Report = Target & { action: 'handoff' | 'ack'; owner: string; epoch: number; restoreId: string };
export type RestoreCommand = Prepare | Report | (Target & { action: 'complete'; key: string });

export function isRestoreCommand(input: unknown): input is RestoreCommand {
  const v = asRecord(input);
  if (!v || !isOpaqueId(v.bindingId) || !isOpaqueId(v.sessionId)) return false;
  const size = Object.keys(v).length;
  if (v.key !== undefined && (typeof v.key !== 'string' || !/^[a-f0-9]{64}$/.test(v.key))) return false;
  if (v.action === 'complete') return size === 4 && v.key !== undefined;
  if (!isOpaqueId(v.owner)) return false;
  if (v.action === 'ack' || v.action === 'handoff') {
    return size === 6 && isSequence(v.epoch) && isOpaqueId(v.restoreId);
  }
  return v.action === 'prepare' && size === (v.key === undefined ? 8 : 9) &&
    isTimestamp(v.deadline) && isTimestamp(v.stateRevision) && isSequence(v.tokens) && v.tokens <= 4096 &&
    Array.isArray(v.seqs) && (v.seqs.length === 0 || !!normalizeSequences(v.seqs));
}

// This is a restore-specific grant. Never enumerate an inbox, assume a manual
// receipt identifies a native thread, or use an M06 pull approval for restore.
function knownItems(ctx: StoreContext, input: Prepare, group: string, member: string) {
  const items: ContextRevisionCandidate[] = [];
  if (!input.seqs.length) return items;
  const rows = ctx.database.prepare(`
    SELECT r.seq, CASE WHEN r.body <> '' THEN r.subject END AS subject, r.topic, r.status, r.critical, ${prerequisiteColumn},
      CASE WHEN r.status = 'active' THEN r.title END AS title,
      CASE WHEN r.status = 'active' THEN r.body END AS body,
      r.author_member = ? AS own,
      EXISTS (SELECT 1 FROM revisions h WHERE h.group_id = r.group_id AND h.subject = r.subject
        AND h.status IN ('active', 'review')) AS has_head
    FROM revisions r
    JOIN subscriptions t ON t.group_id = r.group_id AND t.member_id = ? AND t.topic = r.topic
    LEFT JOIN receipts rc ON rc.group_id = r.group_id AND rc.member_id = t.member_id AND rc.seq = r.seq
    LEFT JOIN context_claims c ON c.group_id = r.group_id AND c.member_id = t.member_id AND c.seq = r.seq
    WHERE r.group_id = ? AND r.seq IN (${input.seqs.map(() => '?').join(',')})
      AND (r.author_member = t.member_id OR
        (rc.source = 'agent' AND c.binding_id = ? AND c.lease_until_ms IS NULL))
    ORDER BY r.seq
  `).all(member, member, group, ...input.seqs, input.bindingId);
  for (const row of rows) {
    items.push({
      ...prerequisiteFields(row),
      seq: integer(row.seq), subject: text(row.subject), topic: text(row.topic),
      title: text(row.title), body: text(row.body), status: revisionStatus(row.status),
      hasCurrentRevision: row.has_head === 1, risk: row.critical === 1 ? 'critical' : 'normal',
      isAuthor: row.own === 1, wasReceived: row.own !== 1, subscribed: true, approval: 'approved'
    });
  }
  return items;
}

// A late receipt settles only its original row. It must never clear a newer epoch.
function report({ database: db }: StoreContext, input: Report) {
  const { sessionId, bindingId, owner, epoch, restoreId } = input;
  const row = db.prepare(`
    SELECT r.status FROM native_restores n
    JOIN bindings b ON b.id = n.binding_id
    JOIN sessions s ON s.id = b.session_id AND ${supportedBinding}
    JOIN restore_records r ON r.id = n.restore_id AND r.session_id = b.session_id AND r.epoch = n.epoch
    WHERE n.binding_id = ? AND b.session_id = ? AND n.epoch = ? AND n.owner = ? AND n.restore_id = ?
  `).get(bindingId, sessionId, epoch, owner, restoreId);
  if (!row) return null;
  if (row.status === 'confirmed') return true;
  if (input.action === 'ack') {
    db.prepare("UPDATE restore_records SET status = 'confirmed', confirmed_ms = ? WHERE id = ?")
      .run(Date.now(), restoreId);
    const changed = db.prepare(`
      UPDATE session_epochs SET needs_restore = 0 WHERE session_id = ? AND epoch = ? AND needs_restore = 1
    `).run(sessionId, epoch);
    if (changed.changes) db.exec('UPDATE meta SET state_rev = state_rev + 1 WHERE singleton = 1');
  } else {
    db.prepare("UPDATE restore_records SET status = 'handed_off' WHERE id = ?").run(restoreId);
  }
  return true;
}

// BEGIN IMMEDIATE serializes competing windows. Only a generated record and
// routing identifiers persist, never a copy of the private plan.
export function runNativeRestore(ctx: StoreContext, projectId: string, revision: number, input: Prepare | Report) {
  if (input.action !== 'prepare') return report(ctx, input);
  const { database: db } = ctx;
  const { bindingId, sessionId, key, owner, tokens, deadline } = input;
  if (Date.now() >= deadline || revision !== input.stateRevision) return null;
  const row = db.prepare(`
    SELECT n.correlation_key, s.role, s.agent, s.mode, s.work_note, s.rules, m.group_id, m.id AS member
    FROM bindings b
    JOIN sessions s ON s.id = b.session_id
    JOIN session_epochs e ON e.session_id = s.id
    JOIN native_restores n ON n.binding_id = b.id AND n.epoch = e.epoch
    LEFT JOIN memberships m ON m.session_id = s.id AND m.left_ms IS NULL
    WHERE b.id = ? AND s.id = ? AND b.environment_id = ? AND ${supportedBinding}
      AND s.mode <> 'paused' AND e.needs_restore = 1 AND n.restore_id IS NULL
  `).get(bindingId, sessionId, 'local:' + process.platform);
  if (!row || (key !== undefined && row.correlation_key !== key)) return null;
  const groupId = text(row.group_id);
  const membershipId = text(row.member);
  const revisions = knownItems(ctx, input, groupId, membershipId);
  if (revisions.length !== input.seqs.length) return null;
  const { epoch, openBlockers, lastSavedAtMs, missingCheckpoint } = readContextStateInternal(ctx, sessionId);
  const plan = buildContextPlan({
    purpose: 'restore', hasPullChannel: true, includeWorkNote: true, openBlockers, revisions,
    ...(missingCheckpoint ? { fallbackSavedAtMs: lastSavedAtMs ?? null } : {}),
    target: {
      projectId, sessionId, membershipId, groupId, sessionName: '', agent: text(row.agent),
      role: text(row.role), rules: text(row.rules), workNote: text(row.work_note), mode: mode(row.mode),
      trusted: true, projectMatches: true, bindingMatches: true, groupMatches: !!groupId,
      membershipActive: !!membershipId, permissions: { global: ['restore'] },
      contextEpoch: epoch, stateRevision: revision, policyVersion: 'restore:' + bindingId
    },
    budget: { userTokenLimit: tokens, maxUtf8Bytes: 12 * 1024 }
  });
  if (plan.status !== 'ready') return 'overflow';
  if (Date.now() >= deadline || plan.includedNewSeqs.length) return null;
  const restoreId = randomUUID();
  db.prepare(`
    INSERT INTO restore_records (id, session_id, epoch, plan_digest, status, byte_length, omitted_count, created_ms)
    VALUES (?, ?, ?, ?, 'generated', ?, ?, ?)
  `).run(restoreId, sessionId, epoch, plan.digest, plan.byteLength, plan.omissions.length, Date.now());
  const claimed = db.prepare(`
    UPDATE native_restores SET restore_id = ?, owner = ?
    WHERE binding_id = ? AND epoch = ? AND restore_id IS NULL
  `).run(restoreId, owner, bindingId, epoch);
  if (!claimed.changes) throw storeFailure('CONFLICT', 'Restore already reserved.');
  return { restoreId, epoch, text: plan.text, restoreRefs: plan.includedRestoreSeqs };
}
