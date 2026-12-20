import { open, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { userInfo } from 'node:os';

const rollout = /^rollout-(\d{4})-(\d\d)-(\d\d)T\d\d-\d\d-\d\d-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/;

export function threadId(file: string) {
  return rollout.exec(basename(file))?.[4];
}

export interface FileChallenge {
  nonce: string;
  root: string;
  home: string;
  file: string;
  user: string;
}

export function currentUser(): string {
  const { uid, username, homedir } = userInfo();
  return JSON.stringify([uid, username, homedir]);
}

// VS Code normalizes drive letters to lower case. Preserve case-sensitive directory names.
export function canonical(path: string): string {
  const absolute = resolve(path);
  return process.platform === 'win32' ? absolute.replace(/^[a-z]:/, drive => drive.toUpperCase()) : absolute;
}

function local(path: string): boolean {
  return isAbsolute(path) && !/^[\\/]{2}/.test(path);
}

// Only the packaged child opens the selected file. No directory traversal or history scan.
export async function verifyRollout({ root, home, file, user }: FileChallenge): Promise<boolean> {
  const match = rollout.exec(basename(file));
  if (!match || ![root, home, file].every(local) || user !== currentUser()) return false;
  const [project, directory] = (await Promise.all([realpath(root), realpath(home)])).map(canonical);
  if (!local(project) || !local(directory) || directory !== canonical(home)) return false;
  const expected = join(directory, 'sessions', match[1], match[2], match[3], match[0]);
  const outside = relative(project, directory);
  if (!outside.startsWith('..' + sep) && outside !== '..' && !isAbsolute(outside)) return false;
  if (canonical(file) !== expected || canonical(await realpath(file)) !== expected) return false;
  const before = await stat(file);
  if (!before.isFile() || before.nlink !== 1 || (process.getuid && before.uid !== process.getuid())) return false;

  const handle = await open(file, 'r');
  try {
    const actual = await handle.stat();
    if (actual.dev !== before.dev || actual.ino !== before.ino || canonical(await realpath(file)) !== expected) return false;
    const buffer = Buffer.alloc(128 * 1024);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, Math.min(4096, buffer.length - length));
      if (!bytesRead) return false;
      const end = buffer.subarray(length, length + bytesRead).indexOf(10);
      if (end !== -1) {
        const record = JSON.parse(buffer.toString('utf8', 0, length + end));
        const p = record?.payload;
        return record?.type === 'session_meta' && p?.id === match[4] &&
          (p.source === 'vscode' || p.source === 'cli') &&
          (p.session_id === undefined || p.session_id === p.id) &&
          ['parent_thread_id', 'parentThreadId', 'agent_id', 'agentId', 'agent_role', 'agentRole',
            'agent_nickname', 'agentNickname', 'subagent', 'subagent_path', 'agent_path'].every(key => p[key] == null) &&
          typeof p.cwd === 'string' && local(p.cwd) && canonical(p.cwd) === project;
      }
      length += bytesRead;
    }
    return false;
  } finally {
    await handle.close();
  }
}
