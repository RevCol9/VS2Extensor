import { estimateUtf8Tokens, requiredBreakdown } from '../context/breakdown';
import type { DisplayLanguage } from '../../shared/language';
import type { DeliverableBatch } from '../storage/types';
import type { ProjectConnection } from '../storage/worker-client';
import { failureResponse, isWorkerTransportFailure, mapFailure, parseRefArray, successResponse } from './errors';
import { formatHandoffPayload, sanitizePreviewLabel } from './sanitize';
import type { CollabRequest, CollabResponseMessage } from './types';

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEWS = 16;

interface StoredPreview {
  bindingId?: string;
  previewId: string;
  viewId: string;
  projectId: string;
  groupId: string;
  membershipId: string;
  seqs: number[];
  stateRevision: number;
  digest: string;
  text: string;
  expiresAtMs: number;
}

export interface PreviewContext {
  readonly projectId: string;
  readonly connection: ProjectConnection;
}

function handoffBreakdown(batch: DeliverableBatch, revision: number, bytes: number, language: DisplayLanguage) {
  // Use the same formatter for the fixed envelope and the prerequisite subset.
  // Untrusted bodies may themselves contain headings or apparent version markers.
  const envelope = formatHandoffPayload({ ...batch, revisions: [], knownPrerequisiteSeqs: undefined }, revision, language).byteLength;
  const required = new Set(batch.revisions.flatMap(item => item.requiresSeqs ?? []));
  for (const seq of batch.bridgedPrerequisiteSeqs ?? []) required.add(seq);
  const revisions = batch.revisions.filter(item => required.has(item.seq));
  const withPrerequisites = revisions.length || batch.knownPrerequisiteSeqs?.length
    ? formatHandoffPayload({ ...batch, revisions }, revision, language).byteLength : envelope;
  return requiredBreakdown(bytes, [
    { kind: 'prerequisite', bytes: withPrerequisites - envelope },
    { kind: 'agreement', bytes: bytes - withPrerequisites }
  ]);
}

export class PreviewStore {
  private readonly entries = new Map<string, StoredPreview>();

  constructor(
    private readonly now: () => number,
    private readonly newId: () => string,
    private readonly writeClipboard: (text: string) => Promise<void>,
    private readonly language: DisplayLanguage = 'zh-CN'
  ) {}

  private get pausedMessage() {
    return this.language === 'en' ? 'The target paused delivery. Resume it and reload the checklist.'
      : '目标会话已暂停接收，请恢复接收后重新加载清单。';
  }

  clear(): void {
    this.entries.clear();
  }

  async createPreview(
    request: Extract<CollabRequest, { type: 'collab.preview' }>,
    ctx: PreviewContext
  ): Promise<CollabResponseMessage> {
    const result = await ctx.connection.query('getDeliverableRevisions', {
      groupId: request.payload.groupId,
      membershipId: request.payload.membershipId,
      seqs: request.payload.seqs
    });
    if (!result.ok) return mapFailure(request, result);

    const { binding, revisions, mode } = result.data;
    if (mode === 'paused') {
      return failureResponse(request.requestId, request.viewId, result.stateRevision, {
        code: 'INVALID_STATE', message: this.pausedMessage
      });
    }
    const formatted = formatHandoffPayload(result.data, result.stateRevision, this.language);
    const breakdown = handoffBreakdown(result.data, result.stateRevision, formatted.byteLength, this.language);
    const latest = await ctx.connection.query('getStateRevision');
    if (!latest.ok) return mapFailure(request, latest);
    if (!ctx.connection.isActive() || latest.stateRevision !== result.stateRevision) {
      return failureResponse(request.requestId, request.viewId, latest.stateRevision, {
        code: 'PREVIEW_STALE', message: this.language === 'en' ? 'Delivery status changed. Reload the checklist and preview again.'
          : '接收状态已变化，请重新加载清单后生成预览。'
      });
    }
    const previewId = `prv-${this.newId()}`;
    const expiresAtMs = this.now() + PREVIEW_TTL_MS;

    this.prune();
    this.entries.set(previewId, {
      previewId,
      viewId: request.viewId,
      bindingId: binding?.id,
      projectId: ctx.projectId,
      groupId: result.data.groupId,
      membershipId: result.data.membershipId,
      seqs: result.data.revisions.map(rev => rev.seq),
      stateRevision: result.stateRevision,
      digest: formatted.digest,
      text: formatted.text,
      expiresAtMs
    });

    return successResponse(request.requestId, request.viewId, result.stateRevision, {
      previewId,
      groupId: result.data.groupId,
      membershipId: result.data.membershipId,
      ...(binding ? { approval: {
        bindingSuffix: binding.suffix,
        criticalSeqs: revisions.filter(item => item.risk === 'critical').map(item => item.seq)
      } } : {}),
      targetName: sanitizePreviewLabel(result.data.targetName),
      targetRole: sanitizePreviewLabel(result.data.targetRole),
      targetAgent: sanitizePreviewLabel(result.data.targetAgent),
      seqs: result.data.revisions.map(rev => rev.seq),
      digest: formatted.digest,
      text: formatted.text,
      redactions: formatted.redactions,
      byteLength: formatted.byteLength,
      estimatedTokens: estimateUtf8Tokens(formatted.byteLength),
      breakdown,
      expiresAtMs,
      stateRevision: result.stateRevision
    });
  }

