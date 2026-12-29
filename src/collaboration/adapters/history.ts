import { createHash } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WorkspaceFolderDescriptor } from '../../workspace/scope';
import type { NativeSource } from '../storage/store-bindings';
import { canonical, currentUser, rolloutPath, rolloutScope, threadId } from './codex-file';
import { ownedPaths } from './history-owners';
import {
  checkedFile, displayTitle, group, historyHeader, historyPage, local, owned, rows, stamp, type HistoryPage
} from './history-jsonl';
import { discoverAntigravity, readAntigravity, verifyAntigravity } from './history-antigravity';

export type { HistoryPage, HistoryMessage } from './history-jsonl';
export type HistoryTool = 'codex' | 'claude-code' | 'antigravity-app' | 'agy';
export interface HistoryScope {
  root: string;
  workspaceFolders: readonly WorkspaceFolderDescriptor[];
  home?: string;
  workerPath?: string;
}
export interface HistoryEntry {
  source: NativeSource;
  title: string;
  modifiedMs: number;
  project: string;
  issue?: 'unverified' | 'other-project' | 'conflict' | 'unsupported';
}
export interface HistoryDirectory {
  entries: HistoryEntry[];
  incomplete: boolean;
  unavailable?: 'unsupported' | 'unavailable' | 'metadata';
  loadThrough?: (end: number, signal: AbortSignal) => Promise<void>;
}

export type DeferHistoryProject = (entry: HistoryEntry, home: string, cwd: string,
  attach: (selection: HistoryEntry) => void) => void;
const otherProjects = new WeakMap<HistoryEntry, (scope: HistoryScope) => HistoryEntry | undefined>();

// The host confirms one directory entry. Keep the original locked, including
// when the directory survives a view rotation, and give each selection its own cursor.
const deferProject: DeferHistoryProject = (entry, home, cwd, attach) => {
  entry.issue = 'other-project';
  const { project, title, modifiedMs } = entry;
  const source = { ...entry.source };
  otherProjects.set(entry, scope => {
    if (scope.root !== project || entry.project !== project || group(cwd, scope) !== project ||
        !scope.home || !local(scope.home) || canonical(scope.home) !== home ||
        entry.source.nativeSessionId !== source.nativeSessionId || entry.source.nativeAgentId !== null ||
        entry.source.adapterId !== source.adapterId || entry.source.installationId !== source.installationId ||
        entry.source.environmentId !== source.environmentId) return;
    const selected = { source: { ...source }, project, title, modifiedMs };
    attach(selected);
    return selected;
  });
};

export function selectHistoryProject(entry: HistoryEntry, scope: HistoryScope): HistoryEntry | undefined {
  if (entry.issue === 'other-project') return otherProjects.get(entry)?.(scope);
}

interface Candidate {
  file: string;
  id: string;
  stamp: string;
  modifiedMs: number;
  conflict: boolean;
}
interface Evidence extends Candidate {
  home: string;
  codex: boolean;
  cwd: string;
  // Only the next page of this checked file snapshot is a valid continuation.
  next?: number;
}
const evidence = new WeakMap<HistoryEntry, Evidence>();
const claudeName = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/;
const dates = [/^\d{4}$/, /^(0[1-9]|1[0-2])$/, /^(0[1-9]|[12]\d|3[01])$/];

