import { buildContextPlan, type ContextPlanInput } from '../context';
import type { DisplayLanguage } from '../../shared/language';
import type { AccessPermissions } from '../domain/types';
import type { RestoreBundle, RestoreScope } from '../storage/types';
import { limits, normalizeLabel } from '../storage/validation';
import { failureResponse, firstRef, isWorkerTransportFailure, mapFailure, sanitizeStorageError, successResponse } from './errors';
import type { PreviewContext } from './previews';
import { resourceId } from './requests';
import { sanitizePreviewLabel } from './sanitize';
import type {
  CollabHandoffPreviewData,
  CollabRequest,
  CollabResponseMessage,
  CollabRestorePreviewData
} from './types';

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEWS = 16;
const MAX_MANUAL_BYTES = 32 * 1024;

function selection({ beforeSeq, taskRequiredSeqs }: RestoreScope) {
  if (taskRequiredSeqs) return { taskRequiredSeqs };
  return beforeSeq === undefined ? {} : { beforeSeq };
}

const MANUAL_PERMISSIONS: AccessPermissions = Object.freeze({
  global: ['restore', 'target-context']
});

interface StoredRestorePreview {
  previewId: string;
  viewId: string;
  projectId: string;
  sessionId: string;
  membershipId?: string;
  epoch: number;
  stateRevision: number;
  digest: string;
  text: string;
  byteLength: number;
  omittedCount: number;
  budgetTokens?: number;
  maxUtf8Bytes?: number;
  taskRequiredSeqs?: number[];
  expiresAtMs: number;
}

type HandoffPayload = Extract<CollabRequest, { type: 'collab.handoffPreview' }>['payload'];

interface StoredHandoffPreview {
  taskRequiredSeqs?: number[];
  targetMembershipId?: string;
  reviewableSeqs: number[];
  confirmedSeqs: number[];
  creationRequestId?: string;
  previewId: string;
  viewId: string;
  projectId: string;
  sourceSessionId: string;
  sourceMembershipId?: string;
  targetMode: 'new' | 'existing';
  targetSessionId?: string;
  targetAgent: string;
  targetName: string;
  targetRole: string;
  includeRole: boolean;
  includeBlockers: boolean;
  includeAgreements: boolean;
  includeWorkNote: boolean;
  budgetTokens?: number;
  stateRevision: number;
  digest: string;
  text: string;
  expiresAtMs: number;
}

function buildRestorePlanInput(
  projectId: string,
  bundle: RestoreBundle,
  stateRevision: number,
  options: {
    budgetTokens?: number;
    maxUtf8Bytes?: number;
    taskRequiredSeqs?: readonly number[];
  },
  language: DisplayLanguage
): ContextPlanInput {
  const { session, membership } = bundle.detail;
  return {
    purpose: 'restore',
    language,
    ...(bundle.contextState.missingCheckpoint ? { fallbackSavedAtMs: bundle.contextState.lastSavedAtMs ?? null } : {}),
    target: {
      projectId,
      ...(membership ? { groupId: membership.groupId, groupName: membership.groupName, membershipId: membership.membershipId } : {}),
      sessionId: session.id,
      sessionName: session.name,
      role: session.role,
      agent: session.agent,
      rules: session.rules,
      workNote: session.workNote,
      mode: session.mode,
      trusted: true,
      projectMatches: true,
      groupMatches: Boolean(membership),
      bindingMatches: true,
      membershipActive: Boolean(membership),
      permissions: MANUAL_PERMISSIONS,
      contextEpoch: bundle.contextState.epoch,
      stateRevision
    },
    revisions: bundle.revisions.map(rev => ({
      seq: rev.seq,
      subject: rev.subject,
      ...(rev.hasCurrentRevision ? { hasCurrentRevision: true } : {}),
      topic: rev.topic,
      title: rev.title,
      body: rev.body,
      risk: rev.risk,
      status: rev.status,
      ...(rev.baseSeq !== undefined ? { baseSeq: rev.baseSeq } : {}),
      ...(rev.requiresSeqs ? { requiresSeqs: rev.requiresSeqs } : {}),
      ...(rev.authorMembershipId ? { authorMembershipId: rev.authorMembershipId } : {}),
      ...(rev.authorName ? { authorName: rev.authorName } : {}),
      subscribed: rev.subscribed,
      wasReceived: rev.wasReceived,
      isAuthor: rev.isAuthor,
      approval: rev.wasReceived || rev.isAuthor ? 'approved' : 'pending'
    })),
    ...(options.taskRequiredSeqs ? { taskRequiredSeqs: bundle.revisions.map(rev => rev.seq) } : {}),
    openBlockers: bundle.contextState.openBlockers,
    includeWorkNote: true,
    hasPullChannel: false,
    budget: {
      ...(options.budgetTokens !== undefined ? { userTokenLimit: options.budgetTokens } : {}),
      maxUtf8Bytes: Math.min(options.maxUtf8Bytes ?? MAX_MANUAL_BYTES, MAX_MANUAL_BYTES)
    }
  };
}

