import type { UsageSummary } from '../model/usage';
import type { UsageScopeMode } from '../workspace/scope';
import type {
  CollabInitMessage,
  CollabPullStatusMessage,
  CollabRequest,
  CollabResponseMessage
} from '../collaboration/host/protocol';

export type {
  DaySummary,
  ModelSummary,
  ProjectSummary,
  RecentRequestSummary,
  RequestStatus,
  SourceSummary,
  UsageSummary
} from '../model/usage';

export type {
  CollabInitMessage,
  CollabPullStatusMessage,
  CollabRequest,
  CollabResponseMessage
} from '../collaboration/host/protocol';

export type ProviderHealthStatus = 'ok' | 'warning' | 'error';

export interface ProviderHealthSummary {
  providerId: string;
  label: string;
  status: ProviderHealthStatus;
  message?: string;
  path?: string;
  recordCount: number;
  lastSuccessAtMs?: number;
  stale?: boolean;
  durationMs: number;
}

export interface UsageSnapshotSuccess {
  ok: true;
  dataDir: string;
  data: UsageSummary;
  durationMs: number;
  scope: UsageScopeMode;
  workspaceCount: number;
  totalRecords: number;
  unattributedRecords: number;
  providers: ProviderHealthSummary[];
  refreshFailure?: string;
  providerWarnings?: string[];
  providerFailures?: Array<{
    providerId: string;
    label: string;
    message: string;
  }>;
}

export interface UsageSnapshotFailure {
  ok: false;
  code:
    | 'DATA_DIRECTORY_NOT_FOUND'
    | 'SCAN_FAILED'
    | 'WORKER_FAILED'
    | 'WORKER_TIMEOUT'
    | 'WORKER_CANCELLED';
  message: string;
  dataDir: string;
  durationMs: number;
}

export type UsageSnapshot = UsageSnapshotSuccess | UsageSnapshotFailure;

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'openSettings' }
  | { type: 'setScope'; scope: UsageScopeMode }
  | CollabRequest;

export interface LoadingMessage {
  type: 'loading';
  force: boolean;
}

export type SnapshotMessage = UsageSnapshot & { type: 'snapshot' };

export type ExtensionToWebviewMessage =
  | { type: 'usageEnabled'; enabled: boolean }
  | { type: 'usageReset' }
  | LoadingMessage
  | SnapshotMessage
  | { protocol: 1; type: 'collab.refresh'; viewId: string }
  | CollabInitMessage
  | CollabPullStatusMessage
  | CollabResponseMessage;
