export interface UsageDashboardOptions {
  force?: boolean;
  maxAgeMs?: number;
  includeCli?: boolean;
  includeT3Acp?: boolean;
  includeOrcaAcp?: boolean;
  includeExternalAcp?: boolean;
  readExternalAcpEmail?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface UsageDashboardResult {
  requests?: unknown;
  updatedAtMs?: unknown;
}

export function usageDashboard(
  appDataDir: string,
  options?: UsageDashboardOptions
): UsageDashboardResult;
