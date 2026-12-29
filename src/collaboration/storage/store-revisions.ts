import { validateRevisionIntent } from '../domain/revisions';
import type { Risk } from '../domain/types';
import { commandTime, resultRef, type CommandTime } from './command';
import { approvalBinding, historyKey, isNativeSource, type NativeSource } from './store-bindings';
import {
  changed,
  inboxState,
  integer,
  invalidInput,
  mode,
  notAuthorized,
  notFound,
  prerequisiteColumn,
  prerequisiteFields,
  revisionConflict,
  revisionStatus,
  revisionSummary,
  storeFailure,
  text,
  unchanged,
  visibleAuthorJoin,
  type CommandInput,
  type StoreContext
} from './store-helpers';
import { readGroups, readIndependentSessions, type MembershipCommandInput } from './store-members';
import type {
  DeliverableBatch,
  GroupOverviewPage,
  InboxCounts,
  InboxItemSummary,
  InboxPage,
  OverviewPage,
  OverviewQuery,
  RevisionDetail,
  RevisionSummary,
  StorageResult
} from './types';
import {
  isNameCursor,
  isOpaqueId,
  isPageSize,
  isRisk,
  isSequence,
  isText,
  isTimestamp,
  isTopic,
  limits,
  normalizeLabel,
  normalizePrerequisites,
  normalizeSequences,
  validPage,
  type NameCursor
} from './validation';

export interface PublishRevisionInput extends CommandInput {
  groupId: string;
  sourceMemberId?: string;
  subject: string;
  baseSeq?: number;
  requiresSeqs?: readonly number[];
  topic: string;
  title: string;
  body: string;
  risk: Risk;
  status: 'active' | 'review';
  publishedAtMs: CommandTime;
}

export interface RevisionCommandInput extends CommandInput {
  groupId: string;
  seq: number;
}

export interface ConfirmReceiptsInput extends MembershipCommandInput {
  seqs: readonly number[];
  receivedAtMs: CommandTime;
}

function revokeRevision(ctx: StoreContext, groupId: string, seq: number) {
  ctx.database.prepare('DELETE FROM approvals WHERE group_id = ? AND seq = ?').run(groupId, seq);
}

const handoffLimitMessage = `A revision and all its prerequisites exceed the ${limits.receipts}-item handoff limit. Reduce prerequisites and republish.`;

// UNION counts shared ancestors once. Stop at the first prerequisite that leaves
// no room for the dependent, even for long chains published by older versions.
function prerequisiteClosure(seed: string) {
  return `WITH RECURSIVE needed(group_id, seq) AS (
    ${seed}
    UNION
    SELECT d.group_id, d.required_seq FROM needed n
    JOIN revision_dependencies d ON d.group_id = n.group_id AND d.seq = n.seq
    LIMIT ${limits.receipts}
  )`;
}

export const revisionPrerequisites = prerequisiteClosure(
  'SELECT group_id, required_seq FROM revision_dependencies WHERE group_id = r.group_id AND seq = r.seq'
);

const activePrerequisites = `
  FROM needed n
  LEFT JOIN revisions p ON p.group_id = n.group_id AND p.seq = n.seq AND p.status = 'active'`;

// Group views need the set of required topics, never a list of hidden revision IDs.
const prerequisiteTopics = `(
  ${revisionPrerequisites}
  SELECT CASE
    WHEN COUNT(*) >= ${limits.receipts} THEN 'overflow'
    WHEN COUNT(p.seq) < COUNT(*) THEN 'unavailable'
    ELSE json_group_array(DISTINCT p.topic)
  END
  ${activePrerequisites}
)`;

const hasPrerequisites = `EXISTS (
  SELECT 1 FROM revision_dependencies d WHERE d.group_id = r.group_id AND d.seq = r.seq
)`;

// Pending pages walk the revisions index in cursor order and need only the nonempty chains.
export const activeRequirements = `WITH requirements AS MATERIALIZED (
  SELECT r.seq, ${prerequisiteTopics} AS topics
  FROM revisions r
  WHERE r.group_id = $groupId AND r.status = 'active' AND ${hasPrerequisites}
)`;

// A member must subscribe to every topic, including self-authored prerequisites.
function blockReason(topics: 'req.topics' | 'r.topics' | '$topics') {
  return `CASE
    WHEN ${topics} IN ('overflow', 'unavailable') THEN ${topics}
    WHEN ${topics} IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(${topics}) topic
      WHERE NOT EXISTS (
        SELECT 1 FROM subscriptions sub
        WHERE sub.group_id = m.group_id AND sub.member_id = m.id AND sub.topic = topic.value
      )
    ) THEN 'unavailable'
  END`;
}

export const prerequisiteBlock = blockReason('req.topics');

