import { createHash } from 'node:crypto';
import { constants, watch, type FSWatcher } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { proposalLifetimeMs } from '../domain/proposal';
import { privateText } from '../domain/redaction';
import { canonical, codexIdentityIssue, currentUser, rolloutIdentity, rolloutPath, rolloutScope, threadId } from './codex-file';
import { sameFileDevice } from './file-device';
import { local, owned, rows } from './history-jsonl';
import { ownedPaths } from './history-owners';

interface WatchOptions {
  file: string;
  home: string;
  root: string;
  threadId: string;
  signal: AbortSignal;
  expiresAtMs: number;
  current(): Promise<boolean>;
  beforeRead?(): Promise<boolean>;
  onTurn(eventId: string, userText: string, sequence: number): Promise<void>;
  onInvalid(): void;
}

type Row = Record<string, unknown>;
interface SourceLine { position: number; length: number; hash: string }
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const maxAppend = 4 * 1024 * 1024;
const maxLine = 1024 * 1024;

function checkSource(value: Row, thread: string, root: string) {
  if (codexIdentityIssue(value, thread) || value.forked_from_id != null || value.history_base != null ||
      (value.cwd != null && (typeof value.cwd !== 'string' || !local(value.cwd) || canonical(value.cwd) !== root))) {
    throw Error();
  }
}

const noAttachments = ['images', 'local_images', 'audio', 'local_audio', 'text_elements'];
const messageKeys = new Set(['type', 'message', 'client_id', 'turn_id', 'root_turn_id', 'session_id', 'thread_id', ...noAttachments]);

function userText(value: Row) {
  if (!Object.keys(value).every(key => messageKeys.has(key)) ||
      ('client_id' in value && (typeof value.client_id !== 'string' || !value.client_id.length || value.client_id.length > 256)) ||
      !noAttachments.every(key => !(key in value) || Array.isArray(value[key]) && !value[key].length)) return;
  const text = value.message;
  if (typeof text === 'string' && text.trim() && text.length <= 2048 &&
      !/<\s*\/?\s*extensor-context\b/i.test(text) && privateText(text) === text) return text;
}

// response_item contains duplicate messages, tool output and injected instructions.
// Only accept one user-facing message in a complete, user-initiated root turn.
function turnReader(thread: string, root: string) {
  let sequence = 0;
  const seen = new Set<string>();
  let active: { id: string; context: boolean; text?: string; source: SourceLine[] } | undefined;
  return (row: unknown, position: number, line: Buffer) => {
    const mark = () => ({ position, length: line.length, hash: digest(line) });
    if (!record(row) || row.type === 'session_meta') throw Error();
    if (row.type === 'compacted') {
      sequence++;
      active = undefined;
    }
    if (row.type !== 'event_msg' && row.type !== 'turn_context') return;
    const p = row.payload;
    if (!record(p)) throw Error();
    checkSource(row, thread, root);
    checkSource(p, thread, root);
    const id = p.turn_id;
    if (row.type === 'turn_context') {
      if (!active || id !== active.id || p.root_turn_id !== id || !p.cwd || active.context) active = undefined;
      else {
        active.context = true;
        active.source.push(mark());
      }
      return;
    }
    if (p.type === 'thread_rolled_back') throw Error();
    if (p.type === 'context_compacted') sequence++;
    if (p.type === 'task_started') {
      sequence++;
      active = undefined;
      if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) || seen.has(id)) return;
      if (seen.size >= 4096) throw Error();
      seen.add(id);
      const source = p.turn_attribution;
      if (p.root_turn_id !== id || !record(source) || source.turn_trigger !== 'user' || source.turn_id !== id ||
          source.root_turn_id !== id || source.parent_turn_id != null || source.initiating_agent_path != null) return;
      checkSource(source, thread, root);
      active = { id, context: false, source: [mark()] };
      return;
    }
    if (!active) return;
    if ((id != null && id !== active.id) || (p.root_turn_id != null && p.root_turn_id !== active.id) ||
        p.type === 'turn_aborted' || p.type === 'context_compacted' ||
        p.type === 'error' || (p.type === 'item_completed' && record(p.item) && p.item.type === 'UserMessage')) {
      active = undefined;
      return;
    }
    if (p.type === 'task_complete') {
      const done = active;
      active = undefined;
      if (done.id === id && p.root_turn_id === id && done.text) {
        return { id, sequence, text: done.text, source: [...done.source, mark()] };
      }
    } else if (p.type === 'user_message') {
      const text = userText(p);
      if (!active.context || active.text || !text) active = undefined;
      else {
        active.text = text;
        active.source.push(mark());
      }
    }
  };
}

async function bytes(handle: FileHandle, offset: number, size: number) {
  const data = Buffer.alloc(size);
  for (let pos = 0; pos < size;) {
    const { bytesRead } = await handle.read(data, pos, size - pos, offset + pos);
    if (!bytesRead) throw Error();
    pos += bytesRead;
  }
  return data;
}

async function header(handle: FileHandle, thread: string, root: string, signal: AbortSignal) {
  for await (const { row } of rows(handle, 128 * 1024, 0, signal, true)) {
    const identity = rolloutIdentity(row, thread);
    if (identity.issue || identity.source === 'exec' || !identity.cwd ||
        canonical(identity.cwd) !== root || !record(row.payload)) throw Error();
    checkSource(row.payload, thread, root);
    return digest(JSON.stringify(row));
  }
  throw Error();
}

