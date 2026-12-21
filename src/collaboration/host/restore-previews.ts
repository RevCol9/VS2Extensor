import { buildContextPlan, type ContextPlanInput } from '../context';
import type { AccessPermissions } from '../domain/types';
import type { RestoreBundle, SessionDetail } from '../storage/types';
import type { WorkerQueryResult } from '../storage/worker-protocol';
import { failureResponse, firstRef, isWorkerTransportFailure, mapFailure, sanitizeStorageError, successResponse } from './errors';
import type { PreviewContext } from './previews';
import { resourceId } from './requests';
import type {
  CollabHandoffPreviewData,
  CollabRequest,
  CollabResponseMessage,
  CollabRestorePreviewData
} from './types';

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEWS = 16;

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
  allowedNewSeqs?: number[];
  expiresAtMs: number;
}

interface StoredHandoffPreview {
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
    allowedNewSeqs?: readonly number[];
  }
): ContextPlanInput {
  const { session, membership } = bundle.detail;
  const approvedNewSet = new Set(options.allowedNewSeqs ?? []);
  return {
    purpose: 'restore',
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
      ...(rev.authorMembershipId ? { authorMembershipId: rev.authorMembershipId } : {}),
      ...(rev.authorName ? { authorName: rev.authorName } : {}),
      subscribed: rev.subscribed,
      wasReceived: rev.wasReceived,
      isAuthor: rev.isAuthor,
      approval: rev.wasReceived || rev.isAuthor || approvedNewSet.has(rev.seq) ? 'approved' : 'pending'
    })),
    ...(options.taskRequiredSeqs ? { taskRequiredSeqs: options.taskRequiredSeqs } : {}),
    ...(options.allowedNewSeqs ? { allowedNewSeqs: options.allowedNewSeqs } : {}),
    openBlockers: bundle.contextState.openBlockers,
    includeWorkNote: true,
    hasPullChannel: false,
    budget: {
      ...(options.budgetTokens !== undefined ? { userTokenLimit: options.budgetTokens } : {}),
      ...(options.maxUtf8Bytes !== undefined ? { maxUtf8Bytes: options.maxUtf8Bytes } : {})
    }
  };
}

