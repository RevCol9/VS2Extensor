import type {
  GroupOverviewPage,
  GroupRecord,
  InboxPage,
  RevisionDetail,
  RevisionSummary,
  SessionContextState,
  SessionDetail,
  SessionSummary
} from '../storage/types';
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
  readonly dataRoot: string;
  readonly projectId: string;
  readonly connection: ProjectConnection;
}

export interface CommandRuntime {
  readonly active: ActiveProjectBinding;
  readonly roots: WorkspaceRootOption[];
  readonly previews: PreviewStore;
  readonly restorePreviews: RestorePreviewStore;
  readonly now: () => number;
  readonly newId: () => string;
}

export async function buildSnapshot(
  requestId: string,
  viewId: string,
  active: ActiveProjectBinding,
  roots: WorkspaceRootOption[],
  params: Extract<CollabRequest, { type: 'collab.snapshot' }>['payload']
): Promise<CollabResponseMessage> {
  const limit = params.limit ?? DEFAULT_PAGE_LIMIT;
  const queryLimit = Math.min(100, limit + 1);
  const groupsResult = await active.connection.query('listGroups', {
    ...(params.groupAfter ? { after: params.groupAfter } : {}),
    limit: queryLimit
  }) as WorkerQueryResult<GroupRecord[]>;
  if (!groupsResult.ok) {
    return failureResponse(requestId, viewId, 0, sanitizeStorageError(groupsResult));
  }

  const groups = groupsResult.data.slice();
  const hasMoreGroups = groups.length > limit;
  if (hasMoreGroups) groups.pop();
  const lastGroup = groups.at(-1);

  const independentResult = await active.connection.query('listIndependentSessions', {
    ...(params.independentAfter ? { after: params.independentAfter } : {}),
    limit: queryLimit
  }) as WorkerQueryResult<SessionSummary[]>;
  if (!independentResult.ok) {
    return failureResponse(requestId, viewId, 0, sanitizeStorageError(independentResult));
  }
  const independentSessions = independentResult.data.slice();
  const hasMoreIndependent = independentSessions.length > limit;
  if (hasMoreIndependent) independentSessions.pop();
  const lastIndependent = independentSessions.at(-1);

  let stateRevision = independentResult.stateRevision;
  let activeGroup: GroupOverviewPage | undefined;
  let targetGroupId = params.groupId && groups.some(group => group.id === params.groupId)
    ? params.groupId
    : params.groupId ?? groups[0]?.id;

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
    ...(hasMoreGroups && lastGroup ? { nextGroupCursor: { name: lastGroup.name, id: lastGroup.id } } : {}),
    independentSessions,
    ...(hasMoreIndependent && lastIndependent
      ? { nextIndependentCursor: { name: lastIndependent.name, id: lastIndependent.id } }
      : {}),
    ...(activeGroup ? { activeGroup } : {})
  };
  return successResponse(requestId, viewId, stateRevision, data);
}