async function location(codex: boolean, scope: HistoryScope) {
  const home = scope.home ?? (codex
    ? process.env.CODEX_HOME || join(homedir(), '.codex')
    : process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
  if (!local(home) || !local(scope.root)) return;
  const user = currentUser();
  const resolved = await rolloutScope({ root: scope.root, home, user, action: 'discover', nonce: '' });
  if (!resolved || resolved.project !== canonical(scope.root)) return;
  return { home: resolved.directory, root: resolved.project,
    installation: createHash('sha256').update(JSON.stringify([user, resolved.directory])).digest('hex') };
}

async function candidates(home: string, codex: boolean, signal: AbortSignal, only?: string) {
  const found = new Map<string, Pick<Candidate, 'file' | 'id' | 'conflict'>>();
  const start = join(home, codex ? 'sessions' : 'projects');
  let incomplete = false;
  let directories = 1024;
  let remaining = 16384;
  async function visit(folder: string, depth: number) {
    signal.throwIfAborted();
    const info = await lstat(folder, { bigint: true });
    if (!info.isDirectory() || !owned(info) || canonical(await realpath(folder)) !== folder) throw Error();
    const dirs: string[] = [];
    for await (const entry of await opendir(folder)) {
      signal.throwIfAborted();
      if (--remaining < 0) { incomplete = true; break; }
      if (depth < (codex ? dates.length : 1)) {
        if (entry.isDirectory() && (codex ? dates[depth].test(entry.name) : entry.name !== 'subagents')) {
          dirs.push(entry.name);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const file = join(folder, entry.name);
      const id = codex ? threadId(file) : claudeName.exec(entry.name)?.[1];
      if (!id || (only && id !== only) || (codex && rolloutPath(home, entry.name) !== file)) continue;
      const seen = found.get(id);
      if (seen) {
        seen.conflict = true;
        continue;
      }
      found.set(id, { file, id, conflict: false });
    }
    for (const name of dirs.sort().reverse()) {
      signal.throwIfAborted();
      if (--directories < 0 || remaining <= 0) { incomplete = true; break; }
      try { await visit(join(folder, name), depth + 1); } catch { incomplete = true; }
    }
  }
  await visit(start, 0);
  const pending = [...found.values()];
  const sorted: Candidate[] = [];
  for (let i = 0; i < pending.length; i += 16) {
    signal.throwIfAborted();
    await Promise.all(pending.slice(i, i + 16).map(async item => {
      try {
        const info = await lstat(item.file, { bigint: true });
        sorted.push({ ...item, stamp: stamp(info), modifiedMs: Number(info.mtimeMs) });
      } catch { incomplete = true; }
    }));
  }
  sorted.sort((a, b) => b.modifiedMs - a.modifiedMs || a.id.localeCompare(b.id));
  return { files: sorted.slice(0, 1024), incomplete: incomplete || sorted.length > 1024 };
}

// Optional Codex title index. It is never evidence for project or session identity.
async function threadNames(home: string, files: Candidate[], signal: AbortSignal) {
  const file = join(home, 'session_index.jsonl');
  try {
    const info = await lstat(file, { bigint: true });
    if (info.size > 4 * 1024 * 1024) return;
    const ids = new Set(files.map(item => item.id));
    return await checkedFile({ file, stamp: stamp(info) }, signal, async (handle, size) => {
      const names = new Map<string, string>();
      for await (const { row } of rows(handle, size, 0, signal)) {
        if (typeof row.id === 'string' && ids.has(row.id) && typeof row.thread_name === 'string') {
          names.set(row.id, row.thread_name);
        }
      }
      return names;
    });
  } catch { return; }
}

async function claudeFiles(home: string, files: Candidate[], signal: AbortSignal) {
  const projects = join(home, 'projects');
  const owners = await ownedPaths([home, projects, ...files.flatMap(({ file }) => [dirname(file), file])], signal);
  if (!owners.has(home) || !owners.has(projects)) throw Error();
  return files.filter(({ file }) => owners.has(file) && owners.has(dirname(file)));
}

export async function discoverHistory(tool: HistoryTool, scope: HistoryScope, signal: AbortSignal,
  initialCount = 1024): Promise<HistoryDirectory> {
  if (tool === 'antigravity-app' || tool === 'agy') return discoverAntigravity(tool, scope, signal, initialCount, deferProject);
  const codex = tool === 'codex';
  const entries: HistoryEntry[] = [];
  try {
    signal.throwIfAborted();
    const target = await location(codex, scope);
    if (!target || (!codex && tool !== 'claude-code')) throw Error();
    const { home, installation, root } = target;
    const result = await candidates(home, codex, signal);
    const titles = codex && result.files.length ? await threadNames(home, result.files, signal) : undefined;
    const files = !codex && process.platform === 'win32' ? await claudeFiles(home, result.files, signal) : result.files;
    const directory: HistoryDirectory = { entries, incomplete: result.incomplete || files.length !== result.files.length };
    async function describe(item: Candidate, cancel: AbortSignal): Promise<HistoryEntry | undefined> {
      try {
        const header = await checkedFile(item, cancel, handle => historyHeader(handle, codex, item.id, cancel));
        const project = group(header?.cwd, scope);
        const source: NativeSource = {
          environmentId: 'local:' + process.platform, installationId: installation, adapterId: tool,
          nativeSessionId: item.id, nativeAgentId: null
        };
        const title = header && !header.issue && !item.conflict ? titles?.get(item.id) ?? header.title : '';
        const entry: HistoryEntry = { source, project, modifiedMs: item.modifiedMs,
          title: displayTitle(title, item.modifiedMs, codex ? 'Codex' : 'Claude Code') };
        if (item.conflict) entry.issue = 'conflict';
        else if (header?.issue) entry.issue = header.issue;
        else if (!project || !header?.cwd) entry.issue = 'unverified';
        else {
          const cwd = canonical(header.cwd);
          if (root !== project) deferProject(entry, home, cwd,
            selected => evidence.set(selected, { ...item, home, codex, cwd }));
          else evidence.set(entry, { ...item, home, codex, cwd });
        }
        return entry;
      } catch { return; }
    }
    // Sort cheap file metadata once. Only open the headers needed for the
    // current page and its lookahead, retaining already displayed entries.
    let index = 0;
    directory.loadThrough = async (end, cancel) => {
      if (!Number.isSafeInteger(end) || end < 0) throw Error();
      while (index < files.length && entries.length < end) {
        cancel.throwIfAborted();
        const batch = files.slice(index, index + Math.min(8, end - entries.length));
        const items = await Promise.all(batch.map(item => describe(item, cancel)));
        cancel.throwIfAborted();
        index += batch.length;
        for (const item of items) {
          if (item) entries.push(item);
          else directory.incomplete = true;
        }
      }
      if (index === files.length) delete directory.loadThrough;
    };
    await directory.loadThrough(initialCount, signal);
    signal.throwIfAborted();
    return directory;
  } catch {
    // Native errors can contain full paths or fragments of private messages.
    return { entries: [], incomplete: false, unavailable: 'unavailable' };
  }
}

async function selected(entry: HistoryEntry, scope: HistoryScope, offset: number, signal: AbortSignal, verify: boolean) {
  const item = evidence.get(entry);
  if (!item || entry.issue || signal.aborted || (offset !== 0 && offset !== item.next)) return;
  try {
    const { home, file, cwd, codex, id } = item;
    const target = await location(codex, scope);
    if (!target || target.home !== home || target.installation !== entry.source.installationId ||
        entry.source.nativeSessionId !== id || entry.source.nativeAgentId !== null ||
        entry.source.adapterId !== (codex ? 'codex' : 'claude-code') ||
        entry.source.environmentId !== 'local:' + process.platform || group(cwd, scope) !== target.root ||
        target.root !== entry.project || canonical(await realpath(cwd)) !== cwd) return;
    if (!codex && process.platform === 'win32' && !(await claudeFiles(home, [item], signal)).length) return;
    if (verify) {
      const { files: [current], incomplete } = await candidates(home, codex, signal, id);
      if (incomplete || !current || current.conflict || current.file !== file || current.stamp !== item.stamp) return;
    }
    const page = await checkedFile(item, signal, async (handle, size) => {
      const header = await historyHeader(handle, codex, id, signal);
      if (!header?.cwd || canonical(header.cwd) !== cwd || size > 128 * 1024 * 1024) return;
      return historyPage(handle, size, codex, id, cwd, offset, signal);
    });
    if (!page || signal.aborted) return;
    if (!verify) item.next = page.next;
    return page;
  } catch { return; }
}

export async function readHistory(entry: HistoryEntry, scope: HistoryScope, offset: number,
  signal: AbortSignal): Promise<HistoryPage | undefined> {
  if (entry.source.adapterId === 'antigravity-app' || entry.source.adapterId === 'agy') {
    return readAntigravity(entry, scope, offset, signal);
  }
  return selected(entry, scope, offset, signal, false);
}

export async function verifyHistory(entry: HistoryEntry, scope: HistoryScope, signal: AbortSignal): Promise<boolean> {
  if (entry.source.adapterId === 'antigravity-app' || entry.source.adapterId === 'agy') {
    return verifyAntigravity(entry, scope, signal);
  }
  return !!await selected(entry, scope, 0, signal, true);
}
