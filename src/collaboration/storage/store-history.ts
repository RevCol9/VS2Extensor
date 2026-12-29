import { validateGroupSwitch } from '../domain/membership';
import type { ReceiveMode } from '../domain/types';
import { resultRef } from './command';
import { historyKey, isNativeSource, sourceAgent, type NativeSource } from './store-bindings';
import {
  changed, integer, invalidInput, invalidState, mode, notFound, storeFailure, text, unchanged, type StoreContext
} from './store-helpers';
import { endMembership, insertMembership, insertSession } from './store-members';
import type { StorageResult } from './types';
import {
  isOpaqueId, isTimestamp, limits, MAX_PAGE_SIZE, normalizeLabel, normalizeSessionInput, normalizeTopics
} from './validation';

export interface UnlinkHistoryInput {
  requestId: string;
  expectedStateRevision: number;
  sessionId: string;
}

export interface JoinHistoryInput extends UnlinkHistoryInput {
  source: NativeSource;
  groupId: string;
  newGroupName?: string;
  membershipId: string;
  topics: readonly string[];
  name?: string;
  role?: string;
  mode?: ReceiveMode;
  reuse?: true;
  switchFrom?: string;
}

export interface HistoryProfile {
  sessionId: string;
  name: string;
  role: string;
  mode: ReceiveMode;
  historyLinked?: true;
  groupId?: string;
  groupName?: string;
  membershipId?: string;
  topics?: string[];
}

function root(source: unknown): source is NativeSource {
  return isNativeSource(source) && source.nativeAgentId === null;
}

export function isHistoryPage(value: unknown): value is NativeSource[] {
  return Array.isArray(value) && value.length <= MAX_PAGE_SIZE && Array.from(value).every(root);
}

// A native pairing is a candidate for explicit reuse, never evidence of a history link.
// Keep this lookup in one snapshot and one statement for the entire directory page.
function profiles(ctx: StoreContext, sources: NativeSource[]) {
  const rows = ctx.database.prepare(`
    SELECT h.session_id AS linked, b.session_id AS paired, s.id, s.agent, s.name, s.role, s.mode,
      m.group_id, g.name AS group_name, m.id AS member_id, m.joined_ms,
      (SELECT json_group_array(topic ORDER BY topic) FROM subscriptions
        WHERE group_id = m.group_id AND member_id = m.id) AS topics
    FROM json_each(?) AS source
    LEFT JOIN history_links h ON h.source_key = source.value ->> 'key'
    LEFT JOIN bindings b ON b.environment_id = source.value ->> 'environmentId'
      AND b.adapter_id = source.value ->> 'adapterId' AND b.installation_id = source.value ->> 'installationId'
      AND b.native_session_id = source.value ->> 'nativeSessionId' AND b.native_agent_id = ''
    LEFT JOIN sessions s ON s.id = coalesce(h.session_id, b.session_id)
    LEFT JOIN memberships m ON m.session_id = s.id AND m.left_ms IS NULL
    LEFT JOIN groups g ON g.id = m.group_id
    ORDER BY source.key
  `).all(JSON.stringify(sources.map(source => ({ ...source, key: historyKey(source) }))));
  return rows.map((row, index) => {
    if (!row.id) return null;
    if ((row.linked && row.paired && row.linked !== row.paired) || row.agent !== sourceAgent(sources[index])) {
      throw storeFailure('INVALID_STATE', 'Inconsistent native identity.');
    }
    const profile: HistoryProfile = {
      sessionId: text(row.id), name: text(row.name), role: text(row.role), mode: mode(row.mode)
    };
    if (row.linked) profile.historyLinked = true;
    if (row.member_id) {
      profile.groupId = text(row.group_id);
      profile.groupName = text(row.group_name);
      profile.membershipId = text(row.member_id);
      profile.topics = JSON.parse(text(row.topics));
    }
    return { profile, joinedAtMs: integer(row.joined_ms) };
  });
}

