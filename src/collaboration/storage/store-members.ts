import { validateGroupSwitch } from '../domain/membership';
import type { ReceiveMode } from '../domain/types';
import { commandTime, resultRef, type CommandTime } from './command';
import {
  changed,
  integer,
  invalidInput,
  invalidState,
  mode,
  notFound,
  nullableText,
  sameStrings,
  sessionRecord,
  storeFailure,
  text,
  unchanged,
  type CommandInput,
  type StoreContext
} from './store-helpers';
import type {
  GroupRecord,
  MemberSummary,
  SessionDetail,
  SessionRecord,
  SessionSummary,
  StorageResult
} from './types';
import {
  isNameCursor,
  isOpaqueId,
  isPageSize,
  isTimestamp,
  limits,
  normalizeLabel,
  normalizeProfileInput,
  normalizeSessionInput,
  normalizeTopics,
  type NameCursor
} from './validation';

export interface CreateGroupInput extends CommandInput {
  id: string;
  name: string;
}

export interface RenameGroupInput extends CommandInput {
  groupId: string;
  name: string;
}

export interface DeleteGroupInput extends CommandInput {
  groupId: string;
}

export interface DeleteSessionInput extends CommandInput {
  sessionId: string;
}

export interface CreateSessionInput extends CommandInput {
  id: string;
  agent: string;
  name: string;
  role: string;
  mode?: ReceiveMode;
}

interface SubscriptionUpdate {
  groupId: string;
  membershipId: string;
  topics: readonly string[];
}

export interface SaveProfileInput extends CommandInput {
  id: string;
  name?: string;
  role?: string;
  rules?: string;
  fileLabel?: string | null;
  workNote?: string;
  mode?: ReceiveMode;
  subscriptions?: SubscriptionUpdate;
}

export interface MembershipCommandInput extends CommandInput {
  groupId: string;
  membershipId: string;
}

export interface JoinGroupInput extends MembershipCommandInput {
  sessionId: string;
  topics: readonly string[];
  joinedAtMs: CommandTime;
}

export interface SwitchGroupInput extends MembershipCommandInput {
  targetGroupId: string;
  newMembershipId: string;
  topics: readonly string[];
  leftAtMs: CommandTime;
  joinedAtMs: CommandTime;
}

export type SetSubscriptionsInput = CommandInput & SubscriptionUpdate;

export function listGroups(
  ctx: StoreContext,
  after?: NameCursor,
  limit = 30
): StorageResult<GroupRecord[]> {
  if (!isPageSize(limit) || (after !== undefined && !isNameCursor(after))) {
    return invalidInput('Invalid group page.');
  }
  return ctx.read(() => readGroups(ctx, after, limit));
}

// The overview reads both lists inside its own transaction, with one extra row for pagination.
export function readGroups(ctx: StoreContext, after: NameCursor | undefined, limit: number): GroupRecord[] {
  return ctx.database.prepare(`
    SELECT id, name FROM groups
    ${after ? 'WHERE (name, id) > (?, ?)' : ''}
    ORDER BY name, id LIMIT ?
  `).all(...(after ? [after.name, after.id] : []), limit).map(row => ({
    id: text(row.id),
    name: text(row.name)
  }));
}

export function listMembers(
  ctx: StoreContext,
  groupId: string,
  after?: NameCursor,
  limit = 30
): StorageResult<MemberSummary[]> {
  if (!isOpaqueId(groupId) || !isPageSize(limit) ||
    (after !== undefined && !isNameCursor(after))) {
    return invalidInput('Invalid member page.');
  }
  return ctx.read(() => ctx.database.prepare(`
    SELECT m.group_id, m.id, m.session_id, m.joined_ms,
      s.agent, s.name, s.role, s.mode
    FROM memberships m
    JOIN sessions s ON s.id = m.session_id
    WHERE m.group_id = ? AND m.left_ms IS NULL
      ${after ? 'AND (s.name, m.id) > (?, ?)' : ''}
    ORDER BY s.name, m.id LIMIT ?
  `).all(groupId, ...(after ? [after.name, after.id] : []), limit).map(row => ({
    groupId: text(row.group_id),
    membershipId: text(row.id),
    sessionId: text(row.session_id),
    agent: text(row.agent),
    name: text(row.name),
    role: text(row.role),
    mode: mode(row.mode),
    joinedAtMs: integer(row.joined_ms)
  })));
}

