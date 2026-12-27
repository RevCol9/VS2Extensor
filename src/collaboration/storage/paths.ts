import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join } from 'node:path';
import { isPathWithinWorkspace } from '../../workspace/scope';
import { readUserVersion } from './migrations';

const PROJECT_ID = /^[a-f0-9]{64}$/;

export type StoragePathErrorCode =
  | 'INVALID_DATA_ROOT'
  | 'INVALID_PROJECT_ID'
  | 'STORAGE_BUSY'
  | 'STORAGE_IO';

export type StoragePathResult =
  | { ok: true; databasePath: string; projectDirectory: string }
  | { ok: false; code: StoragePathErrorCode; message: string };

export interface StoragePathOptions {
  dataRoot: string;
  projectId: string;
}

function forbiddenRoot(path: string): boolean {
  return /^(?:\\\\|\/\/)/.test(path) || /(?:^|[\\/])(?:plugin_data|agy-powertools)(?:[\\/]|$)/i.test(path);
}

export async function ensureCollaborationStorage(
  options: StoragePathOptions
): Promise<StoragePathResult> {
  if (!PROJECT_ID.test(options.projectId)) {
    return failure('INVALID_PROJECT_ID', 'Project id must be a lowercase SHA-256 value.');
  }

  const requestedRoot = options.dataRoot;
  if (!requestedRoot || !isAbsolute(requestedRoot)) {
    return failure('INVALID_DATA_ROOT', 'Data root must be an absolute path.');
  }
  if (forbiddenRoot(requestedRoot)) {
    return failure('INVALID_DATA_ROOT', 'Network and plugin directories are not data roots.');
  }

  try {
    const rootInfo = await stat(requestedRoot);
    if (!rootInfo.isDirectory()) {
      return failure('INVALID_DATA_ROOT', 'Data root must be an existing directory.');
    }
    let current = await realpath(requestedRoot);
    const root = current;
    if (forbiddenRoot(root)) return failure('INVALID_DATA_ROOT', 'Unsafe resolved data root.');
    const segments = [
      'plugin_data',
      'extensor',
      'collaboration',
      'v1',
      options.projectId
    ];

    for (const segment of segments) {
      const next = join(current, segment);
      const info = await lstat(next).catch(async error => {
        if (!isMissing(error)) throw error;
        try {
          await mkdir(next, { mode: 0o700 });
        } catch (creationError) {
          if (!(creationError instanceof Error && 'code' in creationError && creationError.code === 'EEXIST')) {
            throw creationError;
          }
        }
        return lstat(next);
      });
      if (!info.isDirectory() || info.isSymbolicLink()) {
        return failure('INVALID_DATA_ROOT', 'Storage path must contain only real directories.');
      }

      current = await realpath(next);
      if (!isPathWithinWorkspace(root, current)) {
        return failure('INVALID_DATA_ROOT', 'Storage path escaped the selected data root.');
      }
    }

    const databasePath = join(current, 'state.sqlite');
    try {
      const databaseInfo = await lstat(databasePath);
      if (!databaseInfo.isFile() || databaseInfo.isSymbolicLink()) {
        return failure('INVALID_DATA_ROOT', 'Database path must be a regular file.');
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

    return {
      ok: true,
      databasePath,
      projectDirectory: current
    };
  } catch (error) {
    return failure(
      isBusy(error) ? 'STORAGE_BUSY' : 'STORAGE_IO',
      error instanceof Error ? error.message : String(error)
    );
  }
}

function checkBackupDirectory(directory: string): void {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(directory) !== directory) {
    throw new Error('Unsafe backup directory.');
  }
}

// Called only after the migration writer lock is held. A second reader includes committed WAL pages.
export function backupProject(
  Database: typeof DatabaseSync,
  path: Extract<StoragePathResult, { ok: true }>,
  version: number
): void {
  const directory = join(path.projectDirectory, 'backups');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkBackupDirectory(directory);

  // .b-XXXXXX/db is no longer than state.sqlite, leaving room for SQLite's journal on Windows.
  const scratch = mkdtempSync(join(path.projectDirectory, '.b-'));
  const temporary = join(scratch, 'db');
  try {
    const meta = 'SELECT project_id, state_rev FROM meta WHERE singleton = 1';
    const source = new Database(path.databasePath, { readOnly: true });
    let before;
    try {
      before = source.prepare(meta).get();
      source.prepare('VACUUM INTO ?').run(temporary);
    } finally {
      source.close();
    }

    const copy = new Database(temporary, { readOnly: true });
    try {
      const saved = copy.prepare(meta).get();
      if (!before || !saved || saved.project_id !== before.project_id || saved.state_rev !== before.state_rev ||
          readUserVersion(copy) !== version || copy.prepare('PRAGMA foreign_key_check').get() ||
          copy.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
        throw new Error('Database backup verification failed.');
      }
    } finally {
      copy.close();
    }

    checkBackupDirectory(directory);
    const destination = join(directory, `v${version}-${randomBytes(16).toString('base64url')}.sqlite`);
    renameSync(temporary, destination);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function failure(
  code: StoragePathErrorCode,
  message: string
): StoragePathResult {
  return { ok: false, code, message };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isBusy(error: unknown): boolean {
  return error instanceof Error && /busy|locked/i.test(error.message);
}
