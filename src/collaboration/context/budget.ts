import { createHash } from 'node:crypto';
import { sanitizeUntrustedSegment } from '../host/sanitize';
import { estimateUtf8Tokens, requiredBreakdown } from './breakdown';
import { contextLabels } from './language';
import { classifyContextCandidates, missingReplacement, orderContextWithDependencies } from './select';
import type {
  BudgetEstimationMethod,
  ContextOmission,
  ContextPlanInput,
  ContextPlanResult,
  OptionalBlockKind,
  OptionalContextItem
} from './types';

const FRAME_OPEN = '<extensor-context source="context-plan" trust="untrusted-reference">';
const FRAME_CLOSE = '</extensor-context>';

/**
 * Fixed retention priority for optional blocks when budget is tight (M05-03.2 / §14.2):
 * Lower dropRank is trimmed FIRST (recomputable items first, settled decisions & open blockers last).
 */
const OPTIONAL_DROP_ORDER: Readonly<Record<OptionalBlockKind, number>> = Object.freeze({
  'recomputable-commands': 1,
  'recomputable-files': 2,
  'history-experiment': 3,
  'settled-decision': 4,
  'open-blocker': 5
});

function resolveEffectiveTokenBudget(input: ContextPlanInput): number | undefined {
  const limits = [
    input.budget?.userTokenLimit,
    input.budget?.toolTokenLimit,
    input.budget?.remainingContextTokens
  ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  return limits.length > 0 ? Math.floor(Math.min(...limits)) : undefined;
}

function resolveEffectiveByteBudget(input: ContextPlanInput): number | undefined {
  const raw = input.budget?.maxUtf8Bytes;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}

interface RenderedBlock {
  id: string;
  text: string;
  bytes: number;
  tokens: number;
  kind: 'warning' | 'role' | 'task' | 'agreement' | 'prerequisite' | 'optional';
  optionalItem?: OptionalContextItem;
  seq?: number;
}

/**
 * M05-03 & M05-04: Builds a sanitized, framed, budget-checked context plan and
 * computes a deterministic SHA-256 digest (excluding wall clock, random IDs, and UI theme).
 */
export function buildContextPlan(input: ContextPlanInput): ContextPlanResult {
  const start = performance.now();
  const selection = classifyContextCandidates(input);
  const orderedResult = orderContextWithDependencies(input, selection);
  const nativeRestore = input.purpose === 'restore' && input.hasPullChannel === true;

  let redactions = 0;
  const clean = (raw: string): string => {
    const res = sanitizeUntrustedSegment(raw);
    redactions += res.redactions;
    return nativeRestore ? res.text.replaceAll('@', '＠') : res.text;
  };
  const sanitizeNoticeText = (raw: string): string => sanitizeUntrustedSegment(raw).text;
  const sanitizeWarnings = (list: typeof orderedResult.warnings) => list.map(w => ({
    ...w,
    ...(w.subject !== undefined ? { subject: sanitizeNoticeText(w.subject) } : {}),
    message: sanitizeNoticeText(w.message)
  }));
  const sanitizeOmissions = (list: ContextOmission[]) => list.map(o => ({
    ...o,
    ref: sanitizeNoticeText(o.ref),
    ...(o.subject !== undefined ? { subject: sanitizeNoticeText(o.subject) } : {}),
    message: sanitizeNoticeText(o.message)
  }));

  const tokenCounter = input.budget?.tokenCounter;
  const hasCustomCounter = typeof tokenCounter === 'function';
  const estimationMethod: BudgetEstimationMethod = hasCustomCounter
    ? 'custom-tokenizer'
    : 'utf8-bytes-heuristic';
  const estimate = (text: string, bytes: number) => hasCustomCounter ? Math.ceil(tokenCounter(text)) : estimateUtf8Tokens(bytes);
  const countTokens = (id: string, text: string, bytes: number, explicitOverride?: number): number => {
    if (explicitOverride !== undefined && Number.isFinite(explicitOverride) && explicitOverride >= 0) {
      return Math.ceil(explicitOverride);
    }
    const mapOverride = input.blockTokenOverrides?.[id];
    if (mapOverride !== undefined && Number.isFinite(mapOverride) && mapOverride >= 0) {
      return Math.ceil(mapOverride);
    }
    return estimate(text, bytes);
  };

  const makeBlock = (
    id: string,
    kind: RenderedBlock['kind'],
    text: string,
    extra?: { optionalItem?: OptionalContextItem; seq?: number; explicitTokens?: number }
  ): RenderedBlock => {
    const bytes = Buffer.byteLength(text, 'utf8');
    return {
      id, kind, text, bytes,
      tokens: countTokens(id, text, bytes, extra?.explicitTokens),
      ...(extra?.optionalItem ? { optionalItem: extra.optionalItem } : {}),
      ...(extra?.seq !== undefined ? { seq: extra.seq } : {})
    };
  };

  // 1. Frame + fixed instruction + session role (essential)
  const labels = contextLabels(input.language);
  const purposeLabel = labels[input.purpose];
  const channelNote = input.hasPullChannel ? labels.channel : labels.manual;

  const roleLines = [
    `## ${labels.role}`,
    nativeRestore ? `- ${labels.responsibility}: ${clean(input.target.role)}` :
      `- ${labels.target}: ${clean(input.target.sessionName)} (${clean(input.target.role)} / ${clean(input.target.agent)})`,
    ...(input.taskRequiredSeqs ? ['- ' + labels.scope] : []),
    ...(input.target.groupName ? [`- ${labels.group}: ${clean(input.target.groupName)}`] : []),
    `- ${labels.purpose}: ${purposeLabel} · ${labels.epoch} #${input.target.contextEpoch}` +
      (nativeRestore ? '' : ` · ${labels.revision} r${input.target.stateRevision}`),
    ...(nativeRestore ? [] : [`- ${channelNote}`]),
    ...(input.fallbackSavedAtMs === undefined ? [] : [
      labels.missingSave +
      (input.fallbackSavedAtMs === null || input.fallbackSavedAtMs > 8.64e15
        ? labels.unknown : ' ' + new Date(input.fallbackSavedAtMs).toISOString())
    ])
  ];
  const rules = input.target.rules.trim();
  if (rules) roleLines.push(input.purpose === 'handoff' ? `- ${clean(rules)}` : `- ${labels.rules}:\n${clean(rules)}`);
  const roleBlock = makeBlock('role', 'role', roleLines.join('\n'));

  // 2. Critical invalidation / blocking warnings (rendered FIRST per M05-02.2!)
  const warningBlocks: RenderedBlock[] = orderedResult.warnings.length > 0
    ? [makeBlock(
      'warnings',
      'warning',
      [
        '## ' + labels.warnings,
        ...orderedResult.warnings.map(w => `- ${clean(w.message)}`)
      ].join('\n')
    )]
    : [];

  // 3. Task + bounded keep-until-closed open blockers (essential)
  const activeBlockers = (input.openBlockers ?? []).filter(b => b.status === 'open');
  const taskLines: string[] = ['## ' + labels.tasks];
  if (input.includeWorkNote && input.target.workNote && input.target.workNote.trim()) {
    taskLines.push(clean(input.target.workNote.trim()));
  } else if (input.purpose === 'handoff' && input.target.workNote?.trim() && !input.includeWorkNote) {
    orderedResult.omissions.push({
      kind: 'private-work-note',
      ref: 'workNote',
      reason: 'PRIVATE_NOT_SELECTED',
      message: labels.privateOmitted
    });
  }
  if (activeBlockers.length > 0) {
    taskLines.push('### ' + labels.blockers);
    for (const blocker of activeBlockers) {
      taskLines.push(`- [${clean(blocker.id)}] ${clean(blocker.text)} (${labels.created} #${blocker.createdEpoch})`);
    }
  }
  if (taskLines.length === 1) {
    taskLines.push('- ' + labels.empty);
  }
  const taskBlock = makeBlock('task', 'task', taskLines.join('\n'));

  // 4. Required agreements (topologically ordered, deduplicated with provenance per M05-02.2)
  const prerequisites = new Set(orderedResult.ordered.flatMap(({ revision }) => [
    ...(revision.requiresSeqs ?? []), ...(input.directPrerequisites?.[revision.seq] ?? [])
  ]));
  const agreementBlocks: RenderedBlock[] = orderedResult.ordered.map(item => {
    const rev = item.revision;
    const provLabels = item.provenance.map(p => p === 'restore' ? labels.current : labels.approved).join(' + ');
    const riskLabel = rev.risk === 'critical' ? labels.critical : labels.regular;
    const text = [
      `### v${rev.seq} · ${clean(rev.title)}`,
      `- ${labels.subject}: ${clean(rev.subject)} · ${labels.topic}: ${clean(rev.topic)} · ${riskLabel} · ${labels.provenance}: ${provLabels}`,
      ...(rev.requiresSeqs?.length ? ['- ' + labels.prerequisites + ': ' + rev.requiresSeqs.map(seq => 'v' + seq).join(labels.separator)] : []),
      clean(rev.body)
    ].join('\n');
    return makeBlock(`rev:${rev.seq}`, prerequisites.has(rev.seq) ? 'prerequisite' : 'agreement', text, { seq: rev.seq });
  });

  // 5. Optional blocks (sorted so highest-retention items are considered first, lowest-retention dropped first)
  const sortedOptionals = [...(input.optionalBlocks ?? [])].sort((a, b) => {
    const diff = OPTIONAL_DROP_ORDER[b.kind] - OPTIONAL_DROP_ORDER[a.kind];
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });
  const optionalBlocks: RenderedBlock[] = sortedOptionals.map(item => {
    const text = `### ${clean(item.label)}\n${clean(item.text)}`;
    return makeBlock(`opt:${item.id}`, 'optional', text, {
      optionalItem: item,
      ...(item.seq !== undefined ? { seq: item.seq } : {}),
      ...(item.explicitTokens !== undefined ? { explicitTokens: item.explicitTokens } : {})
    });
  });

  // Frame shell overhead (always included in budget calculations per M05-03.1 & M05-03.3!)
  const shellHeader = `${FRAME_OPEN}\n${labels.guidance}`;
  const shellFooter = FRAME_CLOSE;
  const agreementsHeading = agreementBlocks.length > 0 ? '## ' + labels.agreements : '';
  const optionalHeading = optionalBlocks.length > 0 ? '## ' + labels.optional : '';

  const joinSections = (sections: string[]): string =>
    [shellHeader, ...sections.filter(Boolean), shellFooter].join('\n\n');

  // Live target-context grants cover shared revisions only, including no profile
  // labels, role, private task details or project-wide state revision.
  const sharedOnly = input.purpose === 'target-context' && input.hasPullChannel === true;
  const requiredSections = [
    ...warningBlocks.map(b => b.text),
    ...(sharedOnly ? [] : [roleBlock.text, taskBlock.text]),
    ...(agreementBlocks.length > 0 ? [[agreementsHeading, ...agreementBlocks.map(b => b.text)].join('\n\n')] : [])
  ];
  const requiredText = joinSections(requiredSections);
  const requiredBytes = Buffer.byteLength(requiredText, 'utf8');

  const hasOverrides = Boolean(input.blockTokenOverrides && Object.keys(input.blockTokenOverrides).length > 0) ||
    (input.optionalBlocks ?? []).some(o => o.explicitTokens !== undefined);

  const requiredBlocks = [...warningBlocks, ...(sharedOnly ? [] : [roleBlock, taskBlock]), ...agreementBlocks];
  const requiredTokens = hasOverrides
    ? requiredBlocks.reduce((sum, b) => sum + b.tokens, 0)
    : estimate(requiredText, requiredBytes);
  const breakdown = requiredBreakdown(requiredBytes, requiredBlocks,
    hasOverrides || hasCustomCounter ? requiredTokens : undefined);

  const effectiveTokenBudget = resolveEffectiveTokenBudget(input);
  const effectiveByteBudget = resolveEffectiveByteBudget(input);

  const exceedsRequiredTokens = effectiveTokenBudget !== undefined && requiredTokens > effectiveTokenBudget;
  const exceedsRequiredBytes = effectiveByteBudget !== undefined && requiredBytes > effectiveByteBudget;

  const omissions: ContextOmission[] = [...orderedResult.omissions];

  if (exceedsRequiredTokens || exceedsRequiredBytes) {
    // No body is delivered. Keep these warnings in the preview only, outside the measured package.
    const warnings = [...orderedResult.warnings];
    for (const item of orderedResult.ordered) {
      if (item.replacesKnownSeq !== undefined) {
        warnings.push(missingReplacement(item.revision.subject, item.replacesKnownSeq,
          labels.overflow, input.language));
      }
    }
    // M05-03.2 / M05-03.3: Never silently truncate a required agreement or drop closing frame!
    for (const opt of optionalBlocks) {
      omissions.push({
        kind: 'optional',
        ref: opt.optionalItem!.id,
        ...(opt.seq !== undefined ? { seq: opt.seq } : {}),
        reason: 'BUDGET_EXCEEDED',
        message: input.language === 'en'
          ? `Required content exceeds the budget. Optional section “${opt.optionalItem!.label}” was omitted.`
          : `必要包已超出预算上限，可选块「${opt.optionalItem!.label}」未纳入。`
      });
    }
    const digest = computeContextPlanDigest(input, 'CONTEXT_REQUIRED_OVERFLOW', [], orderedResult.blockedSeqs, '');
    return {
      status: 'CONTEXT_REQUIRED_OVERFLOW',
      purpose: input.purpose,
      text: '',
      digest,
      byteLength: 0,
      breakdown,
      requiredBytes,
      estimatedTokens: 0,
      requiredTokens,
      ...(effectiveTokenBudget !== undefined ? { effectiveTokenBudget } : {}),
      ...(effectiveByteBudget !== undefined ? { effectiveByteBudget } : {}),
      estimationMethod,
      redactions,
      includedSeqs: [],
      includedRestoreSeqs: [],
      includedNewSeqs: [],
      includedOptionalIds: [],
      blockedSeqs: orderedResult.blockedSeqs,
      warnings: sanitizeWarnings(warnings),
      omissions: sanitizeOmissions(omissions),
      reviewRequired: true,
      assemblyDurationMs: +(performance.now() - start).toFixed(2)
    };
  }

  // Greedily admit optional blocks from highest-retention to lowest-retention
  // (equivalent to dropping lowest-retention recomputable items FIRST when over budget).
  const includedOptionals: RenderedBlock[] = [];
  let runningTokens = requiredTokens;

  for (const opt of optionalBlocks) {
    const candidateOptionals = [...includedOptionals, opt];
    const candidateSections = [
      ...requiredSections,
      [optionalHeading, ...candidateOptionals.map(b => b.text)].join('\n\n')
    ];
    const candidateText = joinSections(candidateSections);
    const candidateBytes = Buffer.byteLength(candidateText, 'utf8');
    const candidateTokens = hasOverrides
      ? runningTokens + opt.tokens
      : estimate(candidateText, candidateBytes);

    const overTokens = effectiveTokenBudget !== undefined && candidateTokens > effectiveTokenBudget;
    const overBytes = effectiveByteBudget !== undefined && candidateBytes > effectiveByteBudget;

    if (overTokens || overBytes) {
      omissions.push({
        kind: 'optional',
        ref: opt.optionalItem!.id,
        ...(opt.seq !== undefined ? { seq: opt.seq } : {}),
        reason: 'BUDGET_EXCEEDED',
        message: input.language === 'en'
          ? `The budget left no room for the lower-priority section “${opt.optionalItem!.label}”.`
          : `超出上下文预算，已按固定优先级省略可选块「${opt.optionalItem!.label}」。`
      });
    } else {
      includedOptionals.push(opt);
      runningTokens = candidateTokens;
    }
  }

  // Build final text including an explicit omissions summary section if space permits (or report in DTO).
  const finalSections = [
    ...requiredSections,
    ...(includedOptionals.length > 0
      ? [[optionalHeading, ...includedOptionals.map(b => b.text)].join('\n\n')]
      : [])
  ];

  let finalText = joinSections(finalSections);
  let finalBytes = Buffer.byteLength(finalText, 'utf8');
  if (includedOptionals.length) {
    breakdown.push({ kind: 'optional', byteLength: finalBytes - requiredBytes, estimatedTokens: runningTokens - requiredTokens });
  }
  if (omissions.length > 0) {
    const omissionSection = [
      '## ' + labels.omissions,
      ...omissions.map(o => `- [${clean(o.ref)}] ${clean(o.message)}`)
    ].join('\n');
    const withOmissions = joinSections([...finalSections, omissionSection]);
    const withOmissionsBytes = Buffer.byteLength(withOmissions, 'utf8');
    const withOmissionsTokens = hasOverrides
      ? runningTokens
      : estimate(withOmissions, withOmissionsBytes);
    const fitsBytes = effectiveByteBudget === undefined || withOmissionsBytes <= effectiveByteBudget;
    const fitsTokens = effectiveTokenBudget === undefined || withOmissionsTokens <= effectiveTokenBudget;
    if (fitsBytes && fitsTokens) {
      breakdown.push({ kind: 'omissions', byteLength: withOmissionsBytes - finalBytes,
        estimatedTokens: withOmissionsTokens - runningTokens });
      finalText = withOmissions;
      finalBytes = withOmissionsBytes;
      runningTokens = withOmissionsTokens;
    }
  }

  const includedSeqs = orderedResult.ordered.map(item => item.revision.seq);
  const includedRestoreSeqs = orderedResult.ordered
    .filter(item => item.provenance.includes('restore'))
    .map(item => item.revision.seq);
  const includedNewSeqs = orderedResult.ordered
    .filter(item => item.provenance.includes('new'))
    .map(item => item.revision.seq);
  const includedOptionalIds = includedOptionals.map(b => b.optionalItem!.id);

  const digest = computeContextPlanDigest(
    input,
    'ready',
    includedSeqs,
    orderedResult.blockedSeqs,
    finalText
  );

  return {
    status: 'ready',
    purpose: input.purpose,
    text: finalText,
    digest,
    byteLength: finalBytes,
    breakdown,
    requiredBytes,
    estimatedTokens: runningTokens,
    requiredTokens,
    ...(effectiveTokenBudget !== undefined ? { effectiveTokenBudget } : {}),
    ...(effectiveByteBudget !== undefined ? { effectiveByteBudget } : {}),
    estimationMethod,
    redactions,
    includedSeqs,
    includedRestoreSeqs,
    includedNewSeqs,
    includedOptionalIds,
    blockedSeqs: orderedResult.blockedSeqs,
    warnings: sanitizeWarnings(orderedResult.warnings),
    omissions: sanitizeOmissions(omissions),
    reviewRequired: false,
    assemblyDurationMs: +(performance.now() - start).toFixed(2)
  };
}

/**
 * M05-04.1: Deterministic canonical plan digest.
 * Explicitly excludes wall-clock timestamps, random preview IDs, and UI theme colors.
 * Changing any target identity, epoch, policy, included revision, or text fact changes the digest.
 */
export function computeContextPlanDigest(
  input: ContextPlanInput,
  status: 'ready' | 'CONTEXT_REQUIRED_OVERFLOW',
  includedSeqs: readonly number[],
  blockedSeqs: readonly number[],
  canonicalText: string
): string {
  return createHash('sha256')
    .update(JSON.stringify([
      'extensor-context-plan-v1',
      status,
      input.purpose,
      input.target.projectId,
      input.target.groupId ?? null,
      input.target.sessionId,
      input.target.membershipId ?? null,
      input.target.agent,
      input.target.mode,
      input.target.contextEpoch,
      input.target.stateRevision,
      input.target.policyVersion ?? 'v1',
      [...includedSeqs].sort((a, b) => a - b),
      [...blockedSeqs].sort((a, b) => a - b),
      canonicalText
    ]))
    .digest('hex');
}