export function listIndependentSessions(
  ctx: StoreContext,
  after?: NameCursor,
  limit = 30
): StorageResult<SessionSummary[]> {
  if (!isPageSize(limit) || (after !== undefined && !isNameCursor(after))) {
    return invalidInput('Invalid session page.');
  }
  return ctx.read(() => readIndependentSessions(ctx, after, limit));
}

export function readIndependentSessions(ctx: StoreContext, after: NameCursor | undefined, limit: number): SessionSummary[] {
  return ctx.database.prepare(`
    SELECT s.id, s.agent, s.name, s.role, s.mode
    FROM sessions s
    WHERE NOT EXISTS (
      SELECT 1 FROM memberships m WHERE m.session_id = s.id AND m.left_ms IS NULL
    )
      ${after ? 'AND (s.name, s.id) > (?, ?)' : ''}
    ORDER BY s.name, s.id LIMIT ?
  `).all(...(after ? [after.name, after.id] : []), limit).map(row => ({
    id: text(row.id),
    agent: text(row.agent),
    name: text(row.name),
    role: text(row.role),
    mode: mode(row.mode)
  }));
}

export function getSession(ctx: StoreContext, sessionId: string): StorageResult<SessionRecord> {
  if (!isOpaqueId(sessionId)) return invalidInput('Invalid session id.');
  return ctx.read(() => {
    const row = ctx.database.prepare(`
      SELECT id, agent, name, role, rules, file_label, work_note, mode
      FROM sessions WHERE id = ?
    `).get(sessionId);
    if (!row) throw storeFailure('NOT_FOUND', 'Session not found.');
    return sessionRecord(row);
  });
}

export function getSessionDetail(
  ctx: StoreContext,
  sessionId: string
): StorageResult<SessionDetail> {
  if (!isOpaqueId(sessionId)) return invalidInput('Invalid session id.');
  return ctx.read(() => readSessionDetail(ctx, sessionId));
}

export function readSessionDetail(ctx: StoreContext, sessionId: string): SessionDetail {
  const row = ctx.database.prepare(`
    SELECT id, agent, name, role, rules, file_label, work_note, mode
    FROM sessions WHERE id = ?
  `).get(sessionId);
  if (!row) throw storeFailure('NOT_FOUND', 'Session not found.');
  const active = ctx.database.prepare(`
    SELECT m.group_id, g.name AS group_name, m.id AS membership_id, m.joined_ms
    FROM memberships m
    JOIN groups g ON g.id = m.group_id
    WHERE m.session_id = ? AND m.left_ms IS NULL
  `).get(sessionId);
  if (!active) return { session: sessionRecord(row) };
  const groupId = text(active.group_id);
  const membershipId = text(active.membership_id);
  const topics = ctx.database.prepare(`
    SELECT topic FROM subscriptions
    WHERE group_id = ? AND member_id = ? ORDER BY topic
  `).all(groupId, membershipId).map(entry => text(entry.topic));
  return {
    session: sessionRecord(row),
    membership: {
      groupId,
      groupName: text(active.group_name),
      membershipId,
      joinedAtMs: integer(active.joined_ms),
      topics
    }
  };
}

export function createGroup(ctx: StoreContext, input: CreateGroupInput): StorageResult<string> {
  const name = normalizeLabel(input.name, limits.group);
  if (!name || !isOpaqueId(input.id)) return invalidInput('Invalid group id or name.');
  return ctx.executeCommand(input, 'createGroup', { id: input.id, name }, () => {
    ctx.database.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').run(input.id, name);
    return changed(resultRef([input.id]));
  });
}

