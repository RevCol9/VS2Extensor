import { matchesSavedLabels } from '../storage/store-labels';
import type { OverviewQuery, RevisionSummary } from '../storage/types';
import { MAX_PAGE_SIZE } from '../storage/validation';
import type { ProjectConnection } from '../storage/worker-client';
import type { WorkerQueryResult } from '../storage/worker-protocol';
import {
  failureResponse,
  firstRef,
  mapFailure,
  parseRefArray,
  sanitizeStorageError,
  successResponse
} from './errors';
import type { PreviewStore } from './previews';
import type { PullConnections } from './pull-connections';
import { resourceId, type ClipboardRequests } from './requests';
import type { RestorePreviewStore } from './restore-previews';
import type {
  CollabRequest,
  HistoryRequest,
  CollabResponseData,
  CollabResponseMessage,
  CollabSnapshotData,
  WorkspaceRootOption
} from './types';

const DEFAULT_PAGE_LIMIT = 30;

export interface ActiveProjectBinding {
  readonly rootId: string;
  readonly rootLabel: string;
  readonly rootFsPath: string;
  readonly dataRoot: string;
  readonly projectId: string;
  readonly connection: ProjectConnection;
}

export interface MemoryScope {
  sameProject(): Promise<boolean>;
  isCurrent(): boolean;
}

export interface CommandRuntime {
  readonly active: ActiveProjectBinding;
  readonly memoryScope: MemoryScope;
  readonly roots: WorkspaceRootOption[];
  readonly previews: PreviewStore;
  readonly restorePreviews: RestorePreviewStore;
  readonly clipboard: ClipboardRequests;
  readonly pulls: Pick<PullConnections, 'snapshot'>;
}

// Request one extra row where possible. Only a full maximum-size page needs a second probe.
async function readPage<T, C>(
  limit: number,
  after: C | undefined,
  cursor: (item: T) => C,
  query: (after: C | undefined, size: number) => Promise<WorkerQueryResult<T[]>>
): Promise<WorkerQueryResult<{ items: T[]; next?: C }>> {
  const result = await query(after, Math.min(MAX_PAGE_SIZE, limit + 1));
  if (!result.ok) return result;
  const items = result.data.slice(0, limit);
  const last = items.at(-1);
  let more = result.data.length > limit;
  if (last && items.length === MAX_PAGE_SIZE) {
    const probe = await query(cursor(last), 1);
    if (!probe.ok) return probe;
    more = probe.data.length > 0;
  }
  return { ...result, data: { items, ...(more && last ? { next: cursor(last) } : {}) } };
}

export async function buildSnapshot(
  requestId: string,
  viewId: string,
  active: ActiveProjectBinding,
  roots: WorkspaceRootOption[],
  params: OverviewQuery,
  expectedStateRevision?: number
): Promise<CollabResponseMessage> {
  const result = await active.connection.query('getOverviewPage', {
    ...params, ...(expectedStateRevision === undefined ? {} : { expectedStateRevision })
  });
  if (!result.ok) return failureResponse(requestId, viewId, 0, sanitizeStorageError(result));
  const data: CollabSnapshotData = {
    ...result.data,
    context: {
      status: 'ready',
      roots,
      selectedRootId: active.rootId,
      projectLabel: active.rootLabel
    }
  };
  return successResponse(requestId, viewId, result.stateRevision, data);
}

// Resolve the project before the final read. A clear can overtake either the page or realpath.
export async function checkedMemoryPage<T>(
  request: CollabRequest, runtime: Pick<CommandRuntime, 'active' | 'memoryScope'>, result: WorkerQueryResult<T>,
  wrap: (data: T) => CollabResponseData
): Promise<CollabResponseMessage> {
  if (!result.ok) return mapFailure(request, result);
  const { active: { connection }, memoryScope } = runtime;
  const stale = () => failureResponse(request.requestId, request.viewId, 0, {
    code: 'INVALID_VIEW', message: '项目已切换。'
  });
  if (!connection.isActive() || !await memoryScope.sameProject()) return stale();
  const latest = await connection.query('getStateRevision');
  if (!latest.ok) return mapFailure(request, latest);
  if (!connection.isActive() || !memoryScope.isCurrent()) return stale();
  if ((request.expectedStateRevision !== undefined && result.stateRevision !== request.expectedStateRevision) ||
      latest.stateRevision !== result.stateRevision) {
    return failureResponse(request.requestId, request.viewId, latest.stateRevision, {
      code: 'CONFLICT', message: '共享记忆已变化，请刷新后重新查看。'
    });
  }
  return successResponse(request.requestId, request.viewId, result.stateRevision, wrap(result.data));
}

