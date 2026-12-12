import type { UsageSummary } from '../model/usage';

export type {
  DaySummary,
  ModelSummary,
  ProjectSummary,
  RecentRequestSummary,
  RequestStatus,
  SourceSummary,
  UsageSummary
} from '../model/usage';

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
