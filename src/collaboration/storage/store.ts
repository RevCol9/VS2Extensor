import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { validateGroupSwitch } from '../domain/membership';
import { validateRevisionIntent } from '../domain/revisions';
import type { ReceiveMode, RevisionStatus, Risk } from '../domain/types';
import { commandHash, resultRef } from './command';
import {
  isNameCursor, isOpaqueId, isPageSize, isReceiveMode, isRisk, isSequence, isText, isTimestamp, isTopic, limits,
  normalizeLabel, normalizeProfileInput, normalizeSequences, normalizeSessionInput, normalizeTopics,
  validPage, type NameCursor
} from './validation';
import { runMigrations, SCHEMA_VERSION } from './migrations';
import { backupProject, ensureCollaborationStorage } from './paths';
import type {
  DeliverableBatch,
  GroupOverviewPage,
  GroupRecord,
  InboxCounts,
  InboxPage,
  MemberSummary,
  RevisionDetail,
  RevisionSummary,
  SessionDetail,
  SessionRecord,
  SessionSummary,
  StorageErrorCode,
  StorageResult
} from './types';

export type SqliteLoader = () => Promise<typeof import('node:sqlite')>;

export interface OpenStoreOptions {
  dataRoot: string;
  projectId: string;
  busyTimeoutMs?: number;
  sqliteLoader?: SqliteLoader;
}

export type OpenStoreResult =
  | { ok: true; store: CollaborationStore }
  | { ok: false; code: StorageErrorCode; message: string };

interface CommandInput {
  requestId: string;
  expectedStateRevision?: number;
}

interface CommandAction {
  ok: true;
  resultRef: string;
  changed: boolean;
}

type CommandFailure = {
  ok: false;
  code: StorageErrorCode;
  message: string;
};

type CommandStep = CommandAction | CommandFailure;

export interface CreateGroupInput extends CommandInput {
  id: string;
  name: string;
}

export interface CreateSessionInput extends CommandInput {
  id: string;
  agent: string;
  name: string;
  role: string;
  mode?: ReceiveMode;
}

export interface SaveProfileInput extends CommandInput {
  id: string;
  name?: string;
  role?: string;
  rules?: string;
  fileLabel?: string | null;
  workNote?: string;
  mode?: ReceiveMode;
}

export interface MembershipCommandInput extends CommandInput {
  groupId: string;
  membershipId: string;
}

export interface JoinGroupInput extends MembershipCommandInput {
  sessionId: string;
  topics: readonly string[];
  joinedAtMs: number;
}

export interface SwitchGroupInput extends MembershipCommandInput {
  targetGroupId: string;
  newMembershipId: string;
  topics: readonly string[];
  leftAtMs: number;
  joinedAtMs: number;
}

export interface SetSubscriptionsInput extends MembershipCommandInput {
  topics: readonly string[];
}

export interface PublishRevisionInput extends CommandInput {
  groupId: string;
  sourceMemberId?: string;
  subject: string;
  baseSeq?: number;
  topic: string;
  title: string;
  body: string;
  risk: Risk;
  status: 'active' | 'review';
  publishedAtMs: number;
}

export interface RevisionCommandInput extends CommandInput {
  groupId: string;
  seq: number;
}

export interface ConfirmReceiptsInput extends MembershipCommandInput {
  seqs: readonly number[];
  receivedAtMs: number;
}

let defaultSqliteLoader: Promise<typeof import('node:sqlite')> | undefined;

export function loadSqliteModule(): Promise<typeof import('node:sqlite')> {
  defaultSqliteLoader ??= import('node:sqlite');
  return defaultSqliteLoader;
}

export async function openCollaborationStore(
  options: OpenStoreOptions
): Promise<OpenStoreResult> {
  const timeout = options.busyTimeoutMs ?? 1_000;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 60_000) {
    return openFailure('INVALID_INPUT', 'Invalid busy timeout.');
  }
  const storagePath = await ensureCollaborationStorage({
    dataRoot: options.dataRoot,
    projectId: options.projectId
  });
  if (!storagePath.ok) return storagePath;

  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await (options.sqliteLoader ?? loadSqliteModule)();
  } catch (error) {
    return openFailure('STORAGE_UNAVAILABLE', error);
  }

  let database: DatabaseSync | undefined;
  try {
    database = new sqlite.DatabaseSync(storagePath.databasePath, {
      enableForeignKeyConstraints: true
    });
    database.exec(`PRAGMA busy_timeout = ${timeout}`);
    const foreignKeys = database.prepare('PRAGMA foreign_keys').get() as
      { foreign_keys?: unknown } | undefined;
    if (Number(foreignKeys?.foreign_keys) !== 1) {
      database.close();
      return openFailure('STORAGE_UNAVAILABLE', new Error(
        'SQLite foreign keys are disabled.'
      ));
    }

    const migration = runMigrations(database, options.projectId, {
      backup: version => backupProject(sqlite.DatabaseSync, storagePath, version)
    });
    if (!migration.ok) {
      database.close();
      return migration;
    }

    // A journal change persists on disk. Only verified projects may enter WAL mode.
    const deadline = Date.now() + timeout;
    while (true) {
      try {
        if (database.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
          throw new Error('WAL mode is unavailable.');
        }
        break;
      } catch (error) {
        if (mapErrorCode(error) !== 'STORAGE_BUSY' || Date.now() >= deadline) throw error;
        await delay(10);
      }
    }
    database.exec('PRAGMA synchronous = NORMAL');
    return {
      ok: true,
      store: new CollaborationStore(
        database,
        options.projectId,
        storagePath.databasePath
      )
    };
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Keep the original open error.
    }
    return openFailure(mapErrorCode(error), error);
  }
}

