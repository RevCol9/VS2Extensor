import { readUsageSnapshot } from '../provider';
import type { ScanWorkerRequest, ScanWorkerResponse } from './types';

export type SnapshotReader = typeof readUsageSnapshot;

export async function handleScanRequest(
  request: ScanWorkerRequest,
  snapshotReader: SnapshotReader = readUsageSnapshot
): Promise<ScanWorkerResponse> {
  const snapshot = await snapshotReader(request.options, request.history);
  return {
    type: 'result',
    requestId: request.requestId,
    snapshot,
    history: request.history
  };
}