  async approveContext(
    request: Extract<CollabRequest, { type: 'collab.approveContext' }>,
    ctx: PreviewContext
  ): Promise<CollabResponseMessage> {
    const preview = this.entries.get(request.payload.previewId);
    const remaining = preview ? preview.expiresAtMs - this.now() : 0;
    if (!preview?.bindingId || preview.viewId !== request.viewId || preview.projectId !== ctx.projectId ||
        remaining <= 0 || !ctx.connection.isActive()) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE', message: this.language === 'en' ? 'Check the binding and preview the handoff again.'
          : '请核对绑定并重新生成交接预览。'
      });
    }
    // Consume once. The Worker rebuilds the batch and checks its digest inside BEGIN IMMEDIATE.
    this.entries.delete(preview.previewId);
    const result = await ctx.connection.mutate('approveContext', {
      groupId: preview.groupId, membershipId: preview.membershipId, bindingId: preview.bindingId,
      seqs: preview.seqs, criticalSeqs: request.payload.criticalSeqs, digest: preview.digest,
      ...(this.language === 'en' ? { language: this.language } : {}),
      expectedStateRevision: preview.stateRevision, deadlineMs: Date.now() + remaining
    }, request.requestId);
    if (!result.ok) return mapFailure(request, result);
    const [expires] = parseRefArray(result.data);
    if (result.replayed || typeof expires !== 'number') {
      return failureResponse(request.requestId, request.viewId, result.stateRevision, {
        code: 'CONFLICT', message: this.language === 'en' ? 'Reopen delivery history to verify the grant.' : '请重新打开接收记录核对许可。'
      });
    }
    return successResponse(request.requestId, request.viewId, result.stateRevision, { approvalExpiresAtMs: expires });
  }

  async copyPreview(
    request: Extract<CollabRequest, { type: 'collab.copy' }>,
    ctx: PreviewContext
  ): Promise<CollabResponseMessage> {
    const preview = this.entries.get(request.payload.previewId);
    if (!preview || preview.viewId !== request.viewId || preview.projectId !== ctx.projectId ||
      this.now() >= preview.expiresAtMs) {
      if (preview) this.entries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: 'Preview expired or is no longer valid. Generate a fresh preview before copying.'
      });
    }

    const verify = await ctx.connection.query('getDeliverableRevisions', {
      groupId: preview.groupId,
      membershipId: preview.membershipId,
      seqs: preview.seqs
    });
    if (!verify.ok && isWorkerTransportFailure(verify.code)) return mapFailure(request, verify);
    if (!verify.ok || verify.data.mode === 'paused') {
      this.entries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, verify.ok ? verify.stateRevision : 0, {
        code: 'PREVIEW_STALE',
        message: verify.ok ? this.pausedMessage : this.language === 'en'
          ? 'Eligibility changed. Reload the checklist and preview again.' : '接收资格已变化，请重新加载清单后生成预览。'
      });
    }

    const currentFormatted = formatHandoffPayload(verify.data, verify.stateRevision, this.language);
    // The batch snapshot can become stale while it is in transit from the Worker.
    const latest = await ctx.connection.query('getStateRevision');
    if (!latest.ok) return mapFailure(request, latest);
    if (!ctx.connection.isActive() || this.entries.get(preview.previewId) !== preview ||
        this.now() >= preview.expiresAtMs || latest.stateRevision !== preview.stateRevision ||
        verify.stateRevision !== preview.stateRevision || currentFormatted.digest !== preview.digest) {
      this.entries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, latest.stateRevision, {
        code: 'PREVIEW_STALE',
        message: this.language === 'en' ? 'The handoff expired. Reload the checklist and preview again.'
          : '交接预览已失效，请重新加载清单后生成预览。'
      });
    }

    try {
      await this.writeClipboard(preview.text);
    } catch {
      return failureResponse(request.requestId, request.viewId, verify.stateRevision, {
        code: 'COPY_FAILED',
        message: 'Could not write handoff text to clipboard.'
      });
    }

    // A completed clipboard write cannot be rolled back or safely retried.
    const after = await ctx.connection.query('getStateRevision');
    if (!after.ok || !ctx.connection.isActive() || after.stateRevision !== preview.stateRevision) {
      this.entries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, after.ok ? after.stateRevision : 0, {
        code: 'PREVIEW_STALE', clipboardWritten: true,
        message: this.language === 'en' ? 'Copied, but the handoff could no longer be verified. Do not paste it. Reload the checklist and try again.'
          : '已写入剪贴板，但无法确认交接内容仍然有效。请勿粘贴，重新加载清单后再试。'
      });
    }
    return successResponse(request.requestId, request.viewId, verify.stateRevision, {
      copied: true,
      previewId: preview.previewId,
      membershipId: preview.membershipId,
      seqs: preview.seqs
    });
  }

  private prune(): void {
    const currentMs = this.now();
    for (const [id, preview] of this.entries) {
      if (preview.expiresAtMs <= currentMs) this.entries.delete(id);
    }
    while (this.entries.size >= MAX_PREVIEWS) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }
}
