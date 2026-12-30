import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { commandHash, type CommandTime } from './command';
import { runMigrations, SCHEMA_VERSION } from './migrations';
import { backupProject, ensureCollaborationStorage } from './paths';
import {
  failure,
  invalidInput,
  mapErrorCode,
  rollback,
  storeFailure,
  text,
  type CommandFailure,
  type CommandInput,
  type CommandStep,
  type StoreContext
} from './store-helpers';
import * as approvals from './store-approvals';
import { runPull, type PullCommand } from './store-pull';
import * as bindings from './store-bindings';
import * as history from './store-history';
import * as proposals from './store-proposals';
import * as contextStore from './store-context';
import { savePreCompact, type SavePreCompactInput } from './store-precompact';
import { isRestoreCommand, runNativeRestore, type RestoreCommand } from './store-native-restore';
import * as members from './store-members';
import { getPendingPage, type PendingPage } from './store-pending';
import * as revisions from './store-revisions';
import { getRevisionDiff, type RevisionDiffQuery } from './store-diff';
import { getRevisionGraph, type RevisionGraphQuery, getRevisionImpact, type RevisionImpactQuery } from './store-graph';
import { getRevisionLabels, type RevisionLabelsQuery, saveRevisionLabels, type SaveRevisionLabelsInput } from './store-labels';
import { previewMemoryTransfer, type MemoryTransferQuery, importMemory, type ImportMemoryInput } from './store-transfer';
import { searchRevisions, type RevisionSearchPage, type RevisionSearchQuery } from './store-search';
import * as timeline from './store-timeline';
import type {
  DeliverableBatch,
  GroupOverviewPage,
  GroupRecord,
  InboxPage,
  MemberSummary,
  OverviewPage,
  OverviewQuery,
  RestoreBundle,
  RestoreScope,
  RevisionDetail,
  RevisionSummary,
  SessionContextState,
  SessionDetail,
  SessionPage,
  SessionRecord,
  SessionSummary,
  StorageErrorCode,
  StorageResult
} from './types';
import { isOpaqueId, isTimestamp, type NameCursor, type PendingQuery, type ReceiptCursor } from './validation';

export type {
  CreateGroupInput,
  CreateSessionInput,
  DeleteGroupInput,
  DeleteSessionInput,
  JoinGroupInput,
  MembershipCommandInput,
  RenameGroupInput,
  SaveProfileInput,
  SetSubscriptionsInput,
  SwitchGroupInput
} from './store-members';
export type {
  ConfirmReceiptsInput,
  PublishRevisionInput,
  RevisionCommandInput
} from './store-revisions';
export type {
  RecordCompactionEventInput,
  RecordRestoreResultInput,
  SaveSessionBlockersInput
} from './store-context';

export type SqliteLoader = () => Promise<typeof import('node:sqlite')>;
export type { SavePreCompactInput };

export interface OpenStoreOptions {
  dataRoot: string;
  projectId: string;
  busyTimeoutMs?: number;
  sqliteLoader?: SqliteLoader;
}

