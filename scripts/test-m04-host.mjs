import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const modulesOnly = process.argv.includes('--modules-only');
const args = process.argv.slice(2).filter(arg => !['--blocked-only', '--no-clipboard', '--modules-only'].includes(arg));
const executableArg = args[0] || process.env.VSCODE_EXECUTABLE_PATH;
if (!executableArg || !existsSync(executableArg)) {
  throw new Error('Pass the local VS Code executable path as argv[2] or VSCODE_EXECUTABLE_PATH.');
}
/** @type {string} */
const executable = executableArg;
const puppeteer = require(require.resolve('puppeteer-core', { paths: [args[1] || process.cwd()] }));
const { exerciseMain, exerciseStorage, exerciseModules } = require(resolve('tests/vscode/m04-sidebar.cjs'));

const testRoot = resolve('.vscode-test');
mkdirSync(testRoot, { recursive: true });

/**
 * @typedef {{
 *   mode: 'multiroot' | 'untrusted' | 'empty' | 'standalone';
 *   trusted: boolean;
 *   run: (puppeteer: unknown, root: string, child: import('node:child_process').ChildProcess) => Promise<unknown>;
 * }} ScenarioOptions
 */

/**
 * @param {string} name
 * @param {ScenarioOptions} options
 */
async function runScenario(name, options) {
  const sandbox = mkdtempSync(join(testRoot, `m04-${name}-`));
  const user = join(sandbox, 'user');
  const extensions = join(sandbox, 'extensions');
  const home = join(sandbox, 'home');
  const codex = join(sandbox, 'codex');
  const claude = join(sandbox, 'claude');

  for (const dir of [
    join(user, 'User'), extensions,
    home, join(codex, 'sessions'), join(claude, 'projects')
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const targetArgs = [];
  if (options.mode === 'multiroot') {
    const rootA = join(sandbox, 'root-a');
    const rootB = join(sandbox, 'root-b');
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const wsFile = join(sandbox, 'multi.code-workspace');
    writeFileSync(wsFile, JSON.stringify({
      folders: [{ name: 'root-a', path: rootA }, { name: 'root-b', path: rootB }]
    }, null, 2));
    writeFileSync(join(codex, 'sessions', 'usage.jsonl'), [
      { type: 'session_meta', payload: { id: 's1', cwd: rootA } },
      { type: 'token_usage_record', payload: { model: 'gpt-5-codex', usage: { input_tokens: 100, output_tokens: 50 } } }
    ].map(line => JSON.stringify(line)).join('\n'));
    targetArgs.push(wsFile);
  } else if (options.mode !== 'empty') {
    const rootA = join(sandbox, options.mode + '-root');
    mkdirSync(rootA, { recursive: true });
    targetArgs.push(rootA);
    if (modulesOnly) {
      mkdirSync(join(sandbox, 'alternate'));
      writeFileSync(join(codex, 'sessions', 'usage.jsonl'), [
        { type: 'session_meta', payload: { id: 'english', cwd: rootA } },
        { type: 'token_usage_record', payload: { model: 'Example', usage: { input_tokens: 100, output_tokens: 50 } } }
      ].map(line => JSON.stringify(line)).join('\n'));
    }
  }

  const settings = {
    'telemetry.telemetryLevel': 'off',
    'workbench.startupEditor': 'none',
    'update.mode': 'none',
    'extensions.autoCheckUpdates': false,
    'extensions.autoUpdate': false,
    'git.enabled': false,
    'chat.disableAIFeatures': true,
    'window.title': `Extensor M04-10 (${name})`,
    'extensor.refreshIntervalMinutes': 5,
    'extensor.includeCli': false,
    'extensor.includeCodex': options.mode === 'multiroot',
    'extensor.includeClaude': options.mode === 'multiroot',
    'extensor.codexDataDir': codex,
    'extensor.claudeDataDir': claude,
    ...(modulesOnly ? {
      'extensor.language': 'auto', 'extensor.includeAntigravity': false,
      'extensor.includeCodex': true, 'extensor.collaborationEnabled': false
    } : {}),
    ...(options.mode === 'untrusted' ? {
      'security.workspace.trust.enabled': true,
      'security.workspace.trust.startupPrompt': 'never',
      'security.workspace.trust.banner': 'never',
      'security.workspace.trust.emptyWindow': false
    } : {})
  };
  writeFileSync(join(user, 'User', 'settings.json'), JSON.stringify(settings, null, 2));

  const runner = join(sandbox, 'runner.cjs');
  buildSync({
    entryPoints: ['tests/vscode/m04-host.ts'],
    outfile: runner,
    bundle: true,
    platform: 'node',
    external: ['vscode']
  });

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(VSCODE_|ELECTRON_|ANTIGRAVITY_(?:APP|CLI)_DATA_DIR$)/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codex,
    CLAUDE_CONFIG_DIR: claude
  });

  const cliArgs = [
    ...targetArgs,
    '--new-window',
    '--disable-extensions',
    '--disable-updates',
    '--disable-telemetry',
    '--skip-welcome',
    '--skip-release-notes',
    '--locale=en',
    ...(options.trusted ? ['--disable-workspace-trust'] : []),
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + user,
    '--extensions-dir=' + extensions,
    '--extensionDevelopmentPath=' + process.cwd(),
    '--extensionTestsPath=' + runner
  ];

  console.log(`[M04-10] Launching ${name} in ${sandbox}`);
  const child = spawn(executable, cliArgs, { env, stdio: 'ignore', windowsHide: true });
  const exit = once(child, 'exit');
  const timeout = setTimeout(() => { child.kill(); }, 240_000);

  try {
    const uiResult = await options.run(puppeteer, sandbox, child);
    writeFileSync(join(sandbox, 'done'), '');
    const [code] = await exit;
    const hostReport = JSON.parse(readFileSync(join(sandbox, 'host.json'), 'utf8'));
    if (code !== 0 || !hostReport.completed) {
      throw new Error(`Host exited with code=${code}, report=${JSON.stringify(hostReport)}`);
    }
    if (existsSync(join(home, '.gemini', 'antigravity'))) throw new Error('Unexpected Antigravity data root');
    const collabDir = join(user, 'User', 'globalStorage', 'revcol.extensor', 'plugin_data', 'extensor', 'collaboration');
    const collabDbFiles = existsSync(collabDir)
      ? readdirSync(collabDir, { recursive: true, encoding: 'utf8' })
          .filter(entry => String(entry).endsWith('state.sqlite'))
      : [];
    const logs = join(user, 'logs');
    const warnings = existsSync(logs)
      ? readdirSync(logs, { recursive: true, encoding: 'utf8' })
          .filter(path => path.endsWith('.log'))
          .flatMap(path => readFileSync(join(logs, path), 'utf8').split(/\r?\n/))
          .filter(line => /\[(warning|error)\].*revcol\.extensor/i.test(line))
      : [];
    return {
      scenario: name,
      hostReport,
      uiResult,
      collabDbCount: collabDbFiles.length,
      warnings
    };
  } catch (error) {
    writeFileSync(join(sandbox, 'abort'), '');
    throw error;
  } finally {
    await exit;
    clearTimeout(timeout);
    if (!process.env.EXTENSOR_KEEP_TEST_DATA) {
      await rm(sandbox, { recursive: true, force: true, maxRetries: 6 });
    }
  }
}

