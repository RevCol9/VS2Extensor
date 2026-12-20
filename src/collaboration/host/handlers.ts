import type {
  GroupOverviewPage,
  GroupRecord,
  RevisionDetail,
  RevisionSummary,
  SessionPage,
  SessionSummary
} from '../storage/types';
import { MAX_PAGE_SIZE, type NameCursor } from '../storage/validation';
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
import { resourceId, type ClipboardRequests } from './requests';
import type { RestorePreviewStore } from './restore-previews';
import type {
  CollabRequest,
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

export interface CommandRuntime {
  readonly active: ActiveProjectBinding;
  readonly roots: WorkspaceRootOption[];
  readonly previews: PreviewStore;
  readonly restorePreviews: RestorePreviewStore;
  readonly clipboard: ClipboardRequests;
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

function byName({ name, id }: NameCursor): NameCursor {
  return { name, id };
}

export async function buildSnapshot(
  requestId: string,
  viewId: string,
  active: ActiveProjectBinding,
  roots: WorkspaceRootOption[],
  params: Extract<CollabRequest, { type: 'collab.snapshot' }>['payload']
): Promise<CollabResponseMessage> {
  const limit = params.limit ?? DEFAULT_PAGE_LIMIT;
  const groupsResult = await readPage<GroupRecord, NameCursor>(limit, params.groupAfter, byName,
    (after, size) => active.connection.query('listGroups', {
      ...(after && { after }), limit: size
    }) as Promise<WorkerQueryResult<GroupRecord[]>>);
  if (!groupsResult.ok) {
    return failureResponse(requestId, viewId, 0, sanitizeStorageError(groupsResult));
  }
  const independentResult = await readPage<SessionSummary, NameCursor>(limit, params.independentAfter, byName,
    (after, size) => active.connection.query('listIndependentSessions', {
      ...(after && { after }), limit: size
    }) as Promise<WorkerQueryResult<SessionSummary[]>>);
  if (!independentResult.ok) {
    return failureResponse(requestId, viewId, 0, sanitizeStorageError(independentResult));
  }
  const groups = groupsResult.data.items;
  let stateRevision = independentResult.stateRevision;
  let activeGroup: GroupOverviewPage | undefined;
  let targetGroupId = params.groupId ?? groups[0]?.id;

  if (targetGroupId) {
    let overviewResult = await active.connection.query('projectGroupOverview', {
      groupId: targetGroupId,
      ...(params.memberAfter ? { after: params.memberAfter } : {}),
      limit
    }) as WorkerQueryResult<GroupOverviewPage>;
    if (!overviewResult.ok && overviewResult.code === 'NOT_FOUND' && groups[0] && groups[0].id !== targetGroupId) {
      targetGroupId = groups[0].id;
      overviewResult = await active.connection.query('projectGroupOverview', {
        groupId: targetGroupId,
        limit
      }) as WorkerQueryResult<GroupOverviewPage>;
    }
    if (overviewResult.ok) {
      activeGroup = overviewResult.data;
      stateRevision = overviewResult.stateRevision;
    } else if (overviewResult.code !== 'NOT_FOUND') {
      return failureResponse(requestId, viewId, 0, sanitizeStorageError(overviewResult));
    }
  }

  const data: CollabSnapshotData = {
    context: {
      status: 'ready',
      roots,
      selectedRootId: active.rootId,
      projectLabel: active.rootLabel
    },
    groups,
    ...(groupsResult.data.next && { nextGroupCursor: groupsResult.data.next }),
    independentSessions: independentResult.data.items,
    ...(independentResult.data.next && { nextIndependentCursor: independentResult.data.next }),
    ...(activeGroup ? { activeGroup } : {})
  };
  return successResponse(requestId, viewId, stateRevision, data);
}

export async function dispatchCollabCommand(
  request: Exclude<CollabRequest, { type: 'collab.selectRoot' | 'collab.openPull' | 'collab.stopPull' | 'collab.pairSession' | 'collab.unpairSession' }>,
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
      return buildSnapshot(request.requestId, request.viewId, active, roots, request.payload);

    case 'collab.listRevisions': {
      const limit = request.payload.limit ?? DEFAULT_PAGE_LIMIT;
      const result = await readPage<RevisionSummary, number>(limit, request.payload.beforeSeq, item => item.seq,
        (beforeSeq, size) => connection.query('listRevisions', {
          groupId: request.payload.groupId, ...(beforeSeq && { beforeSeq }), limit: size
        }) as Promise<WorkerQueryResult<RevisionSummary[]>>);
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        revisions: result.data.items,
        ...(result.data.next && { nextCursor: result.data.next })
      });
    }

    case 'collab.getRevision': {
      const result = await connection.query('getRevision', request.payload) as WorkerQueryResult<RevisionDetail>;
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        revision: result.data
      });
    }

    case 'collab.getSession': {
      const result = await connection.query('getSessionPage', request.payload) as WorkerQueryResult<SessionPage>;
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, result.data);
    }

    case 'collab.createGroup': {
      const id = resourceId('grp', active.projectId, request);
      const result = await connection.mutate('createGroup', {
        id, name: request.payload.name, ...expected
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        sessionId: firstRef(result.data) || id
      });
    }

    case 'collab.deleteSession': {
      const result = await connection.mutate('deleteSession', {
        sessionId: request.payload.sessionId,
        ...expected
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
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
        topic: request.payload.topic,
        title: request.payload.title,
        body: request.payload.body,
        risk: request.payload.risk,
        status: 'active',
        publishedAtMs: 'now',
        ...expected
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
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
      }, request.requestId) as WorkerQueryResult<string>;
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        sessionId: request.payload.sessionId
      });
    }

    case 'collab.recordCompaction': {
      const result = await connection.mutate('recordCompactionEvent', {
        sessionId: request.payload.sessionId,
        eventId: request.payload.eventId,
        ...(request.payload.correlationKey === undefined ? {} : { correlationKey: request.payload.correlationKey }),
        source: request.payload.source,
        outcome: request.payload.outcome,
        occurredAtMs: 'now',
        ...expected
      }, request.requestId) as WorkerQueryResult<string>;
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      const ref = parseRefArray(result.data);
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        sessionId: request.payload.sessionId,
        epoch: typeof ref[1] === 'number' ? ref[1] : 0,
        outcome: request.payload.outcome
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
      }, request.requestId) as WorkerQueryResult<string>;
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        sessionId: request.payload.sessionId,
        epoch: request.payload.epoch,
        confirmed: true
      });
    }

    case 'collab.handoffPreview':
      return restorePreviews.createHandoffPreview(request, active);

    case 'collab.executeHandoff':
      return runtime.clipboard.run(request, () => restorePreviews.executeHandoff(request, active));
  }
}
