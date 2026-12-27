import { readUsageSnapshot } from '../provider';
import { scanStages } from '../providers/antigravity';
import type { ScanWorkerRequest, ScanWorkerResponse } from './types';

export type SnapshotReader = typeof readUsageSnapshot;

export async function handleScanRequest(
  request: ScanWorkerRequest,
  snapshotReader: SnapshotReader = readUsageSnapshot
): Promise<ScanWorkerResponse> {
  const read = () => snapshotReader(request.options, request.history);
  const snapshot = await (request.sqliteStages ? scanStages.run(request.sqliteStages, read) : read());
  return {
    type: 'result',
    requestId: request.requestId,
    snapshot,
    history: request.history
  };
}
