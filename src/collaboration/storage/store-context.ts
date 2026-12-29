import { ageOpenBlockers, MAX_OPEN_BLOCKERS } from '../context';
import { commandTime, resultRef, type CommandTime } from './command';
import { approvalBinding } from './store-bindings';
import {
  changed,
  integer,
  invalidInput,
  notAuthorized,
  notFound,
  prerequisiteColumn,
  prerequisiteFields,
  revisionStatus,
  visibleAuthorJoin,
  storeFailure,
  text,
  unchanged,
  type CommandInput,
  type StoreContext
} from './store-helpers';
import type {
  CompactionOutcome,
  RestoreBundle,
  RestoreBundleRevision,
  RestoreScope,
  RestoreRecordStatus,
  RestoreRecordSummary,
  SessionContextState,
  SessionPage,
  StorageResult,
  StoredOpenBlocker
} from './types';
import { readSessionDetail } from './store-members';
import { readPendingCounts } from './store-pending';
import { readInbox } from './store-revisions';
import { isOpaqueId, isSequence, isTimestamp, MAX_PAGE_SIZE, normalizeLabel, normalizeSequences, validPage } from './validation';

export interface RecordCompactionEventInput extends CommandInput {
  sessionId: string;
  eventId: string;
  correlationKey?: string;
  source: string;
  outcome: CompactionOutcome;
  occurredAtMs: CommandTime;
}

export interface SaveSessionBlockersInput extends CommandInput {
  sessionId: string;
  blockers: readonly StoredOpenBlocker[];
  savedAtMs: CommandTime;
}

export interface RecordRestoreResultInput extends CommandInput {
  id: string;
  sessionId: string;
  epoch: number;
  planDigest: string;
  status: RestoreRecordStatus;
  byteLength: number;
  omittedCount: number;
  timestampMs: CommandTime;
}

function parseBlockers(raw: unknown): StoredOpenBlocker[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: StoredOpenBlocker[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.id !== 'string' || typeof obj.text !== 'string') continue;
      const status = obj.status === 'closed' ? 'closed' : 'open';
      items.push({
        id: obj.id,
        text: obj.text,
        createdEpoch: Number.isSafeInteger(obj.createdEpoch) ? Number(obj.createdEpoch) : 0,
        lastTouchedEpoch: Number.isSafeInteger(obj.lastTouchedEpoch) ? Number(obj.lastTouchedEpoch) : 0,
        status
      });
    }
    return items.slice(0, MAX_OPEN_BLOCKERS);
  } catch {
    return [];
  }
}

function normalizeBlockersInput(
  blockers: readonly StoredOpenBlocker[],
  currentEpoch: number
): StoredOpenBlocker[] | undefined {
  if (!Array.isArray(blockers) || blockers.length > MAX_OPEN_BLOCKERS) return undefined;
  const seen = new Set<string>();
  const out: StoredOpenBlocker[] = [];
  for (const item of blockers) {
    if (!item || typeof item !== 'object') return undefined;
    const id = normalizeLabel(item.id, 48);
    const body = normalizeLabel(item.text, 200);
    if (!id || !body || seen.has(id)) return undefined;
    if (item.status !== 'open' && item.status !== 'closed') return undefined;
    const createdEpoch = Number.isSafeInteger(item.createdEpoch) && item.createdEpoch >= 0
      ? item.createdEpoch
      : currentEpoch;
    const lastTouchedEpoch = Number.isSafeInteger(item.lastTouchedEpoch) && item.lastTouchedEpoch >= 0
      ? item.lastTouchedEpoch
      : currentEpoch;
    seen.add(id);
    out.push({ id, text: body, createdEpoch, lastTouchedEpoch, status: item.status });
  }
  return out;
}

function isCompactionOutcome(value: unknown): value is CompactionOutcome {
  return value === 'completed' || value === 'cancelled' || value === 'unknown';
}

function isRestoreStatus(value: unknown): value is RestoreRecordStatus {
  return value === 'generated' || value === 'handed_off' || value === 'confirmed';
}

