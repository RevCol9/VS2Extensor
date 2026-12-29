import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteFile, safeCacheDirectory } from '../../vendor/agy-core/atomic-fs.mjs';
import type { ProviderDescriptor, ProviderPayload } from './types';
import { asRecord, type UsageRecord } from '../model/usage';

const CACHE_VERSION = 3;
const FILE_BATCH_SIZE = 4;

export interface SessionProviderOptions {
  dataDirectory: string;
}

export function projectName(path: string, fallback: string): string {
  return (path.startsWith('/') ? posix : win32).basename(path) || fallback;
}

type Integrity = 'complete' | 'damaged' | 'unfinished';

export async function readSessionEvents(
  path: string, visit: (event: Record<string, unknown>, lineNumber: number) => void
): Promise<Integrity> {
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let integrity: Integrity = 'complete';
  let lineNumber = 0;
  // The parser is synchronous. Wait once per file instead of queuing a promise per line.
  function parseLine(line: string): void {
    lineNumber++;
    if (!line.trim()) return;
    let event;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      // A malformed final line may still be in flight. Never retain the raw text.
      integrity = 'unfinished';
      return;
    }
    if (integrity === 'unfinished') integrity = 'damaged';
    if (event) visit(event, lineNumber);
  }
  try {
    return await new Promise<Integrity>((resolve, reject) => {
      function onLine(line: string) {
        try {
          parseLine(line);
        } catch (error) {
          lines.off('line', onLine);
          reject(error);
        }
      }
      lines.on('line', onLine);
      lines.once('error', reject);
      lines.once('close', () => resolve(integrity));
    });
  } finally {
    lines.close();
    input.destroy();
  }
}

// The parser knows which IDs came from the log. Keep that evidence in
// the file cache and strip it before returning public usage records.
export interface SessionRecord extends UsageRecord {
  request?: {
    kind: 'response' | 'request' | 'message' | 'uuid';
    parent?: string;
    updatedAtMs: number;
    revision: number;
  };
}

export interface CachedFileRecords {
  mtimeMs: number;
  size: number;
  records: SessionRecord[];
}

export interface LoadedFileCache {
  found: boolean;
  entries: Map<string, CachedFileRecords>;
}

function isUsageRecord(value: unknown): value is SessionRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.request !== undefined) {
    const request = asRecord(record.request);
    if (!request || typeof request.kind !== 'string' ||
        !['response', 'request', 'message', 'uuid'].includes(request.kind) ||
        (request.parent !== undefined && typeof request.parent !== 'string') ||
        !Number.isFinite(request.updatedAtMs) || !Number.isSafeInteger(request.revision)) return false;
  }
  return typeof record.id === 'string' &&
    record.error === undefined &&
    (record.aborted === undefined || (record.aborted === true && record.status === 'error' && record.agent === 'codex')) &&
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

export function hasTokens(counts: Pick<UsageRecord, 'inputTokens' | 'cacheReadTokens' | 'outputTokens'>): boolean {
  return counts.inputTokens + counts.cacheReadTokens + counts.outputTokens > 0;
}

function sessionUsage() {
  const records: UsageRecord[] = [];
  const requests = new Map<string, { index: number; updatedAtMs: number; revision: number; mtimeMs: number }>();

  function add(row: SessionRecord, mtimeMs: number) {
    if (!row.request) {
      records.push(row);
      return;
    }
    const { request, ...record } = row;
    const { kind, parent, updatedAtMs, revision } = request;
    const key = JSON.stringify([parent, record.sessionId, kind, record.id]);
    const seen = requests.get(key);
    if (!seen) {
      requests.set(key, { index: records.length, updatedAtMs, revision, mtimeMs });
      records.push(record);
      return;
    }

    // A later correction can lower usage. A status-only update cannot erase it.
    const previous = records[seen.index];
    const billed = hasTokens(record);
    const wasBilled = hasTokens(previous);
    // For equal or absent event times prefer the copy with more revisions
    // of this request, using file modification time only as a last resort.
    const order = Number(billed) - Number(wasBilled) || updatedAtMs - seen.updatedAtMs ||
      revision - seen.revision || mtimeMs - seen.mtimeMs;
    const winner = order > 0 ? record : previous;
    const other = order > 0 ? previous : record;
    if (order > 0) {
      requests.set(key, { index: seen.index, updatedAtMs, revision, mtimeMs });
      records[seen.index] = record;
    }
    if (other.status === 'error') winner.status = 'error';
    if (other.aborted) winner.aborted = true;
    // Codex bills a response on its first usage, even if corrected later.
    if (billed === wasBilled && other.timestampMs &&
        (!winner.timestampMs || (kind === 'response' && other.timestampMs < winner.timestampMs))) {
      winner.timestampMs = other.timestampMs;
    }
    if (!winner.projectPath && other.projectPath) {
      winner.projectPath = other.projectPath;
      winner.projectName = other.projectName;
      if (other.gitBranch) winner.gitBranch = other.gitBranch;
    }
  }

  return { records, add };
}

