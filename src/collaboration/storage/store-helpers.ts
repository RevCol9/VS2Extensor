import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import type { ReceiveMode, RevisionStatus } from '../domain/types';
import { isReceiveMode } from './validation';
import type {
  RevisionSummary,
  SessionRecord,
  StorageErrorCode,
  StorageResult
} from './types';

// Early Node 22 iterators can lose their statement to GC between rows.
// Keep it alive for the iterator's lifetime without materializing the result.
const statements = new WeakMap<object, StatementSync>();
export function iterateRows(statement: StatementSync, ...args: SQLInputValue[]) {
  const rows = statement.iterate(...args);
  statements.set(rows, statement);
  return rows;
}

export interface CommandInput {
  requestId: string;
  expectedStateRevision?: number;
}

export interface CommandAction {
  ok: true;
  resultRef: string;
  changed: boolean;
}

export type CommandFailure = {
  ok: false;
  code: StorageErrorCode;
  message: string;
};

export type CommandStep = CommandAction | CommandFailure;

export interface StoreContext {
  readonly storeId: string;
  readonly database: DatabaseSync;
  read<T>(reader: (revision: number) => T): StorageResult<T>;
  executeCommand(
    input: CommandInput,
    operation: string,
    businessInput: Readonly<Record<string, unknown>>,
    action: (staleView?: CommandFailure) => CommandStep,
    bindingActor?: string
  ): StorageResult<string>;
  exists(table: 'groups' | 'sessions', id: string): boolean;
  activeMembership(groupId: string, membershipId: string): boolean;
  insertSubscriptions(groupId: string, membershipId: string, topics: readonly string[]): void;
}

export function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

export function sessionRecord(row: Record<string, unknown>): SessionRecord {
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

// Match the timeline's source visibility. Rejoining creates a different membership.
export const visibleAuthorJoin = `
  LEFT JOIN subscriptions author_sub ON author_sub.group_id = r.group_id
    AND author_sub.member_id = r.author_member AND author_sub.topic = r.topic
  LEFT JOIN memberships am ON am.group_id = author_sub.group_id
    AND am.id = author_sub.member_id AND am.left_ms IS NULL
  LEFT JOIN sessions author_s ON author_s.id = am.session_id`;

// Use the revision's own group and sequence inside the caller's read transaction.
export const prerequisiteColumn = `(
  SELECT json_group_array(d.required_seq) FROM revision_dependencies d
  WHERE d.group_id = r.group_id AND d.seq = r.seq
) AS required_seqs`;

export function prerequisiteFields(row: Record<string, unknown>): { requiresSeqs?: number[] } {
  const requiresSeqs: number[] = JSON.parse(text(row.required_seqs));
  return requiresSeqs.length ? { requiresSeqs: requiresSeqs.sort((a, b) => a - b) } : {};
}

export function revisionSummary(row: Record<string, unknown>): RevisionSummary {
  const links: (number | null)[] = JSON.parse(text(row.required_seqs));
  const requiresSeqs = links.filter((seq): seq is number => seq !== null).sort((a, b) => a - b);
  return {
    ...revisionFields(row),
    ...(requiresSeqs.length && { requiresSeqs }),
    ...(requiresSeqs.length !== links.length && { unavailableLinks: true })
  };
}

export function revisionFields(row: Record<string, unknown>): Omit<RevisionSummary, 'requiresSeqs'> {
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

export function inboxState(row: Record<string, unknown>) {
  if (row.received_ms !== null) return 'received' as const;
  if (text(row.mode) === 'paused') return 'paused' as const;
  if (row.prerequisite_check === 'unavailable' || row.prerequisite_check === 'overflow') return 'blocked' as const;
  if (integer(row.critical) === 1 || text(row.mode) === 'confirm') {
    return 'approval' as const;
  }
  return 'ready' as const;
}

export function changed(result: string): CommandAction {
  return { ok: true, resultRef: result, changed: true };
}

export function unchanged(result: string): CommandAction {
  return { ok: true, resultRef: result, changed: false };
}

export function invalidInput(message: string): CommandFailure {
  return { ok: false, code: 'INVALID_INPUT', message };
}

export function invalidState(message: string): CommandFailure {
  return { ok: false, code: 'INVALID_STATE', message };
}

export function notFound(message: string): CommandFailure {
  return { ok: false, code: 'NOT_FOUND', message };
}

export function notAuthorized(message: string): CommandFailure {
  return { ok: false, code: 'NOT_AUTHORIZED', message };
}

export function revisionConflict(message: string): CommandFailure {
  return { ok: false, code: 'REVISION_CONFLICT', message };
}

export function failure(code: StorageErrorCode, error: unknown): CommandFailure {
  return {
    ok: false,
    code,
    message: error instanceof Error ? error.message : String(error)
  };
}

export function mapErrorCode(error: unknown): StorageErrorCode {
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

export function storeFailure(code: StorageErrorCode, message: string): Error {
  const error = new Error(message) as Error & {
    code: string;
    storageCode: StorageErrorCode;
  };
  error.code = 'STORE_FAILURE';
  error.storageCode = code;
  return error;
}

export function rollback(database: DatabaseSync): void {
  try {
    database.exec('ROLLBACK');
  } catch {
    // Preserve the original command error.
  }
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function nullableText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : text(value);
}

export function integer(value: unknown): number {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : 0;
}

export function mode(value: unknown): ReceiveMode {
  return isReceiveMode(value) ? value : 'confirm';
}

export function revisionStatus(value: unknown): RevisionStatus {
  return value === 'active' ||
    value === 'review' ||
    value === 'replaced' ||
    value === 'withdrawn'
    ? value
    : 'withdrawn';
}