// Only the named file is watched. Keep the original handle open to distinguish
// replacements even on filesystems that can quickly reuse an inode number.
export async function watchCodexDecisions(options: WatchOptions): Promise<(() => void) | undefined> {
  const { home, root, file, signal, expiresAtMs, threadId: thread } = options;
  let last = Date.now();
  const remaining = expiresAtMs - last;
  if (signal.aborted || !Number.isSafeInteger(expiresAtMs) || remaining <= 0 || remaining > proposalLifetimeMs ||
      ![home, root, file].every(local) || threadId(file) !== thread) return;
  const deadline = performance.now() + remaining;
  let closed = false;
  let handle: FileHandle | undefined;
  let watcher: FSWatcher | undefined;
  let wake: NodeJS.Timeout | undefined;
  const expiry = setTimeout(stop, remaining).unref();

  function stop() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', stop);
    clearTimeout(expiry);
    clearTimeout(wake);
    watcher?.close();
    void handle?.close().catch(() => {});
  }
  function live() {
    const now = Date.now();
    if (signal.aborted || now < last || now >= expiresAtMs || performance.now() >= deadline) stop();
    last = now;
    return !closed;
  }
  function invalid() {
    if (!live()) return;
    stop();
    options.onInvalid();
  }
  signal.addEventListener('abort', stop, { once: true });
  try {
    const scope = await rolloutScope({ action: 'discover', nonce: '', home, root, user: currentUser() });
    const path = canonical(file);
    if (!scope || scope.project !== canonical(root) || rolloutPath(scope.directory, basename(file)) !== path ||
        !live() || !await options.current()) throw Error();
    const initial = await lstat(path, { bigint: true });
    if (!initial.isFile() || initial.nlink !== 1n || !owned(initial) || canonical(await realpath(path)) !== path) throw Error();
    const paths = [scope.directory, dirname(path), path];
    const owners = await ownedPaths(paths, signal);
    if (!paths.every(p => owners.has(p)) || !live()) throw Error();
    const opened = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!live()) {
      await opened.close();
      return;
    }
    handle = opened;
    async function checked() {
      const [current, info, resolved] = await Promise.all([
        lstat(path, { bigint: true }), opened.stat({ bigint: true }), realpath(path)
      ]);
      if (!live() || !current.isFile() || current.dev !== initial.dev || current.ino !== initial.ino ||
          current.nlink !== 1n || !owned(current) || canonical(resolved) !== path ||
          info.ino !== current.ino || info.nlink !== 1n || !owned(info) ||
          !await sameFileDevice(path, current.dev, info.dev) || info.size > BigInt(Number.MAX_SAFE_INTEGER)) throw Error();
      return { size: Number(info.size), changed: info.mtimeNs };
    }
    let { size: offset, changed } = await checked();
    async function verifySize(size: number, modified: bigint) {
      const now = await checked();
      if (now.size < size || (now.size === size && now.changed !== modified)) throw Error();
    }
    const first = await header(opened, thread, scope.project, signal);
    // Do not decode or retain earlier messages. A small boundary fingerprint
    // catches truncate-and-append between coalesced file change notifications.
    const boundary = (end: number) => bytes(opened, Math.max(0, end - 256), Math.min(256, end));
    const previous = await boundary(offset);
    if (previous.at(-1) !== 10) throw Error();
    let guard = digest(previous);
    previous.fill(0);
    const beforeRead = options.beforeRead ?? options.current;
    let partial = Buffer.alloc(0);
    const parse = turnReader(thread, scope.project);
    const decoder = new TextDecoder('utf8', { fatal: true });
    let busy = false;
    let dirty = false;
    async function drain() {
      wake = undefined;
      busy = true;
      try {
        while (dirty && live()) {
          dirty = false;
          const { size, changed: modified } = await checked();
          if (size < offset || size - offset > maxAppend || (size === offset && modified !== changed)) throw Error();
          if (size === offset) continue;
          if (!await beforeRead() || !live()) return invalid();
          const prior = await boundary(offset);
          if (digest(prior) !== guard) throw Error();
          const added = await bytes(opened, offset, size - offset);
          const expected = digest(Buffer.concat([prior, added.subarray(-256)]).subarray(-256));
          const data = partial.length ? Buffer.concat([partial, added]) : added;
          const turns = [];
          let start = 0;
          for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
            if (end - start > maxLine) throw Error();
            const turn = parse(JSON.parse(decoder.decode(data.subarray(start, end))),
              offset - partial.length + start, data.subarray(start, end + 1));
            if (turn) turns.push(turn);
            if (turns.length > 64) throw Error();
            start = end + 1;
          }
          if (data.length - start > maxLine) throw Error();
          partial = Buffer.from(data.subarray(start));
          if (digest(await boundary(offset)) !== guard || digest(await boundary(size)) !== expected) throw Error();
          await verifySize(size, modified);
          offset = size;
          changed = modified;
          guard = expected;
          for (const { id, text, source, sequence } of turns) {
            if (!live() || !await beforeRead() || !live()) return invalid();
            if (digest(await boundary(offset)) !== guard ||
                await header(opened, thread, canonical(root), signal) !== first) throw Error();
            // A long tool response can push a rewritten user line outside the
            // boundary check. Recheck only the four rows establishing this turn.
            for (const { position, length, hash } of source) {
              if (!live()) return;
              if (digest(await bytes(opened, position, length)) !== hash) throw Error();
            }
            await verifySize(size, modified);
            if (live()) await options.onTurn(id, text, sequence);
          }
        }
      } catch { invalid(); }
      finally { busy = false; }
    }
    function schedule() {
      if (!live()) return;
      dirty = true;
      if (!busy && !wake) wake = setTimeout(drain, 25).unref();
    }
    if (!live() || !await options.current() || !live()) throw Error();
    watcher = watch(path, { persistent: false }, event => event === 'rename' ? invalid() : schedule());
    watcher.on('error', invalid);
    schedule();
    return stop;
  } catch {
    stop();
    return;
  }
}
