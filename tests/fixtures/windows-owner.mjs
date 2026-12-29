import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep, toNamespacedPath } from 'node:path';
import { promisify } from 'node:util';

// Elevated Windows runners can assign new files to Administrators. The real
// history readers require the user's own SID, even for group members.
const script = `
  $ErrorActionPreference = 'Stop'
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  foreach ($path in [Console]::In.ReadToEnd().Split('|')) {
    $item = if ([IO.Directory]::Exists($path)) { [IO.DirectoryInfo]::new($path) } else { [IO.FileInfo]::new($path) }
    $acl = $item.GetAccessControl([Security.AccessControl.AccessControlSections]::Owner)
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
    if ($owner -eq $user) { continue }
    if (!$owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid)) {
      throw 'Unexpected test fixture owner'
    }
    $acl.SetOwner($user)
    $item.SetAccessControl($acl)
  }`;

/** @param {string} base Fresh mkdtemp directory. @param {string[]} [paths] Files and their parent directories. */
export async function ownWindowsFixture(base, paths) {
  if (process.platform !== 'win32') return;
  if (![resolve('.vscode-test'), tmpdir()].some(root => !relative(root, dirname(base))) ||
      !/-[a-zA-Z0-9]{6}$/.test(basename(base)) || !(await lstat(base)).isDirectory()) {
    throw Error('Expected a temporary test directory');
  }
  const entries = new Set([base]);
  const files = paths ?? (await readdir(base, { recursive: true })).map(name => join(base, name));
  for (const file of files) {
    if (!file.startsWith(base + sep) || resolve(file) !== file) throw Error('Invalid test fixture path');
    for (let part = file; !entries.has(part); part = dirname(part)) entries.add(part);
  }
  await Promise.all([...entries].map(async path => {
    const info = await lstat(path);
    if (!info.isDirectory() && !(info.isFile() && info.nlink === 1)) throw Error('Unexpected test fixture link');
  }));

  // Use one process per batch. The long-path fixture exceeds the Windows
  // environment variable limit and includes literal shell metacharacters.
  const { SystemRoot = 'C:\\Windows', TEMP, TMP } = process.env;
  const shell = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const pending = promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: SystemRoot, windowsHide: true, timeout: 15_000,
    env: { SystemRoot, WINDIR: SystemRoot, TEMP, TMP, PSModuleAnalysisCachePath: 'NUL' }
  });
  pending.child.stdin?.on('error', () => {});
  pending.child.stdin?.end([...entries].map(toNamespacedPath).join('|'), 'utf8');
  await pending;
}