export function readContextStateInternal(ctx: StoreContext, sessionId: string): SessionContextState {
  const row = ctx.database.prepare(`
    SELECT e.epoch, e.needs_restore, e.open_blockers_json, e.last_saved_ms,
      n.binding_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM commands WHERE actor_id = 'binding:' || b.id
        AND request_id = 'pre:' || n.correlation_key AND operation = 'savePreCompact'
      ) AS missing_checkpoint
    FROM session_epochs e
    LEFT JOIN bindings b ON b.session_id = e.session_id
    LEFT JOIN native_restores n ON n.binding_id = b.id AND n.epoch = e.epoch
    WHERE e.session_id = ?
  `).get(sessionId);

  const latestRow = ctx.database.prepare(`
    SELECT id, session_id, epoch, plan_digest, status, byte_length, omitted_count, created_ms, confirmed_ms
    FROM restore_records
    WHERE session_id = ?
    ORDER BY epoch DESC, created_ms DESC
    LIMIT 1
  `).get(sessionId);

  const latestRestore: RestoreRecordSummary | undefined = latestRow
    ? {
      id: text(latestRow.id),
      sessionId: text(latestRow.session_id),
      epoch: integer(latestRow.epoch),
      planDigest: text(latestRow.plan_digest),
      status: text(latestRow.status) as RestoreRecordStatus,
      byteLength: integer(latestRow.byte_length),
      omittedCount: integer(latestRow.omitted_count),
      createdAtMs: integer(latestRow.created_ms),
      ...(latestRow.confirmed_ms === null ? {} : { confirmedAtMs: integer(latestRow.confirmed_ms) })
    }
    : undefined;

  return {
    sessionId,
    epoch: row ? integer(row.epoch) : 0,
    needsRestore: row ? integer(row.needs_restore) === 1 : false,
    ...(row?.missing_checkpoint === 1 ? { missingCheckpoint: true } : {}),
    openBlockers: row ? parseBlockers(row.open_blockers_json) : [],
    ...(row && row.last_saved_ms !== null ? { lastSavedAtMs: integer(row.last_saved_ms) } : {}),
    ...(latestRestore ? { latestRestore } : {})
  };
}

// Profile, subscriptions, inbox and context must share the revision used on save.
export function getSessionPage(
  ctx: StoreContext,
  sessionId: string,
  beforeSeq?: number,
  limit = 30,
  pendingOnly = false
): StorageResult<SessionPage> {
  if (!validPage(sessionId, beforeSeq, limit) || typeof pendingOnly !== 'boolean') {
    return invalidInput('Invalid session page.');
  }
  return ctx.read(() => {
    const detail = readSessionDetail(ctx, sessionId);
    const member = detail.membership;
    const inbox = member && readInbox(ctx, member.groupId, member.membershipId, beforeSeq, limit, pendingOnly);
    if (member && inbox && !pendingOnly) inbox.pendingCounts = readPendingCounts(ctx, member);
    const binding = ctx.database.prepare(`
      SELECT b.id, substr(b.native_session_id, -8) AS suffix, b.pull_owner, h.session_id AS linked
      FROM sessions s LEFT JOIN bindings b ON b.session_id = s.id AND ${approvalBinding}
      LEFT JOIN history_links h ON h.session_id = s.id
      WHERE s.id = ?
    `).get(sessionId);
    const page: SessionPage = {
      detail, ...(inbox ? { inbox } : {}), contextState: readContextStateInternal(ctx, sessionId),
      ...(binding?.linked ? { historyLinked: true } : {}),
      ...(binding?.id ? { bindingSuffix: text(binding.suffix) } : {})
    };
    if (binding?.id && !beforeSeq && !pendingOnly) {
      const owner = text(binding.pull_owner);
      page.pullBinding = { id: text(binding.id), ...(owner ? { owner } : {}) };
    }
    return page;
  });
}

