import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { flushPendingAnalyticsWrites, resolveCliDataDirectory, usageDashboard } from '../../vendor/agy-core/analytics.mjs';
import type {
  UsageDashboardOptions,
  UsageDashboardResult
} from '../../vendor/agy-core/analytics.mjs';
import { normalizeUsageRecord } from '../model/usage';
import type {
  ProviderContext,
  ProviderPayload,
  ProviderDescriptor,
  ProviderSource,
  UsageProvider
} from './types';

export const scanStages = new AsyncLocalStorage<NonNullable<UsageDashboardOptions['sqliteStages']>>();

export type AntigravityDashboardReader = (
  appDataDir: string,
  options?: UsageDashboardOptions
) => UsageDashboardResult;

export interface AntigravityProviderOptions {
  dataDirectory: string;
  includeAntigravity?: boolean;
  includeCli?: boolean;
  cliDataDirectory?: string;
  dashboardReader?: AntigravityDashboardReader;
}

function dashboardSources(appDir: string, cliDir: string, reads?: UsageDashboardResult['sourceReads']): ProviderSource[] {
  const sources: ProviderSource[] = [];
  if (appDir) {
    sources.push({ agent: 'antigravity', label: 'Antigravity desktop', status: reads?.app ?? 'failed' });
  }
  if (cliDir) {
    // The dashboard omits the CLI when both paths resolve to the same directory.
    const status = reads ? reads.cli ?? 'duplicate' : 'failed';
    sources.push({ agent: 'agy-cli', label: 'agy CLI', status });
  }
  return sources;
}

export class AntigravityProvider implements UsageProvider {
  readonly descriptor: ProviderDescriptor;

  constructor(private readonly options: AntigravityProviderOptions) {
    const desktop = options.includeAntigravity !== false;
    this.descriptor = {
      id: desktop ? 'antigravity' : 'agy-cli',
      label: !desktop ? 'agy CLI' : options.includeCli === false ? 'Antigravity desktop' : 'Antigravity / agy CLI',
      description: 'Reads local Antigravity desktop and agy CLI usage data.'
    };
  }

  async scan(context: ProviderContext): Promise<ProviderPayload> {
    const { dataDirectory, includeAntigravity = true, includeCli = true, dashboardReader = usageDashboard } = this.options;
    const appDir = includeAntigravity ? dataDirectory : '';
    const cliDir = includeCli ? this.options.cliDataDirectory ?? resolveCliDataDirectory(dataDirectory, context.env) : '';
    if ((!appDir || !existsSync(appDir)) && (!cliDir || !existsSync(cliDir))) {
      return {
        ok: false,
        code: 'DATA_DIRECTORY_NOT_FOUND',
        sources: dashboardSources(appDir, cliDir, { app: 'missing', cli: 'missing' }),
        error: !appDir ? 'agy CLI data directory was not found.'
          : cliDir ? 'Antigravity and agy CLI data directories were not found.'
          : 'Antigravity data directory was not found.'
      };
    }

    try {
      const dashboard = dashboardReader(dataDirectory, {
        sqliteStages: scanStages.getStore(),
        force: context.force,
        maxAgeMs: 0,
        includeApp: includeAntigravity,
        includeCli,
        cliDataDir: cliDir,
        includeT3Acp: false,
        includeOrcaAcp: false,
        includeExternalAcp: false,
        readExternalAcpEmail: false,
        env: context.env
      });
      // The scan worker exits as soon as it posts its result.
      await flushPendingAnalyticsWrites({ timeoutMs: 0 });
      const rawRequests = Array.isArray(dashboard.requests)
        ? dashboard.requests
        : [];
      const records = rawRequests.flatMap((request, index) => {
        const record = normalizeUsageRecord(request, {
          fallbackId: `antigravity:${index}`
        });
        if (!record) return [];
        return [record.agent === 'unknown'
          ? { ...record, agent: 'antigravity' }
          : record];
      });

      const path = dashboard.cliOnly ? cliDir : appDir;
      const sources = dashboard.sourceReads && dashboardSources(appDir, cliDir, dashboard.sourceReads);
      if (dashboard.failedReads) {
        const failed = sources?.filter(source => source.status === 'failed').map(source => source.label);
        const label = failed?.join(' / ') || 'Antigravity';
        const message = `${dashboard.failedReads} ${label} database or directory read(s) failed.`;
        const complete = sources?.some(source => source.status === 'complete');
        if (!complete && !dashboard.readableDatabases && !records.length) {
          return { ok: false, code: 'SCAN_FAILED', error: message, sources };
        }
        return { ok: true, records, path, warning: message, sources };
      }
      return { ok: true, records, path, sources };
    } catch (error) {
      return {
        ok: false,
        code: 'SCAN_FAILED',
        sources: dashboardSources(appDir, cliDir),
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
}
