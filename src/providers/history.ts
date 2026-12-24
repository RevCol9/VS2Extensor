import { deserialize, serialize } from 'node:v8';
import type { SummaryRecord } from '../summary-records';
import type { UsageScopeResult } from '../workspace/scope';

export interface ProviderHistory {
  lastSuccessAtMs: number;
  totalRecords: number;
  unattributedRecords: number;
  data: SharedArrayBuffer;
}

export type UsageHistory = Map<string, ProviderHistory>;

// Each scan runs in a fresh worker. Share immutable bytes with the next worker
// so the extension host never has to clone or parse a history of request objects.
// Keep only scoped aggregation fields, without session IDs, branches or errors.
function saveUsage(scope: UsageScopeResult, lastSuccessAtMs: number): ProviderHistory {
  const bytes = serialize(scope.records.map((row): SummaryRecord => ({
    timestampMs: row.timestampMs, agent: row.agent, model: row.model,
    projectName: row.projectName || row.projectPath,
    inputTokens: row.inputTokens, cacheReadTokens: row.cacheReadTokens,
    outputTokens: row.outputTokens, status: row.status
  })));
  const data = new SharedArrayBuffer(bytes.length);
  new Uint8Array(data).set(bytes);
  return {
    lastSuccessAtMs, data, totalRecords: scope.totalRecords,
    unattributedRecords: scope.unattributedRecords
  };
}

export function effectiveUsage(
  history: UsageHistory | undefined, key: string | undefined,
  complete: boolean, now: number, readScope: () => UsageScopeResult
) {
  const previous = !complete && key ? history?.get(key) : undefined;
  if (previous) {
    const records: SummaryRecord[] = deserialize(new Uint8Array(previous.data));
    return { ...previous, records, stale: true };
  }
  const current = readScope();
  if (complete && history && key) history.set(key, saveUsage(current, now));
  return { ...current, stale: false, lastSuccessAtMs: complete ? now : undefined };
}