export type OpenStoreResult =
  | { ok: true; store: CollaborationStore }
  | { ok: false; code: StorageErrorCode; message: string };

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
    return failure('INVALID_INPUT', 'Invalid busy timeout.');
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
    return failure('STORAGE_UNAVAILABLE', error);
  }

  let database: DatabaseSync | undefined;
  try {
    // Opening SQLite can discard a recoverable WAL. Check after the asynchronous loader.
    const wal = lstatSync(storagePath.databasePath + '-wal', { throwIfNoEntry: false });
    if (wal && !wal.isFile()) return failure('INVALID_DATA_ROOT', 'WAL path must be a regular file.');
    if (wal?.size && !lstatSync(storagePath.databasePath, { throwIfNoEntry: false })?.size) {
      return failure('STORAGE_IO',
        'Missing or empty state.sqlite with a non-empty WAL. Restore the matching database before reopening.');
    }
    database = new sqlite.DatabaseSync(storagePath.databasePath, {
      enableForeignKeyConstraints: true
    });
    // A competing opener holds BEGIN IMMEDIATE across backup and schema checks.
    // Wait for that transaction in SQLite, without replaying migration side effects.
    const migrationTimeout = options.busyTimeoutMs ?? 8_000;
    database.exec(`PRAGMA busy_timeout = ${migrationTimeout}`);
    const foreignKeys = database.prepare('PRAGMA foreign_keys').get() as
      { foreign_keys?: unknown } | undefined;
    if (Number(foreignKeys?.foreign_keys) !== 1) {
      database.close();
      return failure('STORAGE_UNAVAILABLE', new Error('SQLite foreign keys are disabled.'));
    }

    const migration = runMigrations(database, options.projectId, {
      backup: version => backupProject(sqlite.DatabaseSync, storagePath, version)
    });
    if (!migration.ok) {
      database.close();
      return migration;
    }

    if (migrationTimeout !== timeout) database.exec(`PRAGMA busy_timeout = ${timeout}`);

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
      store: new CollaborationStore(database, options.projectId, storagePath.databasePath)
    };
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Keep the original open error.
    }
    return failure(mapErrorCode(error), error);
  }
}

export class CollaborationStore {
  private closed = false;
  private readonly ctx: StoreContext;

