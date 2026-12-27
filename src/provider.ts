import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { resolveCliDataDirectory } from '../vendor/agy-core/analytics.mjs';
import type { UsageSnapshot } from './shared/types';
import { AntigravityProvider } from './providers/antigravity';
import { ClaudeCodeProvider } from './providers/claude-code';
import { CodexProvider } from './providers/codex';
import { ProviderRegistry } from './providers/registry';
import { summarizeRecords, type SummaryRecord } from './summary-records';
import { providerUsage, type UsageHistory } from './providers/history';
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

// Only the last configuration of each enabled source is eligible for reuse.
export function retainUsageHistory(history: UsageHistory, options: ReadUsageSnapshotOptions) {
  const dir = resolveDataDirectory(options.dataDirectory);
  const scope = [options.scope ?? 'current', [...(options.workspaceFolders ?? [])].sort()];
  const keys = new Map<string, string>();
  const cli = options.includeCli === false ? '' : resolveCliDataDirectory(dir);
  keys.set('antigravity', JSON.stringify(['antigravity', dir, scope]));
  if (cli && relative(dir, cli)) keys.set('agy-cli', JSON.stringify(['agy-cli', cli, scope]));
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
    const usage = providerUsage(result, history, keys, now, scopeOptions);
    const start = records.length;
    for (const part of usage.parts) {
      totalRecords += part.totalRecords;
      unattributedRecords += part.unattributedRecords;
      for (const record of part.records) records.push(record);
    }
    const message = result.ok ? [result.warning, usage.warning].filter(Boolean).join(' ') : result.error;
    return {
      providerId: result.providerId,
      label: result.label,
      status: result.ok
        ? message ? 'warning' as const : 'ok' as const
        : 'error' as const,
      ...(message ? { message } : {}),
      path: (result.ok && result.path) || providerPaths.get(result.providerId),
      recordCount: records.length - start,
      lastSuccessAtMs: usage.lastSuccessAtMs,
      stale: usage.stale,
      durationMs: result.durationMs
    };
  });

  if (!records.length && !providers.some(provider => provider.lastSuccessAtMs !== undefined)) {
    const failure = failedResults[0];
    return {
      ok: false,
      code: failure?.code === 'DATA_DIRECTORY_NOT_FOUND' ? 'DATA_DIRECTORY_NOT_FOUND' : 'SCAN_FAILED',
      message: failure?.error || providers[0]?.message || 'Usage scan failed.',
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
    providerWarnings: providers.flatMap(provider =>
      provider.status === 'warning' && provider.message ? [provider.message] : []
    ),
    providerFailures: failedResults.map(result => ({
      providerId: result.providerId,
      label: result.label,
      message: result.error
    }))
  };
}
