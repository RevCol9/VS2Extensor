import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { UsageSnapshot } from './shared/types';
import { AntigravityProvider } from './providers/antigravity';
import { ClaudeCodeProvider } from './providers/claude-code';
import { CodexProvider } from './providers/codex';
import { ProviderRegistry } from './providers/registry';
import { summarizeRecords } from './summary-records';
import type { UsageScopeMode } from './workspace/scope';
import { filterUsageRecordsByScope } from './workspace/scope';

export interface ReadUsageSnapshotOptions {
  dataDirectory?: string;
  codexDataDirectory?: string;
  claudeDataDirectory?: string;
  includeCli?: boolean;
  includeCodex?: boolean;
  includeClaude?: boolean;
  force?: boolean;
  workspaceFolders?: readonly string[];
  scope?: UsageScopeMode;
  signal?: AbortSignal;
}

export function resolveDataDirectory(configuredPath = ''): string {
  const configured = typeof configuredPath === 'string' ? configuredPath.trim() : '';
  if (configured) return resolve(configured);

  const environmentPath = process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (environmentPath) return resolve(environmentPath);

  return join(homedir(), '.gemini', 'antigravity');
}

export function resolveCliDataDirectory(dataDirectory: string): string {
  const configured = process.env.ANTIGRAVITY_CLI_DATA_DIR?.trim();
  if (configured !== undefined) return configured ? resolve(configured) : '';
  return basename(dataDirectory).toLowerCase() === 'antigravity'
    ? join(dirname(dataDirectory), 'antigravity-cli')
    : '';
}

export function resolveCodexDataDirectory(configuredPath = ''): string {
  const configured = typeof configuredPath === 'string' ? configuredPath.trim() : '';
  if (configured) return resolve(configured);

  const environmentPath = process.env.CODEX_HOME;
  if (environmentPath) return resolve(environmentPath);

  return join(homedir(), '.codex');
}

export function resolveClaudeDataDirectory(configuredPath = ''): string {
  const configured = typeof configuredPath === 'string' ? configuredPath.trim() : '';
  if (configured) return resolve(configured);

  const environmentPath = process.env.CLAUDE_CONFIG_DIR;
  if (environmentPath) return resolve(environmentPath);

  return join(homedir(), '.claude');
}

export async function readUsageSnapshot(
  options: ReadUsageSnapshotOptions = {}
): Promise<UsageSnapshot> {
  const {
    dataDirectory,
    codexDataDirectory,
    claudeDataDirectory,
    includeCli = true,
    includeCodex = true,
    includeClaude = true,
    force = false,
    workspaceFolders = [],
    scope = 'current',
    signal
  } = options;
  const dataDir = resolveDataDirectory(dataDirectory);
  const codexDataDir = resolveCodexDataDirectory(codexDataDirectory);
  const claudeDataDir = resolveClaudeDataDirectory(claudeDataDirectory);
  const registry = new ProviderRegistry();
  registry.register(new AntigravityProvider({
    dataDirectory: dataDir,
    includeCli
  }));
  if (includeCodex) {
    registry.register(new CodexProvider({ dataDirectory: codexDataDir }));
  }
  if (includeClaude) {
    registry.register(new ClaudeCodeProvider({ dataDirectory: claudeDataDir }));
  }
  const scan = await registry.scan({
    workspaceFolders,
    timeRange: {
      preset: 'all',
      startMs: 0,
      endMs: Number.MAX_SAFE_INTEGER
    },
    force,
    env: process.env,
    ...(signal ? { signal } : {})
  });
  const successfulResults = scan.results.filter(result => result.ok);
  const failedResults = scan.results.filter(result => !result.ok);

  if (successfulResults.length === 0 && failedResults.length > 0) {
    const firstFailure = failedResults[0];
    return {
      ok: false,
      code: firstFailure.code === 'DATA_DIRECTORY_NOT_FOUND'
        ? 'DATA_DIRECTORY_NOT_FOUND'
        : 'SCAN_FAILED',
      message: firstFailure.error || 'Usage scan failed.',
      dataDir,
      durationMs: scan.durationMs
    };
  }

  const scopeFolders = workspaceFolders.map(folder => ({ path: folder }));
  const scopeOptions = { mode: scope, workspaceFolders: scopeFolders };
  const { mode, workspaceCount } = filterUsageRecordsByScope([], scopeOptions);
  const records: typeof scan.records = mode === 'all' ? scan.records : [];
  let unattributedRecords = 0;
  const providerPaths = new Map<string, string>([
    ['antigravity', dataDir],
    ...(includeCodex ? [['codex', codexDataDir] as [string, string]] : []),
    ...(includeClaude ? [['claude-code', claudeDataDir] as [string, string]] : [])
  ]);
  const providers = scan.results.map(result => {
    const providerScope = filterUsageRecordsByScope(result.ok ? result.records : [], scopeOptions);
    unattributedRecords += providerScope.unattributedRecords;
    if (mode === 'current') {
      for (const record of providerScope.records) records.push(record);
    }
    return {
      providerId: result.providerId,
      label: result.label,
      status: result.ok
        ? result.warning ? 'warning' as const : 'ok' as const
        : 'error' as const,
      ...(result.ok
        ? result.warning ? { message: result.warning } : {}
        : { message: result.error }),
      ...(providerPaths.get(result.providerId)
        ? { path: providerPaths.get(result.providerId) }
        : {}),
      recordCount: providerScope.records.length,
      durationMs: result.durationMs
    };
  });

  return {
    ok: true,
    dataDir,
    data: summarizeRecords(records),
    durationMs: scan.durationMs,
    scope: mode,
    workspaceCount,
    totalRecords: scan.records.length,
    unattributedRecords,
    providers,
    providerWarnings: successfulResults.flatMap(result =>
      result.warning ? [result.warning] : []
    ),
    providerFailures: failedResults.map(result => ({
      providerId: result.providerId,
      label: result.label,
      message: result.error
    }))
  };
}
