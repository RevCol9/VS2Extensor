// Windows can silently reuse OS credentials even with a fresh HOME. Run only the
// copied binary in a disposable AppContainer with no network or other capabilities.
// https://learn.microsoft.com/windows/win32/secauthz/implementing-an-appcontainer
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const offline = 'http://127.0.0.1:1';

/** @param {string} root @param {string} systemRoot */
export function isolatedEnvironment(root, systemRoot) {
  const home = join(root, 'data', 'home');
  const app = join(home, 'app');
  const tmp = join(root, 'data', 'tmp');
  const system = join(systemRoot, 'System32');
  return {
    SystemRoot: systemRoot, WINDIR: systemRoot, COMSPEC: join(system, 'cmd.exe'), PATH: system,
    HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
    APPDATA: app, LOCALAPPDATA: app, PROGRAMDATA: app, ALLUSERSPROFILE: app,
    TEMP: tmp, TMP: tmp, TMPDIR: tmp, XDG_RUNTIME_DIR: tmp, CLOUDSDK_CONFIG: app,
    XDG_CONFIG_HOME: app, XDG_DATA_HOME: app, XDG_STATE_HOME: app, XDG_CACHE_HOME: app,
    XDG_CONFIG_DIRS: app, XDG_DATA_DIRS: app, GCE_METADATA_HOST: '127.0.0.1:1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: root, GIT_TERMINAL_PROMPT: '0',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true', HTTP_PROXY: offline, HTTPS_PROXY: offline, ALL_PROXY: offline
  };
}

/**
 * No saved launcher, global ACL or fallback to running agy outside the container.
 * Keep profile deletion in the parent even if the stdio process times out.
 * @template T
 * @param {string} executable @param {string} root
 * @param {(context: {launcher: string, cwd: string, env: NodeJS.ProcessEnv}) => Promise<T>} run
 */