// Only return extra sequence numbers when the entire chain is in scope.
// A recipient's own revisions can bridge to other, still selectable prerequisites.
const prerequisiteCheckColumn = `(
  ${revisionPrerequisites}
  SELECT CASE
    WHEN COUNT(*) >= ${limits.receipts} THEN 'overflow'
    WHEN COUNT(sub.member_id) < COUNT(*) THEN 'unavailable'
    WHEN MAX(p.author_member = t.member_id) THEN json_object(
      'knownSeqs', json_group_array(n.seq ORDER BY n.seq) FILTER (WHERE p.author_member = t.member_id),
      'selectSeqs', json_group_array(n.seq ORDER BY n.seq) FILTER (WHERE p.author_member IS NOT t.member_id)
    )
  END
  ${activePrerequisites}
  LEFT JOIN subscriptions sub ON sub.group_id = p.group_id AND sub.member_id = t.member_id AND sub.topic = p.topic
) AS prerequisite_check`;

function handoffPrerequisites(row: Record<string, unknown>): Pick<InboxItemSummary, 'requiresSeqs' | 'prerequisiteCheck'> {
  const fields = prerequisiteFields(row);
  const check = row.prerequisite_check;
  if (check == null) return fields;
  const prerequisiteCheck = check === 'overflow' || check === 'unavailable' ? check : JSON.parse(text(check));
  return { ...fields, prerequisiteCheck };
}

