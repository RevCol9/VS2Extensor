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

export interface CodexProviderOptions {
  dataDirectory: string;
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

interface TurnContext {
  projectPath: string;
  gitBranch: string;
  model: string;
}

async function parseSessionFile(filePath: string): Promise<UsageRecord[]> {
  let sessionId = basename(filePath, '.jsonl');
  let currentTurn = '';
  let current: TurnContext = { projectPath: '', gitBranch: '', model: '' };
  const turns = new Map<string, TurnContext>();
  const aborted = new Set<string>();
  const explicitTurns = new Set<string>();
  const candidates = new Map<string, { turn: string; explicit: boolean; record: UsageRecord }>();
  let lineNumber = 0;
  const input = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });

  for await (const line of lines) {
    lineNumber++;
    if (!line.trim()) continue;
    let event;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    const payload = asRecord(event?.payload);
    if (!event || !payload) continue;

    if (event.type === 'session_meta') {
      sessionId = asText(payload.id) || asText(payload.session_id) || sessionId;
      currentTurn = '';
      current = {
        projectPath: asText(payload.cwd),
        gitBranch: asText(asRecord(payload.git)?.branch),
        model: asText(payload.model)
      };
      continue;
    }
    const message = event.type === 'event_msg';
    if (event.type === 'turn_context' || (message && payload.type === 'task_started')) {
      currentTurn = asText(payload.turn_id) || currentTurn;
      const projectPath = asText(payload.cwd) || current.projectPath;
      current = {
        projectPath,
        gitBranch: asText(asRecord(payload.git)?.branch) || asText(payload.git_branch) ||
          (current.projectPath === projectPath ? current.gitBranch : ''),
        model: asText(payload.model) || current.model
      };
      turns.set(`${sessionId}:${currentTurn}`, current);
      continue;
    }

    const explicit = event.type === 'token_usage_record';
    if (!explicit && !(message && (payload.type === 'token_count' || payload.type === 'turn_aborted'))) continue;
    const info = asRecord(payload.info);
    const session = asText(payload.session_id) || sessionId;
    const turnId = asText(payload.turn_id) || asText(info?.turn_id) || currentTurn;
    const turn = `${session}:${turnId}`;
    if (message && payload.type === 'turn_aborted') {
      if (turnId) aborted.add(turn);
      continue;
    }
    const usage = asRecord(explicit ? payload.usage : info?.last_token_usage);
    if (!usage) continue;
    const counts = tokenCounts(usage);
    const failed = Boolean(payload.error || asText(payload.message) || asText(payload.reason));
    if (!failed && !counts.inputTokens && !counts.outputTokens && !counts.cacheReadTokens) continue;

    // A cumulative counter can repeat in rate-limit notifications. Equal deltas alone are valid.
    const total = nonNegativeNumber(asRecord(info?.total_token_usage)?.total_tokens);
    const id = explicit
      ? `${session}:${asText(payload.response_id) || lineNumber}`
      : `${session}:token:${asText(event.ordinal) || lineNumber}`;
    const key = !explicit && total ? `total:${turn}:${total}` : id;
    if (explicit) explicitTurns.add(turn);
    const { projectPath, gitBranch, model } = turns.get(turn) ?? current;
    const timestampMs = parseTimestampMs(event.timestamp);
    const record: UsageRecord = {
      id, agent: 'codex', sessionId: session,
      timestampMs,
      model: asText(payload.model) || model || 'Unknown model',
      projectName: projectName(projectPath),
      ...(projectPath ? { projectPath } : {}),
      ...(gitBranch ? { gitBranch } : {}),
      ...counts,
      status: failed ? 'error' : 'ok'
    };
    candidates.set(key, { turn, explicit, record });
  }

  const records: UsageRecord[] = [];
  for (const { turn, explicit, record } of candidates.values()) {
    if (!explicit && explicitTurns.has(turn)) continue;
    if (aborted.has(turn)) record.status = 'error';
    records.push(record);
  }
  return records;
}

export class CodexProvider implements UsageProvider {
  readonly descriptor: ProviderDescriptor = {
    id: 'codex',
    label: 'Codex',
    description: 'Reads local Codex session usage records.'
  };

  constructor(private readonly options: CodexProviderOptions) {}

  scan(context: ProviderContext): Promise<ProviderPayload> {
    return scanSessionFiles(
      this.options.dataDirectory, 'sessions', 'codex-usage-cache.json',
      this.descriptor.label, context.force, parseSessionFile
    );
  }
}
