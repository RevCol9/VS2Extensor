import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile, safeCacheDirectory } from '../../vendor/agy-core/atomic-fs.mjs';
import type { ProviderPayload } from './types';
import type { UsageRecord } from '../model/usage';

const CACHE_VERSION = 3;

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
    record.error === undefined &&
    (record.projectPath === undefined || typeof record.projectPath === 'string') &&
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

export async function loadFileCache(cachePath: string, parserVersion?: number): Promise<LoadedFileCache> {
  try {
    if (!(await lstat(cachePath)).isFile()) return { found: false, entries: new Map() };
    const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as Record<string, unknown>;
    if (parsed.version !== CACHE_VERSION || parsed.parserVersion !== parserVersion) {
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

function saveFileCache(
  cachePath: string,
  entries: ReadonlyMap<string, CachedFileRecords>,
  parserVersion?: number
): void {
  try {
    atomicWriteFile(cachePath, JSON.stringify({
      version: CACHE_VERSION,
      parserVersion,
      files: Object.fromEntries(entries)
    }), { mode: 0o600, dirMode: 0o700 });
  } catch {
    // Read-only profiles can still use the live scan.
  }
}

export async function scanSessionFiles(
  dataDirectory: string,
  subdirectory: string,
  cacheName: string,
  label: string,
  force: boolean,
  parse: (file: string) => Promise<UsageRecord[]>,
  parserVersion?: number
): Promise<ProviderPayload> {
  const root = join(dataDirectory, subdirectory);
  const cachePath = join(dataDirectory, 'plugin_data', 'extensor', cacheName);
  const cacheSafe = safeCacheDirectory(dataDirectory);
  const cached = force || !cacheSafe
    ? { found: false, entries: new Map<string, CachedFileRecords>() }
    : await loadFileCache(cachePath, parserVersion);
  const next = new Map<string, CachedFileRecords>();
  const records: UsageRecord[] = [];
  let dirty = !cached.found;
  let failed = 0;

  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      try {
        if (entry.isDirectory()) {
          await visit(path);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          const info = await lstat(path);
          if (!info.isFile()) continue;
          const { mtimeMs, size } = info;
          let file = cached.entries.get(path);
          if (!file || file.mtimeMs !== mtimeMs || file.size !== size) {
            file = { mtimeMs, size, records: await parse(path) };
            dirty = true;
          }
          next.set(path, file);
          for (const record of file.records) records.push(record);
        }
      } catch {
        failed++;
      }
    }
  }

  try {
    await visit(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, records, warning: `${label} ${subdirectory} directory was not found.` };
    }
    return { ok: false, code: 'SCAN_FAILED', error: `${label} directory could not be read.` };
  }
  if (failed && !next.size) {
    return { ok: false, code: 'SCAN_FAILED', error: `${label} session data could not be read.` };
  }
  if (cacheSafe && (dirty || next.size !== cached.entries.size) && safeCacheDirectory(dataDirectory)) {
    saveFileCache(cachePath, next, parserVersion);
  }
  return {
    ok: true, records,
    ...(failed ? { warning: `${failed} ${label} session file(s) or directories could not be read.` } : {})
  };
}