export function getSessionContextState(
  ctx: StoreContext,
  sessionId: string
): StorageResult<SessionContextState> {
  if (!isOpaqueId(sessionId)) return invalidInput('Invalid session id.');
  return ctx.read(() => {
    if (!ctx.exists('sessions', sessionId)) throw storeFailure('NOT_FOUND', 'Session not found.');
    return readContextStateInternal(ctx, sessionId);
  });
}

/**
 * M05-05: Deduplicates compaction events (by correlationKey or eventId) and increments
 * epoch + marks needs_restore atomically ONLY for distinct completed events.
 */
export function recordCompactionEvent(
  ctx: StoreContext,
  input: RecordCompactionEventInput,
  bindingId?: string
): StorageResult<string> {
  const occurredAtMs = commandTime(input.occurredAtMs);
  const eventId = normalizeLabel(input.eventId, 128);
  const correlationKey = input.correlationKey ? normalizeLabel(input.correlationKey, 128) : undefined;
  const source = normalizeLabel(input.source, 64);
  if (!isOpaqueId(input.sessionId) || !eventId || !source ||
    !isCompactionOutcome(input.outcome) || !isTimestamp(occurredAtMs)) {
    return invalidInput('Invalid compaction event input.');
  }
  const canonicalKey = correlationKey ? `corr:${correlationKey}` : `evt:${eventId}`;
  return ctx.executeCommand(
    input,
    'recordCompactionEvent',
    {
      sessionId: input.sessionId,
      eventKey: canonicalKey,
      eventId,
      source,
      outcome: input.outcome,
      occurredAtMs: input.occurredAtMs
    },
    () => {
      if (!ctx.exists('sessions', input.sessionId)) return notFound('Session not found.');

      if (bindingId !== undefined && !ctx.database.prepare(
        "SELECT 1 FROM sessions WHERE id = ? AND mode <> 'paused'"
      ).get(input.sessionId)) return notAuthorized('Compaction target paused.');

      const existingEvent = ctx.database.prepare(`
        SELECT resulting_epoch, outcome FROM compaction_events
        WHERE session_id = ? AND event_key IN (?, ?)
        LIMIT 1
      `).get(input.sessionId, canonicalKey, `evt:${eventId}`);
      if (existingEvent) {
        return unchanged(resultRef([input.sessionId, integer(existingEvent.resulting_epoch), 'deduped']));
      }

      const currentRow = ctx.database.prepare(`
        SELECT epoch, needs_restore, open_blockers_json, last_saved_ms
        FROM session_epochs WHERE session_id = ?
      `).get(input.sessionId);

      const currentEpoch = currentRow ? integer(currentRow.epoch) : 0;
      const currentBlockers = currentRow ? parseBlockers(currentRow.open_blockers_json) : [];
      const isCompleted = input.outcome === 'completed';
      const nextEpoch = isCompleted ? currentEpoch + 1 : currentEpoch;
      const nextNeedsRestore = isCompleted ? 1 : (currentRow ? integer(currentRow.needs_restore) : 0);
      const nextBlockers = isCompleted ? ageOpenBlockers(currentBlockers, nextEpoch) : currentBlockers;

      ctx.database.prepare(`
        INSERT INTO session_epochs (session_id, epoch, needs_restore, open_blockers_json, last_saved_ms)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          epoch = excluded.epoch,
          needs_restore = excluded.needs_restore,
          open_blockers_json = excluded.open_blockers_json
      `).run(
        input.sessionId,
        nextEpoch,
        nextNeedsRestore,
        JSON.stringify(nextBlockers),
        currentRow?.last_saved_ms ?? null
      );

      ctx.database.prepare(`
        INSERT INTO compaction_events (session_id, event_key, source, outcome, resulting_epoch, occurred_ms)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(input.sessionId, canonicalKey, source, input.outcome, nextEpoch, occurredAtMs);

      if (bindingId !== undefined && isCompleted) {
        ctx.database.prepare(`
          INSERT INTO native_restores (binding_id, epoch, correlation_key) VALUES (?, ?, ?)
        `).run(bindingId, nextEpoch, eventId);
      }
      const ref = resultRef([input.sessionId, nextEpoch, input.outcome]);
      return isCompleted ? changed(ref) : unchanged(ref);
    },
    bindingId
  );
}

/**
 * M05-06.1: Persists the session's bounded keep-until-closed open blockers without altering epoch.
 */
export function saveSessionBlockers(
  ctx: StoreContext,
  input: SaveSessionBlockersInput
): StorageResult<string> {
  const savedAtMs = commandTime(input.savedAtMs);
  if (!isOpaqueId(input.sessionId) || !isTimestamp(savedAtMs)) {
    return invalidInput('Invalid blocker save input.');
  }
  return ctx.executeCommand(
    input,
    'saveSessionBlockers',
    { sessionId: input.sessionId, blockers: input.blockers, savedAtMs: input.savedAtMs },
    () => {
      if (!ctx.exists('sessions', input.sessionId)) return notFound('Session not found.');
      const currentRow = ctx.database.prepare(`
        SELECT epoch, needs_restore FROM session_epochs WHERE session_id = ?
      `).get(input.sessionId);
      const currentEpoch = currentRow ? integer(currentRow.epoch) : 0;
      const normalized = normalizeBlockersInput(input.blockers, currentEpoch);
      if (!normalized) return invalidInput('Invalid open blockers list.');

      const needsRestore = currentRow ? integer(currentRow.needs_restore) : 0;
      ctx.database.prepare(`
        INSERT INTO session_epochs (session_id, epoch, needs_restore, open_blockers_json, last_saved_ms)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          open_blockers_json = excluded.open_blockers_json,
          last_saved_ms = excluded.last_saved_ms
      `).run(input.sessionId, currentEpoch, needsRestore, JSON.stringify(normalized), savedAtMs);
      return changed(resultRef([input.sessionId, currentEpoch, normalized.length]));
    }
  );
}

/**
 * M05-05 / M05-06.2: Records a restore attempt/confirmation.
 * A late confirmation for an older epoch NEVER marks a newer epoch restored.
 */
export function recordRestoreResult(
  ctx: StoreContext,
  input: RecordRestoreResultInput
): StorageResult<string> {
  const timestampMs = commandTime(input.timestampMs);
  if (!isOpaqueId(input.id) || !isOpaqueId(input.sessionId) ||
    !Number.isSafeInteger(input.epoch) || input.epoch < 0 ||
    typeof input.planDigest !== 'string' || input.planDigest.length < 16 || input.planDigest.length > 128 ||
    !isRestoreStatus(input.status) ||
    !Number.isSafeInteger(input.byteLength) || input.byteLength < 0 ||
    !Number.isSafeInteger(input.omittedCount) || input.omittedCount < 0 ||
    !isTimestamp(timestampMs)) {
    return invalidInput('Invalid restore record input.');
  }
  return ctx.executeCommand(
    input,
    'recordRestoreResult',
    {
      id: input.id,
      sessionId: input.sessionId,
      epoch: input.epoch,
      planDigest: input.planDigest,
      status: input.status,
      byteLength: input.byteLength,
      omittedCount: input.omittedCount,
      timestampMs: input.timestampMs
    },
    () => {
      if (!ctx.exists('sessions', input.sessionId)) return notFound('Session not found.');
      const currentRow = ctx.database.prepare(`
        SELECT epoch, needs_restore, open_blockers_json, last_saved_ms
        FROM session_epochs WHERE session_id = ?
      `).get(input.sessionId);
      const currentEpoch = currentRow ? integer(currentRow.epoch) : 0;

      ctx.database.prepare(`
        INSERT INTO restore_records
          (id, session_id, epoch, plan_digest, status, byte_length, omitted_count, created_ms, confirmed_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.id,
        input.sessionId,
        input.epoch,
        input.planDigest,
        input.status,
        input.byteLength,
        input.omittedCount,
        timestampMs,
        input.status === 'confirmed' ? timestampMs : null
      );

      // M05-06.2: Only clear needs_restore when confirming the CURRENT epoch!
      if (input.status === 'confirmed' && input.epoch === currentEpoch) {
        ctx.database.prepare(`
          INSERT INTO session_epochs (session_id, epoch, needs_restore, open_blockers_json, last_saved_ms)
          VALUES (?, ?, 0, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET needs_restore = 0
        `).run(
          input.sessionId,
          currentEpoch,
          currentRow ? text(currentRow.open_blockers_json) : '[]',
          currentRow?.last_saved_ms ?? null
        );
      }

      return changed(resultRef([input.sessionId, input.epoch, input.status]));
    }
  );
}

// Resolve only revisions known to the source. A large default set becomes a
// metadata-only chooser, never a silently truncated or copyable plan.
export function getRestoreBundle(
  ctx: StoreContext,
  sessionId: string,
  targetSessionId?: string,
  scope: RestoreScope & { skipRevisions?: boolean } = {}
): StorageResult<RestoreBundle> {
  const { beforeSeq, taskRequiredSeqs } = scope;
  if (!isOpaqueId(sessionId) || (targetSessionId !== undefined &&
    (!isOpaqueId(targetSessionId) || targetSessionId === sessionId))) return invalidInput('Invalid session id.');
  if ((beforeSeq !== undefined && (!isSequence(beforeSeq) || taskRequiredSeqs !== undefined)) ||
      (taskRequiredSeqs !== undefined && !normalizeSequences(taskRequiredSeqs))) {
    return invalidInput('Invalid restore scope.');
  }

  return ctx.read(() => {
    const detail = readSessionDetail(ctx, sessionId);
    const contextState = readContextStateInternal(ctx, sessionId);
    const membership = detail.membership;
    const bundle: RestoreBundle = { detail, contextState, revisions: [] };
    if (targetSessionId !== undefined) {
      const { session, membership: target } = readSessionDetail(ctx, targetSessionId);
      const { id, name, agent, role, mode } = session;
      bundle.handoffTarget = { id, name, agent, role, mode, membership: target, receivedSeqs: [] };
    }
    if (!membership || scope.skipRevisions) return bundle;

    const { groupId, membershipId } = membership;
    const known = `(r.author_member = :member OR EXISTS (
      SELECT 1 FROM receipts rc WHERE rc.group_id = r.group_id AND rc.member_id = :member AND rc.seq = r.seq
    ))`;
    // Cleared content is no longer selectable and must not consume pagination slots.
    const selectable = `${known} AND (r.status <> 'withdrawn' OR r.body <> '')`;
    const bindings = { ':groupId': groupId, ':member': membershipId };
    const pageSize = 30;
    let seqs: number[];
    if (taskRequiredSeqs) {
      // Traverse only known active parents. Unavailable prerequisites remain
      // edges in the plan and cause the normal dependency blocker.
      const selected = ctx.database.prepare(`
        WITH RECURSIVE needed(seq) AS (
          SELECT r.seq FROM revisions r WHERE r.group_id = :groupId
            AND r.seq IN (SELECT value FROM json_each(:requested)) AND ${selectable}
          UNION
          SELECT r.seq FROM needed n
          JOIN revision_dependencies d ON d.group_id = :groupId AND d.seq = n.seq
          JOIN revisions parent ON parent.group_id = d.group_id AND parent.seq = d.seq AND parent.status = 'active'
          JOIN revisions r ON r.group_id = d.group_id AND r.seq = d.required_seq
          WHERE ${selectable}
          LIMIT ${MAX_PAGE_SIZE + 1}
        )
        SELECT seq FROM needed
      `).all({ ...bindings, ':requested': JSON.stringify(taskRequiredSeqs) });
      seqs = selected.map(row => integer(row.seq));
      if (seqs.length > MAX_PAGE_SIZE) throw storeFailure('INVALID_INPUT', 'Select fewer revisions.');
      if (taskRequiredSeqs.some(seq => !seqs.includes(seq))) {
        throw storeFailure('NOT_AUTHORIZED', 'Restore selection is no longer available.');
      }
    } else {
      const keys = ctx.database.prepare(`
        SELECT r.seq, r.topic, r.status, r.critical FROM revisions r
        WHERE r.group_id = :groupId AND ${selectable} ${beforeSeq === undefined ? '' : 'AND r.seq < :before'}
        ORDER BY r.seq DESC LIMIT ${beforeSeq === undefined ? MAX_PAGE_SIZE + 1 : pageSize + 1}
      `).all({ ...bindings, ...(beforeSeq === undefined ? {} : { ':before': beforeSeq }) });
      if (keys.length > MAX_PAGE_SIZE || beforeSeq !== undefined) {
        bundle.scopePage = {
          items: keys.slice(0, pageSize).map(row => ({
            seq: integer(row.seq), topic: text(row.topic), status: revisionStatus(row.status),
            risk: row.critical === 1 ? 'critical' : 'normal'
          })),
          ...(keys.length > pageSize ? { nextCursor: integer(keys[pageSize - 1].seq) } : {})
        };
        return bundle;
      }
      seqs = keys.map(row => integer(row.seq));
      // Preserve a single invalidation reminder for an unscoped personal restore.
      // Downstream revisions keep their own dependencies and are blocked individually.
      if (!targetSessionId) {
        const cleared = ctx.database.prepare(`
          SELECT r.seq FROM revisions r WHERE r.group_id = :groupId
            AND r.status = 'withdrawn' AND r.body = '' AND ${known}
          ORDER BY r.seq DESC LIMIT 1
        `).get(bindings);
        if (cleared) seqs.push(integer(cleared.seq));
      }
    }
    if (!seqs.length) return bundle;
    const selected = JSON.stringify(seqs);
    const target = bundle.handoffTarget;
    if (target?.membership?.groupId === groupId) {
      target.receivedSeqs = ctx.database.prepare(`
        SELECT seq FROM receipts WHERE group_id = ? AND member_id = ? AND seq IN (SELECT value FROM json_each(?))
      `).all(groupId, target.membership.membershipId, selected).map(row => integer(row.seq));
    }

    const topicSet = new Set(membership.topics);
    const rows = ctx.database.prepare(`
      SELECT
        r.seq, CASE WHEN r.body <> '' THEN r.subject END AS subject, r.base_seq, r.author_member, r.topic, ${prerequisiteColumn},
        CASE WHEN r.status = 'active' THEN r.title END AS title,
        CASE WHEN r.status = 'active' THEN r.body END AS body, r.critical, r.status,
        rc.received_ms,
        CASE WHEN r.status IN ('replaced', 'withdrawn') THEN EXISTS (
          SELECT 1 FROM revisions head
          WHERE head.group_id = r.group_id AND head.subject = r.subject
            AND head.status IN ('active', 'review')
        ) END AS has_current_revision,
        author_s.name AS author_name
      FROM revisions r
      LEFT JOIN receipts rc ON rc.group_id = r.group_id
        AND rc.member_id = ? AND rc.seq = r.seq
      ${visibleAuthorJoin}
      WHERE r.group_id = ? AND r.seq IN (SELECT value FROM json_each(?))
      ORDER BY r.seq ASC
    `).all(membershipId, groupId, selected);

    const revisions: RestoreBundleRevision[] = rows.map(row => {
      const topic = text(row.topic);
      return {
        seq: integer(row.seq),
        subject: text(row.subject),
        ...(row.has_current_revision === 1 ? { hasCurrentRevision: true } : {}),
        topic,
        title: text(row.title),
        body: text(row.body),
        risk: integer(row.critical) === 1 ? 'critical' : 'normal',
        status: revisionStatus(row.status),
        ...(row.base_seq === null ? {} : { baseSeq: integer(row.base_seq) }),
        ...prerequisiteFields(row),
        ...(row.author_member === null ? {} : { authorMembershipId: text(row.author_member) }),
        ...(row.author_name === null ? {} : { authorName: text(row.author_name) }),
        subscribed: topicSet.has(topic),
        wasReceived: row.received_ms !== null,
        isAuthor: row.author_member !== null && text(row.author_member) === membership.membershipId
      };
    });

    return { ...bundle, revisions };
  });
}
