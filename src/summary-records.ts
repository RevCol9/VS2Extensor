import type {
  DaySummary,
  HourSummary,
  ModelSummary,
  ProjectSummary,
  RecentRequestSummary,
  SourceSummary,
  UsageRangeSummary,
  UsageRecord,
  UsageSummary
} from './model/usage';
import {
  calculateCacheHitRate,
  calculateErrorRate,
  nonNegativeNumber,
  sumTokens
} from './model/usage';

const SOURCE_LABELS = Object.freeze<Record<string, string>>({
  app: 'Antigravity',
  cli: 'agy CLI',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  t3: 'T3 Code',
  orca: 'Orca ACP',
  acp: 'External ACP'
});

const SOURCE_IDS = Object.freeze<Record<string, string>>({
  antigravity: 'app',
  'agy-cli': 'cli',
  t3: 't3',
  orca: 'orca',
  acp: 'acp'
});

export type SummaryRecord = Pick<UsageRecord,
  'timestampMs' | 'agent' | 'model' | 'projectName' | 'projectPath' |
  'inputTokens' | 'cacheReadTokens' | 'outputTokens' | 'status'>;

export interface SummarizeOptions {
  recentLimit?: number;
  dayLimit?: number;
  now?: number;
  updatedAtMs?: number;
}

function sourceIdForAgent(agent: string): string {
  return SOURCE_IDS[agent] ?? (agent || 'unknown');
}

function sourceLabel(sourceId: string): string {
  return SOURCE_LABELS[sourceId] ?? (sourceId || 'Unknown');
}

function projectForRecord(record: SummaryRecord): string {
  return record.projectName || record.projectPath || 'Unattributed';
}

interface RangeBucketAccumulator {
  totalRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  errorCount: number;
  models: Map<string, ModelSummary>;
  sources: Map<string, SourceSummary>;
  projects: Map<string, ProjectSummary>;
  days: Map<string, DaySummary>;
  topRecent: SummaryRecord[];
}

function createAccumulator(): RangeBucketAccumulator {
  return {
    totalRequests: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    errorCount: 0,
    models: new Map(),
    sources: new Map(),
    projects: new Map(),
    days: new Map(),
    topRecent: []
  };
}

function addRecordToBucket(
  bucket: RangeBucketAccumulator,
  record: SummaryRecord,
  tokens: number,
  sourceId: string,
  project: string,
  dayId: string,
  recentCap: number
): void {
  bucket.totalRequests += 1;
  bucket.inputTokens += record.inputTokens;
  bucket.cacheReadTokens += record.cacheReadTokens;
  bucket.outputTokens += record.outputTokens;
  if (record.status === 'error') bucket.errorCount += 1;

  const modelEntry = bucket.models.get(record.model) ?? {
    model: record.model,
    requests: 0,
    tokens: 0
  };
  modelEntry.requests += 1;
  modelEntry.tokens += tokens;
  bucket.models.set(record.model, modelEntry);

  const sourceEntry = bucket.sources.get(sourceId) ?? {
    id: sourceId,
    label: sourceLabel(sourceId),
    requests: 0,
    tokens: 0
  };
  sourceEntry.requests += 1;
  sourceEntry.tokens += tokens;
  bucket.sources.set(sourceId, sourceEntry);

  const projectEntry = bucket.projects.get(project) ?? {
    name: project,
    requests: 0,
    tokens: 0
  };
  projectEntry.requests += 1;
  projectEntry.tokens += tokens;
  bucket.projects.set(project, projectEntry);

  if (dayId) {
    const dayEntry = bucket.days.get(dayId) ?? {
      date: dayId,
      requests: 0,
      tokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      errors: 0
    };
    dayEntry.requests += 1;
    dayEntry.tokens += tokens;
    dayEntry.inputTokens = (dayEntry.inputTokens ?? 0) + record.inputTokens;
    dayEntry.cacheReadTokens = (dayEntry.cacheReadTokens ?? 0) + record.cacheReadTokens;
    dayEntry.outputTokens = (dayEntry.outputTokens ?? 0) + record.outputTokens;
    if (record.status === 'error') dayEntry.errors = (dayEntry.errors ?? 0) + 1;
    bucket.days.set(dayId, dayEntry);
  }

  if (recentCap > 0) {
    const ts = record.timestampMs;
    const topRecent = bucket.topRecent;
    if (topRecent.length < recentCap || ts > topRecent[topRecent.length - 1].timestampMs) {
      let pos = topRecent.length;
      while (pos > 0 && ts > topRecent[pos - 1].timestampMs) pos -= 1;
      if (pos < recentCap) {
        topRecent.splice(pos, 0, record);
        if (topRecent.length > recentCap) topRecent.pop();
      }
    }
  }
}

