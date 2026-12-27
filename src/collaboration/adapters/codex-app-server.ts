import { spawn } from 'node:child_process';
import { asRecord } from '../../model/usage';
import { canonical, currentUser, readRollout, rolloutScope, threadId } from './codex-file';
import { createCodexCompaction } from './codex-compaction';
import { frameReader } from './context-mcp';

export const verifiedCodexVersion = '0.180.0-alpha.5.1';

export interface CompactTarget {
  root: string;
  thread: string;
  signal: AbortSignal;
  current(): Promise<boolean>;
  started(itemId: string): void;
}

// On Windows the resumed thread path can have the extended-length prefix.
function localPath(path: unknown) {
  const local = typeof path === 'string' && path.replace(/^\\\\\?\\/, '');
  return local && /^[a-z]:[\\/]/i.test(local) ? canonical(local) : undefined;
}

function rootThread(result: unknown, target: CompactTarget, status: 'notLoaded' | 'idle') {
  const t = asRecord(asRecord(result)?.thread);
  if (!t || t.id !== target.thread || t.sessionId !== target.thread || t.parentThreadId !== null ||
      t.agentRole !== null || t.agentNickname !== null || t.ephemeral !== false ||
      (t.source !== 'cli' && t.source !== 'vscode') || localPath(t.cwd) !== canonical(target.root) ||
      asRecord(t.status)?.type !== status || !Array.isArray(t.turns) || t.turns.length !== 0) return;
  const file = localPath(t.path);
  if (file && threadId(file) === target.thread) return { file, source: t.source };
}

// One private stdio peer for one user-confirmed operation. No WebSocket listener,
// generic RPC forwarding, prompt submission, automatic retry or transcript logging.
export async function runCodexCompaction(executable: string, home: string, target: CompactTarget) {
  const { root, thread, signal } = target;
  const scope = await rolloutScope({ action: 'discover', nonce: '', root, home, user: currentUser() });
  if (!scope || scope.project !== canonical(root) || signal.aborted || !await target.current() || signal.aborted) return;
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  const { directory, project } = scope;
  const child = spawn(executable, ['app-server', '--stdio'], {
    cwd: root, windowsHide: true, env, stdio: ['pipe', 'pipe', 'ignore']
  });
  return new Promise<string | undefined>(resolve => {
    let closed = false;
    let pending = 0;
    let accepted = false;
    let original: ReturnType<typeof rootThread>;
    const abort = () => finish();
    const timer = setTimeout(abort, 120_000);
    signal.addEventListener('abort', abort, { once: true });
    function finish(itemId?: string) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      child.stdin.end();
      // Give Codex a chance to flush its own state; a stalled peer cannot keep the host alive.
      if (child.exitCode == null && !child.signalCode) {
        const kill = setTimeout(() => child.kill(), 1500);
        kill.unref();
        child.once('exit', () => clearTimeout(kill));
      }
      resolve(signal.aborted ? undefined : itemId);
    }
    const observe = createCodexCompaction(thread, target.started, finish);
    function send(id: number, method: string, params: object) {
      if (closed || signal.aborted) return;
      pending = id;
      child.stdin.write(JSON.stringify({ id: id || undefined, method, params }) + '\n');
    }
    async function response(id: number, result: unknown) {
      const data = asRecord(result);
      if (!data) return abort();
      if (id === 1) {
        if (typeof data.userAgent !== 'string' || !data.userAgent.startsWith('extensor/' + verifiedCodexVersion + ' ') ||
            data.platformFamily !== 'windows' || data.platformOs !== 'windows' || localPath(data.codexHome) !== directory) return abort();
        send(0, 'initialized', {});
        send(2, 'thread/read', { threadId: thread, includeTurns: false });
      } else if (id === 2) {
        original = rootThread(data, target, 'notLoaded');
        if (!original || (await readRollout({ directory, project }, original.file))?.source !== original.source ||
            !await target.current()) return abort();
        send(3, 'thread/resume', { threadId: thread, excludeTurns: true });
      } else if (id === 3) {
        const resumed = rootThread(data, target, 'idle');
        if (!original || !resumed || resumed.file !== original.file || resumed.source !== original.source ||
            localPath(data.cwd) !== project || !await target.current()) return abort();
        send(4, 'thread/compact/start', { threadId: thread });
      } else if (id === 4 && Object.keys(data).length === 0) {
        accepted = true;
      } else abort();
    }

    child.on('error', abort).once('close', abort);
    child.stdin.on('error', abort);
    child.stdout.on('error', abort).on('data', frameReader(line => {
      if (closed) return;
      try {
        const msg = line && asRecord(JSON.parse(line));
        if (!msg || 'error' in msg) return abort();
        if ('id' in msg) {
          if (!pending || msg.id !== pending || 'method' in msg) return abort();
          pending = 0;
          void response(msg.id, msg.result).catch(abort);
        } else if (accepted) observe(msg);
      } catch { abort(); }
    }, 256 * 1024));
    send(1, 'initialize', { clientInfo: { name: 'extensor', version: '0.1.0' } });
  });
}
