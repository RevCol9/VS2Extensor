import { basename } from 'node:path';
import {
  asPath,
  asRecord,
  asText,
  nonNegativeNumber,
  parseTimestampMs,
  type UsageRecord
} from '../model/usage';
import type {
  ProviderContext,
  ProviderDescriptor,
  ProviderPayload,
  UsageProvider
} from './types';
import { projectName, readSessionEvents, scanSessionFiles, type SessionProviderOptions } from './file-cache';

const CLAUDE_PARSER_VERSION = 1;

export type ClaudeCodeProviderOptions = SessionProviderOptions;

async function parseSessionFile(filePath: string) {
  const candidates = new Map<string, UsageRecord>();
  let currentSessionId = basename(filePath, '.jsonl');
  let currentProjectPath = '';
  let currentGitBranch = '';

  const integrity = await readSessionEvents(filePath, (event, lineNumber) => {
    const message = asRecord(event.message);
    const isSidechain = event.isSidechain === true;
    const sidechainAgentId = isSidechain ? asText(event.agentId) : '';
    const sessionId = sidechainAgentId ||
      (isSidechain ? currentSessionId : asText(event.sessionId) || currentSessionId);
    const cwd = asPath(event.cwd);
    if (sessionId !== currentSessionId || (cwd && cwd !== currentProjectPath)) {
      currentGitBranch = '';
      currentProjectPath = '';
    }
    currentSessionId = sessionId;
    currentProjectPath = cwd || currentProjectPath;
    currentGitBranch = asText(event.gitBranch) || currentGitBranch;

    const usage = asRecord(message?.usage);
    const eventType = asText(event.type);
    const messageRole = asText(message?.role);
    if (!usage || (eventType !== 'assistant' && messageRole !== 'assistant')) {
      return;
    }

    const requestId = asText(event.requestId) ||
      asText(message?.id) ||
      asText(event.uuid) ||
      `line-${lineNumber}`;
    const timestampMs = parseTimestampMs(event.timestamp);
    const cacheReadTokens = nonNegativeNumber(usage.cache_read_input_tokens);
    const candidate: UsageRecord = {
      agent: 'claude-code',
      id: `${currentSessionId}:${requestId}`,
      timestampMs,
      sessionId: currentSessionId,
      model: asText(message?.model) || 'Claude',
      projectName: projectName(currentProjectPath, 'Claude Code'),
      ...(currentProjectPath ? { projectPath: currentProjectPath } : {}),
      ...(currentGitBranch ? { gitBranch: currentGitBranch } : {}),
      inputTokens:
        nonNegativeNumber(usage.input_tokens) +
        nonNegativeNumber(usage.cache_creation_input_tokens),
      cacheReadTokens,
      outputTokens: nonNegativeNumber(usage.output_tokens),
      status: event.error || event.isApiErrorMessage ? 'error' : 'ok'
    };
    candidates.set(candidate.id, candidate);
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
      this.descriptor.label, context.force, parseSessionFile, CLAUDE_PARSER_VERSION
    );
  }
}
