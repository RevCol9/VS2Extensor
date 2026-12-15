import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolveProjectIdentity } from '../domain/identity';
import type { WorkspacePlatform } from '../../workspace/scope';
import type {
  DeliverableBatch,
  GroupOverviewPage,
  GroupRecord,
  InboxPage,
  RevisionDetail,
  RevisionSummary,
  SessionDetail,
  SessionSummary
} from '../storage/types';
import type { CollaborationWorkerClient, ProjectConnection } from '../storage/worker-client';
import type { WorkerCallFailure, WorkerQueryResult } from '../storage/worker-protocol';
import {
  COLLAB_PROTOCOL_VERSION,
  decodeCollabRequest,
  type CollabError,
  type CollabErrorCode,
  type CollabProjectContext,
  type CollabRequest,
  type CollabResponseData,
  type CollabResponseMessage,
  type CollabSnapshotData,
  type WorkspaceRootOption
} from './protocol';
import { formatHandoffPayload } from './sanitize';

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEWS = 16;
const DEFAULT_PAGE_LIMIT = 30;

export interface HostWorkspaceRoot {
  id: string;
  label: string;
  fsPath: string;
  scheme: string;
}

export interface HostWorkspaceState {
  trusted: boolean;
  environmentId: string;
  platform?: WorkspacePlatform;
  roots: readonly HostWorkspaceRoot[];
}

export interface CollaborationHostDependencies {
  workerClient: CollaborationWorkerClient;
  getWorkspaceState(): HostWorkspaceState;
  getDataRoot(): string;
  writeClipboard(text: string): Promise<void>;
  resolveRealPath?(path: string): Promise<string>;
  now?(): number;
  newId?(): string;
  getPersistedRootId?(): string | undefined;
  setPersistedRootId?(rootId: string | undefined): PromiseLike<void> | void;
}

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

interface ActiveProject {
  rootId: string;
  rootLabel: string;
  dataRoot: string;
  projectId: string;
  connection: ProjectConnection;
}

type ResolvedTarget =
  | { ok: true; active: ActiveProject; roots: WorkspaceRootOption[] }
  | { ok: false; context: CollabProjectContext; error: CollabError };

export class CollaborationHostController {
  private readonly resolveRealPath: (path: string) => Promise<string>;
  private readonly now: () => number;
  private readonly newId: () => string;
  private activeViewId: string | undefined;
  private selectedRootId: string | undefined;
  private activeProject: ActiveProject | undefined;
  private readonly previews = new Map<string, StoredPreview>();
  private bindingVersion = 0;

  constructor(private readonly deps: CollaborationHostDependencies) {
    this.resolveRealPath = deps.resolveRealPath ?? (path => realpath(path));
    this.now = deps.now ?? (() => Date.now());
    this.newId = deps.newId ?? (() => randomUUID());
    this.selectedRootId = deps.getPersistedRootId?.();
  }

  bindView(viewId: string): CollabProjectContext {
    this.activeViewId = viewId;
    this.clearPreviews();
    return this.describeContextSync();
  }

  unbindView(viewId: string): void {
    if (this.activeViewId !== viewId) return;
    this.activeViewId = undefined;
    this.clearPreviews();
  }

  invalidateEnvironment(): CollabProjectContext {
    this.bindingVersion += 1;
    this.clearPreviews();
    const state = this.deps.getWorkspaceState();
    const validRoots = localRoots(state.roots);
    if (this.selectedRootId && !validRoots.some(root => root.id === this.selectedRootId)) {
      this.selectedRootId = undefined;
      void this.deps.setPersistedRootId?.(undefined);
    }
    if (!state.trusted || validRoots.length === 0 ||
      (this.activeProject && !validRoots.some(root => root.id === this.activeProject?.rootId))) {
      this.activeProject = undefined;
      void this.deps.workerClient.close();
    }
    return this.describeContextSync();
  }

  async dispose(): Promise<void> {
    this.bindingVersion += 1;
    this.activeViewId = undefined;
    this.activeProject = undefined;
    this.clearPreviews();
    await this.deps.workerClient.dispose();
  }

