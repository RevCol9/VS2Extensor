import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep, toNamespacedPath } from 'node:path';
import { promisify } from 'node:util';
import { canonical, currentUser } from './codex-file';
import type { NativeSource } from '../storage/store-bindings';

const transcript = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/;
const conflicts = ['agentId', 'agent_id', 'agentType', 'agent_type', 'subagent', 'parentAgentId',
  'parent_agent_id', 'parentSessionId', 'parent_session_id', 'session_id', 'is_sidechain'];

function local(path: unknown): path is string {
  return typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}|[\\/]\.\.?(?:[\\/]|$)/.test(path) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
}

function localOwner(info: BigIntStats) {
  return process.platform === 'win32' || (process.getuid && info.uid === BigInt(process.getuid()));
}

async function realDirectory(path: string, checkOwner = true) {
  const info = await lstat(path, { bigint: true });
  return info.isDirectory() && (!checkOwner || localOwner(info)) && canonical(await realpath(path)) === path;
}

// Windows stat has no owner SID. Compare owners in one call, with no paths interpolated into the script.
async function installationId(directory: string, entries: string[] = [], signal?: AbortSignal) {
  if (process.platform === 'win32') {
    const { SystemRoot, TEMP, TMP } = process.env;
    if (!local(SystemRoot)) return;
    const shell = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const check = `
      $ErrorActionPreference = 'Stop'
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
      foreach ($path in $env:EXTENSOR_PATHS.Split('|')) {
        $acl = [IO.File]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]::Owner)
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
      }
      [Console]::Write('ok')`;
    const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', check], {
      cwd: SystemRoot, windowsHide: true, timeout: 5000, maxBuffer: 1024, signal,
      env: { SystemRoot, WINDIR: SystemRoot, TEMP, TMP, PSModuleAnalysisCachePath: 'NUL',
        // Windows PowerShell's ACL API needs extended paths beyond MAX_PATH.
        EXTENSOR_PATHS: [directory, ...entries].map(toNamespacedPath).join('|') }
    });
    if (stdout !== 'ok') return;
  }
  return createHash('sha256').update(JSON.stringify([currentUser(), directory])).digest('hex');
}

export async function claudeInstallation(home: string): Promise<string | undefined> {
  try {
    if (!local(home)) return;
    const directory = canonical(home);
    if (!await realDirectory(directory)) return;
    return await installationId(directory);
  } catch {
    return;
  }
}

async function rootHeader(handle: FileHandle, project: string, id: string, signal: AbortSignal) {
  const buffer = Buffer.alloc(128 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let start = 0;
  let lines = 0;
  for (let offset = 0; offset < buffer.length && !signal.aborted;) {
    const { bytesRead } = await handle.read(buffer, offset, Math.min(4096, buffer.length - offset));
    if (!bytesRead || signal.aborted) return false;
    const end = offset + bytesRead;
    for (; offset < end; offset++) {
      if (buffer[offset] !== 10) continue;
      const row = JSON.parse(decoder.decode(buffer.subarray(start, offset)));
      start = offset + 1;
      if (!row || typeof row !== 'object' || Array.isArray(row) || conflicts.some(key => key in row) ||
          ('sessionId' in row && row.sessionId !== id)) return false;

      // Route and queue records can name the session before the first message. Never combine partial identities.
      if ('cwd' in row || 'isSidechain' in row || row.type === 'user' || row.type === 'assistant') {
        return row.sessionId === id && row.isSidechain === false && local(row.cwd) && canonical(row.cwd) === project;
      }
      if (++lines >= 16) return false;
    }
  }
  return false;
}

export async function pairClaudeFile(root: string, home: string, file: string,
  signal: AbortSignal): Promise<NativeSource | undefined> {
  try {
    if (signal.aborted || !local(root) || !local(home) || !local(file) || /[\\/]$/.test(file)) return;
    const nativeSessionId = transcript.exec(basename(file))?.[1];
    const directory = canonical(home);
    const project = canonical(root);
    const path = canonical(file);
    const folder = dirname(path);
    const projects = join(directory, 'projects');
    const outside = relative(project, directory);
    if (!nativeSessionId || dirname(folder) !== projects || basename(folder) === 'subagents' ||
        (!isAbsolute(outside) && outside !== '..' && !outside.startsWith('..' + sep))) return;

    const [validHome, validRoot] = await Promise.all([realDirectory(directory), realDirectory(project, false)]);
    if (!validHome || !validRoot || signal.aborted || !await realDirectory(projects) || !await realDirectory(folder)) return;
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || !localOwner(before) || canonical(await realpath(path)) !== path ||
        signal.aborted) return;
    const id = await installationId(directory, [projects, folder, path], signal);
    if (!id || signal.aborted) return;

    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const actual = await handle.stat({ bigint: true });
      if (actual.dev !== before.dev || actual.ino !== before.ino || actual.nlink !== 1n || actual.ctimeNs !== before.ctimeNs ||
          canonical(await realpath(path)) !== path || !await rootHeader(handle, project, nativeSessionId, signal)) return;
    } finally {
      await handle.close();
    }
    const after = await lstat(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1n ||
        after.ctimeNs !== before.ctimeNs || canonical(await realpath(path)) !== path || signal.aborted) return;
    return {
      environmentId: 'local:' + process.platform, adapterId: 'claude-code', installationId: id, nativeSessionId,
      nativeAgentId: null
    };
  } catch {
    // Parse errors may contain credential or message text.
    return;
  }
}
