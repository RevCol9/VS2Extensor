import type { ReadUsageSnapshotOptions } from '../provider';
import type { UsageSnapshot } from '../shared/types';
import type { UsageHistory } from '../providers/history';
import type { SqliteStage } from '../../vendor/agy-core/analytics.mjs';

export type WorkerScanOptions = Omit<ReadUsageSnapshotOptions, 'signal'>;

export interface ScanWorkerRequest {
  type: 'scan';
  requestId: string;
  options: WorkerScanOptions;
  sqliteStages?: ReadonlyMap<string, SqliteStage>;
  history?: UsageHistory;
}

export interface ScanWorkerResponse {
  type: 'result';
  requestId: string;
  snapshot: UsageSnapshot;
  history?: UsageHistory;
}