export async function scanSessionFiles(
  { dataDirectory }: SessionProviderOptions,
  subdirectory: string,
  cacheName: string,
  { id, label }: Pick<ProviderDescriptor, 'id' | 'label'>,
  force: boolean,
  parse: (file: string) => Promise<{ records: SessionRecord[]; integrity: Integrity }>,
  parserVersion: number
): Promise<ProviderPayload> {
  const root = join(dataDirectory, subdirectory);
  const cachePath = join(dataDirectory, 'plugin_data', 'extensor', cacheName);
  const cacheSafe = safeCacheDirectory(dataDirectory);
  // A forced scan only needs the old cache if a file turns out to be incomplete.
  let cached = cacheSafe && !force ? await loadFileCache(cachePath, parserVersion) : undefined;
  let pendingCache: Promise<LoadedFileCache> | undefined;
  const next = new Map<string, CachedFileRecords>();
  const { records, add } = sessionUsage();
  let dirty = !cached?.found;
  let failed = 0;
  let incomplete = 0;

  async function readSession(path: string) {
    const before = await lstat(path);
    if (!before.isFile()) return;
    const { mtimeMs, size } = before;
    const file = cached?.entries.get(path);
    if (!force && file && file.mtimeMs === mtimeMs && file.size === size) {
      return { file, complete: true };
    }

    const parsed = await parse(path);
    const entry = { mtimeMs, size, records: parsed.records };
    const after = await lstat(path);
    const changed = after.size !== size || after.mtimeMs !== mtimeMs ||
      after.ctimeMs !== before.ctimeMs || after.ino !== before.ino;
    if (!changed && parsed.integrity === 'complete') {
      dirty = true;
      return { file: entry, complete: true };
    }

    incomplete++;
    if (cacheSafe && !cached && safeCacheDirectory(dataDirectory)) {
      // Several files in one batch may need the same trusted fallback.
      pendingCache ??= loadFileCache(cachePath, parserVersion);
      cached = await pendingCache;
    }
    const previous = cached?.entries.get(path);
    if (changed) return { file: previous, complete: false };
    if (!previous) return { file: entry, complete: false };
    // Show appends past a bad line only if every previously billed record survived intact.
    const continued = parsed.integrity === 'damaged' && parsed.records.length > previous.records.length &&
      previous.records.every((row, i) => isDeepStrictEqual(row, parsed.records[i]));
    return { file: continued ? entry : previous, complete: false };
  }

  // Overlap file I/O, but merge in traversal order: equal revisions keep the first request.
  async function readBatch(paths: string[]) {
    const results = await Promise.allSettled(paths.map(readSession));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        failed++;
        continue;
      }
      const read = result.value;
      if (!read?.file) continue;
      try {
        if (read.complete) next.set(paths[index], read.file);
        for (const record of read.file.records) add(record, read.file.mtimeMs);
      } catch {
        failed++;
      }
    }
  }

  async function visit(directory: string): Promise<void> {
    const batch: string[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        // Finish this batch before descending so nested folders share the limit.
        if (batch.length) await readBatch(batch.splice(0));
        try {
          await visit(path);
        } catch {
          failed++;
        }
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        batch.push(path);
        if (batch.length === FILE_BATCH_SIZE) await readBatch(batch.splice(0));
      }
    }
    if (batch.length) await readBatch(batch);
  }

  try {
    await visit(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, records, warning: `${label} ${subdirectory} directory was not found.` };
    }
    return { ok: false, code: 'SCAN_FAILED', error: `${label} directory could not be read.` };
  }
  if (failed || incomplete) {
    if (!next.size && !records.length) {
      return { ok: false, code: 'SCAN_FAILED', error: `${label} session data could not be read.` };
    }
    const mixed = !failed && cached?.found;
    const warning = `${failed + incomplete} ${label} session file(s) or directories could not be fully read.`;
    return { ok: true, records, warning,
      ...(mixed ? { sources: [{ agent: id, label, status: 'cached' }] } : {}) };
  }
  if (cacheSafe && (dirty || next.size !== cached?.entries.size) && safeCacheDirectory(dataDirectory)) {
    saveFileCache(cachePath, next, parserVersion);
  }
  return { ok: true, records };
}