export function publishRevision(
  ctx: StoreContext,
  input: PublishRevisionInput
): StorageResult<string> {
  const publishedAtMs = commandTime(input.publishedAtMs);
  const subject = normalizeLabel(input.subject, limits.subject);
  const title = normalizeLabel(input.title, limits.title);
  const { topic, body } = input;
  const requested = normalizePrerequisites(input.requiresSeqs);
  if (input.requiresSeqs !== undefined && !requested) {
    return invalidInput(Array.isArray(input.requiresSeqs) && input.requiresSeqs.length >= limits.receipts
      ? handoffLimitMessage : 'Invalid prerequisite sequences.');
  }
  if (!subject || !title || !isTopic(topic) || !isText(body, limits.body) || !body.trim() ||
    !isTimestamp(publishedAtMs) || !isRisk(input.risk) ||
    (input.sourceMemberId !== undefined && !isOpaqueId(input.sourceMemberId)) ||
    (input.baseSeq !== undefined && !isSequence(input.baseSeq)) ||
    (input.status !== 'active' && input.status !== 'review')) {
    return invalidInput('Invalid revision data.');
  }
  return ctx.executeCommand(
    input,
    'publishRevision',
    {
      groupId: input.groupId,
      sourceMemberId: input.sourceMemberId ?? null,
      subject,
      baseSeq: input.baseSeq ?? null,
      ...(requested && (requested.length || input.baseSeq !== undefined) ? { requiresSeqs: requested } : {}),
      topic,
      title,
      body,
      risk: input.risk,
      status: input.status,
      publishedAtMs: input.publishedAtMs
    },
    staleView => {
      if (!ctx.exists('groups', input.groupId)) return notFound('Group not found.');
      if (input.sourceMemberId && !ctx.activeMembership(input.groupId, input.sourceMemberId)) {
        return notAuthorized('Source membership is not active in this group.');
      }

      const current = ctx.database.prepare(`
        SELECT seq, subject, status FROM revisions
        WHERE group_id = ? AND subject = ? AND status IN ('active', 'review')
      `).get(input.groupId, subject);
      const max = ctx.database.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM revisions WHERE group_id = ?'
      ).get(input.groupId);
      const nextSeq = integer(max?.seq) + 1;
      const validation = validateRevisionIntent({
        seq: nextSeq,
        subject,
        ...(input.baseSeq === undefined ? {} : { baseSeq: input.baseSeq }),
        status: input.status
      }, current ? {
        seq: integer(current.seq),
        subject: text(current.subject),
        status: revisionStatus(current.status)
      } : undefined);
      if (!validation.ok) {
        return validation.code.includes('BASE') ||
          validation.code === 'SUBJECT_MISMATCH' ||
          validation.code === 'SEQUENCE_NOT_ADVANCING'
          ? revisionConflict(validation.code)
          : invalidInput(validation.code);
      }

      if (staleView) return staleView;

      // Omitted on replacement inherits the direct edges. An explicit [] clears them.
      const required = requested ?? (current ? ctx.database.prepare(
        'SELECT required_seq FROM revision_dependencies WHERE group_id = ? AND seq = ?'
      ).all(input.groupId, integer(current.seq)).map(row => integer(row.required_seq)) : []);
      if (required.length) {
        // Validate the full chain before replacing the current head. All edges point backwards.
        const chain = ctx.database.prepare(`
          ${prerequisiteClosure('SELECT ?, value FROM json_each(?)')}
          SELECT COUNT(*) AS total, COUNT(r.seq) AS valid FROM needed n
          LEFT JOIN revisions r ON r.group_id = n.group_id AND r.seq = n.seq
            AND r.status = 'active' AND r.seq IS NOT ? AND r.seq < ?
        `).get(input.groupId, JSON.stringify(required), input.baseSeq ?? null, nextSeq);
        if (integer(chain?.total) >= limits.receipts) return invalidInput(handoffLimitMessage);
        if (!chain || chain.valid !== chain.total) return invalidInput('Prerequisites must remain active in this group.');
      }

      if (current) {
        const replaced = ctx.database.prepare(`
          UPDATE revisions SET status = 'replaced'
          WHERE group_id = ? AND seq = ? AND status IN ('active', 'review')
        `).run(input.groupId, integer(current.seq));
        if (Number(replaced.changes) !== 1) return revisionConflict('Current revision changed.');
        revokeRevision(ctx, input.groupId, integer(current.seq));
      }

      ctx.database.prepare(`
        INSERT INTO revisions
          (group_id, seq, subject, base_seq, author_member, topic,
           title, body, critical, status, published_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.groupId, nextSeq, subject, input.baseSeq ?? null, input.sourceMemberId ?? null,
        topic, title, body, input.risk === 'critical' ? 1 : 0, input.status, publishedAtMs
      );
      if (required.length) {
        const insert = ctx.database.prepare(
          'INSERT INTO revision_dependencies (group_id, seq, required_seq) VALUES (?, ?, ?)'
        );
        for (const seq of required) insert.run(input.groupId, nextSeq, seq);
      }
      return changed(resultRef([input.groupId, nextSeq]));
    }
  );
}

// Erase proposed text that could still quote a withdrawn source, including
// indirect prerequisites. Retain event fingerprints to prevent resurrection.
function clearRelatedProposals(ctx: StoreContext, groupId: string, seq: number) {
  ctx.database.prepare(`
    UPDATE private_proposals AS p SET payload = NULL
    WHERE p.group_id = ? AND p.payload IS NOT NULL AND (
      p.base_seq = ? OR EXISTS (
        SELECT 1 FROM revisions r WHERE r.group_id = p.group_id AND r.seq = p.base_seq
          AND EXISTS (${revisionPrerequisites} SELECT 1 FROM needed WHERE seq = ?)
      )
    )
  `).run(groupId, seq, seq);
}

export function withdrawRevision(
  ctx: StoreContext,
  input: RevisionCommandInput
): StorageResult<string> {
  return ctx.executeCommand(
    input,
    'withdrawRevision',
    { groupId: input.groupId, seq: input.seq },
    () => {
      if (!isSequence(input.seq)) return invalidInput('Invalid revision sequence.');
      const update = ctx.database.prepare(`
        UPDATE revisions SET status = 'withdrawn', withdrawn_ms = ?
        WHERE group_id = ? AND seq = ? AND status IN ('active', 'review')
      `).run(Date.now(), input.groupId, input.seq);
      if (Number(update.changes) !== 1) return notFound('Current revision not found.');
      clearRelatedProposals(ctx, input.groupId, input.seq);
      revokeRevision(ctx, input.groupId, input.seq);
      return changed(resultRef([input.groupId, input.seq, 'withdrawn']));
    }
  );
}

export function deleteRevisionContent(
  ctx: StoreContext,
  input: RevisionCommandInput
): StorageResult<string> {
  return ctx.executeCommand(
    input,
    'deleteRevisionContent',
    { groupId: input.groupId, seq: input.seq },
    () => {
      if (!isSequence(input.seq)) return invalidInput('Invalid revision sequence.');
      const tombstone = `deleted:${input.groupId}:${input.seq}`;
      const update = ctx.database.prepare(`
        UPDATE revisions
        SET subject = ?, title = '[deleted]', body = '', status = 'withdrawn'
        WHERE group_id = ? AND seq = ?
      `).run(tombstone, input.groupId, input.seq);
      if (Number(update.changes) !== 1) return notFound('Revision not found.');
      clearRelatedProposals(ctx, input.groupId, input.seq);
      ctx.database.prepare('DELETE FROM revision_labels WHERE group_id = ? AND seq = ?').run(input.groupId, input.seq);
      revokeRevision(ctx, input.groupId, input.seq);
      return changed(resultRef([input.groupId, input.seq, 'deleted']));
    }
  );
}

export function confirmReceipts(
  ctx: StoreContext,
  input: ConfirmReceiptsInput
): StorageResult<string> {
  const receivedAtMs = commandTime(input.receivedAtMs);
  const seqs = normalizeSequences(input.seqs);
  if (!seqs || !isTimestamp(receivedAtMs)) return invalidInput('Invalid receipt batch.');
  return ctx.executeCommand(
    input,
    'confirmReceipts',
    { groupId: input.groupId, membershipId: input.membershipId, seqs, receivedAtMs: input.receivedAtMs },
    () => {
      if (!ctx.activeMembership(input.groupId, input.membershipId)) {
        return notAuthorized('Active membership not found.');
      }
      const slots = seqs.map(() => '?').join(',');
      const eligible = ctx.database.prepare(`
        SELECT COUNT(*) AS n
        FROM revisions r
        JOIN subscriptions t ON t.group_id = r.group_id AND t.topic = r.topic
        WHERE r.group_id = ? AND t.member_id = ? AND r.seq IN (${slots})
          AND r.status = 'active'
          AND (r.author_member IS NULL OR r.author_member <> t.member_id)
      `).get(input.groupId, input.membershipId, ...seqs);
      if (eligible?.n !== seqs.length) {
        return notAuthorized('One or more revisions are not currently deliverable to this member.');
      }

      const insert = ctx.database.prepare(`
        INSERT INTO receipts (group_id, member_id, seq, received_ms)
        SELECT group_id, ?, seq, ? FROM revisions
        WHERE group_id = ? AND seq IN (${slots})
        ON CONFLICT(group_id, member_id, seq) DO NOTHING
      `).run(input.membershipId, receivedAtMs, input.groupId, ...seqs);
      const ref = resultRef([input.groupId, input.membershipId, seqs]);
      return Number(insert.changes) > 0 ? changed(ref) : unchanged(ref);
    }
  );
}

export function projectInbox(
  ctx: StoreContext,
  groupId: string,
  membershipId: string,
  beforeSeq?: number,
  limit = 30
): StorageResult<InboxPage> {
  if (!isOpaqueId(membershipId) || !validPage(groupId, beforeSeq, limit)) {
    return invalidInput('Invalid inbox page.');
  }
  return ctx.read(() => {
    if (!ctx.activeMembership(groupId, membershipId)) {
      throw storeFailure('NOT_FOUND', 'Active membership not found.');
    }
    return readInbox(ctx, groupId, membershipId, beforeSeq, limit);
  });
}

export const sentOutcome = `(
  SELECT coalesce(c.outcome, 'unknown') FROM context_claims c
  WHERE c.group_id = m.group_id AND c.member_id = m.id AND c.seq = r.seq AND c.lease_until_ms IS NULL
)`;
// The manager can still inspect historical grants from other adapters. Never
// label these manual-only profiles or their old bindings as authorized.
export const approvalExpiry = `(
  SELECT a.expires_ms FROM approvals a
  JOIN bindings b ON b.id = a.binding_id AND b.session_id = m.session_id
  WHERE a.group_id = m.group_id AND a.member_id = m.id AND a.seq = r.seq
    AND b.adapter_id NOT IN ('antigravity-app', 'agy') AND s.agent NOT IN ('Antigravity', 'agy CLI')
)`;

// The inbox only looks up evidence for the displayed page.
const evidenceColumn = `coalesce(rc.source, ${sentOutcome}) AS evidence`;

function deliveryEvidence(value: unknown) {
  if (value === 'manual' || value === 'agent' || value === 'handedOff' || value === 'failed' || value === 'unknown') {
    return { evidence: value } as const;
  }
  return {};
}

function audienceFor(source: 'revisions' | 'requirements') {
  return `
  FROM memberships m
  JOIN sessions s ON s.id = m.session_id
  JOIN ${source} r ON r.group_id = m.group_id
  JOIN subscriptions t ON t.group_id = m.group_id AND t.member_id = m.id AND t.topic = r.topic
  LEFT JOIN receipts rc ON rc.group_id = m.group_id AND rc.member_id = m.id AND rc.seq = r.seq`;
}

const audience = audienceFor('revisions');

const visible = `
  WHERE m.group_id = $groupId AND m.left_ms IS NULL
    AND r.status = 'active' AND r.author_member IS NOT m.id`;

function memberStats(ctx: StoreContext, groupId: string, membershipId?: string) {
  // Keep each chain's topics on the active revision. A separate LEFT JOIN can
  // otherwise scan every chain for each (member, revision) pair in the aggregate.
  const blocked = blockReason('r.topics');
  return ctx.database.prepare(`
    WITH requirements AS MATERIALIZED (
      SELECT r.group_id, r.seq, r.topic, r.status, r.critical, r.author_member,
        CASE WHEN ${hasPrerequisites} THEN ${prerequisiteTopics} END AS topics
      FROM revisions r WHERE r.group_id = $groupId AND r.status = 'active'
    )
    SELECT m.id AS member_id, COUNT(*) AS total, COUNT(rc.received_ms) AS received,
      COUNT(*) FILTER (WHERE rc.received_ms IS NULL AND s.mode = 'paused') AS paused,
      COUNT(*) FILTER (WHERE rc.received_ms IS NULL AND s.mode <> 'paused'
        AND (r.critical = 1 OR s.mode = 'confirm') AND ${blocked} IS NULL) AS approval,
      COUNT(*) FILTER (WHERE rc.received_ms IS NULL AND s.mode = 'auto'
        AND r.critical = 0 AND ${blocked} IS NULL) AS ready,
      MAX(r.seq) FILTER (WHERE rc.received_ms IS NOT NULL) AS max_received,
      MIN(r.seq) FILTER (WHERE rc.received_ms IS NULL) AS min_unreceived
    ${audienceFor('requirements')}
    ${visible} ${membershipId ? 'AND m.id = $membershipId' : ''}
    GROUP BY m.id
  `).all({ groupId, ...(membershipId && { membershipId }) });
}

function inboxCounts(row?: Record<string, unknown>): InboxCounts {
  const total = integer(row?.total);
  const received = integer(row?.received);
  const paused = integer(row?.paused);
  const approval = integer(row?.approval);
  const ready = integer(row?.ready);
  const blocked = total - received - paused - approval - ready;
  return { total, received, paused, approval, ready, ...(blocked > 0 && { blocked }) };
}

// The caller has resolved an active membership in the current read transaction.
export function readInbox(
  ctx: StoreContext,
  groupId: string,
  membershipId: string,
  beforeSeq: number | undefined,
  limit: number,
  pendingOnly = false
): InboxPage {
  const counts = inboxCounts(memberStats(ctx, groupId, membershipId)[0]);

  const rows = ctx.database.prepare(`
    SELECT r.seq, r.title, r.topic, r.critical, s.mode, rc.received_ms, ${evidenceColumn}, ${prerequisiteColumn},
      ${prerequisiteCheckColumn}, ${approvalExpiry} AS expires_ms
    ${audience}
    ${visible} AND m.id = $membershipId ${beforeSeq === undefined ? '' : 'AND r.seq < $beforeSeq'}
    ${pendingOnly ? 'AND rc.received_ms IS NULL' : ''}
    ORDER BY r.seq DESC
    LIMIT $take
  `).all({ groupId, membershipId, ...(beforeSeq !== undefined && { beforeSeq }), take: limit + 1 });

  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  const items = rows.map(row => ({
    ...handoffPrerequisites(row),
    ...deliveryEvidence(row.evidence),
    ...(row.expires_ms == null ? {} : { approvalExpiresAtMs: integer(row.expires_ms) }),
    seq: integer(row.seq),
    title: text(row.title),
    topic: text(row.topic),
    risk: integer(row.critical) === 1 ? 'critical' as const : 'normal' as const,
    state: inboxState(row)
  }));
  return {
    membershipId,
    items,
    counts,
    ...(hasMore ? { nextCursor: items.at(-1)?.seq } : {})
  };
}

function nextNameCursor(rows: NameCursor[], limit: number): NameCursor | undefined {
  if (rows.length <= limit) return;
  rows.pop();
  const { name, id } = rows[limit - 1];
  return { name, id };
}

// Hide erased endpoints in manager views only. Delivery still checks every stored edge.
const managerPrerequisites = `(
  SELECT json_group_array(p.seq) FROM revision_dependencies d
  LEFT JOIN revisions p ON p.group_id = d.group_id AND p.seq = d.required_seq AND p.cleared = 0
  WHERE d.group_id = r.group_id AND d.seq = r.seq AND r.cleared = 0
) AS required_seqs`;

export function getOverviewPage(
  ctx: StoreContext, query: OverviewQuery, expectedStateRevision?: number
): StorageResult<OverviewPage> {
  const { groupId, limit = 30 } = query;
  if (!isPageSize(limit) || (groupId !== undefined && !isOpaqueId(groupId)) ||
      (expectedStateRevision !== undefined && !isTimestamp(expectedStateRevision)) ||
      [query.groupAfter, query.independentAfter, query.memberAfter].some(c => c !== undefined && !isNameCursor(c))) {
    return invalidInput('Invalid overview page.');
  }
  return ctx.read(revision => {
    // All cursors belong to the same revision. A changed project needs fresh first pages.
    const restart = expectedStateRevision !== undefined && expectedStateRevision !== revision;
    const { groupAfter, independentAfter, memberAfter } = restart ? {} : query;
    const groups = readGroups(ctx, groupAfter, limit + 1);
    const independentSessions = readIndependentSessions(ctx, independentAfter, limit + 1);
    const nextGroupCursor = nextNameCursor(groups, limit);
    const nextIndependentCursor = nextNameCursor(independentSessions, limit);
    const target = groupId ?? groups[0]?.id;
    let activeGroup = target ? readGroupOverview(ctx, target, memberAfter, limit) : undefined;
    if (!activeGroup && groups.length && groups[0].id !== target) {
      activeGroup = readGroupOverview(ctx, groups[0].id, undefined, limit);
    }
    return {
      groups, independentSessions,
      ...(nextGroupCursor && { nextGroupCursor }),
      ...(nextIndependentCursor && { nextIndependentCursor }),
      ...(activeGroup && { activeGroup })
    };
  });
}

export function projectGroupOverview(
  ctx: StoreContext,
  groupId: string,
  after?: NameCursor,
  limit = 30
): StorageResult<GroupOverviewPage> {
  if (!isOpaqueId(groupId) || !isPageSize(limit) ||
    (after !== undefined && !isNameCursor(after))) {
    return invalidInput('Invalid group overview page.');
  }
  return ctx.read(() => {
    const overview = readGroupOverview(ctx, groupId, after, limit);
    if (!overview) throw storeFailure('NOT_FOUND', 'Group not found.');
    return overview;
  });
}

function readGroupOverview(
  ctx: StoreContext, groupId: string, after: NameCursor | undefined, limit: number
): GroupOverviewPage | undefined {
  const groupRow = ctx.database.prepare('SELECT id, name FROM groups WHERE id = ?').get(groupId);
  if (groupRow) {
    const memberRows = ctx.database.prepare(`
      SELECT m.group_id, m.id, m.session_id, m.joined_ms,
        s.agent, s.name, s.role, s.mode
      FROM memberships m
      JOIN sessions s ON s.id = m.session_id
      WHERE m.group_id = ? AND m.left_ms IS NULL
        ${after ? 'AND (s.name, m.id) > (?, ?)' : ''}
      ORDER BY s.name, m.id LIMIT ?
    `).all(groupId, ...(after ? [after.name, after.id] : []), limit + 1);
    const hasMoreMembers = memberRows.length > limit;
    if (hasMoreMembers) memberRows.pop();

    const pageIds = new Set(memberRows.map(row => text(row.id)));
    const groupCounts = inboxCounts();
    const byMember = new Map<string, { counts: InboxCounts; hasGap: boolean; highestReceivedSeq?: number }>();
    for (const row of memberStats(ctx, groupId)) {
      const counts = inboxCounts(row);
      groupCounts.total += counts.total;
      groupCounts.received += counts.received;
      groupCounts.paused += counts.paused;
      groupCounts.approval += counts.approval;
      groupCounts.ready += counts.ready;
      if (counts.blocked) groupCounts.blocked = (groupCounts.blocked ?? 0) + counts.blocked;
      if (!pageIds.has(text(row.member_id))) continue;
      const maxReceived = row.max_received === null ? undefined : integer(row.max_received);
      const minUnreceived = row.min_unreceived === null ? undefined : integer(row.min_unreceived);
      byMember.set(text(row.member_id), {
        counts,
        hasGap: maxReceived !== undefined && minUnreceived !== undefined && minUnreceived < maxReceived,
        ...(maxReceived === undefined ? {} : { highestReceivedSeq: maxReceived })
      });
    }

    const totals = ctx.database.prepare(`
      SELECT (SELECT COUNT(*) FROM revisions WHERE group_id = ? AND status = 'active') AS active,
             (SELECT COUNT(*) FROM memberships WHERE group_id = ? AND left_ms IS NULL) AS members
    `).get(groupId, groupId);
    const recentRows = ctx.database.prepare(`
      SELECT group_id, seq, subject, topic, title, critical, status, published_ms, ${managerPrerequisites}
      FROM revisions r WHERE group_id = ?
      ORDER BY seq DESC LIMIT 5
    `).all(groupId);

    // Count the full audience, but materialize subscription lists only for this page.
    const subscribers = ctx.database.prepare(`
      SELECT t.topic, COUNT(*) AS n
      FROM subscriptions t JOIN memberships m ON m.group_id = t.group_id AND m.id = t.member_id
      WHERE t.group_id = ? AND m.left_ms IS NULL GROUP BY t.topic
    `).all(groupId);
    const subRows = pageIds.size ? ctx.database.prepare(`
      SELECT member_id, topic FROM subscriptions
      WHERE group_id = ? AND member_id IN (${Array.from(pageIds, () => '?').join(',')}) ORDER BY topic
    `).all(groupId, ...pageIds) : [];
    const topicsByMember = new Map<string, string[]>();
    for (const row of subRows) {
      const mId = text(row.member_id);
      const list = topicsByMember.get(mId) ?? [];
      list.push(text(row.topic));
      topicsByMember.set(mId, list);
    }

    const members = memberRows.map(row => {
      const membershipId = text(row.id);
      const stats = byMember.get(membershipId);
      return {
        groupId: text(row.group_id),
        membershipId,
        sessionId: text(row.session_id),
        agent: text(row.agent),
        name: text(row.name),
        role: text(row.role),
        mode: mode(row.mode),
        joinedAtMs: integer(row.joined_ms),
        topics: topicsByMember.get(membershipId) ?? [],
        counts: stats?.counts ?? inboxCounts(),
        hasGap: stats?.hasGap ?? false,
        ...(stats?.highestReceivedSeq === undefined ? {} : { highestReceivedSeq: stats.highestReceivedSeq })
      };
    });
    const lastMember = members.at(-1);
    return {
      group: { id: text(groupRow.id), name: text(groupRow.name) },
      counts: groupCounts,
      activeRevisionCount: integer(totals?.active),
      memberCount: integer(totals?.members),
      subscribersByTopic: Object.fromEntries(subscribers.map(row => [text(row.topic), integer(row.n)])),
      members,
      ...(hasMoreMembers && lastMember
        ? { nextMemberCursor: { name: lastMember.name, id: lastMember.membershipId } }
        : {}),
      recentRevisions: recentRows.map(revisionSummary)
    };
  }
}

export function listRevisions(
  ctx: StoreContext,
  groupId: string,
  beforeSeq?: number,
  limit = 30
): StorageResult<RevisionSummary[]> {
  if (!validPage(groupId, beforeSeq, limit)) return invalidInput('Invalid revision page.');
  return ctx.read(() => {
    const rows = beforeSeq !== undefined
      ? ctx.database.prepare(`
        SELECT group_id, seq, subject, topic, title, critical, status, published_ms, ${managerPrerequisites}
        FROM revisions r WHERE group_id = ? AND seq < ?
        ORDER BY seq DESC LIMIT ?
      `).all(groupId, beforeSeq, limit)
      : ctx.database.prepare(`
        SELECT group_id, seq, subject, topic, title, critical, status, published_ms, ${managerPrerequisites}
        FROM revisions r WHERE group_id = ?
        ORDER BY seq DESC LIMIT ?
      `).all(groupId, limit);
    return rows.map(revisionSummary);
  });
}

export function getRevisionHead(
  ctx: StoreContext, groupId: string, subject: string, sessionId: string, membershipId: string, source: NativeSource
): StorageResult<(RevisionSummary & { body: string }) | undefined> {
  const key = normalizeLabel(subject, limits.subject);
  if (!isOpaqueId(groupId) || !isOpaqueId(sessionId) || !isOpaqueId(membershipId) || !key ||
      !isNativeSource(source) || source.nativeAgentId !== null) {
    return invalidInput('Invalid revision target.');
  }
  return ctx.read(() => {
    if (!ctx.database.prepare(`
      SELECT 1 FROM memberships m JOIN history_links h ON h.session_id = m.session_id
      WHERE m.group_id = ? AND m.session_id = ? AND m.id = ? AND m.left_ms IS NULL AND h.source_key = ?
    `).get(groupId, sessionId, membershipId, historyKey(source))) {
      throw storeFailure('NOT_AUTHORIZED', 'History membership or source changed.');
    }
    const row = ctx.database.prepare(`
      SELECT r.group_id, r.seq, r.subject, r.topic, r.title, r.body, r.critical, r.status, r.published_ms,
        ${managerPrerequisites}
      FROM revisions r WHERE r.group_id = ? AND r.subject = ? AND r.status IN ('active', 'review')
    `).get(groupId, key);
    if (!row) return undefined;
    if (row.status !== 'active') throw storeFailure('NOT_AUTHORIZED', 'Revision cannot be replaced.');
    return { ...revisionSummary(row), body: text(row.body) };
  });
}

export function getRevision(
  ctx: StoreContext,
  groupId: string,
  seq: number,
  after?: NameCursor,
  limit = 30
): StorageResult<RevisionDetail> {
  if (!isOpaqueId(groupId) || !isSequence(seq) || !isPageSize(limit) ||
      (after !== undefined && !isNameCursor(after))) return invalidInput('Invalid revision page.');
  return ctx.read(() => {
    const row = ctx.database.prepare(`
      SELECT r.group_id, r.seq, r.subject, r.topic, r.title, r.body, r.critical, r.status, r.published_ms,
        base.seq AS base_seq, r.base_seq IS NOT NULL AND base.seq IS NULL AND r.cleared = 0 AS missing_base,
        CASE WHEN r.cleared = 0 THEN am.id END AS author_member, ${managerPrerequisites},
        ${prerequisiteTopics} AS prerequisite_topics
      FROM revisions r
      LEFT JOIN revisions base ON base.group_id = r.group_id AND base.seq = r.base_seq
        AND base.subject = r.subject AND base.cleared = 0 AND r.cleared = 0
      ${visibleAuthorJoin}
      WHERE r.group_id = ? AND r.seq = ?
    `).get(groupId, seq);
    if (!row) throw storeFailure('NOT_FOUND', 'Revision not found.');
    const summary = revisionSummary(row);
    let activeHeadSeq: number | undefined;
    if (summary.status !== 'active' && row.body !== '') {
      const head = ctx.database.prepare(`
        SELECT seq FROM revisions
        WHERE group_id = ? AND subject = ? AND status = 'active'
        ORDER BY seq DESC LIMIT 1
      `).get(groupId, summary.subject);
      if (head) activeHeadSeq = integer(head.seq);
    }
    return {
      ...summary,
      ...(row.missing_base && { unavailableLinks: true }),
      ...(row.prerequisite_topics === 'overflow' && { handoffOverflow: true }),
      ...(row.base_seq === null ? {} : { baseSeq: integer(row.base_seq) }),
      ...(row.author_member === null ? {} : { authorMembershipId: text(row.author_member) }),
      body: text(row.body),
      ...(activeHeadSeq === undefined ? {} : { activeHeadSeq }),
      ...(summary.status === 'active' && readDeliveries(ctx, groupId, seq, text(row.prerequisite_topics), after, limit))
    };
  });
}

function readDeliveries(
  ctx: StoreContext, groupId: string, seq: number, topics: string, after: NameCursor | undefined, limit: number
) {
  // The revision query already resolved the chain. Reuse it across all recipients and both reads.
  const check = blockReason('$topics');
  const eligible = `${audience} ${visible} AND r.seq = $seq`;
  const params = { groupId, seq, topics: topics === '[]' ? null : topics };
  const counts = ctx.database.prepare(`
    SELECT COUNT(*) AS total, COUNT(rc.received_ms) AS received,
      COUNT(*) FILTER (WHERE rc.received_ms IS NULL AND s.mode <> 'paused' AND ${check} IS NOT NULL) AS blocked
    ${eligible}
  `).get(params);
  const blocked = integer(counts?.blocked);
  const rows = ctx.database.prepare(`
    SELECT m.id AS membership_id, m.session_id, s.name, s.role, s.agent, s.mode,
      rc.received_ms, r.critical, ${evidenceColumn}, ${check} AS prerequisite_check
    ${eligible} ${after ? 'AND (s.name, m.id) > ($name, $id)' : ''}
    ORDER BY s.name, m.id LIMIT $take
  `).all({ ...params, ...(after && { name: after.name, id: after.id }), take: limit + 1 });
  const more = rows.length > limit;
  if (more) rows.pop();
  const deliveries = rows.map(entry => ({
    ...deliveryEvidence(entry.evidence),
    membershipId: text(entry.membership_id),
    sessionId: text(entry.session_id),
    name: text(entry.name),
    role: text(entry.role),
    agent: text(entry.agent),
    mode: mode(entry.mode),
    state: inboxState(entry),
    ...(entry.received_ms === null ? {} : { receivedAtMs: integer(entry.received_ms) })
  }));
  const last = deliveries.at(-1);
  return {
    deliveries,
    deliveryCounts: {
      total: integer(counts?.total), received: integer(counts?.received), ...(blocked > 0 && { blocked })
    },
    ...(more && last ? { nextDeliveryCursor: { name: last.name, id: last.membershipId } } : {})
  };
}

export function getDeliverableRevisions(
  ctx: StoreContext,
  groupId: string,
  membershipId: string,
  seqs: readonly number[]
): StorageResult<DeliverableBatch> {
  const normalized = normalizeSequences(seqs);
  if (!isOpaqueId(groupId) || !isOpaqueId(membershipId) || !normalized) {
    return invalidInput('Invalid deliverable revision request.');
  }
  return ctx.read(() => readDeliverableBatch(ctx, groupId, membershipId, normalized));
}

// Reuse the exact preview eligibility rules inside an approval write transaction.
export function readDeliverableBatch(
  ctx: StoreContext, groupId: string, membershipId: string, normalized: readonly number[]
): DeliverableBatch {
  const target = ctx.database.prepare(`
    SELECT g.name AS group_name, m.session_id, s.name, s.role, s.agent, s.mode,
      b.id AS binding_id, substr(b.native_session_id, -8) AS suffix
    FROM memberships m
    JOIN groups g ON g.id = m.group_id
    JOIN sessions s ON s.id = m.session_id
    LEFT JOIN bindings b ON b.session_id = m.session_id AND ${approvalBinding}
    WHERE m.group_id = ? AND m.id = ? AND m.left_ms IS NULL
  `).get(groupId, membershipId);
  if (!target) throw storeFailure('NOT_AUTHORIZED', 'Active membership not found.');

  const slots = normalized.map(() => '?').join(',');
  const rows = ctx.database.prepare(`
    SELECT r.seq, r.subject, r.topic, r.title, r.body, r.critical, r.published_ms,
      rc.received_ms, author_s.name AS author_name, ${prerequisiteColumn}, ${prerequisiteCheckColumn}
    FROM revisions r
    JOIN subscriptions t ON t.group_id = r.group_id
      AND t.member_id = ? AND t.topic = r.topic
    LEFT JOIN receipts rc ON rc.group_id = r.group_id
      AND rc.member_id = ? AND rc.seq = r.seq
    ${visibleAuthorJoin}
    WHERE r.group_id = ? AND r.seq IN (${slots})
      AND r.status = 'active'
      AND (r.author_member IS NULL OR r.author_member <> ?)
    ORDER BY r.seq ASC
  `).all(membershipId, membershipId, groupId, ...normalized, membershipId);
  if (rows.length !== normalized.length) {
    throw storeFailure('NOT_AUTHORIZED', 'One or more revisions are not deliverable to this member.');
  }
  const selected = new Set(normalized);
  const known = new Set<number>();
  const bridged = new Set<number>();
  const revisions: DeliverableBatch['revisions'] = rows.map(row => {
    const { prerequisiteCheck: check, ...dependencies } = handoffPrerequisites(row);
    if (check === 'overflow') throw storeFailure('INVALID_INPUT', handoffLimitMessage);
    if (check === 'unavailable' || (check?.selectSeqs ?? dependencies.requiresSeqs)?.some(seq => !selected.has(seq))) {
      throw storeFailure('NOT_AUTHORIZED', 'Select all required revisions before delivery.');
    }
    for (const seq of check?.knownSeqs ?? []) known.add(seq);
    for (const seq of check?.selectSeqs ?? []) bridged.add(seq);
    return {
      ...dependencies,
      seq: integer(row.seq),
      subject: text(row.subject),
      topic: text(row.topic),
      title: text(row.title),
      body: text(row.body),
      risk: integer(row.critical) === 1 ? 'critical' : 'normal',
      publishedAtMs: integer(row.published_ms),
      ...(row.author_name === null ? {} : { authorName: text(row.author_name) }),
      ...(row.received_ms === null ? {} : { receivedAtMs: integer(row.received_ms) })
    };
  });
  return {
    groupId,
    // Both the Host and approveContext require a binding. Known prerequisites are manual-only.
    ...(known.size > 0 && { knownPrerequisiteSeqs: [...known].sort((a, b) => a - b) }),
    ...(bridged.size > 0 && { bridgedPrerequisiteSeqs: [...bridged].sort((a, b) => a - b) }),
    ...(known.size === 0 && target.binding_id != null && {
      binding: { id: text(target.binding_id), suffix: text(target.suffix) }
    }),
    groupName: text(target.group_name),
    membershipId,
    sessionId: text(target.session_id),
    targetName: text(target.name),
    targetRole: text(target.role),
    targetAgent: text(target.agent),
    mode: mode(target.mode),
    revisions
  };
}
