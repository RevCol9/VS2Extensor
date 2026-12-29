import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { resolveCliDataDirectory } from '../vendor/agy-core/analytics.mjs';
import type { UsageSnapshot } from './shared/types';
import { AntigravityProvider } from './providers/antigravity';
import { ClaudeCodeProvider } from './providers/claude-code';
import { CodexProvider } from './providers/codex';
import { ProviderRegistry } from './providers/registry';
import type { UsageProvider } from './providers/types';
import { summarizeRecords, type SummaryRecord } from './summary-records';
import { providerUsage, type UsageHistory } from './providers/history';
import type { UsageScopeMode } from './workspace/scope';
import { filterUsageRecordsByScope } from './workspace/scope';

export interface ReadUsageSnapshotOptions {
  dataDirectory?: string;
  codexDataDirectory?: string;
  claudeDataDirectory?: string;
  includeAntigravity?: boolean;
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

interface UsageSource {
  id: string;
  directory: string;
  storage: 'sqlite' | 'sessions' | 'projects';
  createProvider?: () => UsageProvider;
}

// Resolve the same enabled paths for the host and the scan worker, without touching disk.
export function usageSources(options: ReadUsageSnapshotOptions): UsageSource[] {
  const sources: UsageSource[] = [];
  const desktop = options.includeAntigravity !== false;
  const app = resolveDataDirectory(options.dataDirectory);
  const cli = options.includeCli === false ? '' : resolveCliDataDirectory(app);
  const cliDirectory = desktop && cli && !relative(app, cli) ? '' : cli;
  if (desktop || cliDirectory) {
    // One reader deduplicates aliased directories and database files across both sources.
    const createProvider = () => new AntigravityProvider({
      dataDirectory: app, includeAntigravity: desktop, includeCli: !!cliDirectory, cliDataDirectory: cliDirectory
    });
    if (desktop) sources.push({ id: 'antigravity', directory: app, storage: 'sqlite', createProvider });
    if (cliDirectory) sources.push({
      id: 'agy-cli', directory: cliDirectory, storage: 'sqlite', createProvider: desktop ? undefined : createProvider
    });
  }
  if (options.includeCodex !== false) {
    const directory = resolveCodexDataDirectory(options.codexDataDirectory);
    sources.push({ id: 'codex', directory, storage: 'sessions',
      createProvider: () => new CodexProvider({ dataDirectory: directory }) });
  }
  if (options.includeClaude !== false) {
    const directory = resolveClaudeDataDirectory(options.claudeDataDirectory);
    sources.push({ id: 'claude-code', directory, storage: 'projects',
      createProvider: () => new ClaudeCodeProvider({ dataDirectory: directory }) });
  }
  return sources;
}

export function usageWatchTargets(options: ReadUsageSnapshotOptions): { root: string; pattern: string }[] {
  return usageSources(options).map(({ directory, storage }) => storage === 'sqlite'
    ? { root: join(directory, 'conversations'), pattern: '*.{db,db-wal}' }
    : { root: join(directory, storage), pattern: '**/*.jsonl' });
}

// Only the last configuration of each enabled source is eligible for reuse.
export function retainUsageHistory(history: UsageHistory, options: ReadUsageSnapshotOptions, sources = usageSources(options)) {
  const scope = [options.scope ?? 'current', [...(options.workspaceFolders ?? [])].sort()];
  const keys = new Map(sources.map(({ id, directory }) => [id, JSON.stringify([id, directory, scope])]));
  const active = new Set(keys.values());
  for (const key of history.keys()) if (!active.has(key)) history.delete(key);
  return keys;
}

export async function readUsageSnapshot(
  options: ReadUsageSnapshotOptions = {},
  history?: UsageHistory
): Promise<UsageSnapshot> {
  const { force = false, workspaceFolders = [], scope = 'current', signal } = options;
  const sources = usageSources(options);
  const dataDir = sources[0]?.directory ?? '';
  const keys = history && retainUsageHistory(history, options, sources);
  const registry = new ProviderRegistry();
  for (const source of sources) {
    if (source.createProvider) registry.register(source.createProvider());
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
  const scopeFolders = workspaceFolders.map(folder => ({ path: folder }));
  const scopeOptions = { mode: scope, workspaceFolders: scopeFolders };
  const { mode, workspaceCount } = filterUsageRecordsByScope([], scopeOptions);
  const records: SummaryRecord[] = [];
  let totalRecords = 0;
  let unattributedRecords = 0;
  const providerPaths = new Map(sources.map(source => [source.id, source.directory]));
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
