export type RequestStatus = 'ok' | 'error';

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
}

export interface RecentRequestSummary {
  timestampMs: number;
  model: string;
  source: string;
  project: string;
  tokens: number;
  status: RequestStatus;
}

export interface UsageSummary {
  generatedAt: number;
  updatedAtMs: number;
  totalRequests: number;
  totalErrors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  errorRate: number;
  sources: SourceSummary[];
  models: ModelSummary[];
  projects: ProjectSummary[];
  days: DaySummary[];
  recent: RecentRequestSummary[];
}

export interface UsageSnapshotSuccess {
  ok: true;
  dataDir: string;
  data: UsageSummary;
  durationMs: number;
}

export interface UsageSnapshotFailure {
  ok: false;
  code: 'DATA_DIRECTORY_NOT_FOUND' | 'SCAN_FAILED';
  message: string;
  dataDir: string;
  durationMs: number;
}

export type UsageSnapshot = UsageSnapshotSuccess | UsageSnapshotFailure;

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'openSettings' };

export interface LoadingMessage {
  type: 'loading';
  force: boolean;
}

export type SnapshotMessage = UsageSnapshot & { type: 'snapshot' };

export type ExtensionToWebviewMessage = LoadingMessage | SnapshotMessage;