export function getHistoryProfiles(ctx: StoreContext, sources: NativeSource[]): StorageResult<(HistoryProfile | null)[]> {
  if (!isHistoryPage(sources)) return invalidInput('Invalid history page.');
  return ctx.read(() => profiles(ctx, sources).map(match => match?.profile ?? null));
}

export function joinHistory(ctx: StoreContext, input: JoinHistoryInput): StorageResult<string> {
  const { source, groupId, sessionId, membershipId, reuse, switchFrom } = input;
  const topics = normalizeTopics(input.topics);
  if (!root(source) || !isOpaqueId(sessionId) || !isTimestamp(input.expectedStateRevision) ||
      !topics || (switchFrom !== undefined && !isOpaqueId(switchFrom))) {
    return invalidInput('Invalid history selection.');
  }
  const newGroupName = input.newGroupName === undefined ? undefined : normalizeLabel(input.newGroupName, limits.group);
  if (newGroupName === '') return invalidInput('Invalid group name.');
  if (reuse !== undefined && (reuse !== true || input.name !== undefined || input.role !== undefined ||
      input.mode !== undefined)) return invalidInput('Reusing a profile cannot edit it.');
  const session = reuse ? undefined : normalizeSessionInput({
    id: sessionId, requestId: input.requestId, agent: sourceAgent(source),
    name: input.name ?? '', role: input.role ?? '', mode: input.mode
  });
  if (!reuse && !session) return invalidInput('Invalid new history profile.');

  return ctx.executeCommand(input, 'joinHistory', {
    source, groupId, newGroupName, sessionId, session, membershipId, topics, reuse, switchFrom
  }, () => {
    const match = profiles(ctx, [source])[0];
    const current = match?.profile;
    if (current ? !reuse || sessionId !== current.sessionId : reuse) {
      return invalidState('Confirm the current profile for this source.');
    }
    const switching = current?.groupId && current.groupId !== groupId;
    if (switchFrom !== (switching ? current.membershipId : undefined)) {
      return invalidState('Confirm the current membership before switching groups.');
    }
    if (newGroupName !== undefined) {
      ctx.database.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').run(groupId, newGroupName);
    } else if (!ctx.exists('groups', groupId)) {
      return notFound('Group not found.');
    }
    if (session) insertSession(ctx, sessionId, session);
    if (!current?.historyLinked) {
      ctx.database.prepare('INSERT INTO history_links (session_id, source_key) VALUES (?, ?)')
        .run(sessionId, historyKey(source));
    }
    if (current?.groupId === groupId) {
      const ref = resultRef([sessionId, groupId, current.membershipId]);
      return current.historyLinked ? unchanged(ref) : changed(ref);
    }
    const now = Date.now();
    if (match && current?.groupId && current.membershipId) {
      const error = validateGroupSwitch({ groupId: current.groupId, joinedAtMs: match.joinedAtMs },
        { targetGroupId: groupId, leftAtMs: now, joinedAtMs: now });
      if (error) return invalidState('Invalid group switch.');
      endMembership(ctx, current.groupId, current.membershipId, sessionId, now);
    }
    return insertMembership(ctx, groupId, membershipId, sessionId, now, topics)
      ?? changed(resultRef([sessionId, groupId, membershipId]));
  });
}

export function unlinkHistory(ctx: StoreContext, input: UnlinkHistoryInput): StorageResult<string> {
  const { sessionId } = input;
  if (!isOpaqueId(sessionId) || !isTimestamp(input.expectedStateRevision)) return invalidInput('Invalid history link.');
  return ctx.executeCommand(input, 'unlinkHistory', { sessionId }, () => {
    const result = ctx.database.prepare('DELETE FROM history_links WHERE session_id = ?').run(sessionId);
    return result.changes === 1 ? changed(resultRef([sessionId])) : notFound('History link not found.');
  });
}
