// node --import tsx/esm scripts/test-vsix-install.mjs "<Code.exe>" . "<package.vsix>"
// Keep Puppeteer's CommonJS browser callbacks out of the TS transpiler.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { buildSync } from 'esbuild';
import { resolveProjectIdentity } from '../src/collaboration/domain/identity';
import { ensureCollaborationStorage } from '../src/collaboration/storage/paths';
import { samples as scaleSamples, seed as seedScaleDb } from '../tests/fixtures/collaboration-scale.mjs';

const require = createRequire(import.meta.url);
const executableArg = process.argv[2] || process.env.VSCODE_EXECUTABLE_PATH;
if (!executableArg || !existsSync(executableArg)) {
  throw new Error('Pass the local VS Code executable path as argv[2] or VSCODE_EXECUTABLE_PATH.');
}
/** @type {string} */
const executable = executableArg;
const puppeteer = require(require.resolve('puppeteer-core', { paths: [process.argv[3] || process.cwd()] }));
const vsixPath = resolve(process.argv[4] || 'extensor-0.1.0.vsix');
if (!existsSync(vsixPath)) throw new Error('VSIX not found: ' + vsixPath);
const { exerciseVsix, seedHistory } = require(resolve('tests/vscode/vsix-bench.cjs'));

const testRoot = resolve('.vscode-test');
mkdirSync(testRoot, { recursive: true });
const sandbox = mkdtempSync(join(testRoot, 'vsix-install-'));
const user = join(sandbox, 'user');
const extensions = join(sandbox, 'extensions');
const rootS = join(sandbox, 'root-s');
const rootL = join(sandbox, 'root-l');
const desktop = join(sandbox, 'antigravity');
const cli = join(sandbox, 'antigravity-cli');
const codexSmall = join(sandbox, 'codex-s');
const codexLarge = join(sandbox, 'codex-l');
const claude = join(sandbox, 'claude');

for (const dir of [
  join(user, 'User'), extensions, rootS, rootL,
  join(desktop, 'conversations'), join(cli, 'conversations'),
  join(codexSmall, 'sessions'), join(codexLarge, 'sessions'),
  join(claude, 'projects')
]) {
  mkdirSync(dir, { recursive: true });
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {number} tokens
 */
function seedAntigravityDb(dir, name, tokens) {
  const db = new DatabaseSync(join(dir, 'conversations', name + '.db'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps(idx,metadata); CREATE TABLE gen_metadata(idx,data)');
  db.prepare('INSERT INTO gen_metadata VALUES(1, ?)').run(Buffer.from([10, 4, 34, 2, 16, tokens]));
  db.close();
}

/**
 * @param {string} sessionsDir
 * @param {number} fileCount
 * @param {number} recordsPerFile
 * @param {string} cwd
 */
function seedCodexSessions(sessionsDir, fileCount, recordsPerFile, cwd) {
  const baseTs = Date.now() - 3600_000;
  for (let f = 0; f < fileCount; f++) {
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: `codex-${f}`, cwd } })
    ];
    for (let r = 0; r < recordsPerFile; r++) {
      lines.push(JSON.stringify({
        type: 'token_usage_record',
        timestamp: new Date(baseTs + ((f * recordsPerFile + r) % 86400) * 1000).toISOString(),
        payload: {
          model: r % 2 === 0 ? 'gpt-5-codex' : 'o4-mini',
          usage: { input_tokens: 100, cached_input_tokens: 300, output_tokens: 50 }
        }
      }));
    }
    writeFileSync(join(sessionsDir, `s${f}.jsonl`), lines.join('\n') + '\n');
  }
}

/**
 * @param {string} rootPath
 * @param {typeof scaleSamples[0]} sample
 */
async function seedCollabProject(rootPath, sample) {
  const realRoot = realpathSync(rootPath);
  const identity = resolveProjectIdentity({
    environmentId: `local:${process.platform}`,
    rootPath: realRoot,
    platform: process.platform === 'win32' ? 'win32' : 'posix'
  });
  if (!identity.ok) throw new Error(identity.code);
  const loc = await ensureCollaborationStorage({ dataRoot: desktop, projectId: identity.projectId });
  if (!loc.ok) throw new Error(loc.message);
  const db = new DatabaseSync(loc.databasePath);
  try {
    seedScaleDb(db, sample, identity.projectId);
  } finally {
    db.close();
  }
}

// Seed Sample S (100 files * 100 records = 10,000 requests; 2 groups, 10 members, 500 revisions / 200 active)
// Seed Sample L (1000 files * 100 records = 100,000 requests; 100 members, 10,000 revisions / 500 active)
seedAntigravityDb(desktop, 'desktop', 5);
seedCodexSessions(join(codexSmall, 'sessions'), 100, 100, rootS);
seedCodexSessions(join(codexLarge, 'sessions'), 1000, 100, rootS);
await seedCollabProject(rootS, scaleSamples[0]);
await seedCollabProject(rootL, scaleSamples[1]);
const history = seedHistory({
  codex: join(sandbox, 'codex-history'), 'claude-code': claude, 'antigravity-app': desktop, agy: cli
}, rootS);

const wsFile = join(sandbox, 'vsix-bench.code-workspace');
writeFileSync(wsFile, JSON.stringify({
  folders: [
    { name: 'root-s', path: rootS },
    { name: 'root-l', path: rootL }
  ]
}, null, 2));

