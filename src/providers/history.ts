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

const ERROR = 1;
const ABORTED = 2;

// Store repeated labels once per source. Keep numbers as doubles, including large
// token counts and millisecond timestamps. Only a fallback needs row objects.
function packRecords(rows: readonly SummaryRecord[]) {
  const labels = new Map<string, number>();
  function labelId(value: string): number {
    const known = labels.get(value);
    if (known !== undefined) return known;
    const id = labels.size;
    labels.set(value, id);
    return id;
  }

  const count = rows.length;
  const timestamp = new Float64Array(count);
  const input = new Float64Array(count);
  const cacheRead = new Float64Array(count);
  const output = new Float64Array(count);
  const agent = new Uint32Array(count);
  const model = new Uint32Array(count);
  const project = new Uint32Array(count);
  const flags = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const row = rows[i];
    timestamp[i] = row.timestampMs;
    input[i] = row.inputTokens;
    cacheRead[i] = row.cacheReadTokens;
    output[i] = row.outputTokens;
    agent[i] = labelId(row.agent);
    model[i] = labelId(row.model);
    const name = row.projectName || row.projectPath;
    // Zero means no project, even if the first label is a valid project.
    if (name !== undefined) project[i] = labelId(name) + 1;
    flags[i] = (row.status === 'error' ? ERROR : 0) | (row.aborted ? ABORTED : 0);
  }
  return { labels: [...labels.keys()], timestamp, input, cacheRead, output, agent, model, project, flags };
}

function restoreRecords(data: SharedArrayBuffer): SummaryRecord[] {
  const columns: ReturnType<typeof packRecords> = deserialize(new Uint8Array(data));
  const { labels, timestamp, input, cacheRead, output, agent, model, project, flags } = columns;
  const rows = new Array<SummaryRecord>(timestamp.length);
  for (let i = 0; i < rows.length; i++) {
    rows[i] = {
      timestampMs: timestamp[i], agent: labels[agent[i]], model: labels[model[i]],
      projectName: project[i] ? labels[project[i] - 1] : undefined,
      inputTokens: input[i], cacheReadTokens: cacheRead[i], outputTokens: output[i],
      status: flags[i] & ERROR ? 'error' : 'ok',
      ...(flags[i] & ABORTED ? { aborted: true } : {})
    };
  }
  return rows;
}

// Each scan runs in a fresh worker. Share immutable bytes with the next worker
// so the extension host never has to clone or parse a history of request objects.
// Keep only scoped aggregation fields, without session IDs, branches or errors.
function saveUsage(scope: UsageScopeResult, lastSuccessAtMs: number): ProviderHistory {
  const bytes = serialize(packRecords(scope.records));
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
    const records = restoreRecords(previous.data);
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
