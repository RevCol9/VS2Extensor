import type { UsageRecord, UsageSummary } from './model/usage';
import {
  asRecord,
  nonNegativeNumber,
  normalizeUsageRecord
} from './model/usage';
import {
  summarizeRecords,
  type SummarizeOptions
} from './summary-records';

export { summarizeRecords };
export type { SummarizeOptions };

export function summarizeDashboard(
  dashboard: unknown,
  options: SummarizeOptions = {}
): UsageSummary {
  const dashboardRecord = asRecord(dashboard);
  const rawRequests = Array.isArray(dashboardRecord?.requests)
    ? dashboardRecord.requests
    : [];
  const records: UsageRecord[] = [];

  rawRequests.forEach((request, index) => {
    const record = normalizeUsageRecord(request, {
      fallbackId: `dashboard:${index}`
    });
    if (record) records.push(record);
  });

  return summarizeRecords(records, {
    ...options,
    updatedAtMs: nonNegativeNumber(dashboardRecord?.updatedAtMs)
  });
}
