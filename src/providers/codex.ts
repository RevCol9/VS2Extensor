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

export interface CodexProviderOptions {
  dataDirectory: string;
}

interface TokenCandidate {
  id: string;
  timestampMs: number;
  turnId: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  error: string;
}

interface SessionState {
  sessionId: string;
  projectPath: string;
  gitBranch: string;
  currentTurnId: string;
  modelByTurn: Map<string, string>;
  failedTurns: Set<string>;
  explicit: TokenCandidate[];
  fallback: TokenCandidate[];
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

function tokenCounts(usage: ReturnType<typeof asRecord>): {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
} {
  const rawInput = nonNegativeNumber(usage?.input_tokens);
  const cacheReadTokens = Math.min(
    nonNegativeNumber(usage?.cached_input_tokens),
    rawInput
  );
  return {
    inputTokens: rawInput - cacheReadTokens,
    cacheReadTokens,
    outputTokens: nonNegativeNumber(usage?.output_tokens)
  };
}

function projectName(projectPath: string): string {
  if (!projectPath) return 'Codex';
  const normalized = projectPath.replace(/\\/g, '/');
  const name = basename(normalized);
  return name || 'Codex';
}

function eventError(payload: Record<string, unknown>): string {
  return asText(payload.error) ||
    asText(payload.message) ||
    asText(payload.reason);
}

async function parseSessionFile(filePath: string): Promise<UsageRecord[]> {
  const state: SessionState = {
    sessionId: basename(filePath, '.jsonl'),
    projectPath: '',
    gitBranch: '',
    currentTurnId: '',
    modelByTurn: new Map(),
    failedTurns: new Set(),
    explicit: [],
    fallback: []
  };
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

    const payload = asRecord(event.payload);
    if (!payload) continue;
    const eventType = asText(event.type);
    const payloadType = asText(payload.type);
    const timestampMs = Date.parse(asText(event.timestamp));

    if (eventType === 'session_meta') {
      state.sessionId = asText(payload.id) || state.sessionId;
      state.projectPath = asText(payload.cwd) || state.projectPath;
      const git = asRecord(payload.git);
      state.gitBranch = asText(git?.branch) || state.gitBranch;
      continue;
    }

    if (eventType === 'turn_context') {
      const turnId = asText(payload.turn_id) || state.currentTurnId;
      const model = asText(payload.model);
      state.projectPath = asText(payload.cwd) || state.projectPath;
      state.currentTurnId = turnId || state.currentTurnId;
      if (turnId && model) state.modelByTurn.set(turnId, model);
      continue;
    }

    if (eventType === 'event_msg') {
      if (payloadType === 'task_started') {
        state.currentTurnId = asText(payload.turn_id) || state.currentTurnId;
      }
      if (payloadType === 'turn_aborted') {
        const turnId = asText(payload.turn_id) || state.currentTurnId;
        if (turnId) state.failedTurns.add(turnId);
      }
      if (payloadType === 'token_count') {
        const info = asRecord(payload.info);
        const usage = asRecord(info?.last_token_usage);
        const counts = tokenCounts(usage);
        const turnId = asText(info?.turn_id) || state.currentTurnId;
        state.fallback.push({
          id: `${state.sessionId}:token:${asText(event.ordinal) || lineNumber}`,
          timestampMs: Number.isFinite(timestampMs) ? timestampMs : 0,
          turnId,
          model: state.modelByTurn.get(turnId) || 'Unknown model',
          ...counts,
          error: eventError(payload)
        });
      }
      continue;
    }

    if (eventType === 'token_usage_record') {
      const usage = asRecord(payload.usage);
      const counts = tokenCounts(usage);
      const turnId = asText(payload.turn_id) || state.currentTurnId;
      const model = asText(payload.model) || state.modelByTurn.get(turnId) || 'Unknown model';
      const rawInput = nonNegativeNumber(usage?.input_tokens);
      const cachedInput = nonNegativeNumber(usage?.cached_input_tokens);
      state.explicit.push({
        id: `${asText(payload.session_id) || state.sessionId}:${asText(payload.response_id) || lineNumber}`,
        timestampMs: Number.isFinite(timestampMs) ? timestampMs : 0,
        turnId,
        model,
        inputTokens: rawInput - Math.min(cachedInput, rawInput),
        cacheReadTokens: Math.min(cachedInput, rawInput),
        outputTokens: counts.outputTokens,
        error: eventError(payload)
      });
    }
  }

  const candidates = state.explicit.length > 0
    ? [...new Map(state.explicit.map(candidate => [candidate.id, candidate])).values()]
    : state.fallback;
  return candidates.map(candidate => {
    const failed = Boolean(candidate.error) || state.failedTurns.has(candidate.turnId);
    return {
      id: candidate.id,
      agent: 'codex',
      sessionId: state.sessionId,
      timestampMs: candidate.timestampMs,
      model: candidate.model,
      projectName: projectName(state.projectPath),
      ...(state.projectPath ? { projectPath: state.projectPath } : {}),
      ...(state.gitBranch ? { gitBranch: state.gitBranch } : {}),
      inputTokens: candidate.inputTokens,
      cacheReadTokens: candidate.cacheReadTokens,
      outputTokens: candidate.outputTokens,
      status: failed ? 'error' : 'ok',
      ...(candidate.error ? { error: candidate.error } : {})
    };
  });
}

export class CodexProvider implements UsageProvider {
  readonly descriptor: ProviderDescriptor = {
    id: 'codex',
    label: 'Codex',
    description: 'Reads local Codex session usage records.'
  };

  private readonly sessionsDirectory: string;
  private readonly cachePath: string;

  constructor(options: CodexProviderOptions) {
    this.sessionsDirectory = join(options.dataDirectory, 'sessions');
    this.cachePath = join(
      options.dataDirectory,
      'plugin_data',
      'extensor',
      'codex-usage-cache.json'
    );
  }

  async scan(context: ProviderContext): Promise<ProviderPayload> {
    try {
      await readdir(this.sessionsDirectory);
    } catch (error) {
      if (isFileSystemError(error) && error.code === 'ENOENT') {
        return {
          ok: true,
          records: [],
          warning: 'Codex sessions directory was not found.'
        };
      }
      return {
        ok: false,
        code: 'SCAN_FAILED',
        error: error instanceof Error ? error.message : String(error)
      };
    }

    try {
      const files = await collectJsonlFiles(this.sessionsDirectory);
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
          ? { warning: `${failedFiles} Codex session file(s) could not be read.` }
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