export class CollaborationStore {
  private closed = false;

  constructor(
    private readonly database: DatabaseSync,
    readonly projectId: string,
    readonly databasePath: string
  ) {}

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  getStateRevision(): StorageResult<number> {
    return this.read(revision => revision);
  }

  hasCommand(requestId: string): StorageResult<boolean> {
    if (!isOpaqueId(requestId)) return invalidInput('Invalid request id.');
    return this.read(() => Boolean(this.database.prepare(
      'SELECT 1 FROM commands WHERE request_id = ?'
    ).get(requestId)));
  }

  listGroups(after?: NameCursor, limit = 30): StorageResult<GroupRecord[]> {
    if (!isPageSize(limit) || (after !== undefined && !isNameCursor(after))) {
      return invalidInput('Invalid group page.');
    }
    return this.read(() => this.database.prepare(`
      SELECT id, name FROM groups
      ${after ? 'WHERE (name, id) > (?, ?)' : ''}
      ORDER BY name, id LIMIT ?
    `).all(...(after ? [after.name, after.id] : []), limit).map(row => ({
      id: text(row.id),
      name: text(row.name)
    })));
  }

  listMembers(groupId: string, after?: NameCursor, limit = 30): StorageResult<MemberSummary[]> {
    if (!isOpaqueId(groupId) || !isPageSize(limit) ||
      (after !== undefined && !isNameCursor(after))) {
      return invalidInput('Invalid member page.');
    }
    return this.read(() => this.database.prepare(`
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

  listIndependentSessions(after?: NameCursor, limit = 30): StorageResult<SessionSummary[]> {
    if (!isPageSize(limit) || (after !== undefined && !isNameCursor(after))) {
      return invalidInput('Invalid session page.');
    }
    return this.read(() => this.database.prepare(`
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
    })));
  }

  getSession(sessionId: string): StorageResult<SessionRecord> {
    if (!isOpaqueId(sessionId)) return invalidInput('Invalid session id.');
    return this.read(() => {
      const row = this.database.prepare(`
        SELECT id, agent, name, role, rules, file_label, work_note, mode
        FROM sessions WHERE id = ?
      `).get(sessionId);
      if (!row) throw storeFailure('NOT_FOUND', 'Session not found.');
      return sessionRecord(row);
    });
  }

  getSessionDetail(sessionId: string): StorageResult<SessionDetail> {
    if (!isOpaqueId(sessionId)) return invalidInput('Invalid session id.');
    return this.read(() => {
      const row = this.database.prepare(`
        SELECT id, agent, name, role, rules, file_label, work_note, mode
        FROM sessions WHERE id = ?
      `).get(sessionId);
      if (!row) throw storeFailure('NOT_FOUND', 'Session not found.');
      const active = this.database.prepare(`
        SELECT m.group_id, g.name AS group_name, m.id AS membership_id, m.joined_ms
        FROM memberships m
        JOIN groups g ON g.id = m.group_id
        WHERE m.session_id = ? AND m.left_ms IS NULL
      `).get(sessionId);
      if (!active) return { session: sessionRecord(row) };
      const groupId = text(active.group_id);
      const membershipId = text(active.membership_id);
      const topics = this.database.prepare(`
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
    });
  }

  projectGroupOverview(
    groupId: string,
    after?: NameCursor,
    limit = 30
  ): StorageResult<GroupOverviewPage> {
    if (!isOpaqueId(groupId) || !isPageSize(limit) ||
      (after !== undefined && !isNameCursor(after))) {
      return invalidInput('Invalid group overview page.');
    }
    return this.read(() => {
      const groupRow = this.database.prepare(
        'SELECT id, name FROM groups WHERE id = ?'
      ).get(groupId);
      if (!groupRow) throw storeFailure('NOT_FOUND', 'Group not found.');

      const memberRows = this.database.prepare(`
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

      const aggRows = this.database.prepare(`
        SELECT
          m.id AS member_id,
          COUNT(*) AS total,
          SUM(CASE WHEN rc.received_ms IS NOT NULL THEN 1 ELSE 0 END) AS received,
          SUM(CASE WHEN rc.received_ms IS NULL AND s.mode = 'paused' THEN 1 ELSE 0 END) AS paused,
          SUM(CASE WHEN rc.received_ms IS NULL AND s.mode <> 'paused'
            AND (r.critical = 1 OR s.mode = 'confirm') THEN 1 ELSE 0 END) AS approval,
          SUM(CASE WHEN rc.received_ms IS NULL AND s.mode = 'auto'
            AND r.critical = 0 THEN 1 ELSE 0 END) AS ready,
          MAX(CASE WHEN rc.received_ms IS NOT NULL THEN r.seq ELSE NULL END) AS max_received,
          MIN(CASE WHEN rc.received_ms IS NULL THEN r.seq ELSE NULL END) AS min_unreceived
        FROM memberships m
        JOIN sessions s ON s.id = m.session_id
        JOIN revisions r ON r.group_id = m.group_id
        JOIN subscriptions t ON t.group_id = m.group_id
          AND t.member_id = m.id AND t.topic = r.topic
        LEFT JOIN receipts rc ON rc.group_id = m.group_id
          AND rc.member_id = m.id AND rc.seq = r.seq
        WHERE m.group_id = ? AND m.left_ms IS NULL
          AND r.status = 'active'
          AND (r.author_member IS NULL OR r.author_member <> m.id)
        GROUP BY m.id
      `).all(groupId);

      const groupCounts: InboxCounts = { total: 0, received: 0, paused: 0, approval: 0, ready: 0 };
      const byMember = new Map<string, {
        counts: InboxCounts;
        hasGap: boolean;
        highestReceivedSeq?: number;
      }>();
      for (const row of aggRows) {
        const counts: InboxCounts = {
          total: integer(row.total),
          received: integer(row.received),
          paused: integer(row.paused),
          approval: integer(row.approval),
          ready: integer(row.ready)
        };
        groupCounts.total += counts.total;
        groupCounts.received += counts.received;
        groupCounts.paused += counts.paused;
        groupCounts.approval += counts.approval;
        groupCounts.ready += counts.ready;
        const maxReceived = row.max_received === null ? undefined : integer(row.max_received);
        const minUnreceived = row.min_unreceived === null ? undefined : integer(row.min_unreceived);
        byMember.set(text(row.member_id), {
          counts,
          hasGap: maxReceived !== undefined && minUnreceived !== undefined && minUnreceived < maxReceived,
          ...(maxReceived === undefined ? {} : { highestReceivedSeq: maxReceived })
        });
      }

      const activeRow = this.database.prepare(`
        SELECT COUNT(*) AS count FROM revisions WHERE group_id = ? AND status = 'active'
      `).get(groupId);
      const recentRows = this.database.prepare(`
        SELECT group_id, seq, subject, topic, title, critical, status, published_ms
        FROM revisions WHERE group_id = ?
        ORDER BY seq DESC LIMIT 5
      `).all(groupId);

      const emptyCounts: InboxCounts = { total: 0, received: 0, paused: 0, approval: 0, ready: 0 };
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
          counts: stats?.counts ?? { ...emptyCounts },
          hasGap: stats?.hasGap ?? false,
          ...(stats?.highestReceivedSeq === undefined
            ? {}
            : { highestReceivedSeq: stats.highestReceivedSeq })
        };
      });
      const lastMember = members.at(-1);
      return {
        group: { id: text(groupRow.id), name: text(groupRow.name) },
        counts: groupCounts,
        activeRevisionCount: integer(activeRow?.count),
        members,
        ...(hasMoreMembers && lastMember
          ? { nextMemberCursor: { name: lastMember.name, id: lastMember.membershipId } }
          : {}),
        recentRevisions: recentRows.map(revisionSummary)
      };
    });
  }

  getDeliverableRevisions(
    groupId: string,
    membershipId: string,
    seqs: readonly number[]
  ): StorageResult<DeliverableBatch> {
    const normalized = normalizeSequences(seqs);
    if (!isOpaqueId(groupId) || !isOpaqueId(membershipId) || !normalized) {
      return invalidInput('Invalid deliverable revision request.');
    }
    return this.read(() => {
      const target = this.database.prepare(`
        SELECT g.name AS group_name, m.session_id, s.name, s.role, s.agent, s.mode
        FROM memberships m
        JOIN groups g ON g.id = m.group_id
        JOIN sessions s ON s.id = m.session_id
        WHERE m.group_id = ? AND m.id = ? AND m.left_ms IS NULL
      `).get(groupId, membershipId);
      if (!target) throw storeFailure('NOT_AUTHORIZED', 'Active membership not found.');

      const slots = normalized.map(() => '?').join(',');
      const rows = this.database.prepare(`
        SELECT r.seq, r.subject, r.topic, r.title, r.body, r.critical, r.published_ms,
          rc.received_ms, author_s.name AS author_name
        FROM revisions r
        JOIN subscriptions t ON t.group_id = r.group_id
          AND t.member_id = ? AND t.topic = r.topic
        LEFT JOIN receipts rc ON rc.group_id = r.group_id
          AND rc.member_id = ? AND rc.seq = r.seq
        LEFT JOIN memberships am ON am.group_id = r.group_id AND am.id = r.author_member
        LEFT JOIN sessions author_s ON author_s.id = am.session_id
        WHERE r.group_id = ? AND r.seq IN (${slots})
          AND r.status = 'active'
          AND (r.author_member IS NULL OR r.author_member <> ?)
        ORDER BY r.seq ASC
      `).all(membershipId, membershipId, groupId, ...normalized, membershipId);
      if (rows.length !== normalized.length) {
        throw storeFailure('NOT_AUTHORIZED', 'One or more revisions are not deliverable to this member.');
      }
      return {
        groupId,
        groupName: text(target.group_name),
        membershipId,
        sessionId: text(target.session_id),
        targetName: text(target.name),
        targetRole: text(target.role),
        targetAgent: text(target.agent),
        mode: mode(target.mode),
        revisions: rows.map(row => ({
          seq: integer(row.seq),
          subject: text(row.subject),
          topic: text(row.topic),
          title: text(row.title),
          body: text(row.body),
          risk: integer(row.critical) === 1 ? 'critical' as const : 'normal' as const,
          publishedAtMs: integer(row.published_ms),
          ...(row.author_name === null ? {} : { authorName: text(row.author_name) }),
          ...(row.received_ms === null ? {} : { receivedAtMs: integer(row.received_ms) })
        }))
      };
    });
  }

  createGroup(input: CreateGroupInput): StorageResult<string> {
    const name = normalizeLabel(input.name, limits.group);
    if (!name || !isOpaqueId(input.id)) return invalidInput('Invalid group id or name.');
    return this.executeCommand(
      input,
      'createGroup',
      { id: input.id, name },
      () => {
        this.database.prepare('INSERT INTO groups (id, name) VALUES (?, ?)')
          .run(input.id, name);
        return changed(resultRef([input.id]));
      }
    );
  }

  createSession(input: CreateSessionInput): StorageResult<string> {
    const values = normalizeSessionInput(input);
    if (!values || !isOpaqueId(input.id)) return invalidInput('Invalid session data.');
    return this.executeCommand(
      input,
      'createSession',
      { id: input.id, ...values },
      () => {
        this.database.prepare(`
          INSERT INTO sessions (id, agent, name, role, rules, work_note, mode)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.id,
          values.agent,
          values.name,
          values.role,
          values.rules,
          values.workNote,
          values.mode
        );
        return changed(resultRef([input.id]));
      }
    );
  }

  saveProfile(input: SaveProfileInput): StorageResult<string> {
    const normalized = normalizeProfileInput(input);
    if (!normalized || !isOpaqueId(input.id)) return invalidInput('Invalid session profile.');
    return this.executeCommand(
      input,
      'saveProfile',
      { id: input.id, ...normalized },
      () => {
        const current = this.database.prepare(`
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
        this.database.prepare(`
          UPDATE sessions
          SET name = ?, role = ?, rules = ?, file_label = ?, work_note = ?, mode = ?
          WHERE id = ?
        `).run(
          next.name,
          next.role,
          next.rules,
          next.fileLabel ?? null,
          next.workNote,
          next.mode,
          input.id
        );
        return changed(resultRef([input.id]));
      }
    );
  }

  joinGroup(input: JoinGroupInput): StorageResult<string> {
    const topics = normalizeTopics(input.topics);
    if (!topics) return invalidInput('Invalid or duplicate subscription topic.');
    return this.executeCommand(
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
        if (
          !isOpaqueId(input.sessionId) ||
          !isTimestamp(input.joinedAtMs)
        ) {
          return invalidInput('Invalid membership data.');
        }
        if (!this.exists('groups', input.groupId)) {
          return notFound('Group not found.');
        }
        if (!this.exists('sessions', input.sessionId)) {
          return notFound('Session not found.');
        }
        if (this.database.prepare(
          'SELECT 1 AS found FROM memberships WHERE session_id = ? AND left_ms IS NULL'
        ).get(input.sessionId)) {
          return invalidState('Session already belongs to a group.');
        }
        if (this.database.prepare(
          'SELECT 1 AS found FROM memberships WHERE id = ?'
        ).get(input.membershipId)) {
          return invalidState('Membership id is already in use.');
        }

        this.database.prepare(`
          INSERT INTO memberships (group_id, id, session_id, joined_ms)
          VALUES (?, ?, ?, ?)
        `).run(input.groupId, input.membershipId, input.sessionId, input.joinedAtMs);
        this.insertSubscriptions(input.groupId, input.membershipId, topics);
        return changed(resultRef([input.groupId, input.membershipId]));
      }
    );
  }

  switchGroup(input: SwitchGroupInput): StorageResult<string> {
    const topics = normalizeTopics(input.topics);
    if (!topics) return invalidInput('Invalid or duplicate subscription topic.');
    return this.executeCommand(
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
        if (!this.exists('groups', input.targetGroupId)) {
          return notFound('Target group not found.');
        }
        const current = this.database.prepare(`
          SELECT session_id, joined_ms FROM memberships
          WHERE group_id = ? AND id = ? AND left_ms IS NULL
        `).get(input.groupId, input.membershipId);
        if (!current) return notFound('Active membership not found.');
        const error = validateGroupSwitch({
          groupId: input.groupId,
          joinedAtMs: integer(current.joined_ms)
        }, input);
        if (error === 'SAME_GROUP') return invalidState('Session is already in this group.');
        if (error === 'INVALID_TIME') return invalidInput('Invalid group switch times.');
        if (this.database.prepare(
          'SELECT 1 AS found FROM memberships WHERE id = ?'
        ).get(input.newMembershipId)) {
          return invalidState('New membership id is already in use.');
        }

        this.database.prepare(`
          UPDATE memberships SET left_ms = ?
          WHERE group_id = ? AND id = ? AND left_ms IS NULL
        `).run(input.leftAtMs, input.groupId, input.membershipId);
        this.database.prepare(
          'DELETE FROM subscriptions WHERE group_id = ? AND member_id = ?'
        ).run(input.groupId, input.membershipId);
        this.database.prepare(`
          INSERT INTO memberships (group_id, id, session_id, joined_ms)
          VALUES (?, ?, ?, ?)
        `).run(
          input.targetGroupId,
          input.newMembershipId,
          text(current.session_id),
          input.joinedAtMs
        );
        this.insertSubscriptions(input.targetGroupId, input.newMembershipId, topics);
        return changed(resultRef([input.targetGroupId, input.newMembershipId]));
      }
    );
  }

  leaveGroup(input: MembershipCommandInput & { leftAtMs: number }): StorageResult<string> {
    return this.executeCommand(
      input,
      'leaveGroup',
      {
        groupId: input.groupId,
        membershipId: input.membershipId,
        leftAtMs: input.leftAtMs
      },
      () => {
        if (!isTimestamp(input.leftAtMs)) return invalidInput('Invalid leave time.');
        const current = this.database.prepare(`
          SELECT joined_ms FROM memberships
          WHERE group_id = ? AND id = ? AND left_ms IS NULL
        `).get(input.groupId, input.membershipId);
        if (!current) return notFound('Active membership not found.');
        if (input.leftAtMs < integer(current.joined_ms)) {
          return invalidInput('Leave time precedes join time.');
        }

        this.database.prepare(`
          UPDATE memberships SET left_ms = ?
          WHERE group_id = ? AND id = ? AND left_ms IS NULL
        `).run(input.leftAtMs, input.groupId, input.membershipId);
        this.database.prepare(
          'DELETE FROM subscriptions WHERE group_id = ? AND member_id = ?'
        ).run(input.groupId, input.membershipId);
        return changed(resultRef([input.groupId, input.membershipId]));
      }
    );
  }

  setSubscriptions(input: SetSubscriptionsInput): StorageResult<string> {
    const topics = normalizeTopics(input.topics);
    if (!topics) return invalidInput('Invalid or duplicate subscription topic.');
    return this.executeCommand(
      input,
      'setSubscriptions',
      {
        groupId: input.groupId,
        membershipId: input.membershipId,
        topics
      },
      () => {
        if (!this.activeMembership(input.groupId, input.membershipId)) {
          return notFound('Active membership not found.');
        }
        const current = this.database.prepare(`
          SELECT topic FROM subscriptions
          WHERE group_id = ? AND member_id = ? ORDER BY topic
        `).all(input.groupId, input.membershipId).map(row => text(row.topic));
        if (sameStrings(current, topics)) {
          return unchanged(resultRef([
            input.groupId,
            input.membershipId,
            topics
          ]));
        }

        this.database.prepare(
          'DELETE FROM subscriptions WHERE group_id = ? AND member_id = ?'
        ).run(input.groupId, input.membershipId);
        this.insertSubscriptions(input.groupId, input.membershipId, topics);
        return changed(resultRef([input.groupId, input.membershipId, topics]));
      }
    );
  }

  publishRevision(input: PublishRevisionInput): StorageResult<string> {
    const subject = normalizeLabel(input.subject, limits.subject);
    const title = normalizeLabel(input.title, limits.title);
    const { topic, body } = input;
    if (!subject || !title || !isTopic(topic) || !isText(body, limits.body) || !body.trim() ||
      !isTimestamp(input.publishedAtMs) || !isRisk(input.risk) ||
      (input.sourceMemberId !== undefined && !isOpaqueId(input.sourceMemberId)) ||
      (input.baseSeq !== undefined && !isSequence(input.baseSeq)) ||
      (input.status !== 'active' && input.status !== 'review')) {
      return invalidInput('Invalid revision data.');
    }
    return this.executeCommand(
      input,
      'publishRevision',
      {
        groupId: input.groupId,
        sourceMemberId: input.sourceMemberId ?? null,
        subject,
        baseSeq: input.baseSeq ?? null,
        topic,
        title,
        body,
        risk: input.risk,
        status: input.status,
        publishedAtMs: input.publishedAtMs
      },
      staleView => {
        if (!this.exists('groups', input.groupId)) {
          return notFound('Group not found.');
        }
        if (input.sourceMemberId && !this.activeMembership(
          input.groupId,
          input.sourceMemberId
        )) {
          return notAuthorized('Source membership is not active in this group.');
        }

        const current = this.database.prepare(`
          SELECT seq, subject, status FROM revisions
          WHERE group_id = ? AND subject = ? AND status IN ('active', 'review')
        `).get(input.groupId, subject);
        const max = this.database.prepare(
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

        if (current) {
          const replaced = this.database.prepare(`
            UPDATE revisions SET status = 'replaced'
            WHERE group_id = ? AND seq = ? AND status IN ('active', 'review')
          `).run(input.groupId, integer(current.seq));
          if (Number(replaced.changes) !== 1) {
            return revisionConflict('Current revision changed.');
          }
        }

        this.database.prepare(`
          INSERT INTO revisions
            (group_id, seq, subject, base_seq, author_member, topic,
             title, body, critical, status, published_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.groupId,
          nextSeq,
          subject,
          input.baseSeq ?? null,
          input.sourceMemberId ?? null,
          topic,
          title,
          body,
          input.risk === 'critical' ? 1 : 0,
          input.status,
          input.publishedAtMs
        );
        return changed(resultRef([input.groupId, nextSeq]));
      }
    );
  }

  withdrawRevision(input: RevisionCommandInput): StorageResult<string> {
    return this.executeCommand(
      input,
      'withdrawRevision',
      { groupId: input.groupId, seq: input.seq },
      () => {
        if (!isSequence(input.seq)) return invalidInput('Invalid revision sequence.');
        const update = this.database.prepare(`
          UPDATE revisions SET status = 'withdrawn'
          WHERE group_id = ? AND seq = ? AND status IN ('active', 'review')
        `).run(input.groupId, input.seq);
        if (Number(update.changes) !== 1) {
          return notFound('Current revision not found.');
        }
        return changed(resultRef([input.groupId, input.seq, 'withdrawn']));
      }
    );
  }

  deleteRevisionContent(input: RevisionCommandInput): StorageResult<string> {
    return this.executeCommand(
      input,
      'deleteRevisionContent',
      { groupId: input.groupId, seq: input.seq },
      () => {
        if (!isSequence(input.seq)) return invalidInput('Invalid revision sequence.');
        const tombstone = `deleted:${input.groupId}:${input.seq}`;
        const update = this.database.prepare(`
          UPDATE revisions
          SET subject = ?, title = '[deleted]', body = '', status = 'withdrawn'
          WHERE group_id = ? AND seq = ?
        `).run(tombstone, input.groupId, input.seq);
        if (Number(update.changes) !== 1) {
          return notFound('Revision not found.');
        }
        return changed(resultRef([input.groupId, input.seq, 'deleted']));
      }
    );
  }

  confirmReceipts(input: ConfirmReceiptsInput): StorageResult<string> {
    const seqs = normalizeSequences(input.seqs);
    if (!seqs || !isTimestamp(input.receivedAtMs)) return invalidInput('Invalid receipt batch.');
    return this.executeCommand(
      input,
      'confirmReceipts',
      {
        groupId: input.groupId,
        membershipId: input.membershipId,
        seqs,
        receivedAtMs: input.receivedAtMs
      },
      () => {
        if (!this.activeMembership(input.groupId, input.membershipId)) {
          return notAuthorized('Active membership not found.');
        }

        // Sequences are unique and bounded. Both queries share the same write transaction.
        const slots = seqs.map(() => '?').join(',');
        const eligible = this.database.prepare(`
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

        const insert = this.database.prepare(`
          INSERT INTO receipts (group_id, member_id, seq, received_ms)
          SELECT group_id, ?, seq, ? FROM revisions
          WHERE group_id = ? AND seq IN (${slots})
          ON CONFLICT(group_id, member_id, seq) DO NOTHING
        `).run(input.membershipId, input.receivedAtMs, input.groupId, ...seqs);
        const ref = resultRef([input.groupId, input.membershipId, seqs]);
        return Number(insert.changes) > 0 ? changed(ref) : unchanged(ref);
      }
    );
  }

  projectInbox(
    groupId: string,
    membershipId: string,
    beforeSeq?: number,
    limit = 30
  ): StorageResult<InboxPage> {
    if (!isOpaqueId(membershipId) || !validPage(groupId, beforeSeq, limit)) {
      return invalidInput('Invalid inbox page.');
    }
    return this.read(() => {
      if (!this.activeMembership(groupId, membershipId)) {
        throw storeFailure('NOT_FOUND', 'Active membership not found.');
      }

      // Keep the aggregate independent of the page cursor, with identical visibility rules.
      const visible = `
        FROM memberships m
        JOIN sessions s ON s.id = m.session_id
        JOIN revisions r ON r.group_id = m.group_id
        JOIN subscriptions t ON t.group_id = m.group_id
          AND t.member_id = m.id AND t.topic = r.topic
        LEFT JOIN receipts rc ON rc.group_id = m.group_id
          AND rc.member_id = m.id AND rc.seq = r.seq
        WHERE m.group_id = ? AND m.id = ? AND m.left_ms IS NULL
          AND r.status = 'active'
          AND (r.author_member IS NULL OR r.author_member <> m.id)
      `;
      const counts = this.database.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN rc.received_ms IS NOT NULL THEN 1 ELSE 0 END) AS received,
          SUM(CASE WHEN rc.received_ms IS NULL AND s.mode = 'paused' THEN 1 ELSE 0 END) AS paused,
          SUM(CASE WHEN rc.received_ms IS NULL AND s.mode <> 'paused'
            AND (r.critical = 1 OR s.mode = 'confirm') THEN 1 ELSE 0 END) AS approval,
          SUM(CASE WHEN rc.received_ms IS NULL AND s.mode = 'auto'
            AND r.critical = 0 THEN 1 ELSE 0 END) AS ready
        ${visible}
      `).get(groupId, membershipId);

      const rows = this.database.prepare(`
        SELECT r.seq, r.title, r.topic, r.critical, s.mode, rc.received_ms
        ${visible} ${beforeSeq === undefined ? '' : 'AND r.seq < ?'}
        ORDER BY r.seq DESC
        LIMIT ?
      `).all(groupId, membershipId, ...(beforeSeq === undefined ? [] : [beforeSeq]), limit + 1);

      const hasMore = rows.length > limit;
      if (hasMore) rows.pop();
      const items = rows.map(row => ({
        seq: integer(row.seq),
        title: text(row.title),
        topic: text(row.topic),
        risk: integer(row.critical) === 1 ? 'critical' as const : 'normal' as const,
        state: inboxState(row)
      }));
      return {
        membershipId,
        items,
        counts: {
          total: integer(counts?.total),
          received: integer(counts?.received),
          paused: integer(counts?.paused),
          approval: integer(counts?.approval),
          ready: integer(counts?.ready)
        },
        ...(hasMore ? { nextCursor: items.at(-1)?.seq } : {})
      };
    });
  }

  listRevisions(
    groupId: string,
    beforeSeq?: number,
    limit = 30
  ): StorageResult<RevisionSummary[]> {
    if (!validPage(groupId, beforeSeq, limit)) return invalidInput('Invalid revision page.');
    return this.read(() => {
      const rows = beforeSeq !== undefined
        ? this.database.prepare(`
          SELECT group_id, seq, subject, topic, title, critical, status, published_ms
          FROM revisions WHERE group_id = ? AND seq < ?
          ORDER BY seq DESC LIMIT ?
        `).all(groupId, beforeSeq, limit)
        : this.database.prepare(`
          SELECT group_id, seq, subject, topic, title, critical, status, published_ms
          FROM revisions WHERE group_id = ?
          ORDER BY seq DESC LIMIT ?
        `).all(groupId, limit);
      return rows.map(revisionSummary);
    });
  }

  getRevision(groupId: string, seq: number): StorageResult<RevisionDetail> {
    if (!isOpaqueId(groupId) || !isSequence(seq)) return invalidInput('Invalid revision reference.');
    return this.read(() => {
      const row = this.database.prepare(`
        SELECT group_id, seq, subject, base_seq, author_member, topic,
          title, body, critical, status, published_ms
        FROM revisions WHERE group_id = ? AND seq = ?
      `).get(groupId, seq);
      if (!row) throw storeFailure('NOT_FOUND', 'Revision not found.');
      return {
        ...revisionSummary(row),
        ...(row.base_seq === null ? {} : { baseSeq: integer(row.base_seq) }),
        ...(row.author_member === null
          ? {}
          : { authorMembershipId: text(row.author_member) }),
        body: text(row.body)
      };
    });
  }

  private executeCommand(
    input: CommandInput,
    operation: string,
    businessInput: Readonly<Record<string, unknown>>,
    action: (staleView?: CommandFailure) => CommandStep
  ): StorageResult<string> {
    if (this.closed) return failure('STORAGE_UNAVAILABLE', 'Store is closed.');
    if (input.expectedStateRevision !== undefined && !isTimestamp(input.expectedStateRevision)) {
      return invalidInput('Invalid expected state revision.');
    }
    if (!isOpaqueId(input.requestId) ||
      ('groupId' in businessInput && !isOpaqueId(businessInput.groupId)) ||
      ('membershipId' in businessInput && !isOpaqueId(businessInput.membershipId))) {
      return invalidInput('Invalid command identity.');
    }
    const hash = commandHash(operation, businessInput);

    try {
      this.database.exec('BEGIN IMMEDIATE');
      const stateRevision = this.currentStateRevision();
      const replay = this.database.prepare(`
        SELECT operation, input_hash, result_ref
        FROM commands WHERE request_id = ?
      `).get(input.requestId);
      if (replay) {
        this.database.exec('ROLLBACK');
        if (
          text(replay.operation) !== operation ||
          text(replay.input_hash) !== hash
        ) {
          return failure(
            'IDEMPOTENCY_MISMATCH',
            'Request id already belongs to a different command.'
          );
        }
        return {
          ok: true,
          data: text(replay.result_ref),
          stateRevision,
          replayed: true
        };
      }

      const staleView = input.expectedStateRevision !== undefined &&
        input.expectedStateRevision !== stateRevision
        ? failure('CONFLICT', `Expected state revision ${input.expectedStateRevision}, found ${stateRevision}.`)
        : undefined;
      // Publishing checks the subject's baseline before reporting a stale page.
      const result = staleView && operation !== 'publishRevision' ? staleView : action(staleView);
      if (!result.ok) {
        this.database.exec('ROLLBACK');
        return result;
      }

      let nextStateRevision = stateRevision;
      if (result.changed) {
        nextStateRevision += 1;
        this.database.prepare(
          'UPDATE meta SET state_rev = ? WHERE singleton = 1'
        ).run(nextStateRevision);
      }
      this.database.prepare(`
        INSERT INTO commands (request_id, operation, input_hash, result_ref)
        VALUES (?, ?, ?, ?)
      `).run(input.requestId, operation, hash, result.resultRef);
      this.database.exec('COMMIT');
      return {
        ok: true,
        data: result.resultRef,
        stateRevision: nextStateRevision,
        replayed: false
      };
    } catch (error) {
      rollback(this.database);
      return failure(mapErrorCode(error), error);
    }
  }

  private read<T>(reader: (revision: number) => T): StorageResult<T> {
    if (this.closed) return failure('STORAGE_UNAVAILABLE', 'Store is closed.');
    try {
      this.database.exec('BEGIN');
      const stateRevision = this.currentStateRevision();
      const data = reader(stateRevision);
      this.database.exec('COMMIT');
      return { ok: true, data, stateRevision, replayed: false };
    } catch (error) {
      rollback(this.database);
      return failure(mapErrorCode(error), error);
    }
  }

  private currentStateRevision(): number {
    const row = this.database.prepare(`
      SELECT project_id, state_rev, user_version
      FROM meta, pragma_user_version WHERE singleton = 1
    `).get();
    if (!row || !Number.isSafeInteger(row.state_rev)) {
      throw storeFailure('SCHEMA_UNKNOWN', 'Invalid project metadata.');
    }
    if (row.user_version !== SCHEMA_VERSION) {
      throw storeFailure('SCHEMA_UNSUPPORTED', 'Database version changed. Reopen the project.');
    }
    if (row.project_id !== this.projectId) {
      throw storeFailure('PROJECT_MISMATCH', 'Project binding changed.');
    }
    return Number(row.state_rev);
  }

  private exists(table: 'groups' | 'sessions', id: string): boolean {
    return Boolean(this.database.prepare(
      `SELECT 1 AS found FROM ${table} WHERE id = ?`
    ).get(id));
  }

  private activeMembership(groupId: string, membershipId: string): boolean {
    return Boolean(this.database.prepare(`
      SELECT 1 AS found FROM memberships
      WHERE group_id = ? AND id = ? AND left_ms IS NULL
    `).get(groupId, membershipId));
  }

  private insertSubscriptions(
    groupId: string,
    membershipId: string,
    topics: readonly string[]
  ): void {
    const insert = this.database.prepare(`
      INSERT INTO subscriptions (group_id, member_id, topic) VALUES (?, ?, ?)
    `);
    for (const topic of topics) insert.run(groupId, membershipId, topic);
  }
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

function sessionRecord(row: Record<string, unknown>): SessionRecord {
  return {
    id: text(row.id),
    agent: text(row.agent),
    name: text(row.name),
    role: text(row.role),
    rules: text(row.rules),
    ...(row.file_label === null ? {} : { fileLabel: text(row.file_label) }),
    workNote: text(row.work_note),
    mode: mode(row.mode)
  };
}

function revisionSummary(row: Record<string, unknown>): RevisionSummary {
  return {
    groupId: text(row.group_id),
    seq: integer(row.seq),
    subject: text(row.subject),
    topic: text(row.topic),
    title: text(row.title),
    risk: integer(row.critical) === 1 ? 'critical' : 'normal',
    status: revisionStatus(row.status),
    publishedAtMs: integer(row.published_ms)
  };
}

function inboxState(row: Record<string, unknown>) {
  if (row.received_ms !== null) return 'received' as const;
  if (text(row.mode) === 'paused') return 'paused' as const;
  if (integer(row.critical) === 1 || text(row.mode) === 'confirm') {
    return 'approval' as const;
  }
  return 'ready' as const;
}

function changed(result: string): CommandAction {
  return { ok: true, resultRef: result, changed: true };
}

function unchanged(result: string): CommandAction {
  return { ok: true, resultRef: result, changed: false };
}

function invalidInput(message: string): CommandFailure {
  return { ok: false, code: 'INVALID_INPUT', message };
}

function invalidState(message: string): CommandFailure {
  return { ok: false, code: 'INVALID_STATE', message };
}

function notFound(message: string): CommandFailure {
  return { ok: false, code: 'NOT_FOUND', message };
}

function notAuthorized(message: string): CommandFailure {
  return { ok: false, code: 'NOT_AUTHORIZED', message };
}

function revisionConflict(message: string): CommandFailure {
  return { ok: false, code: 'REVISION_CONFLICT', message };
}

function failure(code: StorageErrorCode, error: unknown): CommandFailure {
  return {
    ok: false,
    code,
    message: error instanceof Error ? error.message : String(error)
  };
}

function openFailure(code: StorageErrorCode, error: unknown): OpenStoreResult {
  return {
    ok: false,
    code,
    message: error instanceof Error ? error.message : String(error)
  };
}

function mapErrorCode(error: unknown): StorageErrorCode {
  if (error instanceof Error) {
    const code = 'code' in error ? String((error as { code?: unknown }).code) : '';
    if (code === 'STORE_FAILURE') {
      return (error as { storageCode?: StorageErrorCode }).storageCode ?? 'STORAGE_IO';
    }
    if (/busy|locked/i.test(error.message)) return 'STORAGE_BUSY';
    if (/UNIQUE constraint failed/i.test(error.message)) return 'CONFLICT';
    if (/FOREIGN KEY constraint failed/i.test(error.message)) return 'NOT_AUTHORIZED';
  }
  return 'STORAGE_IO';
}

function storeFailure(code: StorageErrorCode, message: string): Error {
  const error = new Error(message) as Error & {
    code: string;
    storageCode: StorageErrorCode;
  };
  error.code = 'STORE_FAILURE';
  error.storageCode = code;
  return error;
}

function rollback(database: DatabaseSync): void {
  try {
    database.exec('ROLLBACK');
  } catch {
    // Preserve the original command error.
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nullableText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : text(value);
}

function integer(value: unknown): number {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : 0;
}

function mode(value: unknown): ReceiveMode {
  return isReceiveMode(value) ? value : 'confirm';
}

function revisionStatus(value: unknown): RevisionStatus {
  return value === 'active' ||
    value === 'review' ||
    value === 'replaced' ||
    value === 'withdrawn'
    ? value
    : 'withdrawn';
}