  constructor(
    private readonly database: DatabaseSync,
    readonly projectId: string,
    readonly databasePath: string
  ) {
    this.ctx = {
      // Reopening this database in any window requires a new live proposal grant.
      storeId: randomUUID(),
      database,
      read: reader => this.read(reader),
      executeCommand: (input, operation, businessInput, action, actor) =>
        this.executeCommand(input, operation, businessInput, action, actor),
      exists: (table, id) => this.exists(table, id),
      activeMembership: (groupId, membershipId) => this.activeMembership(groupId, membershipId),
      insertSubscriptions: (groupId, membershipId, topics) =>
        this.insertSubscriptions(groupId, membershipId, topics)
    };
  }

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
      "SELECT 1 FROM commands WHERE actor_id = 'manager' AND request_id = ?"
    ).get(requestId)));
  }

  approveContext(input: approvals.ApproveContextInput) {
    return approvals.approveContext(this.ctx, input);
  }

  revokeApproval(input: approvals.RevokeApprovalInput) {
    return approvals.revokeApproval(this.ctx, input);
  }

  // Internal policy gate only. No Agent-facing or Webview route accepts a caller identity.
  authorizedContext(actor: approvals.VerifiedTarget, query: approvals.TargetQuery) {
    return approvals.authorizedContext(this.ctx, this.projectId, actor, query);
  }

  getBinding(sessionId: string) {
    return bindings.getBinding(this.ctx, sessionId);
  }

  getHistoryProfiles(sources: bindings.NativeSource[]) {
    return history.getHistoryProfiles(this.ctx, sources);
  }

  joinHistory(input: history.JoinHistoryInput) {
    return history.joinHistory(this.ctx, input);
  }

  unlinkHistory(input: history.UnlinkHistoryInput) {
    return history.unlinkHistory(this.ctx, input);
  }

  getRevisionHead(groupId: string, subject: string, sessionId: string, membershipId: string, source: bindings.NativeSource) {
    return revisions.getRevisionHead(this.ctx, groupId, subject, sessionId, membershipId, source);
  }

  getPullOwners(bindingIds: string[]) {
    return bindings.getPullOwners(this.ctx, bindingIds);
  }

  listProposals(sessionId: string, membershipId: string) {
    return this.read(() => proposals.listProposals(this.ctx, sessionId, membershipId));
  }

  // Private writes share the transaction lock with membership and binding changes.
  // Their event ledger is separate from commands and the shared state revision.
  submitProposal(input: proposals.SubmitProposalInput) {
    return this.read(() => proposals.submitProposal(this.ctx, input), true);
  }

  submitDecision(input: proposals.SubmitDecisionInput) {
    return this.read(() => proposals.submitDecision(this.ctx, input), true);
  }

  dismissProposal(input: proposals.DismissProposalInput) {
    return this.read(revision => proposals.dismissProposal(this.ctx, revision, input), true);
  }

  bindSession(input: bindings.BindSessionInput) {
    return bindings.bindSession(this.ctx, input);
  }

  revokeBinding(input: bindings.RevokeBindingInput, bindingActor?: string) {
    return bindings.revokeBinding(this.ctx, input, bindingActor);
  }

  getOverviewPage(query: OverviewQuery, expectedStateRevision?: number): StorageResult<OverviewPage> {
    return revisions.getOverviewPage(this.ctx, query, expectedStateRevision);
  }

  listGroups(after?: NameCursor, limit = 30): StorageResult<GroupRecord[]> {
    return members.listGroups(this.ctx, after, limit);
  }

  listMembers(groupId: string, after?: NameCursor, limit = 30): StorageResult<MemberSummary[]> {
    return members.listMembers(this.ctx, groupId, after, limit);
  }

  listIndependentSessions(after?: NameCursor, limit = 30): StorageResult<SessionSummary[]> {
    return members.listIndependentSessions(this.ctx, after, limit);
  }

  getSession(sessionId: string): StorageResult<SessionRecord> {
    return members.getSession(this.ctx, sessionId);
  }

  getSessionDetail(sessionId: string): StorageResult<SessionDetail> {
    return members.getSessionDetail(this.ctx, sessionId);
  }

  getSessionPage(sessionId: string, beforeSeq?: number, limit?: number, pendingOnly = false): StorageResult<SessionPage> {
    return contextStore.getSessionPage(this.ctx, sessionId, beforeSeq, limit, pendingOnly);
  }

  createGroup(input: members.CreateGroupInput): StorageResult<string> {
    return members.createGroup(this.ctx, input);
  }

  renameGroup(input: members.RenameGroupInput): StorageResult<string> {
    return members.renameGroup(this.ctx, input);
  }

  deleteGroup(input: members.DeleteGroupInput): StorageResult<string> {
    return members.deleteGroup(this.ctx, input);
  }

  deleteSession(input: members.DeleteSessionInput): StorageResult<string> {
    return members.deleteSession(this.ctx, input);
  }

  createSession(input: members.CreateSessionInput): StorageResult<string> {
    return members.createSession(this.ctx, input);
  }

  saveProfile(input: members.SaveProfileInput): StorageResult<string> {
    return members.saveProfile(this.ctx, input);
  }

  joinGroup(input: members.JoinGroupInput): StorageResult<string> {
    return members.joinGroup(this.ctx, input);
  }

  switchGroup(input: members.SwitchGroupInput): StorageResult<string> {
    return members.switchGroup(this.ctx, input);
  }

  leaveGroup(input: members.MembershipCommandInput & { leftAtMs: CommandTime }): StorageResult<string> {
    return members.leaveGroup(this.ctx, input);
  }

  setSubscriptions(input: members.SetSubscriptionsInput): StorageResult<string> {
    return members.setSubscriptions(this.ctx, input);
  }

  publishRevision(input: revisions.PublishRevisionInput): StorageResult<string> {
    return revisions.publishRevision(this.ctx, input);
  }

  withdrawRevision(input: revisions.RevisionCommandInput): StorageResult<string> {
    return revisions.withdrawRevision(this.ctx, input);
  }

  deleteRevisionContent(input: revisions.RevisionCommandInput): StorageResult<string> {
    return revisions.deleteRevisionContent(this.ctx, input);
  }

  confirmReceipts(input: revisions.ConfirmReceiptsInput): StorageResult<string> {
    return revisions.confirmReceipts(this.ctx, input);
  }

  projectInbox(
    groupId: string,
    membershipId: string,
    beforeSeq?: number,
    limit = 30
  ): StorageResult<InboxPage> {
    return revisions.projectInbox(this.ctx, groupId, membershipId, beforeSeq, limit);
  }

  projectGroupOverview(
    groupId: string,
    after?: NameCursor,
    limit = 30
  ): StorageResult<GroupOverviewPage> {
    return revisions.projectGroupOverview(this.ctx, groupId, after, limit);
  }

  listRevisions(
    groupId: string,
    beforeSeq?: number,
    limit = 30
  ): StorageResult<RevisionSummary[]> {
    return revisions.listRevisions(this.ctx, groupId, beforeSeq, limit);
  }

  getRevisionDiff(input: RevisionDiffQuery) {
    return getRevisionDiff(this.ctx, input);
  }

  getRevisionGraph(input: RevisionGraphQuery) {
    return getRevisionGraph(this.ctx, input);
  }

  getRevisionImpact(input: RevisionImpactQuery) {
    return getRevisionImpact(this.ctx, input);
  }

  getRevisionLabels(input: RevisionLabelsQuery) {
    return getRevisionLabels(this.ctx, input);
  }

  previewMemoryTransfer(input: MemoryTransferQuery) {
    return previewMemoryTransfer(this.ctx, input);
  }

  saveRevisionLabels(input: SaveRevisionLabelsInput) {
    return saveRevisionLabels(this.ctx, input);
  }

  importMemory(input: ImportMemoryInput) {
    return importMemory(this.ctx, input);
  }

  searchRevisions(query: RevisionSearchQuery): StorageResult<RevisionSearchPage> {
    return searchRevisions(this.ctx, query);
  }

  getRevision(groupId: string, seq: number, after?: NameCursor, limit = 30): StorageResult<RevisionDetail> {
    return revisions.getRevision(this.ctx, groupId, seq, after, limit);
  }

  getPendingPage(query: PendingQuery): StorageResult<PendingPage> {
    return getPendingPage(this.ctx, query);
  }

  getRevisionTimeline(
    groupId: string, seq: number, expectedStateRevision: number, beforeSeq?: number, limit?: number
  ): StorageResult<timeline.RevisionTimelinePage> {
    return timeline.getRevisionTimeline(this.ctx, groupId, seq, expectedStateRevision, beforeSeq, limit);
  }

  getRevisionReceipts(
    groupId: string, seq: number, expectedStateRevision: number, after?: ReceiptCursor, limit?: number
  ): StorageResult<timeline.RevisionReceiptPage> {
    return timeline.getRevisionReceipts(this.ctx, groupId, seq, expectedStateRevision, after, limit);
  }

  getDeliverableRevisions(
    groupId: string,
    membershipId: string,
    seqs: readonly number[]
  ): StorageResult<DeliverableBatch> {
    return revisions.getDeliverableRevisions(this.ctx, groupId, membershipId, seqs);
  }

  getSessionContextState(sessionId: string): StorageResult<SessionContextState> {
    return contextStore.getSessionContextState(this.ctx, sessionId);
  }

  getRestoreBundle(sessionId: string, targetSessionId?: string, scope?: RestoreScope & { skipRevisions?: boolean }): StorageResult<RestoreBundle> {
    return contextStore.getRestoreBundle(this.ctx, sessionId, targetSessionId, scope);
  }

  recordCompactionEvent(input: contextStore.RecordCompactionEventInput): StorageResult<string> {
    return contextStore.recordCompactionEvent(this.ctx, input);
  }

  savePreCompact(input: SavePreCompactInput) {
    return savePreCompact(this.ctx, input);
  }

  nativeRestore(input: RestoreCommand): StorageResult<ReturnType<typeof runNativeRestore>> {
    if (!isRestoreCommand(input)) return invalidInput('Invalid restore command.');
    if (input.action === 'complete') {
      const { sessionId, bindingId, key } = input;
      const result = contextStore.recordCompactionEvent(this.ctx, {
        requestId: 'post:' + key, sessionId, eventId: key, source: 'PostCompact',
        outcome: 'completed', occurredAtMs: 'now'
      }, bindingId);
      return result.ok ? { ...result, data: true } : result;
    }
    return this.read(revision => runNativeRestore(this.ctx, this.projectId, revision, input), true);
  }

  saveSessionBlockers(input: contextStore.SaveSessionBlockersInput): StorageResult<string> {
    return contextStore.saveSessionBlockers(this.ctx, input);
  }

  recordRestoreResult(input: contextStore.RecordRestoreResultInput): StorageResult<string> {
    return contextStore.recordRestoreResult(this.ctx, input);
  }

  // Only new receipts advance the project revision. Never put pull content in the replay ledger.
  pull(input: PullCommand) {
    return this.read(revision => runPull(this.ctx, this.projectId, revision, input), true);
  }

  private executeCommand(
    input: CommandInput,
    operation: string,
    businessInput: Readonly<Record<string, unknown>>,
    action: (staleView?: CommandFailure) => CommandStep,
    bindingActor?: string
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
      const actor = bindingActor === undefined ? 'manager' : 'binding:' + bindingActor;
      // Recheck native commands before replay too. Even an unsupported generation
      // can revoke its own exact binding.
      if (bindingActor !== undefined && (!isOpaqueId(bindingActor) || !this.database.prepare(`
        SELECT 1 FROM bindings b JOIN sessions s ON s.id = b.session_id
        WHERE b.id = ? AND b.session_id = ?
          ${operation === 'revokeBinding' ? '' : `AND ${bindings.supportedBinding}`}
      `).get(bindingActor, text(businessInput.sessionId)))) {
        this.database.exec('ROLLBACK');
        return failure('NOT_AUTHORIZED', 'Binding is no longer active.');
      }
      const replay = this.database.prepare(`
        SELECT operation, input_hash, result_ref
        FROM commands WHERE actor_id = ? AND request_id = ?
      `).get(actor, input.requestId);
      if (replay) {
        this.database.exec('ROLLBACK');
        if (text(replay.operation) !== operation || text(replay.input_hash) !== hash) {
          return failure('IDEMPOTENCY_MISMATCH', 'Request id already belongs to a different command.');
        }
        return { ok: true, data: text(replay.result_ref), stateRevision, replayed: true };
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
        this.database.prepare('UPDATE meta SET state_rev = ? WHERE singleton = 1').run(nextStateRevision);
      }
      this.database.prepare(`
        INSERT INTO commands (actor_id, request_id, operation, input_hash, result_ref)
        VALUES (?, ?, ?, ?, ?)
      `).run(actor, input.requestId, operation, hash, result.resultRef);
      this.database.exec('COMMIT');
      return { ok: true, data: result.resultRef, stateRevision: nextStateRevision, replayed: false };
    } catch (error) {
      rollback(this.database);
      return failure(mapErrorCode(error), error);
    }
  }

  private read<T>(reader: (revision: number) => T, write = false): StorageResult<T> {
    if (this.closed) return failure('STORAGE_UNAVAILABLE', 'Store is closed.');
    try {
      this.database.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      const before = this.currentStateRevision();
      const data = reader(before);
      const stateRevision = write ? this.currentStateRevision() : before;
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
    return Boolean(this.database.prepare(`SELECT 1 AS found FROM ${table} WHERE id = ?`).get(id));
  }

  private activeMembership(groupId: string, membershipId: string): boolean {
    return Boolean(this.database.prepare(`
      SELECT 1 AS found FROM memberships
      WHERE group_id = ? AND id = ? AND left_ms IS NULL
    `).get(groupId, membershipId));
  }

  private insertSubscriptions(groupId: string, membershipId: string, topics: readonly string[]): void {
    const insert = this.database.prepare(
      'INSERT INTO subscriptions (group_id, member_id, topic) VALUES (?, ?, ?)'
    );
    for (const topic of topics) insert.run(groupId, membershipId, topic);
  }
}
