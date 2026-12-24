import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const executable = process.argv[2] || process.env.VSCODE_EXECUTABLE_PATH;
if (!executable || !existsSync(executable)) throw new Error('Pass the local VS Code executable path.');
const puppeteer = require(require.resolve('puppeteer-core', { paths: [process.argv[3] || process.cwd()] }));
const { exercise } = require(resolve('tests/vscode/sidebar.cjs'));
const root = resolve('.vscode-test');
mkdirSync(root, { recursive: true });
const sandbox = mkdtempSync(join(root, 'host-'));
const workspace = join(sandbox, 'workspace');
const user = join(sandbox, 'user');
const extensions = join(sandbox, 'extensions');
const desktop = join(sandbox, 'antigravity');
const cli = join(sandbox, 'antigravity-cli');
const codex = join(sandbox, 'codex');
const claude = join(sandbox, 'claude');
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(VSCODE_|ELECTRON_)/i.test(key)) delete env[key];
Object.assign(env, { ANTIGRAVITY_APP_DATA_DIR: desktop, ANTIGRAVITY_CLI_DATA_DIR: cli,
  CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude });
for (const path of [workspace, join(user, 'User'), extensions, join(codex, 'sessions'),
  join(claude, 'projects'), join(desktop, 'conversations'), join(cli, 'conversations')]) {
  mkdirSync(path, { recursive: true });
}
writeFileSync(join(user, 'User', 'settings.json'), JSON.stringify({
  'telemetry.telemetryLevel': 'off', 'workbench.startupEditor': 'none', 'update.mode': 'none',
  'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'git.enabled': false,
  'chat.disableAIFeatures': true, 'window.title': 'Extensor integration test',
  'extensor.refreshIntervalMinutes': 1,
  'extensor.antigravityDataDir': desktop, 'extensor.codexDataDir': codex, 'extensor.claudeDataDir': claude
}));
writeFileSync(join(codex, 'sessions', 'usage.jsonl'), [
  { type: 'session_meta', payload: { id: 's', cwd: workspace } },
  { type: 'token_usage_record', payload: { model: 'In workspace', usage: { input_tokens: 10, output_tokens: 5 } } }
].map(event => JSON.stringify(event)).join('\n'));
writeFileSync(join(claude, 'projects', 'usage.jsonl'), JSON.stringify({
  // Keep the parent segment in the log so the host must resolve it before filtering.
  type: 'assistant', sessionId: 'c', cwd: workspace + '/../outside',
  message: { model: 'Outside', usage: { input_tokens: 20, output_tokens: 5 } }
}));

/** @param {string} dir @param {string} name @param {number} tokens */
function database(dir, name, tokens) {
  const db = new DatabaseSync(join(dir, 'conversations', name + '.db'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps(idx,metadata); CREATE TABLE gen_metadata(idx,data)');
  db.prepare('INSERT INTO gen_metadata VALUES(1, ?)').run(Buffer.from([10,4,34,2,16,tokens]));
  return db;
}

const runner = join(sandbox, 'runner.cjs');
buildSync({ entryPoints: ['tests/vscode/host.ts'], outfile: runner,
  bundle: true, platform: 'node', external: ['vscode'] });
database(desktop, 'desktop', 5).close();
const live = database(cli, 'cli', 7);
console.log('Isolated test', sandbox);
const child = spawn(executable, [workspace, '--new-window', '--disable-extensions', '--disable-updates',
  '--disable-telemetry', '--skip-welcome', '--skip-release-notes', '--locale=en', '--disable-workspace-trust',
  '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + user, '--extensions-dir=' + extensions,
  '--extensionDevelopmentPath=' + process.cwd(), '--extensionTestsPath=' + runner
], { env, stdio: 'ignore', windowsHide: true });
const exit = once(child, 'exit');
const timeout = setTimeout(() => child.kill(), 180_000);
try {
  const result = await exercise(puppeteer, sandbox, child);
  writeFileSync(join(sandbox, 'done'), '');
  const [code] = await exit;
  const report = JSON.parse(readFileSync(join(sandbox, 'host.json'), 'utf8'));
  if (code !== 0 || !report.completed) throw new Error('Extension host failed: ' + code);
  const logs = join(user, 'logs');
  const warnings = readdirSync(logs, { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith('.log'))
    .flatMap(path => readFileSync(join(logs, path), 'utf8').split(/\r?\n/))
    .filter(line => /\[(warning|error)\].*revcol\.extensor/i.test(line));
  console.log(JSON.stringify({ ...report, ...result, warnings }, null, 2));
} catch (error) {
  writeFileSync(join(sandbox, 'abort'), '');
  throw error;
} finally {
  live.close();
  await exit;
  clearTimeout(timeout);
}
if (!process.env.EXTENSOR_KEEP_TEST_DATA) {
  await rm(sandbox, { recursive: true, force: true, maxRetries: 5 });
}