writeFileSync(join(user, 'User', 'settings.json'), JSON.stringify({
  'telemetry.telemetryLevel': 'off',
  'workbench.startupEditor': 'none',
  'update.mode': 'none',
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'git.enabled': false,
  'chat.disableAIFeatures': true,
  'window.title': 'Extensor VSIX Install Acceptance',
  'extensor.refreshIntervalMinutes': 1,
  'extensor.antigravityDataDir': desktop,
  'extensor.codexDataDir': codexSmall,
  'extensor.claudeDataDir': claude
}, null, 2));

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(VSCODE_|ELECTRON_)/i.test(key)) delete env[key];
}
Object.assign(env, {
  ANTIGRAVITY_APP_DATA_DIR: desktop,
  ANTIGRAVITY_CLI_DATA_DIR: cli,
  CODEX_HOME: codexSmall,
  CLAUDE_CONFIG_DIR: claude
});

/**
 * Resolve VS Code CLI script (resources/app/out/cli.js) for --install-extension / --uninstall-extension,
 * because invoking Code.exe directly on Windows launches the GUI wrapper instead of exiting synchronously.
 * @param {string} exePath
 */
function findVsCodeCliJs(exePath) {
  const base = dirname(exePath);
  const direct = join(base, 'resources', 'app', 'out', 'cli.js');
  if (existsSync(direct)) return direct;
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = join(base, entry.name, 'resources', 'app', 'out', 'cli.js');
    if (existsSync(nested)) return nested;
  }
  return '';
}

/**
 * @param {string} exePath
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} cliEnv
 */
function runVsCodeCli(exePath, args, cliEnv) {
  const cliScript = findVsCodeCliJs(exePath);
  if (!cliScript) throw new Error('Could not locate VS Code resources/app/out/cli.js near ' + exePath);
  return execFileSync(exePath, [cliScript, ...args], {
    env: { ...cliEnv, VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000
  });
}

// 1. Install the VSIX into the isolated extensions directory (M10-07.1)
console.log('[VSIX] Installing', vsixPath, 'into', extensions);
const installOut = runVsCodeCli(executable, [
  '--user-data-dir=' + user,
  '--extensions-dir=' + extensions,
  '--install-extension', vsixPath,
  '--force'
], env);
console.log('[VSIX] Install output:', installOut.trim());

const runner = join(sandbox, 'runner.cjs');
buildSync({
  entryPoints: ['tests/vscode/vsix-host.ts'],
  outfile: runner,
  bundle: true,
  platform: 'node',
  external: ['vscode']
});

// 2. Create a minimal empty test-harness extension dir so VS Code runs --extensionTestsPath
// while loading revcol.extensor strictly from the isolated installed VSIX directory (asserted in vsix-host.ts).
const harnessDir = join(sandbox, 'test-harness');
mkdirSync(harnessDir, { recursive: true });
writeFileSync(join(harnessDir, 'package.json'), JSON.stringify({
  name: 'extensor-vsix-test-harness',
  publisher: 'local-test',
  version: '0.0.1',
  engines: { vscode: '^1.101.0' }
}));

const child = spawn(executable, [
  wsFile,
  '--new-window',
  '--disable-updates',
  '--disable-telemetry',
  '--skip-welcome',
  '--skip-release-notes',
  '--locale=en',
  '--disable-workspace-trust',
  '--remote-debugging-port=0',
  '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + user,
  '--extensions-dir=' + extensions,
  '--extensionDevelopmentPath=' + harnessDir,
  '--extensionTestsPath=' + runner
], { env, stdio: 'ignore', windowsHide: true });

const exit = once(child, 'exit');
const timeout = setTimeout(() => { child.kill(); }, 300_000);

try {
  const bench = await exerciseVsix(puppeteer, sandbox, child, { desktop, codexSmall, codexLarge });
  writeFileSync(join(sandbox, 'done'), '');
  const [code] = await exit;
  const hostReport = JSON.parse(readFileSync(join(sandbox, 'host.json'), 'utf8'));
  if (code !== 0 || !hostReport.completed) {
    throw new Error(`Installed VSIX host failed: code=${code}, report=${JSON.stringify(hostReport)}`);
  }

  // 3. Uninstall VSIX in isolated profile to verify clean uninstall (M10-08.2)
  const uninstallOut = runVsCodeCli(executable, [
    '--user-data-dir=' + user,
    '--extensions-dir=' + extensions,
    '--uninstall-extension', 'revcol.extensor'
  ], env);

  history.verifyOriginal();
  const logs = join(user, 'logs');
  const warnings = existsSync(logs)
    ? readdirSync(logs, { recursive: true, encoding: 'utf8' })
        .filter(path => path.endsWith('.log'))
        .flatMap(path => readFileSync(join(logs, path), 'utf8').split(/\r?\n/))
        .filter(line => /\[(warning|error)\].*revcol\.extensor/i.test(line))
    : [];

  const vsixBytes = statSync(vsixPath).size;
  const vsixSha256 = createHash('sha256').update(readFileSync(vsixPath)).digest('hex');

  console.log(JSON.stringify({
    vsix: { path: vsixPath, bytes: vsixBytes, sha256: vsixSha256 },
    hostReport,
    bench,
    uninstallOk: /uninstalled/i.test(uninstallOut),
    warnings
  }, null, 2));
} catch (error) {
  writeFileSync(join(sandbox, 'abort'), '');
  child.kill();
  throw error;
} finally {
  await exit;
  clearTimeout(timeout);
  if (!process.env.EXTENSOR_KEEP_TEST_DATA) {
    await rm(sandbox, { recursive: true, force: true, maxRetries: 6 });
  }
}
