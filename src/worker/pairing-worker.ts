import { verifyRollout } from '../collaboration/adapters/codex-file';

// One private stdin frame, delimited by EOF. Never log a path, raw record or error.
async function run() {
  let frame = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    if (frame.length + chunk.length > 16384) return;
    frame = Buffer.concat([frame, chunk]);
  }
  const challenge = JSON.parse(frame.toString('utf8'));
  if (typeof challenge.nonce === 'string' && /^[0-9a-f-]{36}$/.test(challenge.nonce) &&
      await verifyRollout(challenge)) process.stdout.write(challenge.nonce);
}

void run().catch(() => { process.exitCode = 1; });