export function renameGroup(ctx: StoreContext, input: RenameGroupInput): StorageResult<string> {
  const name = normalizeLabel(input.name, limits.group);
  if (!name || !isOpaqueId(input.groupId)) return invalidInput('Invalid group id or name.');
  return ctx.executeCommand(input, 'renameGroup', { groupId: input.groupId, name }, () => {
    const existing = ctx.database.prepare('SELECT name FROM groups WHERE id = ?').get(input.groupId);
    if (!existing) return notFound('Group not found.');
    if (text(existing.name) === name) return unchanged(resultRef([input.groupId, name]));
    ctx.database.prepare('UPDATE groups SET name = ? WHERE id = ?').run(name, input.groupId);
    return changed(resultRef([input.groupId, name]));
  });
}

export function deleteGroup(ctx: StoreContext, input: DeleteGroupInput): StorageResult<string> {
  if (!isOpaqueId(input.groupId)) return invalidInput('Invalid group id.');
  return ctx.executeCommand(input, 'deleteGroup', { groupId: input.groupId }, () => {
    if (!ctx.exists('groups', input.groupId)) return notFound('Group not found.');
    ctx.database.prepare('DELETE FROM receipts WHERE group_id = ?').run(input.groupId);
    ctx.database.prepare('DELETE FROM subscriptions WHERE group_id = ?').run(input.groupId);
    ctx.database.prepare('UPDATE revisions SET base_seq = NULL, author_member = NULL WHERE group_id = ?').run(input.groupId);
    ctx.database.prepare('DELETE FROM revisions WHERE group_id = ?').run(input.groupId);
    ctx.database.prepare(`
      DELETE FROM bindings WHERE session_id IN (
        SELECT session_id FROM memberships WHERE group_id = ? AND left_ms IS NULL
      )
    `).run(input.groupId);
    ctx.database.prepare('DELETE FROM memberships WHERE group_id = ?').run(input.groupId);
    ctx.database.prepare('DELETE FROM groups WHERE id = ?').run(input.groupId);
    return changed(resultRef([input.groupId, 'deleted']));
  });
}

export function deleteSession(ctx: StoreContext, input: DeleteSessionInput): StorageResult<string> {
  if (!isOpaqueId(input.sessionId)) return invalidInput('Invalid session id.');
  return ctx.executeCommand(input, 'deleteSession', { sessionId: input.sessionId }, () => {
    if (!ctx.exists('sessions', input.sessionId)) return notFound('Session not found.');
    const active = ctx.database.prepare(
      'SELECT 1 AS found FROM memberships WHERE session_id = ? AND left_ms IS NULL'
    ).get(input.sessionId);
    if (active) {
      return invalidState('Session is still in a group. Leave the group before deleting.');
    }
    const pastMemberships = ctx.database.prepare(
      'SELECT group_id, id FROM memberships WHERE session_id = ?'
    ).all(input.sessionId);
    const clearAuthor = ctx.database.prepare(
      'UPDATE revisions SET author_member = NULL WHERE group_id = ? AND author_member = ?'
    );
    const delReceipts = ctx.database.prepare(
      'DELETE FROM receipts WHERE group_id = ? AND member_id = ?'
    );
    const delSubs = ctx.database.prepare(
      'DELETE FROM subscriptions WHERE group_id = ? AND member_id = ?'
    );
    for (const m of pastMemberships) {
      const gId = text(m.group_id);
      const mId = text(m.id);
      clearAuthor.run(gId, mId);
      delReceipts.run(gId, mId);
      delSubs.run(gId, mId);
    }
    ctx.database.prepare('DELETE FROM restore_records WHERE session_id = ?').run(input.sessionId);
    ctx.database.prepare('DELETE FROM compaction_events WHERE session_id = ?').run(input.sessionId);
    ctx.database.prepare('DELETE FROM session_epochs WHERE session_id = ?').run(input.sessionId);
    ctx.database.prepare('DELETE FROM memberships WHERE session_id = ?').run(input.sessionId);
    ctx.database.prepare('DELETE FROM sessions WHERE id = ?').run(input.sessionId);
    return changed(resultRef([input.sessionId, 'deleted']));
  });
}

