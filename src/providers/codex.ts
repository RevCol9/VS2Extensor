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

const CODEX_PARSER_VERSION = 4;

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

interface TurnContext {
  projectPath: string;
  gitBranch: string;
  model: string;
}

async function parseSessionFile(filePath: string) {
  const fallbackSession = basename(filePath, '.jsonl');
  let sessionId = '';
  let currentTurn = '';
  let current: TurnContext = { projectPath: '', gitBranch: '', model: '' };
  const turns = new Map<string, TurnContext>();
  const aborted = new Set<string>();
  const explicitTurns = new Set<string>();
  const candidates = new Map<string, { turn: string; explicit: boolean; record: SessionRecord }>();

  const integrity = await readSessionEvents(filePath, (event, lineNumber) => {
    const payload = asRecord(event.payload);
    if (!payload) return;

    if (event.type === 'session_meta') {
      sessionId = asText(payload.id) || asText(payload.session_id);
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
      turns.set(JSON.stringify([sessionId, currentTurn]), current);
      return;
    }

    const explicit = event.type === 'token_usage_record';
    if (!explicit && !(message && (payload.type === 'token_count' || payload.type === 'turn_aborted'))) return;
    const info = asRecord(payload.info);
    const session = asText(payload.session_id) || sessionId;
    const reportedTurnId = asText(payload.turn_id) || asText(info?.turn_id);
    const turnId = reportedTurnId || currentTurn;
    let turn = JSON.stringify([session, turnId]);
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
    const response = explicit ? asText(payload.response_id) : '';
    const ordinal = asText(event.ordinal);
    const displaySession = session || fallbackSession;
    const id = explicit
      ? `${displaySession}:${response || lineNumber}`
      : `${displaySession}:token:${ordinal || lineNumber}`;
    const key = JSON.stringify(explicit ? ['response', session, response || lineNumber]
      : total ? ['total', session, turnId, total] : ['token', session, ordinal || lineNumber]);
    const candidate = candidates.get(key);
    // The active turn may have advanced before a correction for an earlier response.
    if (explicit && candidate && !reportedTurnId) turn = candidate.turn;
    const previous = candidate?.record;
    if (previous && (!billable || (!explicit && hasTokens(previous)))) {
      // Repeated counters only fill a missing usage time or report a failure.
      if (billable && !previous.timestampMs) previous.timestampMs = parseTimestampMs(event.timestamp);
      if (failed) previous.status = 'error';
      return;
    }
    // Explicit updates may refine counts. An error without usage cannot set the billing date.
    const updatedAtMs = parseTimestampMs(event.timestamp);
    const billed = previous && hasTokens(previous) ? previous : undefined;
    const timestampMs = billed?.timestampMs || updatedAtMs;
    if (explicit && billable) explicitTurns.add(turn);
    const { projectPath, gitBranch, model } = turns.get(turn) ?? current;
    const record: SessionRecord = {
      id, agent: 'codex', sessionId: displaySession,
      timestampMs,
      model: asText(payload.model) || model || 'Unknown model',
      projectName: projectName(projectPath, 'Codex'),
      ...(projectPath ? { projectPath } : {}),
      ...(gitBranch ? { gitBranch } : {}),
      ...counts,
      status: failed || previous?.status === 'error' ? 'error' : 'ok'
    };
    if (session && response) {
      record.request = {
        kind: 'response', updatedAtMs: updatedAtMs || billed?.request?.updatedAtMs || timestampMs,
        revision: (billed?.request?.revision ?? 0) + 1
      };
    }
    candidates.set(key, { turn, explicit, record });
  });

  const records: SessionRecord[] = [];
  for (const { turn, explicit, record } of candidates.values()) {
    if (!explicit && explicitTurns.has(turn)) continue;
    if (aborted.has(turn)) {
      record.status = 'error';
      record.aborted = true;
    }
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
      this.descriptor, context.force, parseSessionFile, CODEX_PARSER_VERSION
    );
  }
}
