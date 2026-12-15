import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import {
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
import { scanSessionFiles } from './file-cache';

export interface ClaudeCodeProviderOptions {
  dataDirectory: string;
}

function projectName(projectPath: string): string {
  if (!projectPath) return 'Claude Code';
  return basename(projectPath.replace(/\\/g, '/')) || 'Claude Code';
}

async function parseSessionFile(filePath: string): Promise<UsageRecord[]> {
  const candidates = new Map<string, UsageRecord>();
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
    const isSidechain = event.isSidechain === true;
    const sidechainAgentId = isSidechain ? asText(event.agentId) : '';
    const sessionId = sidechainAgentId ||
      (isSidechain ? currentSessionId : asText(event.sessionId) || currentSessionId);
    const cwd = asText(event.cwd);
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
      continue;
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
      projectName: projectName(currentProjectPath),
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
  }

  return [...candidates.values()];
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
      this.options.dataDirectory, 'projects', 'claude-code-usage-cache.json',
      this.descriptor.label, context.force, parseSessionFile
    );
  }
}
