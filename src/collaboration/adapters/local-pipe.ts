import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { canonical, currentUser, threadId, type FileChallenge } from './codex-file';
import type { NativeSource } from '../storage/store-bindings';

// The private pipe is the capability. A fresh nonce binds its single reply to one selection.
// Nothing supplied by the peer can choose an executable, account, project or session.
export function exchange(worker: string, challenge: FileChallenge, signal: AbortSignal, timeoutMs = 5000) {
  const frame = Buffer.from(JSON.stringify(challenge));
  if (signal.aborted || frame.length > 16384) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    const { SystemRoot, WINDIR, HOME, USERPROFILE } = process.env;
    const child = spawn(process.execPath, [worker], {
      cwd: dirname(worker), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot, WINDIR, HOME, USERPROFILE, ELECTRON_RUN_AS_NODE: '1' }
    });
    let done = false;
    let reply = '';
    const expiry = performance.now() + timeoutMs;
    const timer = setTimeout(cancel, timeoutMs);
    function cancel() { finish(false); }
    function finish(ok: boolean) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (!ok) {
        child.stdin.destroy();
        child.stdout.destroy();
        child.kill();
      }
      resolve(ok);
    }
    signal.addEventListener('abort', cancel, { once: true });
    child.once('error', cancel);
    child.stdin.once('error', cancel);
    child.stdout.once('error', cancel);
    child.stdout.on('data', (chunk: Buffer) => {
      if (reply.length + chunk.length > 36) return cancel();
      reply += chunk.toString('latin1');
    });
    child.once('close', code => finish(code === 0 && performance.now() < expiry && reply === challenge.nonce));
    child.stdin.end(frame);
  });
}

export async function pairCodexFile(worker: string, root: string, home: string, file: string,
  signal: AbortSignal): Promise<NativeSource | undefined> {
  const nativeSessionId = threadId(file);
  if (!nativeSessionId || signal.aborted) return;
  const user = currentUser();
  const directory = canonical(await realpath(home));
  if (directory !== canonical(home)) return;
  const ok = await exchange(worker, { nonce: randomUUID(), root, home: directory, file, user }, signal);
  if (!ok || signal.aborted) return;
  return {
    environmentId: 'local:' + process.platform, adapterId: 'codex', nativeSessionId, nativeAgentId: null,
    installationId: createHash('sha256').update(JSON.stringify([user, directory])).digest('hex')
  };
}
