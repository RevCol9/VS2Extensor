import type { CreateSessionInput, SaveProfileInput } from './store';
import type { ReceiveMode, Risk } from '../domain/types';

export const limits = {
  group: 32, agent: 64, session: 36, role: 28, rules: 1200, fileLabel: 50,
  workNote: 8000, subject: 128, title: 64, body: 800, receipts: 100
} as const;

const topics = new Set(['model', 'api', 'implementation', 'test', 'data']);

export function isTopic(value: string): boolean {
  return topics.has(value);
}

export function normalizeTopics(values: readonly string[]): string[] | undefined {
  if (!Array.isArray(values) || values.length > topics.size) return;
  const unique = [...new Set(values)];
  if (unique.length !== values.length || !unique.every(isTopic)) return;
  return unique.sort();
}

export function normalizePrerequisites(values: unknown): number[] | undefined {
  // The dependent revision also needs a slot in the handoff.
  if (!Array.isArray(values) || values.length >= limits.receipts) return;
  return values.length ? normalizeSequences(values) : [];
}

export function normalizeSequences(values: readonly number[]): number[] | undefined {
  if (!Array.isArray(values) || !values.length || values.length > limits.receipts) return;
  const unique = [...new Set(values)];
  if (unique.length !== values.length || !unique.every(isSequence)) return;
  return unique.sort((left, right) => left - right);
}

export interface NameCursor {
  name: string;
  id: string;
}

export function isNameCursor(value: unknown): value is NameCursor {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 2 && 'name' in value && 'id' in value &&
    typeof value.name === 'string' && value.name.length > 0 &&
    normalizeLabel(value.name, limits.session) === value.name && isOpaqueId(value.id);
}

export interface ReceiptCursor {
  receivedAtMs: number;
  membershipId: string;
}

export function isReceiptCursor(value: unknown): value is ReceiptCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 2 && keys.every(key => key === 'receivedAtMs' || key === 'membershipId') &&
    'receivedAtMs' in value && isTimestamp(value.receivedAtMs) && 'membershipId' in value && isOpaqueId(value.membershipId);
}

export type PendingKind = 'approval' | 'verify' | 'blocked';
export interface PendingCursor {
  seq: number;
  membershipId: string;
}

export interface RevisionSearchQuery {
  groupId: string;
  expectedStateRevision: number;
  query: string;
  status: 'active' | 'all';
  topic?: string;
  after?: { rank: number; seq: number };
  limit?: number;
}

const searchKeys = new Set(['groupId', 'expectedStateRevision', 'query', 'status', 'topic', 'after', 'limit']);

export function isRevisionSearchQuery(value: unknown): value is RevisionSearchQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Object.keys(value).every(key => searchKeys.has(key))) return false;
  const { groupId, expectedStateRevision, query, status, topic, after, limit }: Partial<RevisionSearchQuery> = value;
  if (!isOpaqueId(groupId) || !isTimestamp(expectedStateRevision) ||
      typeof query !== 'string' || !isText(query.trim(), 128) || !query.trim() || /[\x00-\x1f\x7f]/.test(query) || query.trim().split(/\s+/u).length > 8 ||
      (status !== 'active' && status !== 'all') || (topic !== undefined && !isTopic(topic)) ||
      (limit !== undefined && !isPageSize(limit))) return false;
  return after === undefined || (after !== null && typeof after === 'object' && !Array.isArray(after) &&
    Object.keys(after).length === 2 && Object.hasOwn(after, 'rank') && Object.hasOwn(after, 'seq') &&
    isTimestamp(after.rank) && after.rank <= 4 && isSequence(after.seq));
}

export interface PendingQuery {
  groupId: string;
  expectedStateRevision: number;
  membershipId?: string;
  kind?: PendingKind;
  after?: PendingCursor;
  limit?: number;
}

const pendingKeys = new Set(['groupId', 'expectedStateRevision', 'membershipId', 'kind', 'after', 'limit']);

