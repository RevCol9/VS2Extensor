export interface SqliteStage {
  name: string;
  /** Shared [device, inode, ready] for the host to verify after worker exit. */
  identity: BigUint64Array;
}

export interface UsageDashboardOptions {
  sqliteStages?: ReadonlyMap<string, SqliteStage>;
  force?: boolean;
  maxAgeMs?: number;
  includeApp?: boolean;
  includeCli?: boolean;
  cliDataDir?: string;
  includeT3Acp?: boolean;
  includeOrcaAcp?: boolean;
  includeExternalAcp?: boolean;
  readExternalAcpEmail?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface UsageDashboardResult {
  cliOnly?: boolean;
  sourceReads?: Partial<Record<'app' | 'cli', 'complete' | 'missing' | 'failed'>>;
  failedReads?: number;
  readableDatabases?: number;
  requests?: unknown;
  updatedAtMs?: unknown;
}

export function resolveCliDataDirectory(dataDirectory: string, env?: NodeJS.ProcessEnv): string;

export function flushPendingAnalyticsWrites(options?: { timeoutMs: number }): Promise<void>;

export function usageDashboard(
  appDataDir: string,
  options?: UsageDashboardOptions
): UsageDashboardResult;
