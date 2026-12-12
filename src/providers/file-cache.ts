import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { UsageRecord } from '../model/usage';

const CACHE_VERSION = 1;

export interface CachedFileRecords {
  mtimeMs: number;
  size: number;
  records: UsageRecord[];
}

export interface LoadedFileCache {
  found: boolean;
  entries: Map<string, CachedFileRecords>;
}

function isUsageRecord(value: unknown): value is UsageRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' &&
    typeof record.agent === 'string' &&
    typeof record.sessionId === 'string' &&
    typeof record.timestampMs === 'number' &&
    typeof record.model === 'string' &&
    typeof record.inputTokens === 'number' &&
    typeof record.cacheReadTokens === 'number' &&
    typeof record.outputTokens === 'number' &&
    (record.status === 'ok' || record.status === 'error');
}

function isCachedFileRecords(value: unknown): value is CachedFileRecords {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return typeof entry.mtimeMs === 'number' &&
    typeof entry.size === 'number' &&
    Array.isArray(entry.records) &&
    entry.records.every(isUsageRecord);
}

export async function loadFileCache(cachePath: string): Promise<LoadedFileCache> {
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as Record<string, unknown>;
    if (parsed.version !== CACHE_VERSION) {
      return { found: false, entries: new Map() };
    }
    const files = parsed.files;
    if (files === null || typeof files !== 'object' || Array.isArray(files)) {
      return { found: false, entries: new Map() };
    }
    const entries = new Map<string, CachedFileRecords>();
    for (const [filePath, value] of Object.entries(files)) {
      if (!isCachedFileRecords(value)) {
        return { found: false, entries: new Map() };
      }
      entries.set(filePath, value);
    }
    return { found: true, entries };
  } catch {
    return { found: false, entries: new Map() };
  }
}

export async function saveFileCache(
  cachePath: string,
  entries: ReadonlyMap<string, CachedFileRecords>
): Promise<boolean> {
  try {
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, JSON.stringify({
      version: CACHE_VERSION,
      files: Object.fromEntries(entries)
    }), 'utf8');
    return true;
  } catch {
    return false;
  }
}
