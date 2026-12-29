import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, Worker } from 'node:worker_threads';
import { fields } from '../../../vendor/agy-core/protobuf.mjs';
import { isConversationId } from './antigravity-event';
import { ownedPaths } from './history-owners';
import { canonical } from './codex-file';
import { checkedFile, local, owned, stamp } from './history-jsonl';

const maxDatabases = 1024;
const maxDatabaseBytes = 128 * 1024 * 1024;
const maxMetadataBytes = 64 * 1024;
type Projects = Map<string, string[]>;

function workspacePath(bytes: Buffer | number | undefined) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 4096) throw Error();
  const path = localWorkspace(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!path) throw Error();
  return path;
}

// The prompt index and database must apply the same rules before URL parsing
// can normalize away a traversal. A malformed row cannot poison other projects.
export function localWorkspace(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096) return '';
  let path = value;
  if (/^file:\/\//i.test(value)) {
    try {
      if (/[?#\x00-\x1f]/.test(value) || /[\\/]\.\.?(?:[\\/]|$)/.test(decodeURIComponent(value))) return '';
      path = fileURLToPath(value);
    } catch { return ''; }
  }
  if (!local(path) || (process.platform === 'win32' && /[:*?"<>|]/.test(path.slice(2)))) return '';
  return canonical(path);
}

function decodePaths(data: Uint8Array, id: string) {
  // Antigravity's trajectory_metadata_blob stores workspace folders in 1.1,
  // with a Git root in 1.2 and legacy workspace URIs in 7.
  const root = fields(data);
  // In agy 1.6.4 field 6 is the root conversation ID. A child also has
  // a parent (5), a spawn spec (8) and nesting depth (17). Legacy logs may
  // omit the root ID, but a contradictory identity must never be ignored.
  const roots = root.get(6);
  if (roots && (roots.length !== 1 || !Buffer.isBuffer(roots[0]) || !roots[0].equals(Buffer.from(id)))) return [];
  if (root.has(5) || root.has(8) || root.get(17)?.some(depth => depth !== 0)) return [];
  const folders = root.get(1);
  const paths = folders ?? root.get(7) ?? [];
  if (paths.length > 32) return [];
  return [...new Set(paths.map(item => {
    if (!folders) return workspacePath(item);
    if (!Buffer.isBuffer(item)) throw Error();
    const folder = fields(item);
    const names = folder.get(1) ?? folder.get(2);
    if (names?.length !== 1) throw Error();
    return workspacePath(names[0]);
  }))];
}

async function absentOrEmpty(path: string) {
  try {
    const info = await lstat(path, { bigint: true });
    if (info.size !== 0n) throw Error();
    return stamp(info);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  }
}

async function sidecars(file: string) {
  const [wal, journal] = await Promise.all([absentOrEmpty(file + '-wal'), absentOrEmpty(file + '-journal')]);
  return wal + '/' + journal;
}

function readMetadata(db: import('node:sqlite').DatabaseSync) {
  db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY');
  const table = db.prepare(`
    SELECT 1 FROM sqlite_schema WHERE name='trajectory_metadata_blob'
      AND type='table' AND sql LIKE 'CREATE TABLE %'
  `).get();
  if (!table) return;
  // Do not evaluate a view, virtual table or generated column on the user's behalf.
  const columns = db.prepare('PRAGMA main.table_xinfo(trajectory_metadata_blob)').all();
  if (!['id', 'data'].every(key => columns.some(col => col.name === key && col.hidden === 0))) return;
  const rows = db.prepare(`
    SELECT CASE WHEN typeof(data)='blob' AND length(data) BETWEEN 1 AND ? THEN data END AS data
    FROM main.trajectory_metadata_blob WHERE id='main' LIMIT 2
  `).all(maxMetadataBytes);
  if (rows.length === 1 && rows[0].data instanceof Uint8Array) return rows[0].data;
}

// Only the pairing worker opens SQLite. No copy, writable connection, transcript or tool output.
export async function readWorkspaceEvidence(request: unknown): Promise<Projects> {
  if (isMainThread || !request || typeof request !== 'object' ||
      !('directory' in request) || typeof request.directory !== 'string' || !local(request.directory) ||
      !('files' in request) || !(request.files instanceof Map) || request.files.size > maxDatabases) throw Error();
  const { DatabaseSync } = await import('node:sqlite');
  const result: Projects = new Map();
  const signal = new AbortController().signal;
  let remaining = 2 * 1024 * 1024;
  for (const [id, version] of request.files) {
    if (!isConversationId(id) || typeof version !== 'string') throw Error();
    const file = join(request.directory, id + '.db');
    try {
      const paths = await checkedFile({ file, stamp: version }, signal, async () => {
        const prior = await sidecars(file);
        const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
        let data;
        try { data = readMetadata(db); } finally { db.close(); }
        if (!data || await sidecars(file) !== prior) return [];
        return decodePaths(data, id);
      });
      for (const path of paths) remaining -= Buffer.byteLength(path);
      if (remaining < 0) break;
      result.set(id, paths);
    } catch { /* An unverified database stays blocked. */ }
  }
  return result;
}

async function directoryIdentity(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || !owned(info) || canonical(await realpath(path)) !== path) throw Error();
  return [info.dev, info.ino, info.ctimeNs].join('.');
}

async function inspect(
  workerPath: string, directory: string, files: Map<string, string>, signal: AbortSignal
): Promise<Projects> {
  signal.throwIfAborted();
  const worker = new Worker(workerPath, { workerData: { directory, files }, execArgv: [] });
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<Projects>((resolve, reject) => {
      abort = () => reject(Error());
      timer = setTimeout(abort, 10_000);
      signal.addEventListener('abort', abort, { once: true });
      worker.once('message', resolve);
      worker.once('error', abort);
      worker.once('exit', abort);
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

export async function historyWorkspaces(
  home: string, ids: readonly string[], signal: AbortSignal, workerPath?: string
): Promise<Projects> {
  const result: Projects = new Map();
  if (signal.aborted || !ids.length) return result;
  const requested = [...new Set(ids.filter(isConversationId))];
  const blocked = (): Projects => new Map(requested.map(id => [id, []]));
  if (requested.length > maxDatabases || !local(home)) return blocked();
  const base = canonical(home);
  const directory = join(base, 'conversations');
  try {
    const owner = await directoryIdentity(base);
    let initial: string;
    try { initial = await directoryIdentity(directory); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return result;
      throw error;
    }
    const files = new Map<string, string>();
    const batchSize = 64;
    for (let i = 0; i < requested.length; i += batchSize) {
      signal.throwIfAborted();
      await Promise.all(requested.slice(i, i + batchSize).map(async id => {
        const file = join(directory, id + '.db');
        try {
          const info = await lstat(file, { bigint: true });
          result.set(id, []);
          if (info.size <= BigInt(maxDatabaseBytes)) files.set(id, stamp(info));
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) result.set(id, []);
        }
      }));
    }
    if (files.size && process.platform === 'win32') {
      const paths = [...files.keys()].map(id => join(directory, id + '.db'));
      const owners = await ownedPaths([base, directory, ...paths], signal);
      if (!owners.has(base) || !owners.has(directory)) return result;
      for (const id of files.keys()) if (!owners.has(join(directory, id + '.db'))) files.delete(id);
    }
    if (!files.size) return result;
    const path = workerPath ?? (typeof __dirname === 'string' ? join(__dirname, 'pairing-worker.cjs') : undefined);
    if (!path) return result;
    const evidence = await inspect(path, directory, files, signal);
    if (owner !== await directoryIdentity(base) || initial !== await directoryIdentity(directory)) return blocked();
    for (const [id, paths] of evidence) if (files.has(id)) result.set(id, paths);
    return signal.aborted ? new Map() : result;
  } catch { return signal.aborted ? new Map() : blocked(); }
}