export async function withIsolatedAgy(executable, root, run) {
  const system = process.env.SystemRoot;
  if (process.platform !== 'win32' || process.arch !== 'x64' || !system ||
      !/^[a-z]:\\.+\.exe$/i.test(executable) || !/^[a-z]:\\/i.test(root)) throw new Error('Isolation unavailable.');
  const name = randomUUID();
  const env = isolatedEnvironment(root, system);
  const cwd = join(root, 'data', 'workspace');
  const launcher = join(root, 'launcher.exe');
  const compiler = join(system, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  // Windows redirects TEMP under LOCALAPPDATA for the new container.
  const setup = await Promise.allSettled([
    mkdir(join(env.LOCALAPPDATA, 'Packages', 'extensor.agy.' + name, 'AC', 'Temp'), { recursive: true }),
    mkdir(join(cwd, '.git'), { recursive: true }), mkdir(env.TMP, { recursive: true }),
    copyFile(executable, join(root, 'agy.exe')),
    writeFile(join(root, 'launcher.cs'), launcherSource(name))
  ]);
  if (setup.some(item => item.status === 'rejected')) throw new Error('Cannot prepare isolated files.');
  const options = { cwd: root, env, windowsHide: true, timeout: 15_000, stdio: /** @type {const} */ ('ignore') };
  const compilation = spawnSync(compiler, ['/noconfig', '/nologo', '/r:System.dll', '/platform:x64',
    '/out:launcher.exe', 'launcher.cs'], options);
  if (compilation.status !== 0 || spawnSync(launcher, ['create'], options).status !== 0)
    throw new Error('Isolation unavailable.');
  try {
    return await run({ launcher, cwd, env });
  } finally {
    if (spawnSync(launcher, ['delete'], options).status !== 0 && spawnSync(launcher, ['delete'], options).status !== 0)
      throw new Error('AppContainer cleanup failed.');
  }
}

// One-shot, x64 .NET Framework bridge for Win32 STARTUPINFOEX. No shell or
// user-provided source. Only the random profile name is embedded in the program.
/** @param {string} name */
function launcherSource(name) {
  return `using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

class Probe {
  [StructLayout(LayoutKind.Sequential)]
  struct StartupInfoEx {
    public int cb;
    public IntPtr reserved, desktop, title;
    public int x, y, width, height, charsX, charsY, fill, flags;
    public short show, reservedSize;
    public IntPtr reservedData, stdin, stdout, stderr, attributes;
  }
  struct ProcessInfo {
    public IntPtr process, thread;
    public int pid, tid;
  }
  struct SecurityCapabilities {
    public IntPtr sid, capabilities;
    public int count, reserved;
  }
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on Windows x64.
  [StructLayout(LayoutKind.Explicit, Size=144)]
  struct Limits { [FieldOffset(16)] public int flags; }

  const string name = "extensor.agy.${name}";
  [DllImport("userenv", CharSet=CharSet.Unicode)]
  static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr caps, int count, out IntPtr sid);
  [DllImport("userenv", CharSet=CharSet.Unicode)]
  static extern int DeleteAppContainerProfile(string name);
  [DllImport("userenv", CharSet=CharSet.Unicode)]
  static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32")] static extern IntPtr CreateJobObject(IntPtr attrs, IntPtr name);
  [DllImport("kernel32")] static extern bool SetInformationJobObject(IntPtr job, int type, ref Limits info, int size);
  [DllImport("kernel32")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32")] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32")] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key,
    ref SecurityCapabilities value, IntPtr size, IntPtr prev, IntPtr length);
  [DllImport("kernel32", CharSet=CharSet.Unicode)]
  static extern bool CreateProcess(string file, StringBuilder args, IntPtr pa, IntPtr ta, bool inherit,
    int flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
  [DllImport("kernel32")] static extern int WaitForSingleObject(IntPtr handle, int timeout);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr process, out int exitCode);

  static void Allow(string path, SecurityIdentifier sid, FileSystemRights rights) {
    var acl = Directory.GetAccessControl(path);
    acl.AddAccessRule(new FileSystemAccessRule(sid, rights,
      InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
    Directory.SetAccessControl(path, acl);
  }

  [DllImport("kernel32")] static extern IntPtr GetEnvironmentStringsW();

  static int Main(string[] args) {
    var none = IntPtr.Zero;
    IntPtr package;
    if (args.Length == 1 && args[0] == "create")
      return CreateAppContainerProfile(name, name, name, none, 0, out package);
    if (args.Length == 1 && args[0] == "delete") return DeleteAppContainerProfile(name);
    var job = CreateJobObject(none, none);
    var limits = new Limits { flags = 0x2000 }; // KILL_ON_JOB_CLOSE, including any session workers.
    if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) ||
        !AssignProcessToJobObject(job, new IntPtr(-1))) return 91;

    var caps = new SecurityCapabilities();
    if (DeriveAppContainerSidFromAppContainerName(name, out caps.sid) != 0)
      return 92;
    var sid = new SecurityIdentifier(caps.sid);
    var root = AppDomain.CurrentDomain.BaseDirectory;
    Allow(root, sid, FileSystemRights.ReadAndExecute);
    Allow(Path.Combine(root, "data"), sid, FileSystemRights.Modify);

    var info = new StartupInfoEx {
      flags = 0x100, stdin = GetStdHandle(-10), stdout = GetStdHandle(-11), stderr = GetStdHandle(-12)
    };
    info.cb = Marshal.SizeOf(info);
    var size = none;
    InitializeProcThreadAttributeList(none, 1, 0, ref size);
    info.attributes = Marshal.AllocHGlobal(size);
    if (!InitializeProcThreadAttributeList(info.attributes, 1, 0, ref size) ||
        !UpdateProcThreadAttribute(info.attributes, 0, new IntPtr(0x20009), ref caps,
          new IntPtr(Marshal.SizeOf(caps)), none, none)) return 93; // SECURITY_CAPABILITIES

    ProcessInfo child;
    if (!CreateProcess(Path.Combine(root, "agy.exe"), new StringBuilder(Environment.CommandLine), none, none,
        true, 0x08080400, GetEnvironmentStringsW(), Environment.CurrentDirectory, ref info, out child)) return 95;
    int result;
    return WaitForSingleObject(child.process, -1) == 0 && GetExitCodeProcess(child.process, out result) ? result : 94;
  }
}`;
}
