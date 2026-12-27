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

const CODEX_PARSER_VERSION = 2;

export type CodexProviderOptions = SessionProviderOptions;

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

function hasTokens(counts: ReturnType<typeof tokenCounts>): boolean {
  return counts.inputTokens + counts.cacheReadTokens + counts.outputTokens > 0;
}

interface TurnContext {
  projectPath: string;
  gitBranch: string;
  model: string;
}

async function parseSessionFile(filePath: string) {
  let sessionId = basename(filePath, '.jsonl');
  let currentTurn = '';
  let current: TurnContext = { projectPath: '', gitBranch: '', model: '' };
  const turns = new Map<string, TurnContext>();
  const aborted = new Set<string>();
  const explicitTurns = new Set<string>();
  const candidates = new Map<string, { turn: string; explicit: boolean; record: UsageRecord }>();

  const integrity = await readSessionEvents(filePath, (event, lineNumber) => {
    const payload = asRecord(event.payload);
    if (!payload) return;

    if (event.type === 'session_meta') {
      sessionId = asText(payload.id) || asText(payload.session_id) || sessionId;
      currentTurn = '';
      current = {
        projectPath: asPath(payload.cwd),
        gitBranch: asText(asRecord(payload.git)?.branch),
        model: asText(payload.model)
      };
      return;
    }
    const message = event.type === 'event_msg';
    if (event.type === 'turn_context' || (message && payload.type === 'task_started')) {
      currentTurn = asText(payload.turn_id) || currentTurn;
      const projectPath = asPath(payload.cwd) || current.projectPath;
      current = {
        projectPath,
        gitBranch: asText(asRecord(payload.git)?.branch) || asText(payload.git_branch) ||
          (current.projectPath === projectPath ? current.gitBranch : ''),
        model: asText(payload.model) || current.model
      };
      turns.set(`${sessionId}:${currentTurn}`, current);
      return;
    }

    const explicit = event.type === 'token_usage_record';
    if (!explicit && !(message && (payload.type === 'token_count' || payload.type === 'turn_aborted'))) return;
    const info = asRecord(payload.info);
    const session = asText(payload.session_id) || sessionId;
    const turnId = asText(payload.turn_id) || asText(info?.turn_id) || currentTurn;
    const turn = `${session}:${turnId}`;
    if (message && payload.type === 'turn_aborted') {
      if (turnId) aborted.add(turn);
      return;
    }
    const usage = asRecord(explicit ? payload.usage : info?.last_token_usage);
    if (!usage && !explicit) return;
    const counts = tokenCounts(usage);
    const failed = Boolean(payload.error || asText(payload.message) || asText(payload.reason));
    const billable = hasTokens(counts);
    if (!failed && !billable) return;

    // A cumulative counter can repeat in rate-limit notifications. Equal deltas alone are valid.
    const total = nonNegativeNumber(asRecord(info?.total_token_usage)?.total_tokens);
    const id = explicit
      ? `${session}:${asText(payload.response_id) || lineNumber}`
      : `${session}:token:${asText(event.ordinal) || lineNumber}`;
    const key = !explicit && total ? `total:${turn}:${total}` : id;
    const previous = candidates.get(key)?.record;
    if (previous && (!billable || (!explicit && hasTokens(previous)))) {
      // Repeated counters only fill a missing usage time or report a failure.
      if (billable && !previous.timestampMs) previous.timestampMs = parseTimestampMs(event.timestamp);
      if (failed) previous.status = 'error';
      return;
    }
    // Explicit updates may refine counts. An error without usage cannot set the billing date.
    const timestampMs = previous && hasTokens(previous) && previous.timestampMs
      ? previous.timestampMs
      : parseTimestampMs(event.timestamp);
    if (explicit && billable) explicitTurns.add(turn);
    const { projectPath, gitBranch, model } = turns.get(turn) ?? current;
    const record: UsageRecord = {
      id, agent: 'codex', sessionId: session,
      timestampMs,
      model: asText(payload.model) || model || 'Unknown model',
      projectName: projectName(projectPath, 'Codex'),
      ...(projectPath ? { projectPath } : {}),
      ...(gitBranch ? { gitBranch } : {}),
      ...counts,
      status: failed || previous?.status === 'error' ? 'error' : 'ok'
    };
    candidates.set(key, { turn, explicit, record });
  });

  const records: UsageRecord[] = [];
  for (const { turn, explicit, record } of candidates.values()) {
    if (!explicit && explicitTurns.has(turn)) continue;
    if (aborted.has(turn)) record.status = 'error';
    records.push(record);
  }
  return { records, integrity };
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
      this.options, 'sessions', 'codex-usage-cache.json',
      this.descriptor.label, context.force, parseSessionFile, CODEX_PARSER_VERSION
    );
  }
}