export async function dispatchCollabCommand(
  request: Exclude<CollabRequest, { type: 'collab.selectRoot' }>,
  runtime: CommandRuntime
): Promise<CollabResponseMessage> {
  const { active, roots, previews, restorePreviews, now, newId } = runtime;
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
      const result = await connection.query('listRevisions', {
        groupId: request.payload.groupId,
        ...(request.payload.beforeSeq === undefined ? {} : { beforeSeq: request.payload.beforeSeq }),
        limit: Math.min(100, limit + 1)
      }) as WorkerQueryResult<RevisionSummary[]>;
      if (!result.ok) return mapFailure(request, result);
      const items = result.data.slice();
      const hasMore = items.length > limit;
      if (hasMore) items.pop();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        revisions: items,
        ...(hasMore && items.length ? { nextCursor: items.at(-1)?.seq } : {})
      });
    }

    case 'collab.getRevision': {
      const result = await connection.query('getRevision', {
        groupId: request.payload.groupId,
        seq: request.payload.seq
      }) as WorkerQueryResult<RevisionDetail>;
      if (!result.ok) return mapFailure(request, result);
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        revision: result.data
      });
    }

    case 'collab.getSession': {
      const detailResult = await connection.query('getSessionDetail', {
        sessionId: request.payload.sessionId
      }) as WorkerQueryResult<SessionDetail>;
      if (!detailResult.ok) return mapFailure(request, detailResult);
      let inbox: InboxPage | undefined;
      let stateRevision = detailResult.stateRevision;
      if (detailResult.data.membership) {
        const inboxResult = await connection.query('projectInbox', {
          groupId: detailResult.data.membership.groupId,
          membershipId: detailResult.data.membership.membershipId,
          ...(request.payload.beforeSeq === undefined ? {} : { beforeSeq: request.payload.beforeSeq }),
          limit: request.payload.limit ?? DEFAULT_PAGE_LIMIT
        }) as WorkerQueryResult<InboxPage>;
        if (!inboxResult.ok) return mapFailure(request, inboxResult);
        inbox = inboxResult.data;
        stateRevision = inboxResult.stateRevision;
      }
      const contextRes = await connection.query('getSessionContextState', {
        sessionId: request.payload.sessionId
      }) as WorkerQueryResult<SessionContextState>;
      const contextState = contextRes.ok ? contextRes.data : undefined;
      return successResponse(request.requestId, request.viewId, stateRevision, {
        detail: detailResult.data,
        ...(inbox ? { inbox } : {}),
        ...(contextState ? { contextState } : {})
      });
    }

    case 'collab.createGroup': {
      const id = `grp-${newId()}`;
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
      const id = `ses-${newId()}`;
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
      const membershipId = `mem-${newId()}`;
      const result = await connection.mutate('joinGroup', {
        groupId: request.payload.groupId,
        membershipId,
        sessionId: request.payload.sessionId,
        topics: request.payload.topics,
        joinedAtMs: now(),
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
      const newMembershipId = `mem-${newId()}`;
      const timestamp = now();
      const result = await connection.mutate('switchGroup', {
        groupId: request.payload.groupId,
        membershipId: request.payload.membershipId,
        targetGroupId: request.payload.targetGroupId,
        newMembershipId,
        topics: request.payload.topics,
        leftAtMs: timestamp,
        joinedAtMs: timestamp,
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
        leftAtMs: now(),
        ...expected
      }, request.requestId) as WorkerQueryResult<string>;
      if (!result.ok) return mapFailure(request, result);
      clearAllPreviews();
      return successResponse(request.requestId, request.viewId, result.stateRevision, {
        groupId: request.payload.groupId,
        membershipId: request.payload.membershipId
      });
    }

    case 'collab.saveProfile':
      return handleSaveProfile(request, runtime);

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
        publishedAtMs: now(),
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

    case 'collab.preview':
      return previews.createPreview(request, active);

    case 'collab.copy':
      return previews.copyPreview(request, active);

    case 'collab.confirmReceipt': {
      const result = await connection.mutate('confirmReceipts', {
        groupId: request.payload.groupId,
        membershipId: request.payload.membershipId,
        seqs: request.payload.seqs,
        receivedAtMs: now(),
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
        savedAtMs: now(),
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
        occurredAtMs: now(),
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
      return restorePreviews.copyRestorePreview(request, active);

    case 'collab.confirmRestore': {
      const result = await connection.mutate('recordRestoreResult', {
        id: `rst-${newId()}`,
        sessionId: request.payload.sessionId,
        epoch: request.payload.epoch,
        planDigest: request.payload.planDigest,
        status: 'confirmed',
        byteLength: request.payload.byteLength,
        omittedCount: request.payload.omittedCount,
        timestampMs: now(),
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
      return restorePreviews.executeHandoff(request, active);
  }
}

async function handleSaveProfile(
  request: Extract<CollabRequest, { type: 'collab.saveProfile' }>,
  runtime: CommandRuntime
): Promise<CollabResponseMessage> {
  const {
    sessionId, groupId, membershipId, name, role, rules, workNote, fileLabel, mode, topics
  } = request.payload;
  const hasProfile = [name, role, rules, workNote, fileLabel, mode].some(v => v !== undefined);
  let stateRevision = request.expectedStateRevision ?? 0;

  if (hasProfile) {
    const profileResult = await runtime.active.connection.mutate('saveProfile', {
      id: sessionId,
      ...(name === undefined ? {} : { name }),
      ...(role === undefined ? {} : { role }),
      ...(rules === undefined ? {} : { rules }),
      ...(workNote === undefined ? {} : { workNote }),
      ...(fileLabel === undefined ? {} : { fileLabel }),
      ...(mode === undefined ? {} : { mode }),
      ...(request.expectedStateRevision === undefined ? {} : { expectedStateRevision: request.expectedStateRevision })
    }, topics === undefined ? request.requestId : `${request.requestId}:p`) as WorkerQueryResult<string>;
    if (!profileResult.ok) return mapFailure(request, profileResult);
    stateRevision = profileResult.stateRevision;
  }

  if (topics !== undefined && groupId && membershipId) {
    const subResult = await runtime.active.connection.mutate('setSubscriptions', {
      groupId,
      membershipId,
      topics,
      ...(hasProfile || request.expectedStateRevision === undefined
        ? {}
        : { expectedStateRevision: request.expectedStateRevision })
    }, hasProfile ? `${request.requestId}:s` : request.requestId) as WorkerQueryResult<string>;
    if (!subResult.ok) return mapFailure(request, subResult);
    stateRevision = subResult.stateRevision;
  }

  runtime.previews.clear();
  runtime.restorePreviews.clear();
  return successResponse(request.requestId, request.viewId, stateRevision, { sessionId });
}
