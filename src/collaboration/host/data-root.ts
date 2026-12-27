import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// Called only for an implicit data root, after trust and project resolution.
// A later Antigravity installation must not switch away from an existing store.
export async function defaultCollaborationRoot(desktop: string, storage: string): Promise<string> {
  const localStore = join(storage, 'plugin_data', 'extensor', 'collaboration');
  if (await exists(localStore)) return storage;
  if (await exists(desktop)) return desktop;
  await mkdir(storage, { recursive: true, mode: 0o700 });
  return storage;
}
