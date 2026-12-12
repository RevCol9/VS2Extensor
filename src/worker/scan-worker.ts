import { parentPort } from 'node:worker_threads';
import { handleScanRequest } from './task';
import type { ScanWorkerRequest } from './types';

const port = parentPort;
if (!port) {
  throw new Error('Scan worker must run inside a worker thread.');
}

port.once('message', async (request: ScanWorkerRequest) => {
  try {
    const response = await handleScanRequest(request);
    port.postMessage(response);
  } catch (error) {
    port.postMessage({
      type: 'result',
      requestId: request.requestId,
      snapshot: {
        ok: false,
        code: 'SCAN_FAILED',
        message: error instanceof Error ? error.message : String(error),
        dataDir: request.options.dataDirectory || '',
        durationMs: 0
      }
    });
  } finally {
    port.close();
  }
});