export function createSession(ctx: StoreContext, input: CreateSessionInput): StorageResult<string> {
  const values = normalizeSessionInput(input);
  if (!values || !isOpaqueId(input.id)) return invalidInput('Invalid session data.');
  return ctx.executeCommand(input, 'createSession', { id: input.id, ...values }, () => {
    insertSession(ctx, input.id, values);
    return changed(resultRef([input.id]));
  });
}

export function insertSession(ctx: StoreContext, id: string, values: NonNullable<ReturnType<typeof normalizeSessionInput>>) {
  ctx.database.prepare(`
    INSERT INTO sessions (id, agent, name, role, rules, work_note, mode)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, values.agent, values.name, values.role, values.rules, values.workNote, values.mode);
}

// A later resume or resubscription cannot revive the previous launch's grant.
// Ordinary pull-only connections (including naturally expired grants) stay open.
function stopProposalChannel(ctx: StoreContext, sessionId: string) {
  const lost = ctx.database.prepare(`
    DELETE FROM proposal_grants WHERE binding_id = (SELECT id FROM bindings WHERE session_id = ?)
    RETURNING binding_id, expires_ms
  `).get(sessionId);
  if (lost && integer(lost.expires_ms) > Date.now()) {
    ctx.database.prepare('UPDATE bindings SET pull_owner = NULL WHERE id = ?').run(lost.binding_id);
  }
}

export function saveProfile(ctx: StoreContext, input: SaveProfileInput): StorageResult<string> {
  const normalized = normalizeProfileInput(input);
  if (!normalized || !isOpaqueId(input.id)) return invalidInput('Invalid session profile.');
  return ctx.executeCommand(input, 'saveProfile', { id: input.id, ...normalized }, () => {
    const { subscriptions } = normalized;
    if (subscriptions) {
      // Old clients committed separate steps. Never reapply a stale form over later edits.
      const legacy = ctx.database.prepare(`
        SELECT 1 FROM commands WHERE actor_id = 'manager' AND (
          (request_id = ? AND operation = 'saveProfile') OR
          (request_id = ? AND operation = 'setSubscriptions')
        ) LIMIT 1
      `).get(`${input.requestId}:p`, `${input.requestId}:s`);
      if (legacy) return { ok: false, code: 'CONFLICT', message: 'Refresh before retrying a split save.' };
      const member = ctx.database.prepare(`
        SELECT 1 FROM memberships
        WHERE group_id = ? AND id = ? AND session_id = ? AND left_ms IS NULL
      `).get(subscriptions.groupId, subscriptions.membershipId, input.id);
      if (!member) return notFound('Active membership not found for this session.');
    }
    const current = ctx.database.prepare(`
      SELECT id, agent, name, role, rules, file_label, work_note, mode
      FROM sessions WHERE id = ?
    `).get(input.id);
    if (!current) return notFound('Session not found.');

    const next = {
      name: normalized.name ?? text(current.name),
      role: normalized.role ?? text(current.role),
      rules: normalized.rules ?? text(current.rules),
      fileLabel: normalized.fileLabel === undefined
        ? nullableText(current.file_label)
        : normalized.fileLabel,
      workNote: normalized.workNote ?? text(current.work_note),
      mode: normalized.mode ?? mode(current.mode)
    };
    const profileChanged = next.name !== current.name || next.role !== current.role ||
      next.rules !== current.rules || (next.fileLabel ?? null) !== current.file_label ||
      next.workNote !== current.work_note || next.mode !== current.mode;
    if (profileChanged) {
      if (next.mode === 'paused') stopProposalChannel(ctx, input.id);
      // Revocation must survive pause/resume and other changes back to earlier values.
      ctx.database.prepare(`
        DELETE FROM approvals WHERE binding_id = (SELECT id FROM bindings WHERE session_id = ?)
      `).run(input.id);
      ctx.database.prepare(`
        UPDATE sessions
        SET name = ?, role = ?, rules = ?, file_label = ?, work_note = ?, mode = ?
        WHERE id = ?
      `).run(next.name, next.role, next.rules, next.fileLabel ?? null, next.workNote, next.mode, input.id);
    }
    const topicsChanged = subscriptions && replaceSubscriptions(ctx, subscriptions);
    const ref = resultRef([input.id]);
    return profileChanged || topicsChanged ? changed(ref) : unchanged(ref);
  });
}

export function insertMembership(
  ctx: StoreContext, groupId: string, membershipId: string, sessionId: string, joinedAtMs: number,
  topics: readonly string[]
) {
  if (ctx.database.prepare('SELECT 1 FROM memberships WHERE id = ?').get(membershipId)) {
    return invalidState('Membership id is already in use.');
  }
  ctx.database.prepare(`
    INSERT INTO memberships (group_id, id, session_id, joined_ms)
    VALUES (?, ?, ?, ?)
  `).run(groupId, membershipId, sessionId, joinedAtMs);
  ctx.insertSubscriptions(groupId, membershipId, topics);
}

export function endMembership(
  ctx: StoreContext, groupId: string, membershipId: string, sessionId: string, leftAtMs: number
) {
  ctx.database.prepare('DELETE FROM bindings WHERE session_id = ?').run(sessionId);
  ctx.database.prepare(`
    UPDATE memberships SET left_ms = ?
    WHERE group_id = ? AND id = ? AND left_ms IS NULL
  `).run(leftAtMs, groupId, membershipId);
  ctx.database.prepare(
    'DELETE FROM subscriptions WHERE group_id = ? AND member_id = ?'
  ).run(groupId, membershipId);
}

export function joinGroup(ctx: StoreContext, input: JoinGroupInput): StorageResult<string> {
  const topics = normalizeTopics(input.topics);
  if (!topics) return invalidInput('Invalid or duplicate subscription topic.');
  return ctx.executeCommand(
    input,
    'joinGroup',
    {
      groupId: input.groupId,
      sessionId: input.sessionId,
      membershipId: input.membershipId,
      topics,
      joinedAtMs: input.joinedAtMs
    },
    () => {
      const joinedAtMs = commandTime(input.joinedAtMs);
      if (!isOpaqueId(input.sessionId) || !isTimestamp(joinedAtMs)) {
        return invalidInput('Invalid membership data.');
      }
      if (!ctx.exists('groups', input.groupId)) return notFound('Group not found.');
      if (!ctx.exists('sessions', input.sessionId)) return notFound('Session not found.');
      if (ctx.database.prepare(
        'SELECT 1 AS found FROM memberships WHERE session_id = ? AND left_ms IS NULL'
      ).get(input.sessionId)) {
        return invalidState('Session already belongs to a group.');
      }
      const failure = insertMembership(ctx, input.groupId, input.membershipId, input.sessionId, joinedAtMs, topics);
      if (failure) return failure;
      return changed(resultRef([input.groupId, input.membershipId]));
    }
  );
}

export function switchGroup(ctx: StoreContext, input: SwitchGroupInput): StorageResult<string> {
  const topics = normalizeTopics(input.topics);
  if (!topics) return invalidInput('Invalid or duplicate subscription topic.');
  return ctx.executeCommand(
    input,
    'switchGroup',
    {
      groupId: input.groupId,
      membershipId: input.membershipId,
      targetGroupId: input.targetGroupId,
      newMembershipId: input.newMembershipId,
      topics,
      leftAtMs: input.leftAtMs,
      joinedAtMs: input.joinedAtMs
    },
    () => {
      if (!isOpaqueId(input.targetGroupId) || !isOpaqueId(input.newMembershipId)) {
        return invalidInput('Invalid group switch data.');
      }
      if (!ctx.exists('groups', input.targetGroupId)) return notFound('Target group not found.');
      const current = ctx.database.prepare(`
        SELECT session_id, joined_ms FROM memberships
        WHERE group_id = ? AND id = ? AND left_ms IS NULL
      `).get(input.groupId, input.membershipId);
      if (!current) return notFound('Active membership not found.');
      const leftAtMs = commandTime(input.leftAtMs);
      const joinedAtMs = input.joinedAtMs === 'now' && input.leftAtMs === 'now'
        ? leftAtMs : commandTime(input.joinedAtMs);
      const error = validateGroupSwitch({
        groupId: input.groupId,
        joinedAtMs: integer(current.joined_ms)
      }, { targetGroupId: input.targetGroupId, leftAtMs, joinedAtMs });
      if (error === 'SAME_GROUP') return invalidState('Session is already in this group.');
      if (error === 'INVALID_TIME') return invalidInput('Invalid group switch times.');
      const sessionId = text(current.session_id);
      endMembership(ctx, input.groupId, input.membershipId, sessionId, leftAtMs);
      const failure = insertMembership(ctx, input.targetGroupId, input.newMembershipId, sessionId, joinedAtMs, topics);
      if (failure) return failure;
      return changed(resultRef([input.targetGroupId, input.newMembershipId]));
    }
  );
}

export function leaveGroup(
  ctx: StoreContext,
  input: MembershipCommandInput & { leftAtMs: CommandTime }
): StorageResult<string> {
  return ctx.executeCommand(
    input,
    'leaveGroup',
    { groupId: input.groupId, membershipId: input.membershipId, leftAtMs: input.leftAtMs },
    () => {
      const leftAtMs = commandTime(input.leftAtMs);
      if (!isTimestamp(leftAtMs)) return invalidInput('Invalid leave time.');
      const current = ctx.database.prepare(`
        SELECT joined_ms, session_id FROM memberships
        WHERE group_id = ? AND id = ? AND left_ms IS NULL
      `).get(input.groupId, input.membershipId);
      if (!current) return notFound('Active membership not found.');
      if (leftAtMs < integer(current.joined_ms)) {
        return invalidInput('Leave time precedes join time.');
      }
      endMembership(ctx, input.groupId, input.membershipId, text(current.session_id), leftAtMs);
      return changed(resultRef([input.groupId, input.membershipId]));
    }
  );
}

function replaceSubscriptions(
  ctx: StoreContext,
  { groupId, membershipId, topics }: SubscriptionUpdate
): boolean {
  const current = ctx.database.prepare(`
    SELECT topic FROM subscriptions
    WHERE group_id = ? AND member_id = ? ORDER BY topic
  `).all(groupId, membershipId).map(row => text(row.topic));
  if (sameStrings(current, topics)) return false;
  const member = ctx.database.prepare('SELECT session_id FROM memberships WHERE group_id = ? AND id = ?')
    .get(groupId, membershipId);
  if (member) stopProposalChannel(ctx, text(member.session_id));
  ctx.database.prepare('DELETE FROM approvals WHERE group_id = ? AND member_id = ?').run(groupId, membershipId);
  ctx.database.prepare(
    'DELETE FROM subscriptions WHERE group_id = ? AND member_id = ?'
  ).run(groupId, membershipId);
  ctx.insertSubscriptions(groupId, membershipId, topics);
  return true;
}

export function setSubscriptions(
  ctx: StoreContext,
  input: SetSubscriptionsInput
): StorageResult<string> {
  const topics = normalizeTopics(input.topics);
  if (!topics) return invalidInput('Invalid or duplicate subscription topic.');
  return ctx.executeCommand(
    input,
    'setSubscriptions',
    { groupId: input.groupId, membershipId: input.membershipId, topics },
    () => {
      if (!ctx.activeMembership(input.groupId, input.membershipId)) {
        return notFound('Active membership not found.');
      }
      const ref = resultRef([input.groupId, input.membershipId, topics]);
      return replaceSubscriptions(ctx, { ...input, topics }) ? changed(ref) : unchanged(ref);
    }
  );
}
