import { execFile } from 'node:child_process';
import { join, toNamespacedPath } from 'node:path';

// Windows stat does not include the owner's SID. A fixed script reads paths
// from stdin, so neither command parsing nor environment-block limits apply.
const check = `
  $ErrorActionPreference = 'Stop'
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  foreach ($path in [Console]::In.ReadToEnd().Split('|')) {
    $match = $false
    try {
      $acl = [IO.File]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]::Owner)
      $match = $acl.GetOwner([Security.Principal.SecurityIdentifier]) -eq $sid
    } catch {}
    if ($match) { [Console]::Write('1') } else { [Console]::Write('0') }
  }`;

export async function ownedPaths(paths: readonly string[], signal?: AbortSignal): Promise<Set<string>> {
  signal?.throwIfAborted();
  const unique = [...new Set(paths)];
  // POSIX ownership is checked together with file type and link count in lstat.
  if (!unique.length || process.platform !== 'win32') return new Set(unique);
  const { SystemRoot, TEMP, TMP } = process.env;
  const absolute = (value: string) => /^[a-z]:[\\/]/i.test(value) && !/[\x00-\x1f|]|[\\/]\.\.?(?:[\\/]|$)/.test(value);
  if (!SystemRoot || !absolute(SystemRoot) || unique.length > 8192 || !unique.every(absolute)) throw Error();
  const shell = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const input = unique.map(toNamespacedPath).join('|');
  if (Buffer.byteLength(input) > 4 * 1024 * 1024) throw Error();
  const mask = await new Promise<string>((resolve, reject) => {
    const child = execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', check], {
      cwd: SystemRoot, windowsHide: true, timeout: 5000, maxBuffer: 16384, signal,
      env: { SystemRoot, WINDIR: SystemRoot, TEMP, TMP, PSModuleAnalysisCachePath: 'NUL' }
    }, (error, stdout) => {
      if (error || stdout.length !== unique.length || /[^01]/.test(stdout)) reject(Error());
      else resolve(stdout);
    });
    child.stdin?.on('error', () => reject(Error()));
    child.stdin?.end(input, 'utf8');
  });
  signal?.throwIfAborted();
  return new Set(unique.filter((_, index) => mask[index] === '1'));
}
