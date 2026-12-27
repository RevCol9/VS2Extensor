// Opt-in Windows integration. Never run during activation, packaging or npm test.
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { build } from 'esbuild';

const [code, codex, scenario] = process.argv.slice(2);
if (process.platform !== 'win32' || process.arch !== 'x64' || !code || !codex ||
    !isAbsolute(code) || !isAbsolute(codex)) {
  throw Error('Pass absolute paths to trusted VS Code and Codex executables on Windows x64.');
}
const root = await realpath(await mkdtemp(join(tmpdir(), 'extensor-dual-')));
try {
  // The test CLI trusts only this synthetic folder. Never inherit a parent repository.
  for (let dir = root; ; dir = dirname(dir)) {
    if (await stat(join(dir, '.git')).then(() => true, e => e.code !== 'ENOENT')) throw Error('Unsafe TEMP root.');
    if (dir === dirname(dir)) break;
  }
  const cwd = join(root, 'workspace');
  const user = join(root, 'user');
  const runner = join(root, 'runner.cjs');
  for (const dir of [cwd, join(user, 'User'), join(root, 'extensions'), join(root, 'codex'),
    join(root, 'tmp'), join(root, 'profile'), join(root, 'data')]) await mkdir(dir, { recursive: true });
  await writeFile(join(user, 'User', 'settings.json'), JSON.stringify({
    'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false, 'chat.disableAIFeatures': true, 'git.enabled': false,
    'workbench.startupEditor': 'none', 'terminal.integrated.enablePersistentSessions': false
  }));
  await build({ entryPoints: ['tests/vscode/codex-dual.ts'], platform: 'node',
    bundle: true, outfile: runner, external: ['vscode'] });
  const { SystemRoot, COMSPEC, WINDIR } = process.env;
  const offline = 'http://127.0.0.1:1';
  const env = {
    SystemRoot, COMSPEC, WINDIR, PATH: join(SystemRoot || 'C:\\Windows', 'System32'),
    TMP: join(root, 'tmp'), TEMP: join(root, 'tmp'), USERPROFILE: join(root, 'profile'),
    HOME: join(root, 'profile'), APPDATA: root, LOCALAPPDATA: root, CODEX_HOME: join(root, 'codex'),
    ANTIGRAVITY_APP_DATA_DIR: join(root, 'data'), ANTIGRAVITY_CLI_DATA_DIR: join(root, 'data'),
    CLAUDE_CONFIG_DIR: join(root, 'data'), HTTP_PROXY: offline, HTTPS_PROXY: offline,
    OPENAI_BASE_URL: offline + '/v1', NO_PROXY: '127.0.0.1,localhost',
    EXTENSOR_TEST_COMPACT: scenario === '--compact' ? '1' : '0',
    EXTENSOR_TEST_CODEX: codex, EXTENSOR_TEST_DIST: resolve('dist')
  };
  console.log(execFileSync(codex, ['--version'], { cwd, env, windowsHide: true, timeout: 5000 }).toString().trim());
  const child = spawn(code, [cwd, '--new-window', '--disable-extensions', '--disable-updates', '--disable-telemetry',
    '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--user-data-dir=' + user,
    '--extensions-dir=' + join(root, 'extensions'), '--extensionDevelopmentPath=' + process.cwd(),
    '--extensionTestsPath=' + runner], { env, stdio: 'ignore', windowsHide: true });
  const watchdog = setTimeout(() => child.kill(), 155_000);
  try {
    const [exit] = await once(child, 'close');
    const report = await readFile(join(root, 'report.json'), 'utf8').catch(() => '');
    if (report) console.log(report);
    if (exit !== 0 || !report || !JSON.parse(report).passed) throw Error('Dual Codex integration failed.');
  } finally {
    clearTimeout(watchdog);
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