function buildHandoffPlanInput(
  projectId: string,
  sourceBundle: RestoreBundle,
  stateRevision: number,
  target: {
    sessionId: string;
    name: string;
    role: string;
    agent: string;
    groupId?: string;
    groupName?: string;
    membershipId?: string;
    mode: 'confirm' | 'auto' | 'paused';
    topics?: readonly string[];
  },
  options: {
    includeRole: boolean;
    includeBlockers: boolean;
    includeAgreements: boolean;
    includeWorkNote: boolean;
    budgetTokens?: number;
  }
): ContextPlanInput {
  const sourceSession = sourceBundle.detail.session;
  const sourceMembership = sourceBundle.detail.membership;
  const sameGroup = Boolean(
    sourceMembership && target.groupId && sourceMembership.groupId === target.groupId
  );
  const targetTopicSet = target.topics ? new Set(target.topics) : undefined;
  const handoffRevisions = options.includeAgreements
    ? sourceBundle.revisions
      .filter(rev => rev.wasReceived || rev.isAuthor)
      .map(rev => {
        // When handing off to an existing member in another group, do not leak source group agreements.
        const targetPermitted = !target.groupId
          ? true
          : (sameGroup && (!targetTopicSet || targetTopicSet.has(rev.topic)));
        return {
          seq: rev.seq,
          subject: rev.subject,
          ...(rev.hasCurrentRevision ? { hasCurrentRevision: true } : {}),
          topic: rev.topic,
          title: rev.title,
          body: rev.body,
          risk: rev.risk,
          status: rev.status,
          ...(rev.baseSeq !== undefined ? { baseSeq: rev.baseSeq } : {}),
          ...(rev.authorMembershipId ? { authorMembershipId: rev.authorMembershipId } : {}),
          ...(rev.authorName ? { authorName: rev.authorName } : {}),
          subscribed: targetPermitted,
          wasReceived: targetPermitted,
          isAuthor: false,
          approval: targetPermitted ? 'approved' as const : 'pending' as const
        };
      })
    : [];

  const targetGroupHeader = target.groupId
    ? { groupId: target.groupId, ...(target.groupName ? { groupName: target.groupName } : {}) }
    : (sourceMembership ? { groupId: sourceMembership.groupId, groupName: sourceMembership.groupName } : {});

  return {
    purpose: 'handoff',
    target: {
      projectId,
      ...targetGroupHeader,
      ...(target.membershipId ? { membershipId: target.membershipId } : {}),
      sessionId: target.sessionId,
      sessionName: target.name,
      role: options.includeRole ? target.role : `${target.role}（未附带源职责说明）`,
      agent: target.agent,
      // M05-07.1: Never leak other sessions' private rules as shared handoff rules.
      rules: options.includeRole && sourceSession.rules.trim()
        ? `源会话（${sourceSession.name}）移交职责说明：${sourceSession.role}`
        : '',
      workNote: sourceSession.workNote,
      mode: target.mode,
      trusted: true,
      projectMatches: true,
      groupMatches: true,
      bindingMatches: true,
      membershipActive: true,
      permissions: MANUAL_PERMISSIONS,
      contextEpoch: 0,
      stateRevision,
      policyVersion: `handoff:${sourceSession.id}->${target.agent}:${target.sessionId}`
    },
    revisions: handoffRevisions,
    openBlockers: options.includeBlockers ? sourceBundle.contextState.openBlockers : [],
    // M05-07.1: Private workNote is OFF by default and only included when explicitly checked.
    includeWorkNote: options.includeWorkNote,
    hasPullChannel: false,
    budget: {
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
    private readonly writeClipboard: (text: string) => Promise<void>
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
      sessionId: request.payload.sessionId
    }) as WorkerQueryResult<RestoreBundle>;
    if (!bundleRes.ok) return mapFailure(request, bundleRes);

    const bundle = bundleRes.data;
    const planInput = buildRestorePlanInput(ctx.projectId, bundle, bundleRes.stateRevision, {
      ...(request.payload.budgetTokens !== undefined ? { budgetTokens: request.payload.budgetTokens } : {}),
      ...(request.payload.maxUtf8Bytes !== undefined ? { maxUtf8Bytes: request.payload.maxUtf8Bytes } : {}),
      ...(request.payload.taskRequiredSeqs ? { taskRequiredSeqs: request.payload.taskRequiredSeqs } : {}),
      ...(request.payload.allowedNewSeqs ? { allowedNewSeqs: request.payload.allowedNewSeqs } : {})
    });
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
      ...(request.payload.allowedNewSeqs ? { allowedNewSeqs: [...request.payload.allowedNewSeqs] } : {}),
      expiresAtMs
    });

    const data: CollabRestorePreviewData = {
      previewId,
      sessionId: bundle.detail.session.id,
      sessionName: bundle.detail.session.name,
      role: bundle.detail.session.role,
      agent: bundle.detail.session.agent,
      ...(bundle.detail.membership
        ? { groupId: bundle.detail.membership.groupId, groupName: bundle.detail.membership.groupName }
        : {}),
      epoch: bundle.contextState.epoch,
      needsRestore: bundle.contextState.needsRestore,
      stateRevision: bundleRes.stateRevision,
      status: plan.status,
      text: plan.text,
      digest: plan.digest,
      byteLength: plan.byteLength,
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
        message: '恢复预览已过期或不可复制，请重新生成恢复预览。'
      });
    }

    // Reject a reused command ID before the irreversible clipboard write.
    const committed = await ctx.connection.query('hasCommand', { commandId: request.requestId });
    if (!committed.ok) return mapFailure(request, committed);
    if (committed.data) {
      return failureResponse(request.requestId, request.viewId, committed.stateRevision, {
        code: 'IDEMPOTENCY_MISMATCH', message: '此请求标识已用于其他写入，未修改剪贴板。'
      });
    }
    const verify = await ctx.connection.query('getRestoreBundle', {
      sessionId: preview.sessionId
    }) as WorkerQueryResult<RestoreBundle>;
    if (!verify.ok) {
      if (isWorkerTransportFailure(verify.code)) return mapFailure(request, verify);
      this.restoreEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: '会话状态已变更，请重新生成恢复预览。'
      });
    }

    const rebuilt = buildContextPlan(buildRestorePlanInput(ctx.projectId, verify.data, verify.stateRevision, {
      ...(preview.budgetTokens !== undefined ? { budgetTokens: preview.budgetTokens } : {}),
      ...(preview.maxUtf8Bytes !== undefined ? { maxUtf8Bytes: preview.maxUtf8Bytes } : {}),
      ...(preview.taskRequiredSeqs ? { taskRequiredSeqs: preview.taskRequiredSeqs } : {}),
      ...(preview.allowedNewSeqs ? { allowedNewSeqs: preview.allowedNewSeqs } : {})
    }));

    const currentMemberId = verify.data.detail.membership?.membershipId;
    if (this.restoreEntries.get(preview.previewId) !== preview || this.now() >= preview.expiresAtMs ||
      verify.stateRevision !== preview.stateRevision ||
      verify.data.contextState.epoch !== preview.epoch ||
      currentMemberId !== preview.membershipId ||
      rebuilt.status !== 'ready' ||
      rebuilt.digest !== preview.digest) {
      this.restoreEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, verify.stateRevision, {
        code: 'PREVIEW_STALE',
        message: '预览生成后会话代次、权限或约定已变化，已拒绝旧计划，请重新预览。'
      });
    }

    try {
      await this.writeClipboard(preview.text);
    } catch {
      return failureResponse(request.requestId, request.viewId, verify.stateRevision, {
        code: 'COPY_FAILED',
        message: '无法写入系统剪贴板。'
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
    request: Extract<CollabRequest, { type: 'collab.handoffPreview' }>,
    ctx: PreviewContext
  ): Promise<CollabResponseMessage> {
    const p = request.payload;
    const sourceRes = await ctx.connection.query('getRestoreBundle', {
      sessionId: p.sourceSessionId
    }) as WorkerQueryResult<RestoreBundle>;
    if (!sourceRes.ok) return mapFailure(request, sourceRes);

    let targetSessionId = 'new-session-pending';
    let targetAgent = p.targetAgent;
    let targetName = p.targetName?.trim() || `${sourceRes.data.detail.session.name} (接续)`;
    let targetRole = p.targetRole?.trim() || sourceRes.data.detail.session.role;
    let targetGroupId: string | undefined;
    let targetGroupName: string | undefined;
    let targetMembershipId: string | undefined;
    let targetTopics: string[] | undefined;
    let targetMode: 'confirm' | 'auto' | 'paused' = 'confirm';

    if (p.targetMode === 'existing') {
      if (!p.targetSessionId || p.targetSessionId === p.sourceSessionId) {
        return failureResponse(request.requestId, request.viewId, sourceRes.stateRevision, {
          code: 'INVALID_INPUT',
          message: '请选择一个不同于当前源会话的目标会话。'
        });
      }
      const targetRes = await ctx.connection.query('getSessionDetail', {
        sessionId: p.targetSessionId
      }) as WorkerQueryResult<SessionDetail>;
      if (!targetRes.ok) return mapFailure(request, targetRes);
      targetSessionId = targetRes.data.session.id;
      targetAgent = targetRes.data.session.agent;
      targetName = targetRes.data.session.name;
      // M05-07.2: Preserve target's existing role — never overwrite!
      targetRole = targetRes.data.session.role;
      targetMode = targetRes.data.session.mode;
      if (targetRes.data.membership) {
        targetGroupId = targetRes.data.membership.groupId;
        targetGroupName = targetRes.data.membership.groupName;
        targetMembershipId = targetRes.data.membership.membershipId;
        targetTopics = targetRes.data.membership.topics;
      }
    }

    const includeRole = p.includeRole !== false;
    const includeBlockers = p.includeBlockers !== false;
    const includeAgreements = p.includeAgreements !== false;
    // M05-07.1: Private workNote defaults to FALSE.
    const includeWorkNote = p.includeWorkNote === true;

    const plan = buildContextPlan(buildHandoffPlanInput(
      ctx.projectId,
      sourceRes.data,
      sourceRes.stateRevision,
      {
        sessionId: targetSessionId,
        name: targetName,
        role: targetRole,
        agent: targetAgent,
        ...(targetGroupId ? { groupId: targetGroupId, groupName: targetGroupName } : {}),
        ...(targetMembershipId ? { membershipId: targetMembershipId } : {}),
        ...(targetTopics ? { topics: targetTopics } : {}),
        mode: targetMode
      },
      {
        includeRole,
        includeBlockers,
        includeAgreements,
        includeWorkNote,
        ...(p.budgetTokens !== undefined ? { budgetTokens: p.budgetTokens } : {})
      }
    ));

    const previewId = `hprv-${this.newId()}`;
    const expiresAtMs = this.now() + PREVIEW_TTL_MS;
    this.prune(this.handoffEntries);
    this.handoffEntries.set(previewId, {
      previewId,
      viewId: request.viewId,
      projectId: ctx.projectId,
      sourceSessionId: p.sourceSessionId,
      ...(sourceRes.data.detail.membership ? { sourceMembershipId: sourceRes.data.detail.membership.membershipId } : {}),
      targetMode: p.targetMode,
      ...(p.targetMode === 'existing' ? { targetSessionId } : {}),
      targetAgent,
      targetName,
      targetRole,
      includeRole,
      includeBlockers,
      includeAgreements,
      includeWorkNote,
      ...(p.budgetTokens !== undefined ? { budgetTokens: p.budgetTokens } : {}),
      stateRevision: sourceRes.stateRevision,
      digest: plan.digest,
      text: plan.text,
      expiresAtMs
    });

    const data: CollabHandoffPreviewData = {
      previewId,
      sourceSessionId: p.sourceSessionId,
      sourceSessionName: sourceRes.data.detail.session.name,
      targetMode: p.targetMode,
      ...(p.targetMode === 'existing' ? { targetSessionId } : {}),
      targetAgent,
      targetName,
      targetRole,
      status: plan.status,
      text: plan.text,
      digest: plan.digest,
      byteLength: plan.byteLength,
      estimatedTokens: plan.estimatedTokens,
      estimationMethod: plan.estimationMethod,
      redactions: plan.redactions,
      includedSeqs: plan.includedSeqs,
      warnings: plan.warnings,
      omissions: plan.omissions,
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
    const preview = this.handoffEntries.get(request.payload.previewId);
    if (!preview || preview.viewId !== request.viewId || preview.projectId !== ctx.projectId ||
      this.now() >= preview.expiresAtMs || !preview.text) {
      if (preview) this.handoffEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: '接续预览已过期，请重新生成后再确认接续。'
      });
    }

    const sourceVerify = await ctx.connection.query('getRestoreBundle', {
      sessionId: preview.sourceSessionId
    }) as WorkerQueryResult<RestoreBundle>;
    if (!sourceVerify.ok) {
      if (isWorkerTransportFailure(sourceVerify.code)) return mapFailure(request, sourceVerify);
      this.handoffEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: '源会话已变化，请重新生成接续预览。'
      });
    }

    let targetGroupId: string | undefined;
    let targetGroupName: string | undefined;
    let targetMembershipId: string | undefined;
    let targetTopics: string[] | undefined;
    let targetMode: 'confirm' | 'auto' | 'paused' = 'confirm';
    let targetName = preview.targetName;
    let targetRole = preview.targetRole;
    let targetAgent = preview.targetAgent;

    if (preview.targetMode === 'existing' && preview.targetSessionId) {
      const targetVerify = await ctx.connection.query('getSessionDetail', {
        sessionId: preview.targetSessionId
      }) as WorkerQueryResult<SessionDetail>;
      if (!targetVerify.ok) {
        if (isWorkerTransportFailure(targetVerify.code)) return mapFailure(request, targetVerify);
        this.handoffEntries.delete(preview.previewId);
        return failureResponse(request.requestId, request.viewId, sourceVerify.stateRevision, {
          code: 'PREVIEW_STALE',
          message: '目标会话已不可用，请重新选择目标。'
        });
      }
      targetName = targetVerify.data.session.name;
      targetRole = targetVerify.data.session.role;
      targetAgent = targetVerify.data.session.agent;
      targetMode = targetVerify.data.session.mode;
      if (targetVerify.data.membership) {
        targetGroupId = targetVerify.data.membership.groupId;
        targetGroupName = targetVerify.data.membership.groupName;
        targetMembershipId = targetVerify.data.membership.membershipId;
        targetTopics = targetVerify.data.membership.topics;
      }
    }

    // A successful create advances the version once, even if its response or clipboard write failed.
    // Rebuild the original preview, then require SQLite to prove this exact request committed.
    const retryCreation = preview.targetMode === 'new' && preview.creationRequestId === request.requestId &&
      sourceVerify.stateRevision === preview.stateRevision + 1;
    const rebuilt = buildContextPlan(buildHandoffPlanInput(
      ctx.projectId,
      sourceVerify.data,
      preview.stateRevision,
      {
        sessionId: preview.targetSessionId ?? 'new-session-pending',
        name: targetName,
        role: targetRole,
        agent: targetAgent,
        ...(targetGroupId ? { groupId: targetGroupId, groupName: targetGroupName } : {}),
        ...(targetMembershipId ? { membershipId: targetMembershipId } : {}),
        ...(targetTopics ? { topics: targetTopics } : {}),
        mode: targetMode
      },
      {
        includeRole: preview.includeRole,
        includeBlockers: preview.includeBlockers,
        includeAgreements: preview.includeAgreements,
        includeWorkNote: preview.includeWorkNote,
        ...(preview.budgetTokens !== undefined ? { budgetTokens: preview.budgetTokens } : {})
      }
    ));

    if (this.handoffEntries.get(preview.previewId) !== preview || this.now() >= preview.expiresAtMs ||
      (!retryCreation && sourceVerify.stateRevision !== preview.stateRevision) ||
      sourceVerify.data.detail.membership?.membershipId !== preview.sourceMembershipId ||
      rebuilt.status !== 'ready' ||
      rebuilt.digest !== preview.digest) {
      this.handoffEntries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, sourceVerify.stateRevision, {
        code: 'PREVIEW_STALE',
        message: '接续目标或协作状态已变化，旧预览已失效，请重新生成预览。'
      });
    }

    let finalTargetSessionId = preview.targetSessionId;
    let finalStateRevision = sourceVerify.stateRevision;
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
      }, request.requestId) as WorkerQueryResult<string>;
      if (!created.ok) return mapFailure(request, created);
      // Target creation can commit after the original view was invalidated.
      if (this.handoffEntries.get(preview.previewId) !== preview || this.now() >= preview.expiresAtMs ||
          (retryCreation && !created.replayed) || created.stateRevision !== preview.stateRevision + 1) {
        this.handoffEntries.delete(preview.previewId);
        return failureResponse(request.requestId, request.viewId, created.stateRevision, {
          code: 'PREVIEW_STALE', message: '目标会话创建后协作状态已变化，请重新预览。'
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
        message: createdNewSession ? '目标会话已创建，复制失败。请在此预览中重试复制。' : '无法写入系统剪贴板。'
      });
    }

    this.handoffEntries.delete(preview.previewId);
    return successResponse(request.requestId, request.viewId, finalStateRevision, {
      copied: true,
      createdNewSession,
      targetSessionId: finalTargetSessionId,
      targetAgent: preview.targetAgent,
      targetName: preview.targetName,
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
