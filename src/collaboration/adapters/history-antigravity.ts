import { createHash } from 'node:crypto';
import { lstat, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isConversationId } from './antigravity-event';
import { canonical, currentUser, rolloutScope } from './codex-file';
import type { DeferHistoryProject, HistoryDirectory, HistoryEntry, HistoryPage, HistoryScope, HistoryTool } from './history';
import { addMessage, checkedFile, displayTitle, group, local, owned, rows, stamp } from './history-jsonl';
import { historyWorkspaces, localWorkspace } from './history-workspace';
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
  deferredHeader?: boolean;
  next?: number;
  rewritten?: ReadonlySet<number>;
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

async function optionalStat(file: string) {
  return lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

// Both logs can be present for one conversation. Only an absent compact log
// allows selecting the full log. Do not bypass invalid contents or ownership.
async function transcript(logs: string) {
  const compact = join(logs, 'transcript.jsonl');
  const info = await optionalStat(compact);
  if (info) return { file: compact, stat: info };
  const file = join(logs, 'transcript_full.jsonl');
  return { file, stat: await lstat(file, { bigint: true }) };
}

// Without a readable text log, report only the presence of local records.
// No prompt, database, or filename is exposed to the sidebar.
async function hasRecords(home: string, signal: AbortSignal) {
  const index = await optionalStat(join(home, 'history.jsonl'));
  if (index?.isFile() && index.size > 0n) return true;
  const directory = join(home, 'conversations');
  const info = await optionalStat(directory);
  if (!info?.isDirectory() || !owned(info) || canonical(await realpath(directory)) !== directory) return false;
  let remaining = 4096;
  for await (const entry of await opendir(directory)) {
    signal.throwIfAborted();
    if (--remaining < 0) break;
    if (entry.isFile() && /\.(?:db|pb)$/.test(entry.name) && isConversationId(entry.name.slice(0, -3))) return true;
  }
  return false;
}

async function transcripts(home: string, signal: AbortSignal) {
  const brain = join(home, 'brain');
  const info = await optionalStat(brain);
  if (!info) return;
  if (!info.isDirectory() || !owned(info) || canonical(await realpath(brain)) !== brain) throw Error();
  const files: Candidate[] = [];
  let remaining = 4096;
  let incomplete = false;
  for await (const dir of await opendir(brain)) {
    signal.throwIfAborted();
    if (--remaining < 0) { incomplete = true; break; }
    if (!dir.isDirectory() || !isConversationId(dir.name)) continue;
    try {
      const { file, stat } = await transcript(join(brain, dir.name, '.system_generated', 'logs'));
      if (canonical(await realpath(file)) !== file) throw Error();
      files.push({ id: dir.name, file, stamp: stamp(stat), modifiedMs: Number(stat.mtimeMs) });
    } catch {
      incomplete = true;
    }
  }
  files.sort((a, b) => b.modifiedMs - a.modifiedMs || a.id.localeCompare(b.id));
  return { files: files.slice(0, 512), incomplete: incomplete || files.length > 512 };
}

// The prompt index and the desktop database are independent evidence. Never use
// the prompt's display text as a title or infer a workspace from the directory name.
async function projects(home: string, files: Candidate[], workerPath: string | undefined, signal: AbortSignal) {
  const index = new Map<string, Set<string>>();
  if (!files.length) return index;
  const ids = files.map(item => item.id);
  const file = join(home, 'history.jsonl');
  const wanted = new Set(ids);
  const info = await optionalStat(file);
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
        paths.add(matches(row, id) ? localWorkspace(row.workspace) : '');
        index.set(id, paths);
      }
    });
  }
  const database = await historyWorkspaces(home, ids, signal, workerPath);
  for (const [id, paths] of database) {
    const found = index.get(id) ?? new Set<string>();
    if (!paths.length) found.add('');
    for (const path of paths) found.add(path);
    index.set(id, found);
  }
  return index;
}

function explicit(row: Record<string, unknown>) {
  return row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT';
}

// agy 1.6.4 wraps the prompt and appends workspace and model context to the same content.
// Never fall back to displaying a truncated envelope as plain text.
function visibleInput(content: string) {
  const request = /^<USER_REQUEST>(?:\r?\n)?([\s\S]*?)(?:\r?\n)?<\/USER_REQUEST>/.exec(content);
  const text = request ? request[1] : content;
  if (/<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)\b/.test(text)) return;
  return text;
}

function matches(row: Record<string, unknown>, id: string) {
  return !row.parentConversationId && !row.parent_conversation_id &&
    [row.conversationId, row.conversation_id, row.rootConversationId, row.root_conversation_id]
      .every(value => value === undefined || value === id);
}

async function headerIssue(handle: FileHandle, size: number, id: string, signal: AbortSignal) {
  for await (const { row } of rows(handle, Math.min(size, 128 * 1024), 0, signal, true)) {
    if (row.step_index !== 0 || typeof row.type !== 'string' || typeof row.source !== 'string') {
      return 'unsupported' as const;
    }
    if (!explicit(row) || !matches(row, id)) return 'unverified' as const;
    return;
  }
  return 'unsupported' as const;
}