function finalizeBucket(
  bucket: RangeBucketAccumulator,
  dayLimit: number
): UsageRangeSummary {
  const recent: RecentRequestSummary[] = bucket.topRecent.map(record => ({
    timestampMs: record.timestampMs,
    model: record.model,
    source: sourceLabel(sourceIdForAgent(record.agent)),
    project: projectForRecord(record),
    tokens: sumTokens(
      record.inputTokens,
      record.cacheReadTokens,
      record.outputTokens
    ),
    status: record.status
  }));
  return {
    totalRequests: bucket.totalRequests,
    totalErrors: bucket.errorCount,
    inputTokens: bucket.inputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    outputTokens: bucket.outputTokens,
    totalTokens: bucket.inputTokens + bucket.cacheReadTokens + bucket.outputTokens,
    cacheHitRate: calculateCacheHitRate(bucket.inputTokens, bucket.cacheReadTokens),
    errorRate: calculateErrorRate(bucket.errorCount, bucket.totalRequests),
    sources: [...bucket.sources.values()].sort(
      (a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label)
    ),
    models: [...bucket.models.values()].sort(
      (a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model)
    ),
    projects: [...bucket.projects.values()].sort(
      (a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name)
    ),
    days: [...bucket.days.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-dayLimit),
    recent
  };
}

export function summarizeRecords(
  records: readonly SummaryRecord[],
  options: SummarizeOptions = {}
): UsageSummary {
  const {
    recentLimit = 12,
    dayLimit = 14,
    now = Date.now()
  } = options;
  const allBucket = createAccumulator();
  const sevenDayBucket = createAccumulator();
  const todayBucket = createAccumulator();
  const cap = Math.max(0, Math.floor(recentLimit));

  const nowDate = new Date(now);
  const todayStartMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate()
  ).getTime();
  const todayEndMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() + 1
  ).getTime();
  const sevenDayStartMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 6
  ).getTime();

  const todayHourBuckets: HourSummary[] = Array.from({ length: 24 }, (_, hour) => ({
    hour: `${String(hour).padStart(2, '0')}:00`,
    requests: 0,
    tokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    errors: 0
  }));
  let maxTodayHour = nowDate.getHours();
  let hasTodayHourData = false;

  let latestTimestampMs = 0;
  let cachedDayStart = -1;
  let cachedDayEnd = -1;
  let cachedDayId = '';

  for (const record of records) {
    const tokens = sumTokens(
      record.inputTokens,
      record.cacheReadTokens,
      record.outputTokens
    );
    const sourceId = sourceIdForAgent(record.agent);
    const project = projectForRecord(record);
    const timestampMs = nonNegativeNumber(record.timestampMs);
    if (timestampMs > latestTimestampMs) latestTimestampMs = timestampMs;

    let dayId = '';
    if (timestampMs > 0) {
      if (timestampMs >= cachedDayStart && timestampMs < cachedDayEnd) {
        dayId = cachedDayId;
      } else {
        const date = new Date(timestampMs);
        const year = date.getFullYear();
        const month = date.getMonth();
        const day = date.getDate();
        cachedDayStart = new Date(year, month, day).getTime();
        cachedDayEnd = new Date(year, month, day + 1).getTime();
        cachedDayId = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        dayId = cachedDayId;
      }
    }

    addRecordToBucket(allBucket, record, tokens, sourceId, project, dayId, cap);

    if (timestampMs >= sevenDayStartMs && timestampMs < todayEndMs) {
      addRecordToBucket(sevenDayBucket, record, tokens, sourceId, project, dayId, cap);
      if (timestampMs >= todayStartMs) {
        addRecordToBucket(todayBucket, record, tokens, sourceId, project, dayId, cap);
        // Use wall-clock labels: spring gaps stay empty and both fall occurrences share a bucket.
        const hourIndex = new Date(timestampMs).getHours();
        const h = todayHourBuckets[hourIndex];
        h.requests += 1;
        h.tokens += tokens;
        h.inputTokens += record.inputTokens;
        h.cacheReadTokens += record.cacheReadTokens;
        h.outputTokens += record.outputTokens;
        if (record.status === 'error') h.errors += 1;
        if (hourIndex > maxTodayHour) maxTodayHour = hourIndex;
        hasTodayHourData = true;
      }
    }
  }

  const allSummary = finalizeBucket(allBucket, dayLimit);
  const sevenDaySummary = finalizeBucket(sevenDayBucket, 7);
  const todaySummary = finalizeBucket(todayBucket, 1);

  return {
    generatedAt: now,
    updatedAtMs: options.updatedAtMs ?? latestTimestampMs,
    ...allSummary,
    ranges: {
      all: allSummary,
      '7d': sevenDaySummary,
      today: todaySummary
    },
    todayHours: hasTodayHourData ? todayHourBuckets.slice(0, maxTodayHour + 1) : []
  };
}
