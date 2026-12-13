import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isPathWithinWorkspace } from '../../workspace/scope';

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

export async function ensureCollaborationStorage(
  options: StoragePathOptions
): Promise<StoragePathResult> {
  if (!PROJECT_ID.test(options.projectId)) {
    return failure('INVALID_PROJECT_ID', 'Project id must be a lowercase SHA-256 value.');
  }

  const requestedRoot = options.dataRoot.trim();
  if (!requestedRoot || !isAbsolute(requestedRoot)) {
    return failure('INVALID_DATA_ROOT', 'Data root must be an absolute path.');
  }
  if (/^(?:\\\\|\/\/)/.test(requestedRoot)) {
    return failure('INVALID_DATA_ROOT', 'Network data roots are not supported.');
  }
  if (/(?:^|[\\/])agy-powertools(?:[\\/]|$)/i.test(requestedRoot)) {
    return failure('INVALID_DATA_ROOT', 'Data root cannot target another plugin directory.');
  }

  try {
    const rootInfo = await stat(requestedRoot);
    if (!rootInfo.isDirectory()) {
      return failure('INVALID_DATA_ROOT', 'Data root must be an existing directory.');
    }
    let current = await realpath(requestedRoot);
    const root = current;
    const segments = [
      'plugin_data',
      'extensor',
      'collaboration',
      'v1',
      options.projectId
    ];

    for (const segment of segments) {
      const next = join(current, segment);
      try {
        const info = await lstat(next);
        if (info.isSymbolicLink()) {
          return failure('INVALID_DATA_ROOT', 'Storage path cannot contain symbolic links.');
        }
        if (!info.isDirectory()) {
          return failure('INVALID_DATA_ROOT', 'Storage path component is not a directory.');
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
        await mkdir(next);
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