  describeContextSync(): CollabProjectContext {
    const state = this.deps.getWorkspaceState();
    const roots = localRoots(state.roots);
    const options = roots.map(root => ({ id: root.id, label: root.label }));
    if (!state.trusted) {
      return {
        status: 'untrusted',
        roots: options,
        error: { code: 'UNTRUSTED', message: 'Workspace is not trusted. Collaboration is paused.' }
      };
    }
    if (roots.length === 0) {
      return {
        status: 'no_project',
        roots: [],
        error: { code: 'NO_PROJECT', message: 'Open a local workspace folder to use collaboration.' }
      };
    }
    const chosen = this.pickRoot(roots);
    if (!chosen) {
      return {
        status: 'select_root',
        roots: options,
        error: { code: 'ROOT_SELECTION_REQUIRED', message: 'Select a workspace root for collaboration.' }
      };
    }
    return {
      status: 'ready',
      roots: options,
      selectedRootId: chosen.id,
      projectLabel: chosen.label
    };
  }

  async handleRawMessage(raw: unknown): Promise<CollabResponseMessage | undefined> {
    const decoded = decodeCollabRequest(raw);
    if (!decoded.ok) {
      if (!decoded.requestId || !decoded.viewId) return undefined;
      return failureResponse(decoded.requestId, decoded.viewId, 0, decoded.error);
    }
    return this.handleRequest(decoded.request);
  }

