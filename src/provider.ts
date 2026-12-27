import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveCliDataDirectory } from '../vendor/agy-core/analytics.mjs';
import type { UsageSnapshot } from './shared/types';
import { AntigravityProvider } from './providers/antigravity';
import { ClaudeCodeProvider } from './providers/claude-code';
import { CodexProvider } from './providers/codex';
import { ProviderRegistry } from './providers/registry';
import { summarizeRecords, type SummaryRecord } from './summary-records';
import { effectiveUsage, type UsageHistory } from './providers/history';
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

export { resolveCliDataDirectory };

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

// Only the last configuration of each enabled provider is eligible for reuse.
export function retainUsageHistory(history: UsageHistory, options: ReadUsageSnapshotOptions) {
  const dir = resolveDataDirectory(options.dataDirectory);
  const scope = [options.scope ?? 'current', [...(options.workspaceFolders ?? [])].sort()];
  const keys = new Map<string, string>();
  const cli = options.includeCli === false ? null : resolveCliDataDirectory(dir);
  keys.set('antigravity', JSON.stringify(['antigravity', dir, cli, scope]));
  if (options.includeCodex !== false) {
    keys.set('codex', JSON.stringify(['codex', resolveCodexDataDirectory(options.codexDataDirectory), scope]));
  }
  if (options.includeClaude !== false) {
    keys.set('claude-code', JSON.stringify(['claude-code', resolveClaudeDataDirectory(options.claudeDataDirectory), scope]));
  }
  const active = new Set(keys.values());
  for (const key of history.keys()) if (!active.has(key)) history.delete(key);
  return keys;
}

export async function readUsageSnapshot(
  options: ReadUsageSnapshotOptions = {},
  history?: UsageHistory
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
  const fileFallbacks = new Set<string>();
  registry.register(new AntigravityProvider({
    dataDirectory: dataDir,
    includeCli
  }));
  if (includeCodex) {
    registry.register(new CodexProvider({
      dataDirectory: codexDataDir, onFileFallback: () => fileFallbacks.add('codex')
    }));
  }
  if (includeClaude) {
    registry.register(new ClaudeCodeProvider({
      dataDirectory: claudeDataDir, onFileFallback: () => fileFallbacks.add('claude-code')
    }));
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

  const now = Date.now();
  const keys = history && retainUsageHistory(history, options);
  const scopeFolders = workspaceFolders.map(folder => ({ path: folder }));
  const scopeOptions = { mode: scope, workspaceFolders: scopeFolders };
  const { mode, workspaceCount } = filterUsageRecordsByScope([], scopeOptions);
  const records: SummaryRecord[] = [];
  let totalRecords = 0;
  let unattributedRecords = 0;
  const providerPaths = new Map<string, string>([
    ['antigravity', dataDir],
    ...(includeCodex ? [['codex', codexDataDir] as [string, string]] : []),
    ...(includeClaude ? [['claude-code', claudeDataDir] as [string, string]] : [])
  ]);
  const providers = scan.results.map(result => {
    const key = keys?.get(result.providerId);
    const readScope = () => filterUsageRecordsByScope(result.ok ? result.records : [], scopeOptions);
    // A per-file fallback keeps healthy sessions live without replacing complete history.
    const providerScope = fileFallbacks.has(result.providerId)
      ? { ...readScope(), stale: true, lastSuccessAtMs: key ? history?.get(key)?.lastSuccessAtMs : undefined }
      : effectiveUsage(history, key, result.ok && !result.warning, now, readScope);
    totalRecords += providerScope.totalRecords;
    unattributedRecords += providerScope.unattributedRecords;
    for (const record of providerScope.records) records.push(record);
    return {
      providerId: result.providerId,
      label: result.label,
      status: result.ok
        ? result.warning ? 'warning' as const : 'ok' as const
        : 'error' as const,
      ...(result.ok
        ? result.warning ? { message: result.warning } : {}
        : { message: result.error }),
      path: (result.ok && result.path) || providerPaths.get(result.providerId),
      recordCount: providerScope.records.length,
      lastSuccessAtMs: providerScope.lastSuccessAtMs,
      stale: providerScope.stale,
      durationMs: result.durationMs
    };
  });

  if (!records.length && !providers.some(provider => provider.lastSuccessAtMs !== undefined)) {
    const failure = failedResults[0];
    return {
      ok: false,
      code: failure?.code === 'DATA_DIRECTORY_NOT_FOUND' ? 'DATA_DIRECTORY_NOT_FOUND' : 'SCAN_FAILED',
      message: failure?.error || successfulResults[0]?.warning || 'Usage scan failed.',
      dataDir,
      durationMs: scan.durationMs
    };
  }

  return {
    ok: true,
    dataDir,
    data: summarizeRecords(records, { now }),
    durationMs: scan.durationMs,
    scope: mode,
    workspaceCount,
    totalRecords,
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
