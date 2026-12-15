import type { UsageRecord } from '../model/usage';

export type UsageScopeMode = 'current' | 'all';
export type WorkspacePlatform = 'win32' | 'posix';

export function isUsageScopeMode(value: unknown): value is UsageScopeMode {
  return value === 'current' || value === 'all';
}

export interface WorkspaceFolderDescriptor {
  path: string;
  name?: string;
}

export interface UsageScopeOptions {
  mode: UsageScopeMode;
  workspaceFolders: readonly WorkspaceFolderDescriptor[];
  platform?: WorkspacePlatform;
}

export interface UsageScopeResult {
  mode: UsageScopeMode;
  workspaceCount: number;
  totalRecords: number;
  matchedRecords: number;
  unattributedRecords: number;
  records: UsageRecord[];
}

function detectPlatform(): WorkspacePlatform {
  return process.platform === 'win32' ? 'win32' : 'posix';
}

function isAbsolutePath(value: string, platform: WorkspacePlatform): boolean {
  return platform === 'win32'
    ? /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(value)
    : value.startsWith('/');
}

export function normalizeWorkspacePath(
  value: string,
  platform: WorkspacePlatform = detectPlatform()
): string {
  // Backslashes and trailing spaces are valid POSIX filename characters.
  const path = platform === 'win32' ? value.trim() : value;
  if (!isAbsolutePath(path, platform)) return '';

  const slashed = platform === 'win32' ? path.replace(/\\/g, '/').toLowerCase() : path;
  let normalized = slashed.replace(/\/+/g, '/');
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function isNormalizedWithinRoot(normalizedRoot: string, normalizedCandidate: string): boolean {
  if (!normalizedRoot || !normalizedCandidate) return false;
  if (normalizedCandidate === normalizedRoot) return true;
  if (normalizedRoot === '/') return normalizedCandidate.startsWith('/');
  const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`;
  return normalizedCandidate.startsWith(prefix);
}

export function isPathWithinWorkspace(
  workspacePath: string,
  candidatePath: string,
  platform: WorkspacePlatform = detectPlatform()
): boolean {
  const root = normalizeWorkspacePath(workspacePath, platform);
  const candidate = normalizeWorkspacePath(candidatePath, platform);
  return isNormalizedWithinRoot(root, candidate);
}

export function findWorkspaceForPath(
  candidatePath: string,
  workspaceFolders: readonly WorkspaceFolderDescriptor[],
  platform: WorkspacePlatform = detectPlatform()
): WorkspaceFolderDescriptor | undefined {
  const candidate = normalizeWorkspacePath(candidatePath, platform);
  if (!candidate) return undefined;
  let best: WorkspaceFolderDescriptor | undefined;
  let bestLen = -1;
  for (const folder of workspaceFolders) {
    const root = normalizeWorkspacePath(folder.path, platform);
    if (root.length > bestLen && isNormalizedWithinRoot(root, candidate)) {
      best = folder;
      bestLen = root.length;
    }
  }
  return best;
}

export function filterUsageRecordsByScope(
  records: readonly UsageRecord[],
  options: UsageScopeOptions
): UsageScopeResult {
  const platform = options.platform ?? detectPlatform();
  const normalizedRoots: string[] = [];
  for (const folder of options.workspaceFolders) {
    const root = normalizeWorkspacePath(folder.path, platform);
    if (root) normalizedRoots.push(root);
  }
  const mode = options.mode === 'current' && normalizedRoots.length > 0
    ? 'current'
    : 'all';
  const filtered: UsageRecord[] = [];
  let matchedRecords = 0;
  const matches = new Map<string, boolean>();

  for (const record of records) {
    const path = record.projectPath ?? '';
    let matched = matches.get(path);
    if (matched === undefined) {
      if (!path || normalizedRoots.length === 0) {
        matched = false;
      } else {
        const candidate = normalizeWorkspacePath(path, platform);
        matched = Boolean(candidate && normalizedRoots.some(root =>
          isNormalizedWithinRoot(root, candidate)));
      }
      matches.set(path, matched);
    }
    if (matched) matchedRecords += 1;
    if (mode === 'all' || matched) filtered.push(record);
  }

  return {
    mode,
    workspaceCount: normalizedRoots.length,
    totalRecords: records.length,
    matchedRecords,
    unattributedRecords: records.length - matchedRecords,
    records: filtered
  };
}
