import { constants } from 'node:fs';
import { lstat, open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { userInfo } from 'node:os';

const rollout = /^rollout-(\d{4})-(\d\d)-(\d\d)T\d\d-\d\d-\d\d-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/;

export function threadId(file: string) {
  return rollout.exec(basename(file))?.[4];
}

export function rolloutPath(home: string, name: string) {
  const match = rollout.exec(name);
  if (match) return join(home, 'sessions', match[1], match[2], match[3], name);
}

export interface FileChallenge {
  nonce: string;
  root: string;
  home: string;
  file: string;
  user: string;
}

export type DiscoveryChallenge = Omit<FileChallenge, 'file'> & { action: 'discover' };
export const candidateLimit = 20;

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
  return typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}/.test(path) &&
    (process.platform !== 'win32' || /^[a-z]:/i.test(path));
}

interface RolloutScope {
  project: string;
  directory: string;
}

export async function rolloutScope({ root, home, user }: FileChallenge | DiscoveryChallenge): Promise<RolloutScope | undefined> {
  if (!local(root) || !local(home) || user !== currentUser()) return;
  const [project, directory] = (await Promise.all([realpath(root), realpath(home)])).map(canonical);
  if (!local(project) || !local(directory) || directory !== canonical(home)) return;
  const outside = relative(project, directory);
  if (!outside.startsWith('..' + sep) && outside !== '..' && !isAbsolute(outside)) return;
  if (!(await stat(project)).isDirectory() || !(await stat(directory)).isDirectory()) return;
  return { project, directory };
}

export interface Rollout {
  name: string;
  modifiedMs: number;
  source: 'cli' | 'vscode';
}

// History groups candidates before the user chooses a project. Pairing additionally
// requires an exact match to the selected root, never just a containing workspace.
export function rolloutIdentity(record: unknown, id: string) {
  if (!record || typeof record !== 'object' || !('type' in record) || record.type !== 'session_meta' ||
      !('payload' in record) || !record.payload || typeof record.payload !== 'object') return;
  const p = record.payload as Record<string, unknown>;
  const source = p.source;
  if (p.id !== id || (source !== 'vscode' && source !== 'cli') ||
      (p.session_id !== undefined && p.session_id !== id) ||
      ['parent_thread_id', 'parentThreadId', 'agent_id', 'agentId', 'agent_role', 'agentRole',
        'agent_nickname', 'agentNickname', 'subagent', 'subagent_path', 'agent_path'].some(key => p[key] != null)) return;
  return { source, cwd: typeof p.cwd === 'string' && local(p.cwd) ? p.cwd : undefined } as const;
}

async function firstLine(handle: FileHandle) {
  const buffer = Buffer.alloc(128 * 1024);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, Math.min(4096, buffer.length - length));
    if (!bytesRead) return;
    const end = buffer.subarray(length, length + bytesRead).indexOf(10);
    if (end !== -1) return buffer.toString('utf8', 0, length + end);
    length += bytesRead;
  }
}

// Discovery and explicit pairing each open and check the file in their own child process.
export async function readRollout({ project, directory }: RolloutScope, file: string): Promise<Rollout | undefined> {
  if (!local(file)) return;
  const name = basename(file);
  const expected = rolloutPath(directory, name);
  if (!expected || canonical(file) !== expected) return;
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1 || (process.getuid && before.uid !== process.getuid()) ||
      canonical(await realpath(file)) !== expected) return;

  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await handle.stat();
    if (actual.dev !== before.dev || actual.ino !== before.ino || actual.nlink !== 1 ||
        canonical(await realpath(file)) !== expected) return;
    const line = await firstLine(handle);
    if (!line) return;
    const id = threadId(name);
    const identity = id && rolloutIdentity(JSON.parse(line), id);
    if (identity && identity.cwd && canonical(identity.cwd) === project) {
      return { name, modifiedMs: actual.mtimeMs, source: identity.source };
    }
  } finally {
    await handle.close();
  }
}

export async function verifyRollout(challenge: FileChallenge): Promise<boolean> {
  const scope = await rolloutScope(challenge);
  return !!scope && !!await readRollout(scope, challenge.file);
}
