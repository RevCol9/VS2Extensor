import type {
  DaySummary,
  ModelSummary,
  ProjectSummary,
  RecentRequestSummary,
  RequestStatus,
  SourceSummary,
  UsageSummary
} from './shared/types';

type UnknownRecord = Record<string, unknown>;

const SOURCE_LABELS = Object.freeze<Record<string, string>>({
  app: 'Antigravity',
  cli: 'agy CLI',
  t3: 'T3 Code',
  orca: 'Orca ACP',
  acp: 'External ACP'
});

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function safeNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function requestTokens(request: UnknownRecord): number {
  return safeNumber(request.inputTokens) +
    safeNumber(request.cacheReadTokens) +
    safeNumber(request.outputTokens);
}

function sourceLabel(source: unknown): string {
  const sourceId = asText(source);
  return sourceId ? SOURCE_LABELS[sourceId] ?? sourceId : 'Unknown';
}

function resolveProject(request: UnknownRecord): string {
  const directName = asText(request.projectName);
  if (directName) return directName;

  const project = asRecord(request.project);
  const projectName = asText(project?.name);
  if (projectName) return projectName;

  const workspace = asRecord(request.workspace);
  const workspaceName = asText(workspace?.name);
  return workspaceName || 'Unattributed';
}

function isError(request: UnknownRecord): boolean {
  return Boolean(request.error) || request.status === 'error';
}

function dayKey(timestampMs: number): string {
  const date = new Date(timestampMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export interface SummarizeOptions {
  recentLimit?: number;
  dayLimit?: number;
  now?: number;
}

export function summarizeDashboard(
  dashboard: unknown,
  options: SummarizeOptions = {}
): UsageSummary {
  const {
    recentLimit = 12,
    dayLimit = 14,
    now = Date.now()
  } = options;
  const dashboardRecord = asRecord(dashboard);
  const rawRequests = Array.isArray(dashboardRecord?.requests)
    ? dashboardRecord.requests
    : [];
  const requests = rawRequests.filter(
    (request): request is UnknownRecord => asRecord(request) !== undefined
  );
  const models = new Map<string, ModelSummary>();
  const sources = new Map<string, SourceSummary>();
  const projects = new Map<string, ProjectSummary>();
  const days = new Map<string, DaySummary>();
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let errorCount = 0;

  for (const request of requests) {
    const tokens = requestTokens(request);
    const input = safeNumber(request.inputTokens);
    const cache = safeNumber(request.cacheReadTokens);
    const output = safeNumber(request.outputTokens);
    const source = asText(request.source) || 'app';
    const model = asText(request.model) || 'Unknown model';
    const project = resolveProject(request);
    const timestampMs = safeNumber(request.timestampMs);
    inputTokens += input;
    cacheReadTokens += cache;
    outputTokens += output;
    if (isError(request)) errorCount += 1;

    const modelEntry = models.get(model) ?? { model, requests: 0, tokens: 0 };
    modelEntry.requests += 1;
    modelEntry.tokens += tokens;
    models.set(model, modelEntry);

    const sourceEntry = sources.get(source) ?? {
      id: source,
      label: sourceLabel(source),
      requests: 0,
      tokens: 0
    };
    sourceEntry.requests += 1;
    sourceEntry.tokens += tokens;
    sources.set(source, sourceEntry);

    const projectEntry = projects.get(project) ?? {
      name: project,
      requests: 0,
      tokens: 0
    };
    projectEntry.requests += 1;
    projectEntry.tokens += tokens;
    projects.set(project, projectEntry);

    if (timestampMs > 0) {
      const id = dayKey(timestampMs);
      const dayEntry = days.get(id) ?? { date: id, requests: 0, tokens: 0 };
      dayEntry.requests += 1;
      dayEntry.tokens += tokens;
      days.set(id, dayEntry);
    }
  }

  const recent: RecentRequestSummary[] = requests
    .slice()
    .sort((a, b) => safeNumber(b.timestampMs) - safeNumber(a.timestampMs))
    .slice(0, recentLimit)
    .map(request => {
      const status: RequestStatus = isError(request) ? 'error' : 'ok';
      return {
        timestampMs: safeNumber(request.timestampMs),
        model: asText(request.model) || 'Unknown model',
        source: sourceLabel(request.source || 'app'),
        project: resolveProject(request),
        tokens: requestTokens(request),
        status
      };
    });

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const cacheEligibleTokens = inputTokens + cacheReadTokens;

  return {
    generatedAt: now,
    updatedAtMs: safeNumber(dashboardRecord?.updatedAtMs),
    totalRequests: requests.length,
    totalErrors: errorCount,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens,
    cacheHitRate: cacheEligibleTokens > 0 ? cacheReadTokens / cacheEligibleTokens : 0,
    errorRate: requests.length > 0 ? errorCount / requests.length : 0,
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
