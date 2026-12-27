import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  candidateLimit, canonical, currentUser, rolloutPath, threadId, type DiscoveryChallenge, type FileChallenge
} from './codex-file';
import type { NativeSource } from '../storage/store-bindings';

// One process, one EOF-delimited request and one bounded ASCII reply.
function request(worker: string, input: FileChallenge | DiscoveryChallenge, signal: AbortSignal,
  maxReply: number, timeoutMs = 5000) {
  const frame = Buffer.from(JSON.stringify(input));
  if (signal.aborted || frame.length > 16384) return Promise.resolve(undefined);
  return new Promise<string | undefined>(resolve => {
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
      resolve(ok ? reply : undefined);
    }
    signal.addEventListener('abort', cancel, { once: true });
    child.once('error', cancel);
    child.stdin.once('error', cancel);
    child.stdout.once('error', cancel);
    child.stdout.on('data', (chunk: Buffer) => {
      if (reply.length + chunk.length > maxReply) return cancel();
      reply += chunk.toString('latin1');
    });
    child.once('close', code => finish(code === 0 && performance.now() < expiry && !signal.aborted));
    child.stdin.end(frame);
  });
}

// Only the exact nonce can attest to one explicitly selected file.
export async function exchange(worker: string, challenge: FileChallenge, signal: AbortSignal, timeoutMs = 5000) {
  const reply = await request(worker, challenge, signal, 36, timeoutMs);
  return reply?.length === 36 && reply === challenge.nonce;
}

interface Discovery {
  candidates: { file: string; modifiedMs: number; source: 'cli' | 'vscode' }[];
  incomplete: boolean;
}

export async function discoverCodexSessions(worker: string, root: string, home: string,
  signal: AbortSignal): Promise<Discovery | undefined> {
  if (signal.aborted) return;
  try {
    const nonce = randomUUID();
    const reply = await request(worker, { action: 'discover', nonce, root, home, user: currentUser() }, signal, 4096);
    if (!reply || signal.aborted) return;
    const result = JSON.parse(reply);
    if (result.nonce !== nonce || Object.keys(result).length !== 3 || typeof result.incomplete !== 'boolean' ||
        !Array.isArray(result.candidates) || result.candidates.length > candidateLimit) return;
    const candidates: Discovery['candidates'] = [];
    const ids = new Set<string>();
    const directory = canonical(home);
    for (const item of result.candidates) {
      const { name, modifiedMs, source } = item;
      if (Object.keys(item).length !== 3 || typeof name !== 'string' || !Number.isFinite(modifiedMs) ||
          (source !== 'cli' && source !== 'vscode')) return;
      const file = rolloutPath(directory, name);
      const id = threadId(name);
      if (!file || !id || ids.has(id)) return;
      ids.add(id);
      candidates.push({ file, modifiedMs, source });
    }
    return { candidates, incomplete: result.incomplete };
  } catch {
    return;
  }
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