/** @type {Record<string, Awaited<ReturnType<typeof runScenario>>>} */
const summary = {};

if (modulesOnly) {
  summary.modules = await runScenario('modules', {
    mode: 'standalone', trusted: true, run: exerciseModules
  });
  if (summary.modules.collabDbCount !== 1) throw new Error('Expected the original collaboration store to survive.');
} else {
  // Allow storage-boundary checks without the main scenario's system clipboard writes.
  if (!process.argv.includes('--blocked-only')) {
    summary.standalone = await runScenario('standalone', {
      mode: 'standalone',
      trusted: true,
      run: (p, root, child) => exerciseStorage(p, root, child, '尚未创建协作组', true)
    });
    if (summary.standalone.collabDbCount !== 1) throw new Error('Expected exactly one extension-private database.');
  }

  if (!process.argv.includes('--blocked-only') && !process.argv.includes('--no-clipboard')) {
    summary.main = await runScenario('main', {
      mode: 'multiroot',
      trusted: true,
      run: (p, root, child) => exerciseMain(p, root, child)
    });
    if (summary.main.collabDbCount !== 2) {
      throw new Error('Expected 2 isolated project SQLite databases in main scenario, got ' + summary.main.collabDbCount);
    }
  }

  summary.untrusted = await runScenario('untrusted', {
    mode: 'untrusted',
    trusted: false,
    run: (p, root, child) => exerciseStorage(p, root, child, '工作区未受信任，协作已暂停')
  });
  if (summary.untrusted.hostReport.isTrusted !== false) {
    throw new Error('Untrusted scenario did not actually run in restricted mode!');
  }
  if (summary.untrusted.collabDbCount !== 0) {
    throw new Error('Untrusted workspace unexpectedly created a collaboration SQLite database!');
  }

  summary.noProject = await runScenario('no-project', {
    mode: 'empty',
    trusted: true,
    run: (p, root, child) => exerciseStorage(p, root, child, '打开项目后可建立协作组')
  });
  if (summary.noProject.collabDbCount !== 0) {
    throw new Error('Empty workspace unexpectedly created a collaboration SQLite database!');
  }
}

console.log(JSON.stringify(summary, null, 2));
