import type {
  DaySummary,
  ModelSummary,
  ProjectSummary,
  RecentRequestSummary,
  SourceSummary,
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

function projectForRecord(record: UsageRecord): string {
  return record.projectName || record.projectPath || 'Unattributed';
}

export function summarizeRecords(
  records: readonly UsageRecord[],
  options: SummarizeOptions = {}
): UsageSummary {
  const {
    recentLimit = 12,
    dayLimit = 14,
    now = Date.now()
  } = options;
  const models = new Map<string, ModelSummary>();
  const sources = new Map<string, SourceSummary>();
  const projects = new Map<string, ProjectSummary>();
  const days = new Map<string, DaySummary>();
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let errorCount = 0;
  let latestTimestampMs = 0;
  const topRecent: UsageRecord[] = [];
  const cap = Math.max(0, Math.floor(recentLimit));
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
    inputTokens += record.inputTokens;
    cacheReadTokens += record.cacheReadTokens;
    outputTokens += record.outputTokens;
    if (timestampMs > latestTimestampMs) latestTimestampMs = timestampMs;
    if (record.status === 'error') errorCount += 1;

    const modelEntry = models.get(record.model) ?? {
      model: record.model,
      requests: 0,
      tokens: 0
    };
    modelEntry.requests += 1;
    modelEntry.tokens += tokens;
    models.set(record.model, modelEntry);

    const sourceEntry = sources.get(sourceId) ?? {
      id: sourceId,
      label: sourceLabel(sourceId),
      requests: 0,
      tokens: 0
    };
    sourceEntry.requests += 1;
    sourceEntry.tokens += tokens;
    sources.set(sourceId, sourceEntry);

    const projectEntry = projects.get(project) ?? {
      name: project,
      requests: 0,
      tokens: 0
    };
    projectEntry.requests += 1;
    projectEntry.tokens += tokens;
    projects.set(project, projectEntry);

    if (timestampMs > 0) {
      let id: string;
      if (timestampMs >= cachedDayStart && timestampMs < cachedDayEnd) {
        id = cachedDayId;
      } else {
        const date = new Date(timestampMs);
        const year = date.getFullYear();
        const month = date.getMonth();
        const day = date.getDate();
        cachedDayStart = new Date(year, month, day).getTime();
        cachedDayEnd = new Date(year, month, day + 1).getTime();
        cachedDayId = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        id = cachedDayId;
      }
      const dayEntry = days.get(id) ?? { date: id, requests: 0, tokens: 0 };
      dayEntry.requests += 1;
      dayEntry.tokens += tokens;
      days.set(id, dayEntry);
    }

    if (cap > 0) {
      const ts = record.timestampMs;
      if (topRecent.length < cap || ts > topRecent[topRecent.length - 1].timestampMs) {
        let pos = topRecent.length;
        while (pos > 0 && ts > topRecent[pos - 1].timestampMs) pos -= 1;
        if (pos < cap) {
          topRecent.splice(pos, 0, record);
          if (topRecent.length > cap) topRecent.pop();
        }
      }
    }
  }

  const recent: RecentRequestSummary[] = topRecent.map(record => ({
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
    generatedAt: now,
    updatedAtMs: options.updatedAtMs ?? latestTimestampMs,
    totalRequests: records.length,
    totalErrors: errorCount,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
    cacheHitRate: calculateCacheHitRate(inputTokens, cacheReadTokens),
    errorRate: calculateErrorRate(errorCount, records.length),
    sources: [...sources.values()].sort(
      (a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label)
    ),
    models: [...models.values()].sort(
      (a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model)
    ),
    projects: [...projects.values()].sort(
      (a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name)
    ),
    days: [...days.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-dayLimit),
    recent
  };
}
