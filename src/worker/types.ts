import type { ReadUsageSnapshotOptions } from '../provider';
import type { UsageSnapshot } from '../shared/types';

export type WorkerScanOptions = Omit<ReadUsageSnapshotOptions, 'signal'>;

export interface ScanWorkerRequest {
  type: 'scan';
  requestId: string;
  options: WorkerScanOptions;
}

export interface ScanWorkerResponse {
  type: 'result';
  requestId: string;
  snapshot: UsageSnapshot;
}