  async handleRequest(request: CollabRequest): Promise<CollabResponseMessage> {
    if (!this.activeViewId || request.viewId !== this.activeViewId) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW',
        message: 'Sidebar view is no longer active.'
      });
    }

    const versionAtStart = this.bindingVersion;
    if (request.type === 'collab.selectRoot') {
      return this.handleSelectRoot(request, versionAtStart);
    }

    const resolved = await this.ensureProject(versionAtStart);
    if (!this.isStillCurrent(request.viewId, versionAtStart)) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW',
        message: 'Project context changed while handling the request.'
      });
    }

    if (!resolved.ok) {
      if (request.type === 'collab.snapshot') {
        const snapshot: CollabSnapshotData = {
          context: resolved.context,
          groups: [],
          independentSessions: []
        };
        return successResponse(request.requestId, request.viewId, 0, snapshot);
      }
      return failureResponse(request.requestId, request.viewId, 0, resolved.error);
    }

    const { active, roots } = resolved;
    const response = await this.dispatch(request, active, roots);
    if (!this.isStillCurrent(request.viewId, versionAtStart)) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW',
        message: 'Project context changed before the response completed.'
      });
    }
    return response;
  }

  private async handleSelectRoot(
    request: Extract<CollabRequest, { type: 'collab.selectRoot' }>,
    versionAtStart: number
  ): Promise<CollabResponseMessage> {
    const state = this.deps.getWorkspaceState();
    if (!state.trusted) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'UNTRUSTED',
        message: 'Workspace is not trusted.'
      });
    }
    const roots = localRoots(state.roots);
    const chosen = roots.find(root => root.id === request.payload.rootId);
    if (!chosen) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_INPUT',
        message: 'Selected workspace root is not available.'
      });
    }
    if (this.selectedRootId !== chosen.id) {
      this.bindingVersion += 1;
      this.selectedRootId = chosen.id;
      this.clearPreviews();
      this.activeProject = undefined;
      await this.deps.setPersistedRootId?.(chosen.id);
      await this.deps.workerClient.close();
    }
    const nextVersion = this.bindingVersion;
    const resolved = await this.ensureProject(nextVersion);
    if (!this.isStillCurrent(request.viewId, nextVersion) && nextVersion !== versionAtStart) {
      // Another environment change superseded this selection.
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW',
        message: 'Workspace changed during root selection.'
      });
    }
    if (!resolved.ok) {
      return successResponse(request.requestId, request.viewId, 0, {
        context: resolved.context,
        groups: [],
        independentSessions: []
      });
    }
    return this.buildSnapshot(
      request.requestId,
      request.viewId,
      resolved.active,
      resolved.roots,
      {}
    );
  }

  private async dispatch(
    request: Exclude<CollabRequest, { type: 'collab.selectRoot' }>,
    active: ActiveProject,
    roots: WorkspaceRootOption[]
  ): Promise<CollabResponseMessage> {
    const { connection } = active;
    switch (request.type) {
      case 'collab.snapshot':
        return this.buildSnapshot(request.requestId, request.viewId, active, roots, request.payload);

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
        return successResponse(request.requestId, request.viewId, stateRevision, {
          detail: detailResult.data,
          ...(inbox ? { inbox } : {})
        });
      }

      case 'collab.createGroup': {
        const id = `grp-${this.newId()}`;
        const result = await connection.mutate('createGroup', {
          id,
          name: request.payload.name,
          ...(request.expectedStateRevision === undefined
            ? {}
            : { expectedStateRevision: request.expectedStateRevision })
        }, request.requestId) as WorkerQueryResult<string>;
        if (!result.ok) return mapFailure(request, result);
        this.clearPreviews();
        return successResponse(request.requestId, request.viewId, result.stateRevision, {
          groupId: firstRef(result.data) || id
        });
      }

      case 'collab.createSession': {
        const id = `ses-${this.newId()}`;
        const result = await connection.mutate('createSession', {
          id,
          agent: request.payload.agent,
          name: request.payload.name,
          role: request.payload.role,
          ...(request.payload.mode === undefined ? {} : { mode: request.payload.mode }),
          ...(request.expectedStateRevision === undefined
            ? {}
            : { expectedStateRevision: request.expectedStateRevision })
        }, request.requestId) as WorkerQueryResult<string>;
        if (!result.ok) return mapFailure(request, result);
        return successResponse(request.requestId, request.viewId, result.stateRevision, {
          sessionId: firstRef(result.data) || id
        });
      }

      case 'collab.join': {
        const membershipId = `mem-${this.newId()}`;
        const result = await connection.mutate('joinGroup', {
          groupId: request.payload.groupId,
          membershipId,
          sessionId: request.payload.sessionId,
          topics: request.payload.topics,
          joinedAtMs: this.now(),
          ...(request.expectedStateRevision === undefined
            ? {}
            : { expectedStateRevision: request.expectedStateRevision })
        }, request.requestId) as WorkerQueryResult<string>;
        if (!result.ok) return mapFailure(request, result);
        this.clearPreviews();
        return successResponse(request.requestId, request.viewId, result.stateRevision, {
          groupId: request.payload.groupId,
          membershipId
        });
      }

      case 'collab.switchGroup': {
        const newMembershipId = `mem-${this.newId()}`;
        const timestamp = this.now();
        const result = await connection.mutate('switchGroup', {
          groupId: request.payload.groupId,
          membershipId: request.payload.membershipId,
          targetGroupId: request.payload.targetGroupId,
          newMembershipId,
          topics: request.payload.topics,
          leftAtMs: timestamp,
          joinedAtMs: timestamp,
          ...(request.expectedStateRevision === undefined
            ? {}
            : { expectedStateRevision: request.expectedStateRevision })
        }, request.requestId) as WorkerQueryResult<string>;
        if (!result.ok) return mapFailure(request, result);
        this.clearPreviews();
        return successResponse(request.requestId, request.viewId, result.stateRevision, {
          groupId: request.payload.targetGroupId,
          membershipId: newMembershipId
        });
      }

      case 'collab.leave': {
        const result = await connection.mutate('leaveGroup', {
          groupId: request.payload.groupId,
          membershipId: request.payload.membershipId,
          leftAtMs: this.now(),
          ...(request.expectedStateRevision === undefined
            ? {}
            : { expectedStateRevision: request.expectedStateRevision })
        }, request.requestId) as WorkerQueryResult<string>;
        if (!result.ok) return mapFailure(request, result);
        this.clearPreviews();
        return successResponse(request.requestId, request.viewId, result.stateRevision, {
          groupId: request.payload.groupId,
          membershipId: request.payload.membershipId
        });
      }

      case 'collab.saveProfile': {
        const {
          sessionId, groupId, membershipId, name, role, rules, workNote, fileLabel, mode, topics
        } = request.payload;
        const hasProfile = [name, role, rules, workNote, fileLabel, mode].some(v => v !== undefined);
        let stateRevision = request.expectedStateRevision ?? 0;

        if (hasProfile) {
          const profileResult = await connection.mutate('saveProfile', {
            id: sessionId,
            ...(name === undefined ? {} : { name }),
            ...(role === undefined ? {} : { role }),
            ...(rules === undefined ? {} : { rules }),
            ...(workNote === undefined ? {} : { workNote }),
            ...(fileLabel === undefined ? {} : { fileLabel }),
            ...(mode === undefined ? {} : { mode }),
            ...(request.expectedStateRevision === undefined
              ? {}
              : { expectedStateRevision: request.expectedStateRevision })
          }, topics === undefined ? request.requestId : `${request.requestId}:p`) as WorkerQueryResult<string>;
          if (!profileResult.ok) return mapFailure(request, profileResult);
          stateRevision = profileResult.stateRevision;
        }

        if (topics !== undefined && groupId && membershipId) {
          const subResult = await connection.mutate('setSubscriptions', {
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

        this.clearPreviews();
        return successResponse(request.requestId, request.viewId, stateRevision, { sessionId });
      }

      case 'collab.publish': {
        const result = await connection.mutate('publishRevision', {
          groupId: request.payload.groupId,
          ...(request.payload.sourceMemberId === undefined
            ? {}
            : { sourceMemberId: request.payload.sourceMemberId }),
          subject: request.payload.subject,
          ...(request.payload.baseSeq === undefined ? {} : { baseSeq: request.payload.baseSeq }),
          topic: request.payload.topic,
          title: request.payload.title,
          body: request.payload.body,
          risk: request.payload.risk,
          status: 'active',
          publishedAtMs: this.now(),
          ...(request.expectedStateRevision === undefined
            ? {}
            : { expectedStateRevision: request.expectedStateRevision })
        }, request.requestId) as WorkerQueryResult<string>;
        if (!result.ok) return mapFailure(request, result);
        this.clearPreviews();
        const ref = parseRefArray(result.data);
        const seq = typeof ref[1] === 'number' ? ref[1] : 0;
        return successResponse(request.requestId, request.viewId, result.stateRevision, {
          groupId: request.payload.groupId,
          seq
        });
      }

      case 'collab.withdraw':
      case 'collab.deleteContent': {
        const operation = request.type === 'collab.withdraw'
          ? 'withdrawRevision'
          : 'deleteRevisionContent';
        const result = await connection.mutate(operation, {
          groupId: request.payload.groupId,
          seq: request.payload.seq,
          ...(request.expectedStateRevision === undefined
            ? {}
            : { expectedStateRevision: request.expectedStateRevision })
        }, request.requestId) as WorkerQueryResult<string>;
        if (!result.ok) return mapFailure(request, result);
        this.clearPreviews();
        return successResponse(request.requestId, request.viewId, result.stateRevision, {
          groupId: request.payload.groupId,
          seq: request.payload.seq
        });
      }

      case 'collab.preview':
        return this.handlePreview(request, active);

      case 'collab.copy':
        return this.handleCopy(request, active);

      case 'collab.confirmReceipt': {
        const result = await connection.mutate('confirmReceipts', {
          groupId: request.payload.groupId,
          membershipId: request.payload.membershipId,
          seqs: request.payload.seqs,
          receivedAtMs: this.now(),
          ...(request.expectedStateRevision === undefined
            ? {}
            : { expectedStateRevision: request.expectedStateRevision })
        }, request.requestId) as WorkerQueryResult<string>;
        if (!result.ok) return mapFailure(request, result);
        this.clearPreviews();
        return successResponse(request.requestId, request.viewId, result.stateRevision, {
          groupId: request.payload.groupId,
          membershipId: request.payload.membershipId,
          seqs: request.payload.seqs,
          replayed: result.replayed
        });
      }
    }
  }

  private async buildSnapshot(
    requestId: string,
    viewId: string,
    active: ActiveProject,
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
    const targetGroupId = params.groupId && groups.some(group => group.id === params.groupId)
      ? params.groupId
      : params.groupId ?? groups[0]?.id;

    if (targetGroupId) {
      const overviewResult = await active.connection.query('projectGroupOverview', {
        groupId: targetGroupId,
        ...(params.memberAfter ? { after: params.memberAfter } : {}),
        limit
      }) as WorkerQueryResult<GroupOverviewPage>;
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
      ...(hasMoreGroups && lastGroup
        ? { nextGroupCursor: { name: lastGroup.name, id: lastGroup.id } }
        : {}),
      independentSessions,
      ...(hasMoreIndependent && lastIndependent
        ? { nextIndependentCursor: { name: lastIndependent.name, id: lastIndependent.id } }
        : {}),
      ...(activeGroup ? { activeGroup } : {})
    };
    return successResponse(requestId, viewId, stateRevision, data);
  }

  private async handlePreview(
    request: Extract<CollabRequest, { type: 'collab.preview' }>,
    active: ActiveProject
  ): Promise<CollabResponseMessage> {
    const result = await active.connection.query('getDeliverableRevisions', {
      groupId: request.payload.groupId,
      membershipId: request.payload.membershipId,
      seqs: request.payload.seqs
    }) as WorkerQueryResult<DeliverableBatch>;
    if (!result.ok) return mapFailure(request, result);

    const formatted = formatHandoffPayload(result.data, result.stateRevision);
    const previewId = `prv-${this.newId()}`;
    const expiresAtMs = this.now() + PREVIEW_TTL_MS;

    this.prunePreviews();
    this.previews.set(previewId, {
      previewId,
      viewId: request.viewId,
      projectId: active.projectId,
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

  private async handleCopy(
    request: Extract<CollabRequest, { type: 'collab.copy' }>,
    active: ActiveProject
  ): Promise<CollabResponseMessage> {
    const preview = this.previews.get(request.payload.previewId);
    if (!preview || preview.viewId !== request.viewId || preview.projectId !== active.projectId ||
      this.now() > preview.expiresAtMs) {
      if (preview) this.previews.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: 'Preview expired or is no longer valid. Generate a fresh preview before copying.'
      });
    }

    const verify = await active.connection.query('getDeliverableRevisions', {
      groupId: preview.groupId,
      membershipId: preview.membershipId,
      seqs: preview.seqs
    }) as WorkerQueryResult<DeliverableBatch>;
    if (!verify.ok) {
      this.previews.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'PREVIEW_STALE',
        message: 'Target eligibility changed. Generate a new preview.'
      });
    }

    const currentFormatted = formatHandoffPayload(verify.data, verify.stateRevision);
    if (verify.stateRevision !== preview.stateRevision || currentFormatted.digest !== preview.digest) {
      this.previews.delete(preview.previewId);
      return failureResponse(request.requestId, request.viewId, verify.stateRevision, {
        code: 'PREVIEW_STALE',
        message: 'Collaboration state changed since preview. Rebuild preview to review updates.'
      });
    }

    try {
      await this.deps.writeClipboard(preview.text);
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

  private async ensureProject(versionAtStart: number): Promise<ResolvedTarget> {
    const state = this.deps.getWorkspaceState();
    const roots = localRoots(state.roots);
    const options = roots.map(root => ({ id: root.id, label: root.label }));
    if (!state.trusted) {
      this.activeProject = undefined;
      return {
        ok: false,
        context: {
          status: 'untrusted',
          roots: options,
          error: { code: 'UNTRUSTED', message: 'Workspace is not trusted. Collaboration is paused.' }
        },
        error: { code: 'UNTRUSTED', message: 'Workspace is not trusted. Collaboration is paused.' }
      };
    }
    if (roots.length === 0) {
      this.activeProject = undefined;
      return {
        ok: false,
        context: {
          status: 'no_project',
          roots: [],
          error: { code: 'NO_PROJECT', message: 'Open a local workspace folder to use collaboration.' }
        },
        error: { code: 'NO_PROJECT', message: 'Open a local workspace folder to use collaboration.' }
      };
    }
    const chosen = this.pickRoot(roots);
    if (!chosen) {
      this.activeProject = undefined;
      return {
        ok: false,
        context: {
          status: 'select_root',
          roots: options,
          error: { code: 'ROOT_SELECTION_REQUIRED', message: 'Select a workspace root for collaboration.' }
        },
        error: { code: 'ROOT_SELECTION_REQUIRED', message: 'Select a workspace root for collaboration.' }
      };
    }

    let realRootPath: string;
    try {
      realRootPath = await this.resolveRealPath(chosen.fsPath);
    } catch {
      const error: CollabError = {
        code: 'INVALID_PROJECT_ROOT',
        message: 'Selected workspace folder could not be resolved on disk.'
      };
      return {
        ok: false,
        context: { status: 'unavailable', roots: options, selectedRootId: chosen.id, projectLabel: chosen.label, error },
        error
      };
    }

    const platform = state.platform ?? (process.platform === 'win32' ? 'win32' : 'posix');
    const identity = resolveProjectIdentity({
      environmentId: state.environmentId,
      rootPath: realRootPath,
      platform
    });
    if (!identity.ok) {
      const error: CollabError = {
        code: 'INVALID_PROJECT_ROOT',
        message: 'Workspace identity could not be established.'
      };
      return {
        ok: false,
        context: { status: 'unavailable', roots: options, selectedRootId: chosen.id, projectLabel: chosen.label, error },
        error
      };
    }

    const dataRoot = this.deps.getDataRoot();
    if (this.activeProject &&
      this.activeProject.projectId === identity.projectId &&
      this.activeProject.dataRoot === dataRoot &&
      this.activeProject.rootId === chosen.id) {
      return { ok: true, active: this.activeProject, roots: options };
    }

    const opened = await this.deps.workerClient.open(dataRoot, identity.projectId);
    if (!opened.ok) {
      const error = sanitizeStorageError(opened);
      return {
        ok: false,
        context: { status: 'unavailable', roots: options, selectedRootId: chosen.id, projectLabel: chosen.label, error },
        error
      };
    }
    if (versionAtStart !== this.bindingVersion) {
      const error: CollabError = { code: 'INVALID_VIEW', message: 'Project changed while opening storage.' };
      return {
        ok: false,
        context: { status: 'unavailable', roots: options, selectedRootId: chosen.id, projectLabel: chosen.label, error },
        error
      };
    }

    this.activeProject = {
      rootId: chosen.id,
      rootLabel: chosen.label,
      dataRoot,
      projectId: identity.projectId,
      connection: opened.data
    };
    return { ok: true, active: this.activeProject, roots: options };
  }

  private pickRoot(roots: readonly HostWorkspaceRoot[]): HostWorkspaceRoot | undefined {
    if (roots.length === 1) return roots[0];
    if (this.selectedRootId) {
      return roots.find(root => root.id === this.selectedRootId);
    }
    return undefined;
  }

  private isStillCurrent(viewId: string, versionAtStart: number): boolean {
    return this.activeViewId === viewId && this.bindingVersion === versionAtStart;
  }

  private clearPreviews(): void {
    this.previews.clear();
  }

  private prunePreviews(): void {
    const now = this.now();
    for (const [id, preview] of this.previews) {
      if (preview.expiresAtMs <= now) this.previews.delete(id);
    }
    while (this.previews.size >= MAX_PREVIEWS) {
      const oldest = this.previews.keys().next().value;
      if (!oldest) break;
      this.previews.delete(oldest);
    }
  }
}

function localRoots(roots: readonly HostWorkspaceRoot[]): HostWorkspaceRoot[] {
  return roots.filter(root => root.scheme === 'file' && Boolean(root.fsPath));
}

function successResponse(
  requestId: string,
  viewId: string,
  stateRevision: number,
  data: CollabResponseData
): CollabResponseMessage {
  return {
    protocol: COLLAB_PROTOCOL_VERSION,
    type: 'collab.response',
    requestId,
    viewId,
    stateRevision,
    ok: true,
    data
  };
}

function failureResponse(
  requestId: string,
  viewId: string,
  stateRevision: number,
  error: CollabError
): CollabResponseMessage {
  return {
    protocol: COLLAB_PROTOCOL_VERSION,
    type: 'collab.response',
    requestId,
    viewId,
    stateRevision,
    ok: false,
    error
  };
}

function mapFailure(
  request: CollabRequest,
  result: Exclude<WorkerQueryResult<unknown>, { ok: true }>
): CollabResponseMessage {
  return failureResponse(request.requestId, request.viewId, 0, sanitizeStorageError(result));
}

function sanitizeStorageError(
  result: Exclude<WorkerQueryResult<unknown>, { ok: true }>
): CollabError {
  const outcome = 'outcome' in result && result.outcome === 'unknown' ? 'unknown' as const : undefined;
  const requestId = 'requestId' in result && typeof result.requestId === 'string'
    ? result.requestId
    : undefined;
  if (outcome === 'unknown') {
    return {
      code: 'OUTCOME_UNKNOWN',
      message: 'Write outcome is unknown. Refresh and verify before retrying with the same request.',
      outcome,
      ...(requestId ? { requestId } : {})
    };
  }
  const code = mapErrorCode(result.code);
  return { code, message: safeErrorMessage(code) };
}

function mapErrorCode(code: string): CollabErrorCode {
  switch (code) {
    case 'INVALID_DATA_ROOT':
    case 'INVALID_PROJECT_ID':
    case 'STORAGE_UNAVAILABLE':
      return 'STORAGE_UNAVAILABLE';
    case 'STORAGE_BUSY':
      return 'STORAGE_BUSY';
    case 'STORAGE_IO':
      return 'STORAGE_IO';
    case 'SCHEMA_UNKNOWN':
      return 'SCHEMA_UNKNOWN';
    case 'SCHEMA_UNSUPPORTED':
      return 'SCHEMA_UNSUPPORTED';
    case 'PROJECT_MISMATCH':
      return 'PROJECT_MISMATCH';
    case 'INVALID_INPUT':
      return 'INVALID_INPUT';
    case 'NOT_FOUND':
      return 'NOT_FOUND';
    case 'CONFLICT':
      return 'CONFLICT';
    case 'REVISION_CONFLICT':
      return 'REVISION_CONFLICT';
    case 'IDEMPOTENCY_MISMATCH':
      return 'IDEMPOTENCY_MISMATCH';
    case 'NOT_AUTHORIZED':
      return 'NOT_AUTHORIZED';
    case 'INVALID_STATE':
      return 'INVALID_STATE';
    case 'WORKER_TIMEOUT':
      return 'WORKER_TIMEOUT';
    default:
      return 'WORKER_FAILED';
  }
}

function safeErrorMessage(code: CollabErrorCode): string {
  switch (code) {
    case 'STORAGE_UNAVAILABLE':
      return 'Local collaboration storage is unavailable. Usage statistics remain accessible.';
    case 'STORAGE_BUSY':
      return 'Collaboration database is temporarily busy. Please retry.';
    case 'STORAGE_IO':
      return 'Could not read or write local collaboration storage.';
    case 'SCHEMA_UNKNOWN':
      return 'Collaboration database schema could not be verified. Original file was kept untouched.';
    case 'SCHEMA_UNSUPPORTED':
      return 'Collaboration database was created by a newer version of Extensor.';
    case 'PROJECT_MISMATCH':
      return 'Project database identity does not match this workspace.';
    case 'INVALID_INPUT':
      return 'Input validation failed. Check required fields and length limits.';
    case 'NOT_FOUND':
      return 'Requested collaboration item was not found.';
    case 'CONFLICT':
      return 'State changed in another view. Refresh and review before saving.';
    case 'REVISION_CONFLICT':
      return 'Another revision already moved this subject. Compare with the latest version before republishing.';
    case 'IDEMPOTENCY_MISMATCH':
      return 'Request identifier conflicts with a different operation.';
    case 'NOT_AUTHORIZED':
      return 'Operation is not authorized for the current membership or revision state.';
    case 'INVALID_STATE':
      return 'Action is not allowed in the current state.';
    case 'WORKER_TIMEOUT':
      return 'Collaboration operation timed out.';
    default:
      return 'Collaboration service encountered an error.';
  }
}

function parseRefArray(ref: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(ref);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function firstRef(ref: string): string {
  const values = parseRefArray(ref);
  return typeof values[0] === 'string' ? values[0] : '';
}

export type { WorkerCallFailure };
