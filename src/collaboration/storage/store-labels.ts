import { resultRef } from './command';
import {
  changed, invalidInput, sameStrings, storeFailure, text, unchanged, type CommandInput, type StoreContext
} from './store-helpers';
import type { StorageResult } from './types';
import { isOpaqueId, isSequence, isTimestamp, normalizeLabel } from './validation';

export interface RevisionLabels {
  category: string;
  tags: string[];
  favorite: boolean;
}

export interface RevisionLabelFilter {
  category?: string;
  tags?: string[];
  favorite?: true;
}

export interface RevisionLabelsQuery {
  groupId: string;
  seq: number;
  expectedStateRevision: number;
}

export type SaveRevisionLabelsInput = RevisionLabelsQuery & CommandInput & RevisionLabels;

const queryKeys = ['groupId', 'seq', 'expectedStateRevision'];
const labelKeys = ['category', 'tags', 'favorite'];
const saveKeys = [...queryKeys, 'requestId', ...labelKeys];

function hasFields(value: unknown, allowed: string[], partial = false): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  return (partial ? keys.length > 0 : keys.length === allowed.length) &&
    keys.every(key => typeof key === 'string' && allowed.includes(key));
}

function validTarget(value: Record<string, unknown>): boolean {
  return isOpaqueId(value.groupId) && isSequence(value.seq) && isTimestamp(value.expectedStateRevision);
}

export function isRevisionLabelsQuery(value: unknown): value is RevisionLabelsQuery {
  return hasFields(value, queryKeys) && validTarget(value);
}

function normalizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 8) return;
  const tags = new Map<string, string>();
  for (const raw of value) {
    const tag = normalizeLabel(raw, 24);
    if (!tag) return;
    // Match SQLite NOCASE while retaining the first spelling and display order.
    const key = tag.replace(/[A-Z]/g, letter => letter.toLowerCase());
    if (!tags.has(key)) tags.set(key, tag);
  }
  return [...tags.values()];
}

function normalizedFilter(value: unknown): RevisionLabelFilter | undefined {
  if (!hasFields(value, labelKeys, true)) return;
  const filter: RevisionLabelFilter = {};
  if (Object.hasOwn(value, 'category')) {
    if (typeof value.category !== 'string') return;
    filter.category = normalizeLabel(value.category, 32);
    if (!filter.category) return;
  }
  if (Object.hasOwn(value, 'tags')) {
    filter.tags = normalizeTags(value.tags);
    if (!filter.tags?.length) return;
  }
  if (Object.hasOwn(value, 'favorite')) {
    if (value.favorite !== true) return;
    filter.favorite = true;
  }
  return filter;
}

export function isRevisionLabelFilter(value: unknown): value is RevisionLabelFilter {
  return normalizedFilter(value) !== undefined;
}

export function revisionLabelPredicate(filter: RevisionLabelFilter): { sql: string; params: Record<string, string> } {
  const labels = normalizedFilter(filter);
  const params: Record<string, string> = {};
  if (!labels) return { sql: '0', params };
  const where = ['l.group_id = r.group_id', 'l.seq = r.seq'];
  if (labels.category) {
    params.labelCategory = labels.category;
    where.push('l.category = $labelCategory');
  }
  if (labels.favorite) where.push('l.favorite = 1');
  labels.tags?.forEach((tag, index) => {
    const name = 'labelTag' + index;
    params[name] = tag;
    where.push(`EXISTS (SELECT 1 FROM revision_tags t
      WHERE t.group_id = l.group_id AND t.seq = l.seq AND t.tag = $${name})`);
  });
  return {
    sql: `r.body <> '' AND EXISTS (SELECT 1 FROM revision_labels l WHERE ${where.join(' AND ')})`,
    params
  };
}

function normalizedLabels(value: unknown): RevisionLabels | undefined {
  if (!hasFields(value, saveKeys) || !validTarget(value) || !isOpaqueId(value.requestId) ||
      typeof value.category !== 'string' || typeof value.favorite !== 'boolean') return;
  const category = normalizeLabel(value.category, 32);
  const tags = normalizeTags(value.tags);
  if ((!category && value.category.trim()) || !tags) return;
  return { category, tags, favorite: value.favorite };
}

function sameLabels(left: RevisionLabels, right: RevisionLabels): boolean {
  return left.category === right.category && left.favorite === right.favorite && sameStrings(left.tags, right.tags);
}

export function matchesSavedLabels(input: SaveRevisionLabelsInput, current: RevisionLabels): boolean {
  const labels = normalizedLabels(input);
  return !!labels && sameLabels(labels, current);
}

export function isSaveRevisionLabelsInput(value: unknown): value is SaveRevisionLabelsInput {
  return normalizedLabels(value) !== undefined;
}

function readLabels(ctx: StoreContext, { groupId, seq }: RevisionLabelsQuery): RevisionLabels {
  const rows = ctx.database.prepare(`
    SELECT l.category, l.favorite, t.tag
    FROM revisions r
    LEFT JOIN revision_labels l ON l.group_id = r.group_id AND l.seq = r.seq
    LEFT JOIN revision_tags t ON t.group_id = l.group_id AND t.seq = l.seq
    WHERE r.group_id = ? AND r.seq = ? AND r.body <> ''
    ORDER BY t.position
  `).all(groupId, seq);
  if (!rows.length) throw storeFailure('NOT_FOUND', 'Revision not found.');
  return {
    category: text(rows[0].category),
    favorite: rows[0].favorite === 1,
    tags: rows.filter(row => row.tag !== null).map(row => text(row.tag))
  };
}

export function getRevisionLabels(ctx: StoreContext, query: RevisionLabelsQuery): StorageResult<RevisionLabels> {
  if (!isRevisionLabelsQuery(query)) return invalidInput('Invalid revision labels query.');
  return ctx.read(revision => {
    if (revision !== query.expectedStateRevision) throw storeFailure('CONFLICT', 'Project state changed.');
    return readLabels(ctx, query);
  });
}

export function saveRevisionLabels(ctx: StoreContext, input: SaveRevisionLabelsInput): StorageResult<string> {
  const labels = normalizedLabels(input);
  if (!labels) return invalidInput('Invalid revision labels.');
  const { groupId, seq } = input;
  const { category, favorite, tags } = labels;
  return ctx.executeCommand(input, 'saveRevisionLabels', { groupId, seq, ...labels }, () => {
    const current = readLabels(ctx, input);
    const ref = resultRef([groupId, seq]);
    if (sameLabels(current, labels)) return unchanged(ref);
    ctx.database.prepare('DELETE FROM revision_labels WHERE group_id = ? AND seq = ?').run(groupId, seq);
    if (category || favorite || tags.length) {
      ctx.database.prepare('INSERT INTO revision_labels (group_id, seq, category, favorite) VALUES (?, ?, ?, ?)')
        .run(groupId, seq, category, Number(favorite));
      const insert = ctx.database.prepare('INSERT INTO revision_tags (group_id, seq, position, tag) VALUES (?, ?, ?, ?)');
      tags.forEach((tag, position) => insert.run(groupId, seq, position, tag));
    }
    return changed(ref);
  });
}
