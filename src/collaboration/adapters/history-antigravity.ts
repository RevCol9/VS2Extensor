import { createHash } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isConversationId } from './antigravity-event';
import { canonical, currentUser, rolloutScope } from './codex-file';
import type { HistoryDirectory, HistoryEntry, HistoryPage, HistoryScope, HistoryTool } from './history';
import { addMessage, checkedFile, displayTitle, group, local, owned, rows, stamp } from './history-jsonl';
import { historyWorkspaces } from './history-workspace';
import { ownedPaths } from './history-owners';

type GoogleTool = 'antigravity-app' | 'agy';
interface Candidate {
  id: string;
  file: string;
  stamp: string;
  modifiedMs: number;
}

interface Evidence extends Candidate {
  tool: GoogleTool;
  home: string;
  project: string;
  cwd: string;
  next?: number;
}
const evidence = new WeakMap<HistoryEntry, Evidence>();

async function resolveSource(tool: GoogleTool, scope: HistoryScope) {
  const home = scope.home ?? (tool === 'agy'
    ? process.env.ANTIGRAVITY_CLI_DATA_DIR || join(homedir(), '.gemini', 'antigravity-cli')
    : process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity'));
  if (!local(home) || !local(scope.root)) return;
  const user = currentUser();
  const source = await rolloutScope({ root: scope.root, home, user, action: 'discover', nonce: '' });
  if (!source || source.project !== canonical(scope.root)) return;
  const installation = createHash('sha256').update(JSON.stringify([user, source.directory])).digest('hex');
  return { home: source.directory, root: source.project, installation };
}

async function transcripts(home: string, signal: AbortSignal) {
  const brain = join(home, 'brain');
  const info = await lstat(brain, { bigint: true });
  if (!info.isDirectory() || !owned(info) || canonical(await realpath(brain)) !== brain) throw Error();
  const files: Candidate[] = [];
  let remaining = 4096;
  let incomplete = false;
  for await (const dir of await opendir(brain)) {
    signal.throwIfAborted();
    if (--remaining < 0) { incomplete = true; break; }
    if (!dir.isDirectory() || !isConversationId(dir.name)) continue;
    const file = join(brain, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const stat = await lstat(file, { bigint: true });
      if (canonical(await realpath(file)) !== file) throw Error();
      files.push({ id: dir.name, file, stamp: stamp(stat), modifiedMs: Number(stat.mtimeMs) });
    } catch {
      incomplete = true;
    }
  }
  files.sort((a, b) => b.modifiedMs - a.modifiedMs || a.id.localeCompare(b.id));
  return { files: files.slice(0, 512), incomplete: incomplete || files.length > 512 };
}

function pathOf(value: unknown): string {
  if (typeof value !== 'string') return '';
  const path = value.startsWith('file:') ? fileURLToPath(value) : value;
  return local(path) ? canonical(path) : '';
}

// The prompt index and the desktop database are independent evidence. Never use
// the prompt's display text as a title or infer a workspace from the directory name.
async function projects(home: string, files: Candidate[], workerPath: string | undefined, signal: AbortSignal) {
  const index = new Map<string, Set<string>>();
  if (!files.length) return index;
  const ids = files.map(item => item.id);
  const file = join(home, 'history.jsonl');
  const wanted = new Set(ids);
  const info = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (process.platform === 'win32') {
    const brain = join(home, 'brain');
    const paths = files.map(({ file, id }) => [join(brain, id), dirname(dirname(file)), dirname(file), file]);
    const checked = await ownedPaths([home, brain, ...(info ? [file] : []), ...paths.flat()], signal);
    if (!checked.has(home) || !checked.has(brain) || (info && !checked.has(file))) throw Error();
    paths.forEach((parts, i) => {
      if (parts.some(part => !checked.has(part))) index.set(ids[i], new Set(['']));
    });
  }
  if (info) {
    await checkedFile({ file, stamp: stamp(info) }, signal, async (handle, size) => {
      if (size > 32 * 1024 * 1024) throw Error();
      for await (const { row } of rows(handle, size, 0, signal)) {
        const id = row.conversationId;
        if (typeof id !== 'string' || !wanted.has(id)) continue;
        const paths = index.get(id) ?? new Set<string>();
        paths.add(matches(row, id) ? pathOf(row.workspace) : '');
        index.set(id, paths);
      }
    });
  }
  const database = await historyWorkspaces(home, ids, signal, workerPath);
  for (const [id, paths] of database) {
    const found = index.get(id) ?? new Set<string>();
    if (!paths.length) found.add('');
    for (const path of paths) found.add(pathOf(path));
    index.set(id, found);
  }
  return index;
}

function explicit(row: Record<string, unknown>) {
  return row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT';
}

function matches(row: Record<string, unknown>, id: string) {
  return !row.parentConversationId && !row.parent_conversation_id &&
    [row.conversationId, row.conversation_id, row.rootConversationId, row.root_conversation_id]
      .every(value => value === undefined || value === id);
}

export async function discoverAntigravity(
  tool: HistoryTool, scope: HistoryScope, signal: AbortSignal, initialCount = 512
): Promise<HistoryDirectory> {
  const entries: HistoryEntry[] = [];
  try {
    signal.throwIfAborted();
    if (tool !== 'antigravity-app' && tool !== 'agy') throw Error();
    const source = await resolveSource(tool, scope);
    if (!source) throw Error();
    const { home, root, installation } = source;
    const result = await transcripts(home, signal);
    const directory: HistoryDirectory = { entries, incomplete: result.incomplete };
    const describe = async (item: Candidate, paths: Set<string> | undefined, cancel: AbortSignal) => {
      const cwd = paths?.size === 1 ? paths.values().next().value : undefined;
      const project = group(cwd, scope);
      const entry: HistoryEntry = {
        source: { environmentId: 'local:' + process.platform, adapterId: tool, installationId: installation,
          nativeSessionId: item.id, nativeAgentId: null },
        title: displayTitle('', item.modifiedMs, tool === 'agy' ? 'agy CLI' : 'Antigravity'),
        modifiedMs: item.modifiedMs, project
      };
      if (paths && paths.size > 1) entry.issue = 'conflict';
      else if (!cwd || !project) entry.issue = 'unverified';
      else if (project !== root) entry.issue = 'other-project';
      else {
        const valid = await checkedFile(item, cancel, async (handle, size) => {
          for await (const { row } of rows(handle, Math.min(size, 128 * 1024), 0, cancel, true)) {
            return row.step_index === 0 && explicit(row) && matches(row, item.id);
          }
          return false;
        }).catch(() => false);
        if (!valid) entry.issue = 'unverified';
        else evidence.set(entry, { ...item, tool, home, project, cwd });
      }
      return entry;
    };
    directory.loadThrough = async (end, cancel) => {
      if (!Number.isSafeInteger(end) || end < 0) throw Error();
      if (entries.length >= end) return;
      const files = result.files.slice(entries.length, end);
      const index = await projects(home, files, scope.workerPath, cancel);
      for (let i = 0; i < files.length; i += 4) {
        cancel.throwIfAborted();
        const batch = await Promise.all(files.slice(i, i + 4).map(item => describe(item, index.get(item.id), cancel)));
        cancel.throwIfAborted();
        entries.push(...batch);
      }
      if (entries.length === result.files.length) delete directory.loadThrough;
    };
    await directory.loadThrough(initialCount, signal);
    signal.throwIfAborted();
    return directory;
  } catch {
    return { entries: [], incomplete: false, unavailable: 'unavailable' };
  }
}

export async function readAntigravity(
  entry: HistoryEntry, scope: HistoryScope, offset: number, signal: AbortSignal
): Promise<HistoryPage | undefined> {
  const item = evidence.get(entry);
  if (!item || entry.issue || signal.aborted || (offset !== 0 && item.next !== offset)) return;
  try {
    const source = await resolveSource(item.tool, scope);
    if (!source || source.home !== item.home || source.root !== item.project ||
        entry.source.nativeSessionId !== item.id || entry.source.installationId !== source.installation ||
        entry.source.adapterId !== item.tool || entry.source.nativeAgentId !== null ||
        entry.source.environmentId !== 'local:' + process.platform || entry.project !== item.project) return;
    const current = await projects(item.home, [item], scope.workerPath, signal);
    const paths = current.get(item.id);
    const cwd = item.cwd;
    if (paths?.size !== 1 || !paths.has(cwd) || group(cwd, scope) !== source.root ||
        canonical(await realpath(cwd)) !== cwd) return;

    const page = await checkedFile(item, signal, async (handle, size) => {
      if (size > 128 * 1024 * 1024) throw Error();
      const page: HistoryPage = { messages: [], incomplete: false };
      let expected = offset === 0 ? 0 : undefined;
      for await (const { row, offset: position } of rows(handle, size, offset, signal)) {
        const step = row.step_index;
        if (!matches(row, item.id) || typeof step !== 'number' || !Number.isSafeInteger(step) ||
            (expected !== undefined && expected !== step) || (step === 0 && !explicit(row))) throw Error();
        expected = step + 1;
        const role = explicit(row) ? 'user' : row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' ? 'assistant' : undefined;
        if (!role || typeof row.content !== 'string' || !row.content.trim()) continue;
        if (row.status !== 'DONE') { page.incomplete = true; continue; }
        if (Array.isArray(row.truncated_fields) && row.truncated_fields.includes('content')) page.incomplete = true;
        // The first read also validates the rest of this snapshot. Ignore tools, thoughts and all implicit prompts.
        if (!addMessage(page, { role, text: row.content }, position) && offset !== 0) break;
      }
      if (!page.messages.length) page.incomplete = true;
      return page;
    });
    item.next = page.next;
    return page;
  } catch { return; }
}

export async function verifyAntigravity(
  entry: HistoryEntry, scope: HistoryScope, signal: AbortSignal
): Promise<boolean> {
  return !!await readAntigravity(entry, scope, 0, signal);
}
