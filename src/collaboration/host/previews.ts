import type { DeliverableBatch } from '../storage/types';
import type { ProjectConnection } from '../storage/worker-client';
import type { WorkerQueryResult } from '../storage/worker-protocol';
import { failureResponse, isWorkerTransportFailure, mapFailure, successResponse } from './errors';
import { formatHandoffPayload } from './sanitize';
import type { CollabRequest, CollabResponseMessage } from './types';

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEWS = 16;

interface StoredPreview {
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

export class PreviewStore {
  private readonly entries = new Map<string, StoredPreview>();

  constructor(
    private readonly now: () => number,
    private readonly newId: () => string,
    private readonly writeClipboard: (text: string) => Promise<void>
  ) {}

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
    }) as WorkerQueryResult<DeliverableBatch>;
    if (!result.ok) return mapFailure(request, result);

    const formatted = formatHandoffPayload(result.data, result.stateRevision);
    const previewId = `prv-${this.newId()}`;
    const expiresAtMs = this.now() + PREVIEW_TTL_MS;

    this.prune();
    this.entries.set(previewId, {
      previewId,
      viewId: request.viewId,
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
      targetName: result.data.targetName,
      targetRole: result.data.targetRole,
      targetAgent: result.data.targetAgent,
      seqs: result.data.revisions.map(rev => rev.seq),
      digest: formatted.digest,
      text: formatted.text,
      redactions: formatted.redactions,
      byteLength: formatted.byteLength,
      expiresAtMs,
      stateRevision: result.stateRevision
    });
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
    }) as WorkerQueryResult<DeliverableBatch>;
    if (!verify.ok) {
      if (isWorkerTransportFailure(verify.code)) return mapFailure(request, verify);
      this.entries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: 'Target eligibility changed. Generate a new preview.'
      });
    }

    const currentFormatted = formatHandoffPayload(verify.data, verify.stateRevision);
    // clear() can run while the worker verifies eligibility. Check the exact entry
    // immediately before the side effect, including expiry during the await.
    if (this.entries.get(preview.previewId) !== preview || this.now() >= preview.expiresAtMs ||
        verify.stateRevision !== preview.stateRevision || currentFormatted.digest !== preview.digest) {
      this.entries.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, verify.stateRevision, {
        code: 'PREVIEW_STALE',
        message: 'Collaboration state changed since preview. Rebuild preview to review updates.'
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