export async function discoverAntigravity(
  tool: HistoryTool, scope: HistoryScope, signal: AbortSignal, initialCount: number, deferProject: DeferHistoryProject
): Promise<HistoryDirectory> {
  const entries: HistoryEntry[] = [];
  try {
    signal.throwIfAborted();
    if (tool !== 'antigravity-app' && tool !== 'agy') throw Error();
    const source = await resolveSource(tool, scope);
    if (!source) throw Error();
    const { home, root, installation } = source;
    const result = await transcripts(home, signal);
    if (!result?.files.length && await hasRecords(home, signal)) {
      return { entries, incomplete: false, unavailable: 'metadata' };
    }
    if (!result) throw Error();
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
      else if (project !== root) deferProject(entry, home, cwd, selected =>
        evidence.set(selected, { ...item, tool, home, project, cwd, deferredHeader: true }));
      else {
        const issue = await checkedFile(item, cancel, (handle, size) => headerIssue(handle, size, item.id, cancel))
          .catch(() => 'unsupported' as const);
        if (issue) entry.issue = issue;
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
  entry: HistoryEntry, scope: HistoryScope, offset: number, signal: AbortSignal, verify = false
): Promise<HistoryPage | undefined> {
  const item = evidence.get(entry);
  if (!item || entry.issue || signal.aborted || (offset !== 0 && item.next !== offset)) return;
  try {
    const source = await resolveSource(item.tool, scope);
    if (!source || source.home !== item.home || source.root !== item.project ||
        entry.source.nativeSessionId !== item.id || entry.source.installationId !== source.installation ||
        entry.source.adapterId !== item.tool || entry.source.nativeAgentId !== null ||
        entry.source.environmentId !== 'local:' + process.platform || entry.project !== item.project) return;
    if ((await transcript(dirname(item.file))).file !== item.file) return;
    const current = await projects(item.home, [item], scope.workerPath, signal);
    const paths = current.get(item.id);
    const cwd = item.cwd;
    if (paths?.size !== 1 || !paths.has(cwd) || group(cwd, scope) !== source.root ||
        canonical(await realpath(cwd)) !== cwd) return;

    const rewritten = new Set<number>();
    const desktopLog = item.tool === 'antigravity-app' && item.file === join(dirname(item.file), 'transcript.jsonl');
    const page = await checkedFile(item, signal, async (handle, size) => {
      if (size > 128 * 1024 * 1024) throw Error();
      if (item.deferredHeader && offset === 0 && await headerIssue(handle, size, item.id, signal)) throw Error();
      const collect = async (validate: boolean, omit?: ReadonlySet<number>): Promise<HistoryPage> => {
        const page: HistoryPage = { messages: [], incomplete: !!omit?.size };
        let expected = 0;
        for await (const { row, offset: position } of rows(handle, size, offset, signal)) {
          const step = row.step_index;
          if (!matches(row, item.id) || typeof step !== 'number' || !Number.isSafeInteger(step) ||
              step < 0 || (step === 0 && !explicit(row))) throw Error();
          if (validate) {
            // Desktop compact logs can rewrite earlier steps, even changing their role.
            // Require contiguous first appearances and a single, unambiguous root.
            if (step === expected) expected++;
            else if (desktopLog && step > 0 && step < expected) {
              rewritten.add(step);
              if (rewritten.size > 4096) throw Error();
              continue;
            } else throw Error();
          }
          if (omit?.has(step)) continue;
          const role = explicit(row) ? 'user' : row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' ? 'assistant' : undefined;
          if (!role) continue;
          if (row.status !== 'DONE') { page.incomplete = true; continue; }
          // A planner step can contain only tool calls or thinking.
          if (typeof row.content !== 'string' || !row.content.trim()) {
            if (role === 'user' || row.content != null && typeof row.content !== 'string') page.incomplete = true;
            continue;
          }
          if (Array.isArray(row.truncated_fields) && row.truncated_fields.includes('content')) page.incomplete = true;
          const text = role === 'user' ? visibleInput(row.content) : row.content;
          if (!text?.trim()) { page.incomplete = true; continue; }
          if (!addMessage(page, { role, text }, position) && !validate) break;
        }
        if (!page.messages.length) page.incomplete = true;
        return page;
      };
      if (offset !== 0) return collect(false, item.rewritten);
      // An edit at EOF can invalidate a message on the first page. Rebuild only
      // that page when necessary and carry step numbers, never text, to later pages.
      const first = await collect(true);
      return rewritten.size ? collect(false, rewritten) : first;
    });
    if (signal.aborted) return;
    if (!verify) {
      item.next = page.next;
      if (offset === 0) item.rewritten = rewritten.size ? rewritten : undefined;
    }
    return page;
  } catch { return; }
}

export async function verifyAntigravity(
  entry: HistoryEntry, scope: HistoryScope, signal: AbortSignal
): Promise<boolean> {
  return !!await readAntigravity(entry, scope, 0, signal, true);
}
