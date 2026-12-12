import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { UsageSnapshot } from './shared/types';
import { AntigravityProvider } from './providers/antigravity';
import { ProviderRegistry } from './providers/registry';
import { summarizeRecords } from './summary-records';
import type { UsageScopeMode } from './workspace/scope';
import { filterUsageRecordsByScope } from './workspace/scope';

export interface ReadUsageSnapshotOptions {
  dataDirectory?: string;
  includeCli?: boolean;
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

export async function readUsageSnapshot(
  options: ReadUsageSnapshotOptions = {}
): Promise<UsageSnapshot> {
  const {
    dataDirectory,
    includeCli = true,
    force = false,
    workspaceFolders = [],
    scope = 'current',
    signal
  } = options;
  const dataDir = resolveDataDirectory(dataDirectory);
  const registry = new ProviderRegistry();
  registry.register(new AntigravityProvider({
    dataDirectory: dataDir,
    includeCli
  }));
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
  const result = scan.results[0];

  if (!result?.ok) {
    return {
      ok: false,
      code: result?.code === 'DATA_DIRECTORY_NOT_FOUND'
        ? 'DATA_DIRECTORY_NOT_FOUND'
        : 'SCAN_FAILED',
      message: result?.error || 'Usage scan failed.',
      dataDir,
      durationMs: scan.durationMs
    };
  }

  const scoped = filterUsageRecordsByScope(scan.records, {
    mode: scope,
    workspaceFolders: workspaceFolders.map(folder => ({ path: folder }))
  });

  return {
    ok: true,
    dataDir,
    data: summarizeRecords(scoped.records),
    durationMs: scan.durationMs,
    scope: scoped.mode,
    workspaceCount: scoped.workspaceCount,
    totalRecords: scoped.totalRecords,
    unattributedRecords: scoped.unattributedRecords
  };
}
