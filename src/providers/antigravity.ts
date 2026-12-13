import { existsSync } from 'node:fs';
import { flushPendingAnalyticsWrites, usageDashboard } from '../../vendor/agy-core/analytics.mjs';
import type {
  UsageDashboardOptions,
  UsageDashboardResult
} from '../../vendor/agy-core/analytics.mjs';
import { normalizeUsageRecord } from '../model/usage';
import type {
  ProviderContext,
  ProviderPayload,
  ProviderDescriptor,
  UsageProvider
} from './types';

export type AntigravityDashboardReader = (
  appDataDir: string,
  options?: UsageDashboardOptions
) => UsageDashboardResult;

export interface AntigravityProviderOptions {
  dataDirectory: string;
  includeCli?: boolean;
  dashboardReader?: AntigravityDashboardReader;
}

export class AntigravityProvider implements UsageProvider {
  readonly descriptor: ProviderDescriptor = {
    id: 'antigravity',
    label: 'Antigravity / agy CLI',
    description: 'Reads local Antigravity desktop and agy CLI usage data.'
  };

  private readonly dataDirectory: string;
  private readonly includeCli: boolean;
  private readonly dashboardReader: AntigravityDashboardReader;

  constructor(options: AntigravityProviderOptions) {
    this.dataDirectory = options.dataDirectory;
    this.includeCli = options.includeCli !== false;
    this.dashboardReader = options.dashboardReader ?? usageDashboard;
  }

  async scan(context: ProviderContext): Promise<ProviderPayload> {
    if (!existsSync(this.dataDirectory)) {
      return {
        ok: false,
        code: 'DATA_DIRECTORY_NOT_FOUND',
        error: 'Antigravity data directory was not found.'
      };
    }

    try {
      const dashboard = this.dashboardReader(this.dataDirectory, {
        force: context.force,
        maxAgeMs: 0,
        includeCli: this.includeCli,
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

      if (dashboard.failedReads) {
        const message = `${dashboard.failedReads} Antigravity database or directory read(s) failed.`;
        if (!dashboard.readableDatabases && !records.length) {
          return { ok: false, code: 'SCAN_FAILED', error: message };
        }
        return { ok: true, records, warning: message };
      }
      return { ok: true, records };
    } catch (error) {
      return {
        ok: false,
        code: 'SCAN_FAILED',
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
}
