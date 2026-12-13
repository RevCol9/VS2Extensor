import { mkdirSync, writeFileSync } from 'node:fs';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { validateGroupSwitch } from '../domain/membership';
import { validateRevisionIntent } from '../domain/revisions';
import type { ReceiveMode, RevisionStatus, Risk } from '../domain/types';
import { commandHash, resultRef } from './command';
import { runMigrations } from './migrations';
import { ensureCollaborationStorage } from './paths';
import type {
  GroupRecord,
  InboxPage,
  MemberSummary,
  RevisionDetail,
  RevisionSummary,
  SessionRecord,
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
    database.exec(`
      PRAGMA busy_timeout = ${Math.max(1, options.busyTimeoutMs ?? 1_000)};
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
    `);
    const foreignKeys = database.prepare('PRAGMA foreign_keys').get() as
      { foreign_keys?: unknown } | undefined;
    if (Number(foreignKeys?.foreign_keys) !== 1) {
      database.close();
      return openFailure('STORAGE_UNAVAILABLE', new Error(
        'SQLite foreign keys are disabled.'
      ));
    }

    const migration = runMigrations(database, options.projectId, {
      backup(currentVersion) {
        const backupDirectory = `${storagePath.projectDirectory}/backups`;
        mkdirSync(backupDirectory, { recursive: true });
        const serializable = database as DatabaseSync & {
          serialize(): Uint8Array;
        };
        writeFileSync(
          `${backupDirectory}/state-v${currentVersion}-${Date.now()}.sqlite`,
          serializable.serialize()
        );
      }
    });
    if (!migration.ok) {
      database.close();
      return migration;
    }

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
    return this.read(() => this.currentStateRevision());
  }

  hasCommand(requestId: string): StorageResult<boolean> {
    if (!isOpaqueId(requestId)) return invalidInput('Invalid request id.');
    return this.read(() => Boolean(this.database.prepare(
      'SELECT 1 FROM commands WHERE request_id = ?'
    ).get(requestId)));
  }

  listGroups(): StorageResult<GroupRecord[]> {
    return this.read(() => this.database.prepare(
      'SELECT id, name FROM groups ORDER BY name, id'
    ).all().map(row => ({
      id: text(row.id),
      name: text(row.name)
    })));
  }

  listMembers(groupId: string): StorageResult<MemberSummary[]> {
    return this.read(() => this.database.prepare(`
      SELECT m.group_id, m.id, m.session_id, m.joined_ms,
        s.agent, s.name, s.role, s.mode
      FROM memberships m
      JOIN sessions s ON s.id = m.session_id
      WHERE m.group_id = ? AND m.left_ms IS NULL
      ORDER BY s.name, m.id
    `).all(groupId).map(row => ({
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

  getSession(sessionId: string): StorageResult<SessionRecord> {
    return this.read(() => {
      const row = this.database.prepare(`
        SELECT id, agent, name, role, rules, file_label, work_note, mode
        FROM sessions WHERE id = ?
      `).get(sessionId);
      if (!row) throw storeFailure('NOT_FOUND', 'Session not found.');
      return sessionRecord(row);
    });
  }

  createGroup(input: CreateGroupInput): StorageResult<string> {
    const name = normalizeLabel(input.name, 32);
    return this.executeCommand(
      input,
      'createGroup',
      { id: input.id, name },
      () => {
        if (!isOpaqueId(input.id)) return invalidInput('Invalid group id.');
        if (!name) return invalidInput('Group name is required.');
        this.database.prepare('INSERT INTO groups (id, name) VALUES (?, ?)')
          .run(input.id, name);
        return changed(resultRef([input.id]));
      }
    );
  }

  createSession(input: CreateSessionInput): StorageResult<string> {
    const values = normalizeSessionInput(input);
    return this.executeCommand(
      input,
      'createSession',
      { id: input.id, ...values },
      () => {
        if (!isOpaqueId(input.id)) return invalidInput('Invalid session id.');
        if (!values.agent || !values.name || !values.role) {
          return invalidInput('Agent, name, and role are required.');
        }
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
    return this.executeCommand(
      input,
      'saveProfile',
      { id: input.id, ...normalized },
      () => {
        if (!isOpaqueId(input.id)) return invalidInput('Invalid session id.');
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
          !isOpaqueId(input.groupId) ||
          !isOpaqueId(input.sessionId) ||
          !isOpaqueId(input.membershipId) ||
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
    const subject = normalizeLabel(input.subject, 128);
    const topic = normalizeLabel(input.topic, 64);
    const title = normalizeLabel(input.title, 120);
    const body = input.body.trim();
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
      () => {
        if (
          !subject ||
          !topic ||
          !title ||
          !body ||
          !isTimestamp(input.publishedAtMs) ||
          !isRisk(input.risk) ||
          (input.status !== 'active' && input.status !== 'review')
        ) {
          return invalidInput('Invalid revision data.');
        }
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
        if (!seqs.length || !isTimestamp(input.receivedAtMs)) {
          return invalidInput('Receipt data is required.');
        }
        if (!this.activeMembership(input.groupId, input.membershipId)) {
          return notAuthorized('Active membership not found.');
        }

        let changedReceipt = false;
        for (const seq of seqs) {
          const revision = this.database.prepare(`
            SELECT r.status, r.author_member, r.topic
            FROM revisions r
            WHERE r.group_id = ? AND r.seq = ?
          `).get(input.groupId, seq);
          if (!revision || revisionStatus(revision.status) !== 'active') {
            return notAuthorized('Revision is not currently deliverable.');
          }
          if (nullableText(revision.author_member) === input.membershipId) {
            return notAuthorized('Authors cannot confirm their own revision.');
          }
          const subscribed = this.database.prepare(`
            SELECT 1 AS found FROM subscriptions
            WHERE group_id = ? AND member_id = ? AND topic = ?
          `).get(input.groupId, input.membershipId, text(revision.topic));
          if (!subscribed) {
            return notAuthorized('Membership is not subscribed to this topic.');
          }

          const insert = this.database.prepare(`
            INSERT OR IGNORE INTO receipts (group_id, member_id, seq, received_ms)
            VALUES (?, ?, ?, ?)
          `).run(input.groupId, input.membershipId, seq, input.receivedAtMs);
          changedReceipt ||= Number(insert.changes) === 1;
        }

        return changedReceipt
          ? changed(resultRef([input.groupId, input.membershipId, seqs]))
          : unchanged(resultRef([input.groupId, input.membershipId, seqs]));
      }
    );
  }

  projectInbox(
    groupId: string,
    membershipId: string,
    beforeSeq?: number,
    limit = 30
  ): StorageResult<InboxPage> {
    return this.read(() => {
      const boundLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
      if (!this.activeMembership(groupId, membershipId)) {
        throw storeFailure('NOT_FOUND', 'Active membership not found.');
      }

      const where = `
        m.group_id = ? AND m.id = ? AND m.left_ms IS NULL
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
        FROM memberships m
        JOIN sessions s ON s.id = m.session_id
        JOIN revisions r ON r.group_id = m.group_id
        JOIN subscriptions t ON t.group_id = m.group_id
          AND t.member_id = m.id AND t.topic = r.topic
        LEFT JOIN receipts rc ON rc.group_id = m.group_id
          AND rc.member_id = m.id AND rc.seq = r.seq
        WHERE ${where}
      `).get(groupId, membershipId);

      const filters = beforeSeq && isSequence(beforeSeq)
        ? { sql: 'AND r.seq < ?', values: [groupId, membershipId, beforeSeq, boundLimit] }
        : { sql: '', values: [groupId, membershipId, boundLimit] };
      const rows = this.database.prepare(`
        SELECT r.seq, r.title, r.critical, s.mode, rc.received_ms
        FROM memberships m
        JOIN sessions s ON s.id = m.session_id
        JOIN revisions r ON r.group_id = m.group_id
        JOIN subscriptions t ON t.group_id = m.group_id
          AND t.member_id = m.id AND t.topic = r.topic
        LEFT JOIN receipts rc ON rc.group_id = m.group_id
          AND rc.member_id = m.id AND rc.seq = r.seq
        WHERE ${where} ${filters.sql}
        ORDER BY r.seq DESC
        LIMIT ?
      `).all(...filters.values as SQLInputValue[]);

      const items = rows.map(row => ({
        seq: integer(row.seq),
        title: text(row.title),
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
        ...(items.length === boundLimit ? { nextCursor: items.at(-1)?.seq } : {})
      };
    });
  }

  listRevisions(
    groupId: string,
    beforeSeq?: number,
    limit = 30
  ): StorageResult<RevisionSummary[]> {
    return this.read(() => {
      const boundLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
      const rows = beforeSeq && isSequence(beforeSeq)
        ? this.database.prepare(`
          SELECT group_id, seq, subject, topic, title, critical, status, published_ms
          FROM revisions WHERE group_id = ? AND seq < ?
          ORDER BY seq DESC LIMIT ?
        `).all(groupId, beforeSeq, boundLimit)
        : this.database.prepare(`
          SELECT group_id, seq, subject, topic, title, critical, status, published_ms
          FROM revisions WHERE group_id = ?
          ORDER BY seq DESC LIMIT ?
        `).all(groupId, boundLimit);
      return rows.map(revisionSummary);
    });
  }

  getRevision(groupId: string, seq: number): StorageResult<RevisionDetail> {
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
    action: () => CommandStep
  ): StorageResult<string> {
    if (!isOpaqueId(input.requestId)) {
      return failure('INVALID_INPUT', 'Request id is required.');
    }
    const hash = commandHash(operation, businessInput);

    try {
      this.database.exec('BEGIN IMMEDIATE');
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
          stateRevision: this.currentStateRevision(),
          replayed: true
        };
      }

      const stateRevision = this.currentStateRevision();
      if (
        input.expectedStateRevision !== undefined &&
        input.expectedStateRevision !== stateRevision
      ) {
        this.database.exec('ROLLBACK');
        return failure(
          'CONFLICT',
          `Expected state revision ${input.expectedStateRevision}, found ${stateRevision}.`
        );
      }

      const result = action();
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

  private read<T>(reader: () => T): StorageResult<T> {
    if (this.closed) return failure('STORAGE_UNAVAILABLE', 'Store is closed.');
    try {
      return {
        ok: true,
        data: reader(),
        stateRevision: this.currentStateRevision(),
        replayed: false
      };
    } catch (error) {
      return failure(mapErrorCode(error), error);
    }
  }

  private currentStateRevision(): number {
    const row = this.database.prepare(
      'SELECT state_rev FROM meta WHERE singleton = 1'
    ).get();
    if (!row) throw storeFailure('SCHEMA_UNKNOWN', 'Metadata row is missing.');
    return integer(row.state_rev);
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

function normalizeSessionInput(input: CreateSessionInput) {
  return {
    agent: normalizeLabel(input.agent, 64),
    name: normalizeLabel(input.name, 64),
    role: normalizeLabel(input.role, 64),
    rules: '',
    workNote: '',
    mode: isReceiveMode(input.mode) ? input.mode : 'confirm' as const
  };
}

function normalizeProfileInput(input: SaveProfileInput) {
  return {
    ...(input.name === undefined
      ? {}
      : { name: normalizeLabel(input.name, 64) }),
    ...(input.role === undefined
      ? {}
      : { role: normalizeLabel(input.role, 64) }),
    ...(input.rules === undefined
      ? {}
      : { rules: limitText(input.rules, 4_000) }),
    ...(input.fileLabel === undefined
      ? {}
      : { fileLabel: input.fileLabel === null
        ? null
        : normalizeLabel(input.fileLabel, 80) }),
    ...(input.workNote === undefined
      ? {}
      : { workNote: limitText(input.workNote, 8_000) }),
    ...(input.mode === undefined
      ? {}
      : { mode: input.mode })
  };
}

function normalizeTopics(topics: readonly string[]): string[] {
  return [...new Set(topics.map(topic => normalizeLabel(topic, 64)).filter(Boolean))]
    .sort();
}

function normalizeSequences(seqs: readonly number[]): number[] {
  return [...new Set(seqs.filter(isSequence))].sort((left, right) => left - right);
}

function normalizeLabel(value: string, maximum: number): string {
  return typeof value === 'string'
    ? value.normalize('NFC').trim().slice(0, maximum)
    : '';
}

function limitText(value: string, maximum: number): string {
  return typeof value === 'string' ? value.normalize('NFC').slice(0, maximum) : '';
}

function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z0-9._:-]+$/.test(value);
}

function isTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isSequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isReceiveMode(value: unknown): value is ReceiveMode {
  return value === 'confirm' || value === 'auto' || value === 'paused';
}

function isRisk(value: unknown): value is Risk {
  return value === 'normal' || value === 'critical';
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

function failure<T>(code: StorageErrorCode, error: unknown): StorageResult<T> {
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
