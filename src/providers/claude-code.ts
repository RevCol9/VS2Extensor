import { basename } from 'node:path';
import {
  asPath,
  asRecord,
  asText,
  nonNegativeNumber,
  parseTimestampMs
} from '../model/usage';
import type {
  ProviderContext,
  ProviderDescriptor,
  ProviderPayload,
  UsageProvider
} from './types';
import {
  hasTokens, projectName, readSessionEvents, scanSessionFiles, type SessionProviderOptions, type SessionRecord
} from './file-cache';

const CLAUDE_PARSER_VERSION = 2;

export type ClaudeCodeProviderOptions = SessionProviderOptions;

async function parseSessionFile(filePath: string) {
  const candidates = new Map<string, SessionRecord>();
  const fallbackSession = basename(filePath, '.jsonl');
  let session = '';
  let agent = '';
  let sidechain = false;
  let currentProjectPath = '';
  let currentGitBranch = '';

  const integrity = await readSessionEvents(filePath, (event, lineNumber) => {
    const message = asRecord(event.message);
    const isSidechain = event.isSidechain === true;
    const parent = asText(event.sessionId) || session;
    const child = isSidechain ? asText(event.agentId) || (parent === session ? agent : '') : '';
    const cwd = asPath(event.cwd);
    if (parent !== session || child !== agent || isSidechain !== sidechain || (cwd && cwd !== currentProjectPath)) {
      currentGitBranch = '';
      currentProjectPath = '';
    }
    session = parent;
    agent = child;
    sidechain = isSidechain;
    currentProjectPath = cwd || currentProjectPath;
    currentGitBranch = asText(event.gitBranch) || currentGitBranch;

    const usage = asRecord(message?.usage);
    const eventType = asText(event.type);
    const messageRole = asText(message?.role);
    if (!usage || (eventType !== 'assistant' && messageRole !== 'assistant')) {
      return;
    }

    const stableSession = isSidechain ? child : parent;
    const sessionId = stableSession || fallbackSession;
    const request = asText(event.requestId);
    const messageId = asText(message?.id);
    const requestId = request || messageId || asText(event.uuid);
    const kind = request ? 'request' : messageId ? 'message' : 'uuid';
    const key = JSON.stringify([parent, isSidechain ? child : null, kind, requestId || lineNumber]);
    const previous = candidates.get(key);
    const timestampMs = parseTimestampMs(event.timestamp) ||
      (previous && hasTokens(previous) ? previous.timestampMs : 0);
    const cacheReadTokens = nonNegativeNumber(usage.cache_read_input_tokens);
    const candidate: SessionRecord = {
      agent: 'claude-code',
      id: `${sessionId}:${requestId || `line-${lineNumber}`}`,
      timestampMs,
      sessionId,
      model: asText(message?.model) || 'Claude',
      projectName: projectName(currentProjectPath, 'Claude Code'),
      ...(currentProjectPath ? { projectPath: currentProjectPath } : {}),
      ...(currentGitBranch ? { gitBranch: currentGitBranch } : {}),
      inputTokens:
        nonNegativeNumber(usage.input_tokens) +
        nonNegativeNumber(usage.cache_creation_input_tokens),
      cacheReadTokens,
      outputTokens: nonNegativeNumber(usage.output_tokens),
      status: event.error || event.isApiErrorMessage || previous?.status === 'error' ? 'error' : 'ok'
    };
    if (previous && hasTokens(previous) && !hasTokens(candidate)) {
      previous.status = candidate.status;
      return;
    }
    if (requestId && stableSession) {
      candidate.request = {
        kind, ...(isSidechain ? { parent } : {}), updatedAtMs: timestampMs,
        revision: (previous?.request?.revision ?? 0) + 1
      };
    }
    candidates.set(key, candidate);
  });

  return { records: [...candidates.values()], integrity };
}

export class ClaudeCodeProvider implements UsageProvider {
  readonly descriptor: ProviderDescriptor = {
    id: 'claude-code',
    label: 'Claude Code',
    description: 'Reads local Claude Code project session usage records.'
  };

  constructor(private readonly options: ClaudeCodeProviderOptions) {}

  scan(context: ProviderContext): Promise<ProviderPayload> {
    return scanSessionFiles(
      this.options, 'projects', 'claude-code-usage-cache.json',
      this.descriptor, context.force, parseSessionFile, CLAUDE_PARSER_VERSION
    );
  }
}