function buildHandoffPlanInput(
  projectId: string,
  sourceBundle: RestoreBundle,
  stateRevision: number,
  options: Pick<StoredHandoffPreview, 'targetName' | 'targetAgent' | 'targetRole' | 'includeRole' |
    'includeBlockers' | 'includeAgreements' | 'includeWorkNote' | 'budgetTokens' | 'confirmedSeqs' | 'taskRequiredSeqs'>,
  language: DisplayLanguage
): ContextPlanInput {
  const { session: sourceSession, membership: sourceMembership } = sourceBundle.detail;
  const target = sourceBundle.handoffTarget;
  const membership = target?.membership;
  const sameGroup = !!membership && membership.groupId === sourceMembership?.groupId;
  const received = new Set(target?.receivedSeqs);
  const confirmed = new Set(options.confirmedSeqs);
  const handoffRevisions: ContextPlanInput['revisions'] =
    options.includeAgreements && sameGroup && target?.mode !== 'paused'
      ? sourceBundle.revisions
        .filter(rev => (rev.wasReceived || rev.isAuthor) && rev.subscribed && membership.topics.includes(rev.topic))
        .map(rev => {
          const wasReceived = received.has(rev.seq);
          const isAuthor = rev.authorMembershipId === membership.membershipId;
          return {
            ...rev, subscribed: true, wasReceived, isAuthor,
            approval: wasReceived || isAuthor || confirmed.has(rev.seq) ? 'approved' : 'pending'
          };
        })
      : [];
  const sessionId = target?.id ?? 'new-session-pending';
  const agent = target?.agent ?? options.targetAgent;
  const role = target?.role ?? options.targetRole;
  const sourceRole = options.includeRole ? sourceSession.role.trim() : '';
  const roleNote = language === 'en'
    ? `Responsibility from the source session (${sourceSession.name}): ${sourceRole}`
    : `源会话（${sourceSession.name}）移交职责说明：${sourceRole}`;

  return {
    purpose: 'handoff',
    language,
    target: {
      projectId,
      ...(membership ? { groupId: membership.groupId, groupName: membership.groupName,
        membershipId: membership.membershipId } : {}),
      sessionId,
      sessionName: target?.name ?? options.targetName,
      role,
      agent,
      // Handoffs carry only the selected source role, never either session's private rules.
      rules: sourceRole ? roleNote : '',
      workNote: sourceSession.workNote,
      mode: target?.mode ?? 'confirm',
      trusted: true,
      projectMatches: true,
      groupMatches: sameGroup,
      bindingMatches: true,
      membershipActive: !!membership,
      permissions: MANUAL_PERMISSIONS,
      contextEpoch: 0,
      stateRevision,
      policyVersion: `handoff:${sourceSession.id}->${agent}:${sessionId}`
    },
    revisions: handoffRevisions,
    allowedNewSeqs: options.confirmedSeqs,
    ...(options.taskRequiredSeqs ? { taskRequiredSeqs: handoffRevisions.filter(rev => rev.isAuthor || rev.wasReceived).map(rev => rev.seq) } : {}),
    openBlockers: options.includeBlockers ? sourceBundle.contextState.openBlockers : [],
    // M05-07.1: Private workNote is OFF by default and only included when explicitly checked.
    includeWorkNote: options.includeWorkNote,
    hasPullChannel: false,
    budget: {
      maxUtf8Bytes: MAX_MANUAL_BYTES,
      ...(options.budgetTokens !== undefined ? { userTokenLimit: options.budgetTokens } : {})
    }
  };
}