export async function dispatchCollabCommand(
  request: Exclude<CollabRequest, { type: 'collab.selectRoot' | 'collab.openPull' | 'collab.openProposalPull' | 'collab.stopPull' |
    'collab.pairSession' | 'collab.unpairSession' | 'collab.compactCodex' |
    'collab.previewMemoryTransfer' | 'collab.confirmMemoryTransfer' | 'collab.cancelMemoryTransfer' } | HistoryRequest>,
  runtime: CommandRuntime
): Promise<CollabResponseMessage> {
  const { active, roots, previews, restorePreviews } = runtime;
  const clearAllPreviews = (): void => {
    previews.clear();
    restorePreviews.clear();
  };
  const { connection } = active;
  const expected = request.expectedStateRevision === undefined
    ? {}
    : { expectedStateRevision: request.expectedStateRevision };

  switch (request.type) {
    case 'collab.snapshot':
      return buildSnapshot(request.requestId, request.viewId, active, roots, request.payload, request.expectedStateRevision);

    case 'collab.listRevisions': {
      const limit = request.payload.limit ?? DEFAULT_PAGE_LIMIT;
      const result = await readPage<RevisionSummary, number>(limit, request.payload.beforeSeq, item => item.seq,
        (beforeSeq, size) => connection.query('listRevisions', {
          groupId: request.payload.groupId, ...(beforeSeq && { beforeSeq }), limit: size
        }));
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        revisions: result.data.items,
        ...(result.data.next && { nextCursor: result.data.next })
      });
    }

    case 'collab.getRevision':
      return checkedMemoryPage(request, runtime, await connection.query('getRevision', request.payload),
        revision => ({ revision }));
    case 'collab.searchRevisions':
      return checkedMemoryPage(request, runtime, await connection.query('searchRevisions', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      }), search => ({ search }));
    case 'collab.getRevisionDiff':
      return checkedMemoryPage(request, runtime, await connection.query('getRevisionDiff', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      }), diff => ({ diff }));
    case 'collab.getRevisionGraph':
      return checkedMemoryPage(request, runtime, await connection.query('getRevisionGraph', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      }), graph => ({ graph }));
    case 'collab.getRevisionImpact':
      return checkedMemoryPage(request, runtime, await connection.query('getRevisionImpact', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      }), impact => ({ impact }));
    case 'collab.getRevisionLabels':
      return checkedMemoryPage(request, runtime, await connection.query('getRevisionLabels', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      }), labels => ({ labels }));

    case 'collab.saveRevisionLabels': {
      const input = { ...request.payload, expectedStateRevision: request.expectedStateRevision };
      const result = await connection.mutate('saveRevisionLabels', input, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      const { groupId, seq } = request.payload;
      if (result.replayed) {
        // A prior commit proves the request ran, not that another window kept its labels.
        const expectedStateRevision = result.stateRevision;
        const current = await connection.query('getRevisionLabels', { groupId, seq, expectedStateRevision });
        if (!current.ok) return mapFailure(request, current);
        if (!matchesSavedLabels({ ...input, requestId: request.requestId }, current.data)) {
          return failureResponse(request.requestId, request.viewId, current.stateRevision, {
            code: 'CONFLICT', message: '分类与标签已变化，请刷新后重新核对。'
          });
        }
        return checkedMemoryPage({ ...request, expectedStateRevision }, runtime, current, () => ({ groupId, seq }));
      }
      return successResponse(request.requestId, request.viewId, result.stateRevision, { groupId, seq });
    }

    case 'collab.getPendingPage': {
      const result = await connection.query('getPendingPage', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      });
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, { pending: result.data });
    }

    case 'collab.getRevisionTimeline': {
      const result = await connection.query('getRevisionTimeline', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      });
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, { timeline: result.data });
    }

    case 'collab.getRevisionReceipts': {
      const result = await connection.query('getRevisionReceipts', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      });
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, { receipts: result.data });
    }

    case 'collab.listProposals': {
      // Another window can erase a draft without advancing the shared revision.
      // Resolve project identity before reading, then release the result without another await.
      const stale = () => failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW', message: '项目已切换。'
      });
      if (!await runtime.memoryScope.sameProject() || !runtime.memoryScope.isCurrent()) return stale();
      const result = await connection.query('listProposals', request.payload);
      if (!result.ok) return mapFailure(request, result);
      if (!connection.isActive() || !runtime.memoryScope.isCurrent()) return stale();
      if (result.stateRevision !== request.expectedStateRevision) {
        return failureResponse(request.requestId, request.viewId, result.stateRevision, {
          code: 'CONFLICT', message: '会话已变化，请重新打开会话核对。'
        });
      }
      return successResponse(request.requestId, request.viewId, result.stateRevision, { proposals: result.data });
    }

    case 'collab.dismissProposal': {
      const result = await connection.mutate('dismissProposal', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, { dismissed: result.data });
    }

    case 'collab.getSession': {
      const { sessionId, pendingOnly, beforeSeq } = request.payload;
      const snapshot = !pendingOnly && !beforeSeq && runtime.pulls.snapshot(sessionId);
      const result = await connection.query('getSessionPage', request.payload);
      if (!result.ok) return mapFailure(request, result);
      // Never forward the binding ID or the transport owner to the Webview.
      const { pullBinding, ...page } = result.data;
      const status = snapshot && snapshot(pullBinding);
      return successResponse(request.requestId, request.viewId, result.stateRevision,
        page.bindingSuffix && status ? { ...page, ...status } : page);
    }

    case 'collab.createGroup': {
      const id = resourceId('grp', active.projectId, request);
      const result = await connection.mutate('createGroup', {
        id, name: request.payload.name, ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: firstRef(result.data) || id
      });
    }

    case 'collab.renameGroup': {
      const result = await connection.mutate('renameGroup', {
        groupId: request.payload.groupId,
        name: request.payload.name,
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.groupId
      });
    }

    case 'collab.deleteGroup': {
      const result = await connection.mutate('deleteGroup', {
        groupId: request.payload.groupId,
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.groupId
      });
    }

    case 'collab.createSession': {
      const id = resourceId('ses', active.projectId, request);
      const result = await connection.mutate('createSession', {
        id,
        agent: request.payload.agent,
        name: request.payload.name,
        role: request.payload.role,
        ...(request.payload.mode === undefined ? {} : { mode: request.payload.mode }),
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        sessionId: firstRef(result.data) || id
      });
    }

    case 'collab.deleteSession': {
      const result = await connection.mutate('deleteSession', {
        sessionId: request.payload.sessionId,
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        sessionId: request.payload.sessionId
      });
    }

    case 'collab.join': {
      const membershipId = resourceId('mem', active.projectId, request);
      const result = await connection.mutate('joinGroup', {
        groupId: request.payload.groupId,
        membershipId,
        sessionId: request.payload.sessionId,
        topics: request.payload.topics,
        joinedAtMs: 'now',
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.groupId,
        membershipId
      });
    }

    case 'collab.switchGroup': {
      const newMembershipId = resourceId('mem', active.projectId, request);
      const result = await connection.mutate('switchGroup', {
        groupId: request.payload.groupId,
        membershipId: request.payload.membershipId,
        targetGroupId: request.payload.targetGroupId,
        newMembershipId,
        topics: request.payload.topics,
        leftAtMs: 'now',
        joinedAtMs: 'now',
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.targetGroupId,
        membershipId: newMembershipId
      });
    }

    case 'collab.leave': {
      const result = await connection.mutate('leaveGroup', {
        groupId: request.payload.groupId,
        membershipId: request.payload.membershipId,
        leftAtMs: 'now',
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.groupId,
        membershipId: request.payload.membershipId
      });
    }

    case 'collab.saveProfile': {
      const { sessionId, groupId, membershipId, topics, ...profile } = request.payload;
      const result = await connection.mutate('saveProfile', {
        id: sessionId,
        ...profile,
        ...(topics === undefined ? {} : { subscriptions: { groupId, membershipId, topics } }),
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, { sessionId });
    }

    case 'collab.publish': {
      const result = await connection.mutate('publishRevision', {
        groupId: request.payload.groupId,
        ...(request.payload.sourceMemberId === undefined ? {} : { sourceMemberId: request.payload.sourceMemberId }),
        subject: request.payload.subject,
        ...(request.payload.baseSeq === undefined ? {} : { baseSeq: request.payload.baseSeq }),
        ...(request.payload.requiresSeqs ? { requiresSeqs: request.payload.requiresSeqs } : {}),
        topic: request.payload.topic,
        title: request.payload.title,
        body: request.payload.body,
        risk: request.payload.risk,
        status: 'active',
        publishedAtMs: 'now',
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      const ref = parseRefArray(result.data);
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.groupId,
        seq: typeof ref[1] === 'number' ? ref[1] : 0
      });
    }

    case 'collab.withdraw':
    case 'collab.deleteContent': {
      const operation = request.type === 'collab.withdraw' ? 'withdrawRevision' : 'deleteRevisionContent';
      const result = await connection.mutate(operation, {
        groupId: request.payload.groupId,
        seq: request.payload.seq,
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.groupId,
        seq: request.payload.seq
      });
    }

    case 'collab.approveContext': {
      const response = await previews.approveContext(request, active);
      if (response.ok || response.error.outcome === 'unknown') clearAllPreviews();
      return response;
    }

    case 'collab.revokeApproval': {
      const result = await connection.mutate('revokeApproval', {
        ...request.payload, expectedStateRevision: request.expectedStateRevision
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      if (result.replayed) return failureResponse(request.requestId, request.viewId, result.stateRevision, {
        code: 'CONFLICT', message: '撤销请求已处理，请重新核对当前许可。'
      });
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, null);
    }

    case 'collab.preview':
      return previews.createPreview(request, active);

    case 'collab.copy':
      return runtime.clipboard.run(request, () => previews.copyPreview(request, active));

    case 'collab.confirmReceipt': {
      const result = await connection.mutate('confirmReceipts', {
        groupId: request.payload.groupId,
        membershipId: request.payload.membershipId,
        seqs: request.payload.seqs,
        receivedAtMs: 'now',
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.groupId,
        membershipId: request.payload.membershipId,
        seqs: request.payload.seqs,
        replayed: result.replayed
      });
    }

    case 'collab.saveBlockers': {
      const result = await connection.mutate('saveSessionBlockers', {
        sessionId: request.payload.sessionId,
        blockers: request.payload.blockers,
        savedAtMs: 'now',
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        sessionId: request.payload.sessionId
      });
    }

    case 'collab.restorePreview':
      return restorePreviews.createRestorePreview(request, active);

    case 'collab.copyRestore':
      return runtime.clipboard.run(request, () => restorePreviews.copyRestorePreview(request, active));

    case 'collab.confirmRestore': {
      const result = await connection.mutate('recordRestoreResult', {
        id: resourceId('rst', active.projectId, request),
        sessionId: request.payload.sessionId,
        epoch: request.payload.epoch,
        planDigest: request.payload.planDigest,
        status: 'confirmed',
        byteLength: request.payload.byteLength,
        omittedCount: request.payload.omittedCount,
        timestampMs: 'now',
        ...expected
      }, request.requestId);
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        sessionId: request.payload.sessionId,
        epoch: request.payload.epoch,
        confirmed: true
      });
    }

    case 'collab.handoffPreview':
    case 'collab.reviewHandoff':
      return restorePreviews.createHandoffPreview(request, active);

    case 'collab.executeHandoff':
      return runtime.clipboard.run(request, () => restorePreviews.executeHandoff(request, active));
  }
}
