import type { Risk } from '../domain/types';
import { redactCredentials } from '../host/sanitize';
import { resultRef } from './command';
import {
  changed, invalidInput, notFound, prerequisiteColumn, prerequisiteFields, revisionConflict,
  storeFailure, text, type CommandInput, type StoreContext
} from './store-helpers';
import type { StorageResult } from './types';
import { isOpaqueId, isRisk, isText, isTimestamp, isTopic, limits, normalizeLabel } from './validation';

const format = 'extensor-memory-v1';
const maxItems = 100;
// File transfers use compact UTF-8 JSON, independent of the Webview message limit.
export const maxTransferBytes = 512 * 1024;

interface TransferItem {
  subject: string;
  topic: string;
  title: string;
  body: string;
  risk: Risk;
  requires: string[];
}

export interface MemoryTransfer {
  format: typeof format;
  items: TransferItem[];
}

export interface MemoryTransferQuery {
  groupId: string;
  expectedStateRevision: number;
  document?: MemoryTransfer;
}

export interface MemoryTransferPreview {
  document: MemoryTransfer;
  conflicts: string[];
  invalid?: string;
}

export interface ImportMemoryInput extends CommandInput {
  groupId: string;
  expectedStateRevision: number;
  document: MemoryTransfer;
}

function dataField(value: object, key: string): boolean {
  const field = Object.getOwnPropertyDescriptor(value, key);
  return !!field?.enumerable && 'value' in field;
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => dataField(value, key));
}

function list(value: unknown, max: number): value is unknown[] {
  if (!Array.isArray(value) || value.length > max || Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) if (!dataField(value, String(i))) return false;
  return true;
}

function label(value: unknown, max: number): value is string {
  return isText(value, max) && value.length > 0 && normalizeLabel(value, max) === value;
}

function isItem(value: unknown): value is TransferItem {
  return fields(value, ['subject', 'topic', 'title', 'body', 'risk', 'requires']) &&
    label(value.subject, limits.subject) && label(value.title, limits.title) &&
    typeof value.topic === 'string' && isTopic(value.topic) && isRisk(value.risk) &&
    isText(value.body, limits.body) && !!value.body.trim() &&
    list(value.requires, maxItems - 1) && value.requires.every(key => label(key, limits.subject));
}

// Validate the wire shape first. Graph and content failures get a safe preview explanation.
export function isMemoryTransfer(value: unknown): value is MemoryTransfer {
  return fields(value, ['format', 'items']) && value.format === format && list(value.items, maxItems) &&
    value.items.every(isItem) && Buffer.byteLength(JSON.stringify(value)) <= maxTransferBytes;
}

export function isMemoryTransferQuery(value: unknown): value is MemoryTransferQuery {
  return (fields(value, ['groupId', 'expectedStateRevision']) ||
    (fields(value, ['groupId', 'expectedStateRevision', 'document']) && isMemoryTransfer(value.document))) &&
    isOpaqueId(value.groupId) && isTimestamp(value.expectedStateRevision);
}

export function isImportMemoryInput(value: unknown): value is ImportMemoryInput {
  return fields(value, ['requestId', 'groupId', 'expectedStateRevision', 'document']) &&
    isOpaqueId(value.requestId) && isOpaqueId(value.groupId) && isTimestamp(value.expectedStateRevision) &&
    isMemoryTransfer(value.document);
}

function blocked(invalid: string): MemoryTransferPreview {
  return { document: { format, items: [] }, conflicts: [], invalid };
}

// Never rewrite a subject or a dependency to redact it. Reject the entire document.
const localPath = /(?:^|[^\w])(?:[a-z]:[\\/]|\\\\|file:\/|~[\\/]|\.{1,2}[\\/]|\$HOME\b)|(?:^|[^\w:/])\/\/[^/\s]+\//i;
const localVariable = /(?:%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOMEPATH|TEMP|TMP)%|\$env:(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOMEPATH|TEMP|TMP)\b)/i;
const unixPath = /(?:^|[^\w/])\/(?:home|users|root|tmp|private|var|etc|opt|mnt|volumes|data|repo|work|workspaces?|projects?|srv|usr)\//i;
// Only exempt explicit HTTP route prefixes. Keep /Users, filesystem roots and the rest of the text visible.
const routePrefix = /\b(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)[ \t]+\/(?:users|data|projects|workspaces)\//g;

function unsafe(value: string): boolean {
  return localPath.test(value) || localVariable.test(value) || unixPath.test(value.replace(routePrefix, '')) ||
    redactCredentials(value).text !== value;
}

function checkContent(document: MemoryTransfer): string | undefined {
  if (!document.items.length) return '没有可转移的有效约定。';
  const index = document.items.findIndex(item => unsafe(item.subject) || unsafe(item.title) || unsafe(item.body));
  if (index >= 0) return '第 ' + (index + 1) + ' 条约定中可能含有凭据、本地路径或隐藏字符，请检查后重试。';
}