export class RestorePreviewStore {
  private readonly restoreEntries = new Map<string, StoredRestorePreview>();
  private readonly handoffEntries = new Map<string, StoredHandoffPreview>();

  constructor(
    private readonly now: () => number,
    private readonly newId: () => string,
    private readonly writeClipboard: (text: string) => Promise<void>,
    private readonly language: DisplayLanguage = 'zh-CN'
  ) {}

  clear(): void {
    this.restoreEntries.clear();
    this.handoffEntries.clear();
  }

  async createRestorePreview(
    request: Extract<CollabRequest, { type: 'collab.restorePreview' }>,
    ctx: PreviewContext
  ): Promise<CollabResponseMessage> {
    const bundleRes = await ctx.connection.query('getRestoreBundle', {
      sessionId: request.payload.sessionId, ...selection(request.payload)
    });
    if (!bundleRes.ok) return mapFailure(request, bundleRes);

    if (request.expectedStateRevision !== undefined && request.expectedStateRevision !== bundleRes.stateRevision) {
      return failureResponse(request.requestId, request.viewId, bundleRes.stateRevision, {
        code: 'PREVIEW_STALE', message: this.language === 'en'
          ? 'Collaboration state changed. Review the selected revisions again.' : '协作状态已变化，请重新核对修订范围。'
      });
    }
    const bundle = bundleRes.data;
    if (bundle.scopePage) {
      return successResponse(request.requestId, request.viewId, bundleRes.stateRevision, { scopePage: bundle.scopePage });
    }
    const planInput = buildRestorePlanInput(ctx.projectId, bundle, bundleRes.stateRevision, {
      ...(request.payload.budgetTokens !== undefined ? { budgetTokens: request.payload.budgetTokens } : {}),
      ...(request.payload.maxUtf8Bytes !== undefined ? { maxUtf8Bytes: request.payload.maxUtf8Bytes } : {}),
      ...(request.payload.taskRequiredSeqs ? { taskRequiredSeqs: request.payload.taskRequiredSeqs } : {}),
    }, this.language);
    const plan = buildContextPlan(planInput);
    const previewId = `rprv-${this.newId()}`;
    const expiresAtMs = this.now() + PREVIEW_TTL_MS;

    this.prune(this.restoreEntries);
    this.restoreEntries.set(previewId, {
      previewId,
      viewId: request.viewId,
      projectId: ctx.projectId,
      sessionId: bundle.detail.session.id,
      ...(bundle.detail.membership ? { membershipId: bundle.detail.membership.membershipId } : {}),
      epoch: bundle.contextState.epoch,
      stateRevision: bundleRes.stateRevision,
      digest: plan.digest,
      text: plan.text,
      byteLength: plan.byteLength,
      omittedCount: plan.omissions.length,
      ...(request.payload.budgetTokens !== undefined ? { budgetTokens: request.payload.budgetTokens } : {}),
      ...(request.payload.maxUtf8Bytes !== undefined ? { maxUtf8Bytes: request.payload.maxUtf8Bytes } : {}),
      ...(request.payload.taskRequiredSeqs ? { taskRequiredSeqs: [...request.payload.taskRequiredSeqs] } : {}),
      expiresAtMs
    });

    const data: CollabRestorePreviewData = {
      previewId,
      sessionId: bundle.detail.session.id,
      sessionName: sanitizePreviewLabel(bundle.detail.session.name),
      role: sanitizePreviewLabel(bundle.detail.session.role),
      agent: sanitizePreviewLabel(bundle.detail.session.agent),
      ...(bundle.detail.membership
        ? { groupId: bundle.detail.membership.groupId, groupName: sanitizePreviewLabel(bundle.detail.membership.groupName) }
        : {}),
      epoch: bundle.contextState.epoch,
      needsRestore: bundle.contextState.needsRestore,
      stateRevision: bundleRes.stateRevision,
      status: plan.status,
      text: plan.text,
      digest: plan.digest,
      byteLength: plan.byteLength,
      breakdown: plan.breakdown,
      requiredBytes: plan.requiredBytes,
      estimatedTokens: plan.estimatedTokens,
      requiredTokens: plan.requiredTokens,
      ...(plan.effectiveTokenBudget !== undefined ? { effectiveTokenBudget: plan.effectiveTokenBudget } : {}),
      ...(plan.effectiveByteBudget !== undefined ? { effectiveByteBudget: plan.effectiveByteBudget } : {}),
      estimationMethod: plan.estimationMethod,
      redactions: plan.redactions,
      includedSeqs: plan.includedSeqs,
      includedRestoreSeqs: plan.includedRestoreSeqs,
      includedNewSeqs: plan.includedNewSeqs,
      blockedSeqs: plan.blockedSeqs,
      warnings: plan.warnings,
      omissions: plan.omissions,
      reviewRequired: plan.reviewRequired,
      assemblyDurationMs: plan.assemblyDurationMs,
      expiresAtMs
    };
    return successResponse(request.requestId, request.viewId, bundleRes.stateRevision, data);
  }

