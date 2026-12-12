import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  asRecord,
  asText,
  nonNegativeNumber,
  type UsageRecord
} from '../model/usage';
import type {
  ProviderContext,
  ProviderDescriptor,
  ProviderPayload,
  UsageProvider
} from './types';
import {
  loadFileCache,
  saveFileCache,
  type CachedFileRecords
} from './file-cache';

export interface ClaudeCodeProviderOptions {
  dataDirectory: string;
}

interface ClaudeCandidate {
  id: string;
  timestampMs: number;
  sessionId: string;
  model: string;
  projectPath: string;
  gitBranch: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  error: string;
}

function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
  return error !== null && typeof error === 'object' && 'code' in error;
}

async function collectJsonlFiles(root: string): Promise<string[]> {
  const files: string[] = [];

  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(entryPath);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push(entryPath);
      }
    }
  }

  await visit(root);
  return files;
}

function projectName(projectPath: string): string {
  if (!projectPath) return 'Claude Code';
  return basename(projectPath.replace(/\\/g, '/')) || 'Claude Code';
}

async function parseSessionFile(filePath: string): Promise<UsageRecord[]> {
  const candidates = new Map<string, ClaudeCandidate>();
  let currentSessionId = basename(filePath, '.jsonl');
  let currentProjectPath = '';
  let currentGitBranch = '';
  let lineNumber = 0;
  const input = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });

  for await (const line of lines) {
    lineNumber += 1;
    if (!line.trim()) continue;

    let event: Record<string, unknown> | undefined;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!event) continue;

    const message = asRecord(event.message);
    currentSessionId = asText(event.sessionId) || currentSessionId;
    currentProjectPath = asText(event.cwd) || currentProjectPath;
    currentGitBranch = asText(event.gitBranch) || currentGitBranch;

    const usage = asRecord(message?.usage);
    const eventType = asText(event.type);
    const messageRole = asText(message?.role);
    if (!usage || (eventType !== 'assistant' && messageRole !== 'assistant')) {
      continue;
    }

    const requestId = asText(event.requestId) ||
      asText(message?.id) ||
      asText(event.uuid) ||
      `line-${lineNumber}`;
    const timestampMs = Date.parse(asText(event.timestamp));
    const cacheReadTokens = nonNegativeNumber(usage.cache_read_input_tokens);
    const error = asText(event.error) ||
      (event.isApiErrorMessage ? asText(message?.content) || 'Claude API error' : '');
    const candidate: ClaudeCandidate = {
      id: `${currentSessionId}:${requestId}`,
      timestampMs: Number.isFinite(timestampMs) ? timestampMs : 0,
      sessionId: currentSessionId,
      model: asText(message?.model) || 'Claude',
      projectPath: currentProjectPath,
      gitBranch: currentGitBranch,
      inputTokens:
        nonNegativeNumber(usage.input_tokens) +
        nonNegativeNumber(usage.cache_creation_input_tokens),
      cacheReadTokens,
      outputTokens: nonNegativeNumber(usage.output_tokens),
      error
    };
    candidates.set(candidate.id, candidate);
  }

  return [...candidates.values()].map(candidate => ({
    id: candidate.id,
    agent: 'claude-code',
    sessionId: candidate.sessionId,
    timestampMs: candidate.timestampMs,
    model: candidate.model,
    projectName: projectName(candidate.projectPath),
    ...(candidate.projectPath ? { projectPath: candidate.projectPath } : {}),
    ...(candidate.gitBranch ? { gitBranch: candidate.gitBranch } : {}),
    inputTokens: candidate.inputTokens,
    cacheReadTokens: candidate.cacheReadTokens,
    outputTokens: candidate.outputTokens,
    status: candidate.error ? 'error' : 'ok',
    ...(candidate.error ? { error: candidate.error } : {})
  }));
}

export class ClaudeCodeProvider implements UsageProvider {
  readonly descriptor: ProviderDescriptor = {
    id: 'claude-code',
    label: 'Claude Code',
    description: 'Reads local Claude Code project session usage records.'
  };

  private readonly projectsDirectory: string;
  private readonly cachePath: string;

  constructor(options: ClaudeCodeProviderOptions) {
    this.projectsDirectory = join(options.dataDirectory, 'projects');
    this.cachePath = join(
      options.dataDirectory,
      'plugin_data',
      'extensor',
      'claude-code-usage-cache.json'
    );
  }

  async scan(context: ProviderContext): Promise<ProviderPayload> {
    try {
      await readdir(this.projectsDirectory);
    } catch (error) {
      if (isFileSystemError(error) && error.code === 'ENOENT') {
        return {
          ok: true,
          records: [],
          warning: 'Claude Code projects directory was not found.'
        };
      }
      return {
        ok: false,
        code: 'SCAN_FAILED',
        error: error instanceof Error ? error.message : String(error)
      };
    }

    try {
      const files = await collectJsonlFiles(this.projectsDirectory);
      const records: UsageRecord[] = [];
      const cached = context.force
        ? { found: false, entries: new Map<string, CachedFileRecords>() }
        : await loadFileCache(this.cachePath);
      const nextCache = new Map<string, CachedFileRecords>();
      let failedFiles = 0;
      let cacheDirty = context.force || !cached.found;

      for (const file of files) {
        try {
          const fileStat = await stat(file);
          const cachedFile = cached.entries.get(file);
          if (
            !context.force &&
            cachedFile &&
            cachedFile.mtimeMs === fileStat.mtimeMs &&
            cachedFile.size === fileStat.size
          ) {
            records.push(...cachedFile.records);
            nextCache.set(file, cachedFile);
            continue;
          }

          const parsed = await parseSessionFile(file);
          records.push(...parsed);
          nextCache.set(file, {
            mtimeMs: fileStat.mtimeMs,
            size: fileStat.size,
            records: parsed
          });
          cacheDirty = true;
        } catch {
          failedFiles += 1;
        }
      }

      if (nextCache.size !== cached.entries.size) cacheDirty = true;
      if (cacheDirty) await saveFileCache(this.cachePath, nextCache);

      return {
        ok: true,
        records,
        ...(failedFiles > 0
          ? { warning: `${failedFiles} Claude Code session file(s) could not be read.` }
          : {})
      };
    } catch (error) {
      return {
        ok: false,
        code: 'SCAN_FAILED',
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
}
