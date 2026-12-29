import type {
  DaySummary,
  HourSummary,
  ModelSummary,
  ProjectSummary,
  RecentRequestSummary,
  SourceSummary,
  UsageBreakdown,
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

const HISTORY_DAY_LIMIT = 366;
// JavaScript Date accepts up to 100 million days from the epoch.
const MAX_DATE_MS = 100_000_000 * 86_400_000;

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
  'inputTokens' | 'cacheReadTokens' | 'outputTokens' | 'status' | 'aborted'>;

export interface SummarizeOptions {
  recentLimit?: number;
  dayLimit?: number;
  now?: number;
  updatedAtMs?: number;
}

function sourceIdForAgent(agent: string): string {
  return Object.hasOwn(SOURCE_IDS, agent) ? SOURCE_IDS[agent] : agent || 'unknown';
}

function sourceLabel(sourceId: string): string {
  return Object.hasOwn(SOURCE_LABELS, sourceId) ? SOURCE_LABELS[sourceId] : sourceId || 'Unknown';
}

function projectForRecord(record: SummaryRecord): string {
  return record.projectName || record.projectPath || 'Unattributed';
}

interface RangeBucketAccumulator extends UsageBreakdown {
  models: Map<string, ModelSummary>;
  sources: Map<string, SourceSummary>;
  projects: Map<string, ProjectSummary>;
  topRecent: SummaryRecord[];
  topErrors: SummaryRecord[];
}

function emptyBreakdown(): UsageBreakdown {
  return {
    requests: 0,
    tokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    errors: 0,
    aborted: 0
  };
}

function createAccumulator(): RangeBucketAccumulator {
  return {
    ...emptyBreakdown(),
    models: new Map(),
    sources: new Map(),
    projects: new Map(),
    topRecent: [],
    topErrors: []
  };
}

type UsageCounts = Omit<HourSummary, 'hour'>;

function addUsage(row: UsageCounts, record: SummaryRecord, tokens: number): void {
  row.requests += 1;
  row.tokens += tokens;
  row.inputTokens += record.inputTokens;
  row.cacheReadTokens += record.cacheReadTokens;
  row.outputTokens += record.outputTokens;
  if (record.status === 'error') {
    row.errors += 1;
    if (record.aborted === true) row.aborted = (row.aborted ?? 0) + 1;
  }
}

function keepRecent(rows: SummaryRecord[], record: SummaryRecord, cap: number): void {
  if (!cap || (rows.length === cap && record.timestampMs <= rows[cap - 1].timestampMs)) return;
  let pos = rows.length;
  while (pos > 0 && record.timestampMs > rows[pos - 1].timestampMs) pos -= 1;
  rows.splice(pos, 0, record);
  if (rows.length > cap) rows.pop();
}

function addRecordToBucket(
  bucket: RangeBucketAccumulator,
  record: SummaryRecord,
  tokens: number,
  sourceId: string,
  project: string,
  recentCap: number
): void {
  addUsage(bucket, record, tokens);

  let modelEntry = bucket.models.get(record.model);
  if (!modelEntry) {
    modelEntry = { model: record.model, ...emptyBreakdown() };
    bucket.models.set(record.model, modelEntry);
  }
  addUsage(modelEntry, record, tokens);

  let sourceEntry = bucket.sources.get(sourceId);
  if (!sourceEntry) {
    sourceEntry = { id: sourceId, label: sourceLabel(sourceId), ...emptyBreakdown() };
    bucket.sources.set(sourceId, sourceEntry);
  }
  addUsage(sourceEntry, record, tokens);

  let projectEntry = bucket.projects.get(project);
  if (!projectEntry) {
    projectEntry = { name: project, ...emptyBreakdown() };
    bucket.projects.set(project, projectEntry);
  }
  addUsage(projectEntry, record, tokens);

  keepRecent(bucket.topRecent, record, recentCap);
  if (record.status === 'error') keepRecent(bucket.topErrors, record, recentCap);
}

function recentRequest(record: SummaryRecord): RecentRequestSummary {
  // A fallback snapshot may carry a path in projectName. Keep paths out of request details.
  const project = record.projectName;
  return {
    timestampMs: record.timestampMs,
    model: record.model,
    source: sourceLabel(sourceIdForAgent(record.agent)),
    project: project && !/[\\/]/.test(project) ? project : 'Unattributed',
    tokens: sumTokens(
      record.inputTokens,
      record.cacheReadTokens,
      record.outputTokens
    ),
    status: record.status,
    ...(record.status === 'error' && record.aborted === true ? { aborted: true } : {})
  };
}

function finalizeBucket(bucket: RangeBucketAccumulator, days: DaySummary[]): UsageRangeSummary {
  return {
    totalRequests: bucket.requests,
    totalErrors: bucket.errors,
    totalAborted: bucket.aborted,
    inputTokens: bucket.inputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    outputTokens: bucket.outputTokens,
    totalTokens: bucket.tokens,
    cacheHitRate: calculateCacheHitRate(bucket.inputTokens, bucket.cacheReadTokens),
    errorRate: calculateErrorRate(bucket.errors, bucket.requests),
    sources: [...bucket.sources.values()].sort(
      (a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label)
    ),
    models: [...bucket.models.values()].sort(
      (a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model)
    ),
    projects: [...bucket.projects.values()].sort(
      (a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name)
    ),
    days,
    recent: bucket.topRecent.map(recentRequest),
    recentErrors: bucket.topErrors.map(recentRequest)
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
  const days = new Map<string, DaySummary & UsageCounts>();
  const weekDays: DaySummary[] = [];
  const todayDays: DaySummary[] = [];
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

  for (const entry of records) {
    const timestampMs = entry.timestampMs > MAX_DATE_MS ? 0 : nonNegativeNumber(entry.timestampMs);
    const record = entry.timestampMs === timestampMs ? entry : { ...entry, timestampMs };
    const tokens = sumTokens(
      record.inputTokens,
      record.cacheReadTokens,
      record.outputTokens
    );
    const sourceId = sourceIdForAgent(record.agent);
    const project = projectForRecord(record);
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

    const inWeek = timestampMs > 0 && timestampMs >= sevenDayStartMs && timestampMs < todayEndMs;
    const inToday = inWeek && timestampMs >= todayStartMs;
    // Both ranges start and end at local midnight, so they can share daily totals.
    if (dayId) {
      let day = days.get(dayId);
      if (!day) {
        day = { date: dayId, requests: 0, tokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, errors: 0 };
        days.set(dayId, day);
        if (inWeek) weekDays.push(day);
        if (inToday) todayDays.push(day);
      }
      addUsage(day, record, tokens);
    }

    addRecordToBucket(allBucket, record, tokens, sourceId, project, cap);

    if (inWeek) {
      addRecordToBucket(sevenDayBucket, record, tokens, sourceId, project, cap);
      if (inToday) {
        addRecordToBucket(todayBucket, record, tokens, sourceId, project, cap);
        // Use wall-clock labels: spring gaps stay empty and both fall occurrences share a bucket.
        const hourIndex = new Date(timestampMs).getHours();
        addUsage(todayHourBuckets[hourIndex], record, tokens);
        if (hourIndex > maxTodayHour) maxTodayHour = hourIndex;
        hasTodayHourData = true;
      }
    }
  }

  const byDate = (a: DaySummary, b: DaySummary) => a.date.localeCompare(b.date);
  const allDays = [...days.values()].sort(byDate);
  const allSummary = finalizeBucket(allBucket, allDays.slice(-dayLimit));
  const sevenDaySummary = finalizeBucket(sevenDayBucket, weekDays.sort(byDate));
  const todaySummary = finalizeBucket(todayBucket, todayDays);

  return {
    generatedAt: now,
    updatedAtMs: options.updatedAtMs ?? latestTimestampMs,
    ...allSummary,
    historyDays: allDays.slice(-HISTORY_DAY_LIMIT),
    ranges: {
      all: allSummary,
      '7d': sevenDaySummary,
      today: todaySummary
    },
    todayHours: hasTodayHourData ? todayHourBuckets.slice(0, maxTodayHour + 1) : []
  };
}