  async copyRestorePreview(
    request: Extract<CollabRequest, { type: 'collab.copyRestore' }>,
    ctx: PreviewContext
  ): Promise<CollabResponseMessage> {
    const preview = this.restoreEntries.get(request.payload.previewId);
    if (!preview || preview.viewId !== request.viewId || preview.projectId !== ctx.projectId ||
      this.now() >= preview.expiresAtMs || !preview.text) {
      if (preview) this.restoreEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: this.language === 'en'
          ? 'This restore preview has expired or cannot be copied. Generate a new preview.'
          : '恢复预览已过期或不可复制，请重新生成恢复预览。'
      });
    }

    // Reject a reused command ID before the irreversible clipboard write.
    const committed = await ctx.connection.query('hasCommand', { commandId: request.requestId });
    if (!committed.ok) return mapFailure(request, committed);
    if (committed.data) {
      return failureResponse(request.requestId, request.viewId, committed.stateRevision, {
        code: 'IDEMPOTENCY_MISMATCH', message: this.language === 'en'
          ? 'Another write used this request ID. The clipboard is unchanged.' : '此请求标识已用于其他写入，未修改剪贴板。'
      });
    }
    const verify = await ctx.connection.query('getRestoreBundle', {
      sessionId: preview.sessionId, ...selection(preview)
    });
    if (!verify.ok) {
      if (isWorkerTransportFailure(verify.code)) return mapFailure(request, verify);
      this.restoreEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: this.language === 'en' ? 'Session state changed. Generate a new restore preview.' : '会话状态已变更，请重新生成恢复预览。'
      });
    }

    const rebuilt = buildContextPlan(buildRestorePlanInput(ctx.projectId, verify.data, verify.stateRevision, {
      ...(preview.budgetTokens !== undefined ? { budgetTokens: preview.budgetTokens } : {}),
      ...(preview.maxUtf8Bytes !== undefined ? { maxUtf8Bytes: preview.maxUtf8Bytes } : {}),
      ...(preview.taskRequiredSeqs ? { taskRequiredSeqs: preview.taskRequiredSeqs } : {}),
    }, this.language));

    const latest = await ctx.connection.query('getStateRevision');
    if (!latest.ok) return mapFailure(request, latest);
    const currentMemberId = verify.data.detail.membership?.membershipId;
    if (!ctx.connection.isActive() || this.restoreEntries.get(preview.previewId) !== preview ||
      this.now() >= preview.expiresAtMs || latest.stateRevision !== preview.stateRevision ||
      verify.stateRevision !== preview.stateRevision || verify.data.contextState.epoch !== preview.epoch ||
      currentMemberId !== preview.membershipId ||
      rebuilt.status !== 'ready' ||
      rebuilt.digest !== preview.digest) {
      this.restoreEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, latest.stateRevision, {
        code: 'PREVIEW_STALE',
        message: this.language === 'en'
          ? 'The session epoch, permissions or agreements changed. Generate a new preview before copying.'
          : '预览生成后会话代次、权限或约定已变化，已拒绝旧计划，请重新预览。'
      });
    }

    try {
      await this.writeClipboard(preview.text);
    } catch {
      return failureResponse(request.requestId, request.viewId, verify.stateRevision, {
        code: 'COPY_FAILED',
        message: this.language === 'en' ? 'Could not write to the clipboard.' : '无法写入系统剪贴板。'
      });
    }

    // The clipboard write can yield while another view changes this project.
    const recorded = await ctx.connection.mutate('recordRestoreResult', {
      id: resourceId('rst', ctx.projectId, request),
      expectedStateRevision: verify.stateRevision,
      sessionId: preview.sessionId,
      epoch: preview.epoch,
      planDigest: preview.digest,
      status: 'handed_off',
      byteLength: preview.byteLength,
      omittedCount: preview.omittedCount,
      timestampMs: 'now'
    }, request.requestId);
    this.restoreEntries.delete(preview.previewId);
    if (!recorded.ok) {
      return failureResponse(request.requestId, request.viewId, 0, {
        ...sanitizeStorageError(recorded),
        clipboardWritten: true
      });
    }

    return successResponse(request.requestId, request.viewId, recorded.stateRevision, {
      copied: true,
      previewId: preview.previewId,
      sessionId: preview.sessionId,
      epoch: preview.epoch,
      digest: preview.digest
    });
  }

  async createHandoffPreview(
    request: Extract<CollabRequest, { type: 'collab.handoffPreview' | 'collab.reviewHandoff' }>,
    ctx: PreviewContext
  ): Promise<CollabResponseMessage> {
    const english = this.language === 'en';
    const stale = (revision: number) => failureResponse(request.requestId, request.viewId, revision, {
      code: 'PREVIEW_STALE', message: english
        ? 'The preview or selected revisions are outdated. Generate a new handoff preview.'
        : '接续预览或所选修订已失效，请重新生成预览。'
    });
    let prior: StoredHandoffPreview | undefined;
    let p: HandoffPayload;
    let confirmedSeqs: number[] = [];
    if (request.type === 'collab.reviewHandoff') {
      prior = this.handoffEntries.get(request.payload.previewId);
      if (!prior || prior.viewId !== request.viewId || prior.projectId !== ctx.projectId ||
          this.now() >= prior.expiresAtMs || prior.stateRevision !== request.expectedStateRevision) return stale(0);
      const reviewable = new Set(prior.reviewableSeqs);
      if (!request.payload.seqs.every(seq => reviewable.has(seq))) return stale(prior.stateRevision);
      // Only the stored preview can supply the source, target and inclusion options.
      p = prior;
      confirmedSeqs = request.payload.seqs;
    } else {
      p = request.payload;
    }
    if (p.targetMode === 'existing' && (!p.targetSessionId || p.targetSessionId === p.sourceSessionId)) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_INPUT', message: english
          ? 'Choose a target session different from the source.' : '请选择一个不同于当前源会话的目标会话。'
      });
    }
    const sourceRes = await ctx.connection.query('getRestoreBundle', {
      sessionId: p.sourceSessionId, ...selection(p),
      skipRevisions: p.targetMode === 'new' || p.includeAgreements === false,
      ...(p.targetMode === 'existing' ? { targetSessionId: p.targetSessionId } : {})
    });
    if (!sourceRes.ok) return mapFailure(request, sourceRes);
    if (request.expectedStateRevision !== undefined && request.expectedStateRevision !== sourceRes.stateRevision) {
      return stale(sourceRes.stateRevision);
    }
    const { detail, handoffTarget: target } = sourceRes.data;
    if (p.targetMode === 'existing' && target?.id !== p.targetSessionId) return stale(sourceRes.stateRevision);
    if (prior && (prior.stateRevision !== sourceRes.stateRevision || prior.sourceMembershipId !== detail.membership?.membershipId ||
        prior.targetMembershipId !== target?.membership?.membershipId)) return stale(sourceRes.stateRevision);

    if (sourceRes.data.scopePage && target?.membership && target.mode !== 'paused' &&
        target.membership.groupId === detail.membership?.groupId) {
      if (prior) return stale(sourceRes.stateRevision);
      return successResponse(request.requestId, request.viewId, sourceRes.stateRevision,
        { scopePage: sourceRes.data.scopePage });
    }
    const suggested = detail.session.name + (english ? ' (continuation)' : ' (接续)');
    const targetName = target?.name ?? (p.targetName?.trim() ||
      (suggested.length <= limits.session ? suggested : detail.session.name));
    const targetRole = target?.role ?? normalizeLabel(p.targetRole ?? '', limits.role);
    if (!targetRole) {
      return failureResponse(request.requestId, request.viewId, sourceRes.stateRevision, {
        code: 'INVALID_INPUT', message: english ? 'Enter a role for the new target session.' : '请填写新目标会话的职责。'
      });
    }
    const targetAgent = target?.agent ?? p.targetAgent;
    const options = {
      targetName, targetRole, targetAgent, confirmedSeqs,
      ...(p.taskRequiredSeqs ? { taskRequiredSeqs: [...p.taskRequiredSeqs] } : {}),
      includeRole: p.includeRole !== false,
      includeBlockers: p.includeBlockers !== false,
      includeAgreements: p.includeAgreements !== false,
      includeWorkNote: p.includeWorkNote === true,
      budgetTokens: p.budgetTokens
    };
    const input = buildHandoffPlanInput(ctx.projectId, sourceRes.data, sourceRes.stateRevision, options, this.language);
    const candidates = input.revisions.filter(rev => rev.status === 'active' && !rev.isAuthor && !rev.wasReceived);
    const candidateSeqs = new Set(candidates.map(rev => rev.seq));
    if (!confirmedSeqs.every(seq => candidateSeqs.has(seq))) return stale(sourceRes.stateRevision);
    const plan = buildContextPlan(input);
    // Unreviewed items expose no subject, title or body to the Webview.
    const reviewableRevisions = prior ? [] : candidates.map(({ seq, topic, risk, requiresSeqs }) => ({
      seq, topic, risk, ...(requiresSeqs ? { requiresSeqs } : {})
    }));
    // Selection feedback belongs to the source preview only, outside the target's text and digest.
    const omissions = [...plan.omissions];
    if (options.includeAgreements && target) {
      if (target.mode === 'paused') {
        omissions.push({ kind: 'revision', ref: 'agreements', reason: 'PAUSED',
          message: english ? 'The target paused incoming updates. Shared agreements were omitted.'
            : '目标会话已暂停接收，未移交共享约定。' });
      } else if (!input.target.groupMatches || input.revisions.length < sourceRes.data.revisions.length ||
          input.revisions.some(rev => rev.status !== 'active' && rev.approval === 'pending')) {
        omissions.push({ kind: 'revision', ref: 'agreements', reason: 'NOT_VISIBLE',
          message: english
            ? 'Some agreements are outside the shared scope. Check group membership, topic subscriptions and revision status.'
            : '部分约定不在双方共同可见的范围内，请核对协作组、主题订阅和修订状态。' });
      }
      for (const rev of candidates) {
        if (rev.approval === 'pending') omissions.push({
          kind: 'revision', ref: `v${rev.seq}`, seq: rev.seq, reason: 'APPROVAL_REQUIRED',
          message: english ? `v${rev.seq} was omitted because it was not confirmed for this handoff.`
            : `v${rev.seq} 未在本次接续中确认，未纳入正文。`
        });
      }
    }
    // A consistent WAL snapshot can already be obsolete by the time the plan is built.
    if (p.targetMode === 'existing') {
      const latest = await ctx.connection.query('getStateRevision');
      if (!latest.ok) return mapFailure(request, latest);
      if (latest.stateRevision !== sourceRes.stateRevision || !ctx.connection.isActive() ||
          (prior && (this.handoffEntries.get(prior.previewId) !== prior || this.now() >= prior.expiresAtMs))) {
        if (prior) this.handoffEntries.delete(prior.previewId);
        return stale(latest.stateRevision);
      }
    }
    const previewId = 'hprv-' + this.newId();
    const expiresAtMs = prior?.expiresAtMs ?? this.now() + PREVIEW_TTL_MS;
    if (prior) this.handoffEntries.delete(prior.previewId);
    this.prune(this.handoffEntries);
    this.handoffEntries.set(previewId, {
      previewId,
      viewId: request.viewId,
      projectId: ctx.projectId,
      sourceSessionId: p.sourceSessionId,
      sourceMembershipId: detail.membership?.membershipId,
      targetMode: p.targetMode,
      targetSessionId: target?.id,
      targetMembershipId: target?.membership?.membershipId,
      ...options,
      reviewableSeqs: reviewableRevisions.map(rev => rev.seq),
      stateRevision: sourceRes.stateRevision,
      digest: plan.digest,
      text: plan.text,
      expiresAtMs
    });

    const data: CollabHandoffPreviewData = {
      previewId,
      sourceSessionId: p.sourceSessionId,
      sourceSessionName: sanitizePreviewLabel(sourceRes.data.detail.session.name),
      targetMode: p.targetMode,
      ...(target ? { targetSessionId: target.id } : {}),
      reviewableRevisions,
      targetAgent: sanitizePreviewLabel(targetAgent),
      targetName: sanitizePreviewLabel(targetName),
      targetRole: sanitizePreviewLabel(targetRole),
      status: plan.status,
      text: plan.text,
      digest: plan.digest,
      byteLength: plan.byteLength,
      breakdown: plan.breakdown,
      requiredBytes: plan.requiredBytes,
      requiredTokens: plan.requiredTokens,
      ...(plan.effectiveTokenBudget !== undefined ? { effectiveTokenBudget: plan.effectiveTokenBudget } : {}),
      ...(plan.effectiveByteBudget !== undefined ? { effectiveByteBudget: plan.effectiveByteBudget } : {}),
      estimatedTokens: plan.estimatedTokens,
      estimationMethod: plan.estimationMethod,
      redactions: plan.redactions,
      includedSeqs: plan.includedSeqs,
      warnings: plan.warnings,
      omissions,
      reviewRequired: plan.reviewRequired,
      stateRevision: sourceRes.stateRevision,
      expiresAtMs
    };
    return successResponse(request.requestId, request.viewId, sourceRes.stateRevision, data);
  }

  async executeHandoff(
    request: Extract<CollabRequest, { type: 'collab.executeHandoff' }>,
    ctx: PreviewContext
  ): Promise<CollabResponseMessage> {
    const english = this.language === 'en';
    const preview = this.handoffEntries.get(request.payload.previewId);
    if (!preview || preview.viewId !== request.viewId || preview.projectId !== ctx.projectId ||
      this.now() >= preview.expiresAtMs || !preview.text) {
      if (preview) this.handoffEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: english ? 'Generate a new handoff preview before confirming.' : '接续预览已过期，请重新生成后再确认接续。'
      });
    }

    const sourceVerify = await ctx.connection.query('getRestoreBundle', {
      sessionId: preview.sourceSessionId, ...selection(preview),
      skipRevisions: preview.targetMode === 'new' || !preview.includeAgreements,
      ...(preview.targetSessionId ? { targetSessionId: preview.targetSessionId } : {})
    });
    if (!sourceVerify.ok) {
      if (isWorkerTransportFailure(sourceVerify.code)) return mapFailure(request, sourceVerify);
      this.handoffEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: english ? 'The source session changed. Generate a new handoff preview.' : '源会话已变化，请重新生成接续预览。'
      });
    }

    // A successful create advances the version once, even if its response or clipboard write failed.
    // Rebuild the original preview, then require SQLite to prove this exact request committed.
    const retryCreation = preview.targetMode === 'new' && preview.creationRequestId === request.requestId &&
      sourceVerify.stateRevision === preview.stateRevision + 1;
    const rebuilt = buildContextPlan(buildHandoffPlanInput(
      ctx.projectId, sourceVerify.data, preview.stateRevision, preview, this.language
    ));

    // New targets have an expected-version check inside createSession. For existing
    // targets, check again after rebuilding and before yielding to the clipboard.
    let finalStateRevision = sourceVerify.stateRevision;
    if (preview.targetMode === 'existing' && sourceVerify.stateRevision === preview.stateRevision) {
      const latest = await ctx.connection.query('getStateRevision');
      if (!latest.ok) return mapFailure(request, latest);
      finalStateRevision = latest.stateRevision;
    }
    if (!ctx.connection.isActive() || this.handoffEntries.get(preview.previewId) !== preview || this.now() >= preview.expiresAtMs ||
      (!retryCreation && finalStateRevision !== preview.stateRevision) ||
      sourceVerify.data.detail.membership?.membershipId !== preview.sourceMembershipId ||
      sourceVerify.data.handoffTarget?.id !== preview.targetSessionId ||
      sourceVerify.data.handoffTarget?.membership?.membershipId !== preview.targetMembershipId ||
      rebuilt.status !== 'ready' ||
      rebuilt.digest !== preview.digest) {
      this.handoffEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, finalStateRevision, {
        code: 'PREVIEW_STALE',
        message: english ? 'The target or collaboration state changed. Generate a new preview.'
          : '接续目标或协作状态已变化，旧预览已失效，请重新生成预览。'
      });
    }

    let finalTargetSessionId = preview.targetSessionId;
    let createdNewSession = false;

    if (preview.targetMode === 'new') {
      // M05-07.2: Create an independent target session without inheriting source authorizations, receipts, or usage tags.
      const newSessionId = resourceId('ses', ctx.projectId, request);
      preview.creationRequestId = request.requestId;
      const created = await ctx.connection.mutate('createSession', {
        id: newSessionId,
        expectedStateRevision: preview.stateRevision,
        agent: preview.targetAgent,
        name: preview.targetName,
        role: preview.targetRole,
        mode: 'confirm'
      }, request.requestId);
      if (!created.ok) return mapFailure(request, created);
      // Target creation can commit after the original view was invalidated.
      if (!ctx.connection.isActive() || this.handoffEntries.get(preview.previewId) !== preview || this.now() >= preview.expiresAtMs ||
          (retryCreation && !created.replayed) || created.stateRevision !== preview.stateRevision + 1) {
        this.handoffEntries.delete(preview.previewId);
        return failureResponse(request.requestId, request.viewId, created.stateRevision, {
          code: 'PREVIEW_STALE', message: english
            ? 'Collaboration state changed after the target session was created. Preview again.'
            : '目标会话创建后协作状态已变化，请重新预览。'
        });
      }
      finalTargetSessionId = firstRef(created.data) || newSessionId;
      finalStateRevision = created.stateRevision;
      createdNewSession = true;
    }

    try {
      await this.writeClipboard(preview.text);
    } catch {
      return failureResponse(request.requestId, request.viewId, finalStateRevision, {
        code: 'COPY_FAILED',
        message: createdNewSession
          ? (english ? 'The target session was created, but copying failed. Retry copying from this preview.'
            : '目标会话已创建，复制失败。请在此预览中重试复制。')
          : (english ? 'Could not write to the clipboard.' : '无法写入系统剪贴板。')
      });
    }

    // A withdrawal can commit while the clipboard write is pending. Never retry a completed write.
    const stillValid = this.handoffEntries.delete(preview.previewId);
    const after = await ctx.connection.query('getStateRevision').catch(() => undefined);
    if (!stillValid || !after?.ok || !ctx.connection.isActive() || after.stateRevision !== finalStateRevision) {
      return failureResponse(request.requestId, request.viewId, after?.ok ? after.stateRevision : 0, {
        code: 'PREVIEW_STALE', clipboardWritten: true,
        message: english
          ? (createdNewSession ? 'The target session was created. ' : '') +
            'The clipboard was updated, but the handoff could not be verified. Do not paste it. Generate a new preview.'
          : (createdNewSession ? '目标会话已创建。' : '') +
            '已写入剪贴板，但无法确认接续内容仍然有效。请勿粘贴，重新生成预览后再试。'
      });
    }
    return successResponse(request.requestId, request.viewId, finalStateRevision, {
      copied: true,
      createdNewSession,
      targetSessionId: finalTargetSessionId,
      targetAgent: sanitizePreviewLabel(preview.targetAgent),
      targetName: sanitizePreviewLabel(preview.targetName),
      digest: preview.digest
    });
  }

  private prune<T extends { expiresAtMs: number }>(map: Map<string, T>): void {
    const currentMs = this.now();
    for (const [id, entry] of map) {
      if (entry.expiresAtMs <= currentMs) map.delete(id);
    }
    while (map.size >= MAX_PREVIEWS) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
    }
  }
}
