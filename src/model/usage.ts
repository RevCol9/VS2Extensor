export type RequestStatus = 'ok' | 'error';

export type TimeRangePreset = 'today' | '7d' | '30d' | 'all' | 'custom';

export interface TimeRange {
  preset: TimeRangePreset;
  startMs: number;
  endMs: number;
}

export interface UsageRecord {
  id: string;
  agent: string;
  sessionId: string;
  timestampMs: number;
  model: string;
  projectName?: string;
  projectPath?: string;
  gitBranch?: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  status: RequestStatus;
  error?: string;
}

export interface SourceSummary {
  id: string;
  label: string;
  requests: number;
  tokens: number;
}

export interface ModelSummary {
  model: string;
  requests: number;
  tokens: number;
}

export interface ProjectSummary {
  name: string;
  requests: number;
  tokens: number;
}

export interface DaySummary {
  date: string;
  requests: number;
  tokens: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  errors?: number;
}

export interface HourSummary {
  hour: string;
  requests: number;
  tokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  errors: number;
}

export interface RecentRequestSummary {
  timestampMs: number;
  model: string;
  source: string;
  project: string;
  tokens: number;
  status: RequestStatus;
}

export interface UsageRangeSummary {
  totalRequests: number;
  totalErrors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Null when no input tokens are available to measure cache reuse. */
  cacheHitRate: number | null;
  errorRate: number;
  sources: SourceSummary[];
  models: ModelSummary[];
  projects: ProjectSummary[];
  days: DaySummary[];
  recent: RecentRequestSummary[];
}

export interface UsageSummary extends UsageRangeSummary {
  generatedAt: number;
  updatedAtMs: number;
  ranges?: {
    all: UsageRangeSummary;
    '7d': UsageRangeSummary;
    today: UsageRangeSummary;
  };
  todayHours?: HourSummary[];
}

export interface NormalizeUsageRecordOptions {
  agent?: string;
  sessionId?: string;
  fallbackId?: string;
}

type UnknownRecord = Record<string, unknown>;

const AGENT_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  app: 'antigravity',
  antigravity: 'antigravity',
  cli: 'agy-cli',
  agy: 'agy-cli',
  'agy-cli': 'agy-cli',
  codex: 'codex',
  claude: 'claude-code',
  'claude-code': 'claude-code'
});

export function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined;
}

export function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

// Leave platform-specific normalization to workspace matching.
export function asPath(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value : '';
}

export function nonNegativeNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

export function parseTimestampMs(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return Math.trunc(value < 1e12 ? value * 1000 : value);
  }
  if (typeof value !== 'string') return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) return 0;
    return Math.trunc(numeric < 1e12 ? numeric * 1000 : numeric);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function sumTokens(
  inputTokens: unknown,
  cacheReadTokens: unknown,
  outputTokens: unknown
): number {
  return nonNegativeNumber(inputTokens) +
    nonNegativeNumber(cacheReadTokens) +
    nonNegativeNumber(outputTokens);
}

export function calculateCacheHitRate(
  inputTokens: number,
  cacheReadTokens: number
): number | null {
  const cached = nonNegativeNumber(cacheReadTokens);
  const eligibleTokens = nonNegativeNumber(inputTokens) + cached;
  return eligibleTokens > 0 ? cached / eligibleTokens : null;
}

export function calculateErrorRate(
  errorCount: number,
  totalRequests: number
): number {
  const requests = nonNegativeNumber(totalRequests);
  return requests > 0 ? nonNegativeNumber(errorCount) / requests : 0;
}

export function isTimestampInRange(timestampMs: number, range: TimeRange): boolean {
  return timestampMs >= range.startMs && timestampMs <= range.endMs;
}

export function normalizeUsageRecord(
  value: unknown,
  options: NormalizeUsageRecordOptions = {}
): UsageRecord | undefined {
  const record = asRecord(value);
  if (!record) return undefined;

  const timestampMs = nonNegativeNumber(record.timestampMs);
  const model = asText(record.model) || 'Unknown model';
  const rawAgent = asText(record.agent) || asText(record.source);
  const agent = asText(options.agent) ||
    AGENT_ALIASES[rawAgent.toLowerCase()] ||
    rawAgent ||
    'unknown';
  const id = asText(record.id) ||
    asText(options.fallbackId) ||
    `${agent}:${timestampMs}:${model}`;
  const sessionId = asText(record.sessionId) ||
    asText(record.conversationId) ||
    asText(options.sessionId) ||
    id;
  const project = asRecord(record.project);
  const workspace = asRecord(record.workspace);
  const projectPath = asPath(record.projectPath) || asPath(project?.path) || asPath(workspace?.path);
  const error = asText(record.error);
  const status: RequestStatus = error ||
    record.status === 'error' ||
    record.status === 'failed'
    ? 'error'
    : 'ok';

  return {
    id,
    agent,
    sessionId,
    timestampMs,
    model,
    ...(asText(record.projectName) ? { projectName: asText(record.projectName) } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(asText(record.gitBranch) || asText(record.branch)
      ? { gitBranch: asText(record.gitBranch) || asText(record.branch) }
      : {}),
    inputTokens: nonNegativeNumber(record.inputTokens),
    cacheReadTokens: nonNegativeNumber(record.cacheReadTokens),
    outputTokens: nonNegativeNumber(record.outputTokens),
    status,
    ...(error ? { error } : {})
  };
}
