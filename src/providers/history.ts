import { deserialize, serialize } from 'node:v8';
import type { SummaryRecord } from '../summary-records';
import { filterUsageRecordsByScope, type UsageScopeOptions, type UsageScopeResult } from '../workspace/scope';
import type { ProviderResult, ProviderSource } from './types';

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
    outputTokens: row.outputTokens, status: row.status,
    ...(row.aborted ? { aborted: true } : {})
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
    return { ...previous, records, stale: true as const };
  }
  const current = readScope();
  if (complete && history && key) history.set(key, saveUsage(current, now));
  return { ...current, stale: false as const, lastSuccessAtMs: complete ? now : undefined };
}

export function providerUsage(
  result: ProviderResult, history: UsageHistory | undefined, keys: ReadonlyMap<string, string> | undefined,
  now: number, scope: UsageScopeOptions
) {
  const records = result.ok ? result.records : [];
  const sources: readonly ProviderSource[] = result.sources ?? [{
    agent: result.providerId, label: result.label, status: result.ok && !result.warning ? 'complete' : 'failed'
  }];
  const missing: string[] = [];
  const parts = [];
  let staleAt: number | undefined;
  for (const source of sources) {
    const key = keys?.get(source.agent);
    if (source.status === 'duplicate') {
      if (key) history?.delete(key);
      continue;
    }
    const current = () => {
      const rows = sources.length === 1 ? records : records.filter(row => row.agent === source.agent);
      return filterUsageRecordsByScope(rows, scope);
    };
    // Mixed file results already contain the last trusted records alongside live siblings.
    const part = source.status === 'cached'
      ? { ...current(), stale: true, lastSuccessAtMs: key ? history?.get(key)?.lastSuccessAtMs : undefined }
      : effectiveUsage(history, key, source.status === 'complete', now, current);
    if (part.stale && part.lastSuccessAtMs !== undefined) {
      // One provider row displays the oldest fallback, even as its sibling refreshes.
      staleAt = Math.min(staleAt ?? Infinity, part.lastSuccessAtMs);
      if (source.status === 'missing') missing.push(source.label);
    }
    parts.push(part);
  }
  return {
    parts,
    stale: parts.some(part => part.stale),
    lastSuccessAtMs: staleAt ?? (parts.some(part => part.lastSuccessAtMs !== undefined) ? now : undefined),
    warning: missing.length ? `${missing.join(' / ')} conversations directory is missing.` : undefined
  };
}