function exportGroup(ctx: StoreContext, groupId: string): MemoryTransferPreview {
  const rows = ctx.database.prepare(`
    SELECT r.seq, r.subject, r.topic, r.title, r.body, r.critical, ${prerequisiteColumn}
    FROM revisions r WHERE r.group_id = ? AND r.status = 'active' AND r.body <> ''
    ORDER BY r.seq LIMIT ?
  `).all(groupId, maxItems + 1);
  if (rows.length > maxItems) return blocked('有效约定超过 100 条，无法完整导出。');
  const subjects = new Map<number, string>();
  const document: MemoryTransfer = { format, items: [] };
  for (const row of rows) {
    const requires: string[] = [];
    // Stored edges point backwards. A newer head with the same subject cannot satisfy an old edge.
    for (const seq of prerequisiteFields(row).requiresSeqs ?? []) {
      const key = subjects.get(seq);
      if (!key) return blocked('存在缺失、已替代或已撤回的前置约定，请修复依赖后再导出。');
      requires.push(key);
    }
    const subject = text(row.subject);
    subjects.set(Number(row.seq), subject);
    document.items.push({
      subject, topic: text(row.topic), title: text(row.title), body: text(row.body),
      risk: row.critical === 1 ? 'critical' : 'normal', requires
    });
  }
  if (!isMemoryTransfer(document)) return blocked('约定格式无效或导出文档超过 512 KiB。');
  const invalid = checkContent(document);
  return invalid ? blocked(invalid) : { document, conflicts: [] };
}

function planImport(ctx: StoreContext, groupId: string, document: MemoryTransfer): MemoryTransferPreview {
  const invalid = checkContent(document);
  if (invalid) return blocked(invalid);
  const pending = new Map(document.items.map(item => [item.subject, item]));
  if (pending.size !== document.items.length) return blocked('导入文档包含重复的业务键。');
  for (const { requires } of document.items) {
    if (new Set(requires).size !== requires.length) return blocked('前置约定重复。');
    if (requires.some(key => !pending.has(key))) return blocked('导入文档缺少前置约定。');
  }

  const items: TransferItem[] = [];
  while (pending.size) {
    const before = pending.size;
    for (const [key, item] of pending) {
      if (item.requires.some(required => pending.has(required))) continue;
      items.push(item);
      pending.delete(key);
    }
    if (pending.size === before) return blocked('前置约定存在循环依赖。');
  }
  // Check the full history once per phase and keep the import order even for repeated revisions.
  const conflicts = ctx.database.prepare(`
    SELECT k.value AS subject FROM json_each(?) AS k
    WHERE EXISTS (SELECT 1 FROM revisions WHERE group_id = ? AND subject = k.value)
    ORDER BY k.key
  `).all(JSON.stringify(items.map(item => item.subject)), groupId).map(row => text(row.subject));
  return { document: { format, items }, conflicts };
}

export function previewMemoryTransfer(ctx: StoreContext, query: MemoryTransferQuery): StorageResult<MemoryTransferPreview> {
  if (!isMemoryTransferQuery(query)) return invalidInput('Invalid memory transfer query.');
  return ctx.read(revision => {
    if (revision !== query.expectedStateRevision) throw storeFailure('CONFLICT', 'Project state changed.');
    if (!ctx.exists('groups', query.groupId)) throw storeFailure('NOT_FOUND', 'Group not found.');
    return query.document ? planImport(ctx, query.groupId, query.document) : exportGroup(ctx, query.groupId);
  });
}

export function importMemory(ctx: StoreContext, input: ImportMemoryInput): StorageResult<string> {
  if (!isImportMemoryInput(input)) return invalidInput('Invalid memory import.');
  const { groupId, document } = input;
  return ctx.executeCommand(input, 'importMemory', { groupId, document }, () => {
    if (!ctx.exists('groups', groupId)) return notFound('Group not found.');
    const plan = planImport(ctx, groupId, document);
    if (plan.invalid) return invalidInput(plan.invalid);
    if (plan.conflicts.length) return revisionConflict('Subject already exists in the target group.');
    const { items } = plan.document;
    const last = ctx.database.prepare(
      'SELECT coalesce(max(seq), 0) AS seq FROM revisions WHERE group_id = ?'
    ).get(groupId)?.seq;
    if (!isTimestamp(last) || !Number.isSafeInteger(last + items.length)) return invalidInput('Invalid sequence range.');

    const insert = ctx.database.prepare(`
      INSERT INTO revisions (group_id, seq, subject, topic, title, body, critical, status, published_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `);
    const edge = ctx.database.prepare('INSERT INTO revision_dependencies (group_id, seq, required_seq) VALUES (?, ?, ?)');
    const seqs = new Map<string, number>();
    const now = Date.now();
    for (const item of items) {
      const seq = last + seqs.size + 1;
      insert.run(groupId, seq, item.subject, item.topic, item.title, item.body, Number(item.risk === 'critical'), now);
      for (const key of item.requires) {
        const required = seqs.get(key);
        if (required === undefined) return invalidInput('Missing prerequisite in import order.');
        edge.run(groupId, seq, required);
      }
      seqs.set(item.subject, seq);
    }
    return changed(resultRef([groupId, items.length]));
  });
}
