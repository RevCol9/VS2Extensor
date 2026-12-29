import { parentPort, workerData } from 'node:worker_threads';
import { readWorkspaceEvidence } from '../collaboration/adapters/history-workspace';
import { verifyRollout } from '../collaboration/adapters/codex-file';
import { findRollouts } from '../collaboration/adapters/codex-discovery';

// One private stdin frame, delimited by EOF. Never log a path, raw record or error.
async function run() {
  let frame = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    if (frame.length + chunk.length > 16384) return;
    frame = Buffer.concat([frame, chunk]);
  }
  const challenge = JSON.parse(frame.toString('utf8'));
  const { nonce, action } = challenge;
  if (typeof nonce !== 'string' || !/^[0-9a-f-]{36}$/.test(nonce)) return;
  if (action === 'discover' && challenge.file === undefined) {
    const result = await findRollouts(challenge);
    if (result) process.stdout.write(JSON.stringify({ nonce, ...result }));
  } else if (action === undefined && await verifyRollout(challenge)) {
    process.stdout.write(nonce);
  }
}

const port = parentPort;
const task = port
  ? readWorkspaceEvidence(workerData).then(result => port.postMessage(result))
  : run();
void task.catch(() => { process.exitCode = 1; });