export function isPendingQuery(value: unknown): value is PendingQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Object.keys(value).every(key => pendingKeys.has(key))) return false;
  const { groupId, expectedStateRevision, membershipId, kind, after, limit }: Partial<PendingQuery> = value;
  if (!isOpaqueId(groupId) || !isTimestamp(expectedStateRevision) ||
      (membershipId !== undefined && !isOpaqueId(membershipId)) ||
      (kind !== undefined && kind !== 'approval' && kind !== 'verify' && kind !== 'blocked') ||
      (limit !== undefined && !isPageSize(limit))) return false;
  if (after === undefined) return true;
  return after !== null && typeof after === 'object' && !Array.isArray(after) &&
    Object.keys(after).length === 2 && Object.hasOwn(after, 'seq') && Object.hasOwn(after, 'membershipId') &&
    isSequence(after.seq) && isOpaqueId(after.membershipId) &&
    (membershipId === undefined || after.membershipId === membershipId);
}

export const MAX_PAGE_SIZE = 100;

export function isPageSize(value: unknown): value is number {
  return isSequence(value) && value <= MAX_PAGE_SIZE;
}

export function validPage(id: string, beforeSeq: number | undefined, limit: number): boolean {
  return isOpaqueId(id) && (beforeSeq === undefined || isSequence(beforeSeq)) &&
    isPageSize(limit);
}

export function isText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length <= maximum &&
    !/[\u0000\uD800-\uDFFF]/u.test(value);
}

export function normalizeLabel(value: string, maximum: number): string {
  if (typeof value !== 'string') return '';
  const label = value.normalize('NFC').trim();
  return isText(label, maximum) && !/[\x00-\x1f\x7f]/.test(label) ? label : '';
}

export function normalizeSessionInput(input: CreateSessionInput) {
  const agent = normalizeLabel(input.agent, limits.agent);
  const name = normalizeLabel(input.name, limits.session);
  const role = normalizeLabel(input.role, limits.role);
  const mode = input.mode === undefined ? 'confirm' : input.mode;
  if (!agent || !name || !role || !isReceiveMode(mode)) return;
  return { agent, name, role, rules: '', workNote: '', mode };
}

export function normalizeProfileInput(input: SaveProfileInput) {
  const name = input.name === undefined ? undefined : normalizeLabel(input.name, limits.session);
  const role = input.role === undefined ? undefined : normalizeLabel(input.role, limits.role);
  const { rules, workNote, mode, fileLabel } = input;
  if (name === '' || role === '' ||
    (mode !== undefined && !isReceiveMode(mode)) ||
    (rules !== undefined && !isText(rules, limits.rules)) ||
    (workNote !== undefined && !isText(workNote, limits.workNote))) return;
  if (fileLabel !== undefined && fileLabel !== null && (
    !isText(fileLabel, limits.fileLabel) || fileLabel !== fileLabel.trim() ||
    !/^[^<>:"/\\|?*\x00-\x1f\x7f]+\.md$/i.test(fileLabel) ||
    !fileLabel.slice(0, -3).replace(/[. ]/g, '')
  )) return;
  let subscriptions: SaveProfileInput['subscriptions'];
  if (input.subscriptions !== undefined) {
    const { groupId, membershipId, topics } = input.subscriptions ?? {};
    const normalized = normalizeTopics(topics);
    if (!isOpaqueId(groupId) || !isOpaqueId(membershipId) || !normalized) return;
    subscriptions = { groupId, membershipId, topics: normalized };
  }
  if (!subscriptions && [name, role, rules, workNote, mode, fileLabel].every(value => value === undefined)) return;
  return { name, role, rules, workNote, mode, fileLabel, subscriptions };
}

export function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(value);
}

export function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isSequence(value: unknown): value is number {
  return isTimestamp(value) && value > 0;
}

export function isReceiveMode(value: unknown): value is ReceiveMode {
  return value === 'confirm' || value === 'auto' || value === 'paused';
}

export function isRisk(value: unknown): value is Risk {
  return value === 'normal' || value === 'critical';
}
