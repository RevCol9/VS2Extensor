import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { safeRecord, type DiagnosticsSink } from '../../shared/diagnostics';
import { resolveProjectIdentity } from '../domain/identity';
import type { WorkspacePlatform } from '../../workspace/scope';
import type { CollaborationWorkerClient } from '../storage/worker-client';
import type { NativeSource } from '../storage/store-bindings';
import type { WorkerQueryResult } from '../storage/worker-protocol';
import { failureResponse, sanitizeStorageError, successResponse } from './errors';
import {
  buildSnapshot,
  dispatchCollabCommand,
  type ActiveProjectBinding
} from './handlers';
import { Pairing, type ApprovePairing } from './pairing';
import { PreviewStore } from './previews';
import { ClipboardRequests } from './requests';
import { decodeCollabRequest } from './protocol';
import { RestorePreviewStore } from './restore-previews';
import type {
  CollabError,
  CollabProjectContext,
  CollabRequest,
  CollabResponseMessage,
  WorkspaceRootOption
} from './types';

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
  diagnostics?: DiagnosticsSink;
  workerClient: CollaborationWorkerClient;
  getWorkspaceState(): HostWorkspaceState;
  getDataRoot(): string;
  writeClipboard(text: string): Promise<void>;
  approvePairing?: ApprovePairing;
  codexAvailable?(): Promise<boolean>;
  openPull?(active: ActiveProjectBinding, binding: NativeSource & { id: string },
    signal: AbortSignal, current: () => Promise<boolean>, onClose: () => void): Promise<boolean>;
  resolveRealPath?(path: string): Promise<string>;
  now?(): number;
  newId?(): string;
  getPersistedRootId?(): string | undefined;
  setPersistedRootId?(rootId: string | undefined): PromiseLike<void> | void;
}

type ResolvedTarget =
  | { ok: true; active: ActiveProjectBinding; roots: WorkspaceRootOption[] }
  | { ok: false; context: CollabProjectContext; error: CollabError };

function unresolvedResponse(
  request: CollabRequest, target: Extract<ResolvedTarget, { ok: false }>
): CollabResponseMessage {
  // A stale result must not replace the current view with an empty snapshot.
  if (target.error.code !== 'INVALID_VIEW' &&
      (request.type === 'collab.snapshot' || request.type === 'collab.selectRoot')) {
    return successResponse(request.requestId, request.viewId, 0, {
      context: target.context, groups: [], independentSessions: []
    });
  }
  return failureResponse(request.requestId, request.viewId, 0, target.error);
}

interface PullChannel {
  controller: AbortController;
  bindingId: string;
  connected: boolean;
}

export class CollaborationHostController {
  private readonly resolveRealPath: (path: string) => Promise<string>;
  private readonly clipboard: ClipboardRequests;
  private readonly previews: PreviewStore;
  private readonly pairing = new Pairing();
  private readonly pullStarts = new Map<string, symbol>();
  private readonly channels = new Map<string, PullChannel>();
  private readonly restorePreviews: RestorePreviewStore;
  private activeViewId: string | undefined;
  private selectedRootId: string | undefined;
  private activeProject: ActiveProjectBinding | undefined;
  private openingProject?: ReturnType<CollaborationWorkerClient['open']>;
  private lastBoundProject: { rootId: string; dataRoot: string; projectId: string } | undefined;
  private bindingVersion = 0;

  constructor(private readonly deps: CollaborationHostDependencies) {
    this.resolveRealPath = deps.resolveRealPath ?? (path => realpath(path));
    const now = deps.now ?? Date.now;
    const newId = deps.newId ?? randomUUID;
    this.clipboard = new ClipboardRequests(now);
    this.previews = new PreviewStore(now, newId, deps.writeClipboard);
    this.restorePreviews = new RestorePreviewStore(now, newId, deps.writeClipboard);
    this.selectedRootId = deps.getPersistedRootId?.();
  }

  private stopPull(sessionId: string) {
    this.pullStarts.delete(sessionId);
    const channel = this.channels.get(sessionId);
    this.channels.delete(sessionId);
    channel?.controller.abort();
  }

  // A write can revoke a binding even when its Webview is gone by the time it completes.
  private async closeRevokedPulls(active: ActiveProjectBinding, sessionId?: string) {
    for (const [id, channel] of this.channels) {
      if (this.activeProject !== active) return;
      if (sessionId !== undefined && sessionId !== id) continue;
      const binding = await active.connection.query('getBinding', { sessionId: id }) as
        WorkerQueryResult<{ id: string } | undefined>;
      if ((!binding.ok || binding.data?.id !== channel.bindingId) && this.channels.get(id) === channel) {
        this.stopPull(id);
      }
    }
  }

  private clearViewRequests(reason: 'rotate' | 'reset' = 'reset'): void {
    // A discarded Webview loses pending approvals. Established terminals survive page rotation.
    this.pullStarts.clear();
    for (const [id, channel] of this.channels) {
      if (reason === 'reset' || !channel.connected) this.stopPull(id);
    }
    this.pairing.clear();
    this.previews.clear();
    this.restorePreviews.clear();
    this.clipboard.clear();
  }

  bindView(viewId: string): CollabProjectContext {
    this.activeViewId = viewId;
    this.clearViewRequests('rotate');
    return this.describeContextSync();
  }

  unbindView(viewId: string): void {
    if (this.activeViewId !== viewId) return;
    this.activeViewId = undefined;
    this.clearViewRequests();
  }

  private detachProject() {
    this.openingProject = undefined;
    this.activeProject = undefined;
    this.lastBoundProject = undefined;
    this.clearViewRequests();
    return this.deps.workerClient.close();
  }

  invalidateEnvironment(): CollabProjectContext {
    this.bindingVersion += 1;
    this.clearViewRequests();
    const state = this.deps.getWorkspaceState();
    const validRoots = localRoots(state.roots);
    if (this.selectedRootId && validRoots.filter(root => root.id === this.selectedRootId).length !== 1) {
      this.selectedRootId = undefined;
      void this.deps.setPersistedRootId?.(undefined);
    }
    const chosen = state.trusted ? this.pickRoot(validRoots) : undefined;
    const dataRoot = this.deps.getDataRoot();
    const boundRootId = this.activeProject?.rootId ?? this.lastBoundProject?.rootId;
    const boundDataRoot = this.activeProject?.dataRoot ?? this.lastBoundProject?.dataRoot;
    const boundFsPath = this.activeProject?.rootFsPath;
    const bindingStillValid = Boolean(
      state.trusted &&
      chosen &&
      boundRootId === chosen.id &&
      boundDataRoot === dataRoot &&
      (boundFsPath === undefined || boundFsPath === chosen.fsPath)
    );
    // A first open already owns a Worker generation before there is an active binding.
    if (this.openingProject || (!bindingStillValid && (this.activeProject || this.lastBoundProject))) {
      void this.detachProject();
    }
    return this.describeContextSync();
  }

  async dispose(): Promise<void> {
    this.bindingVersion += 1;
    this.activeViewId = undefined;
    this.openingProject = undefined;
    this.activeProject = undefined;
    this.lastBoundProject = undefined;
    this.clearViewRequests();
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
    return { status: 'ready', roots: options, selectedRootId: chosen.id, projectLabel: chosen.label };
  }

  async handleRawMessage(raw: unknown): Promise<CollabResponseMessage | undefined> {
    const started = Date.now();
    const decoded = decodeCollabRequest(raw);
    if (!decoded.ok) {
      safeRecord(this.deps.diagnostics, { stage: 'collab.protocol', operation: 'decode', code: decoded.error.code });
      if (!decoded.requestId || !decoded.viewId) return undefined;
      return failureResponse(decoded.requestId, decoded.viewId, 0, decoded.error);
    }
    const response = await this.handleRequest(decoded.request);
    if (!response.ok) safeRecord(this.deps.diagnostics, {
      stage: response.error.code === 'INVALID_VIEW' ? 'collab.view' : 'collab.host',
      operation: 'dispatch', code: response.error.code, durationMs: Date.now() - started
    });
    return response;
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
    if (request.type === 'collab.stopPull') {
      // Stop is local. Do not let a delayed project lookup cancel a later start.
      this.stopPull(request.payload.sessionId);
      return successResponse(request.requestId, request.viewId, request.expectedStateRevision, null);
    }
    if (request.type === 'collab.openPull') {
      return this.startPull(request, versionAtStart);
    }

    const resolved = await this.ensureProject(versionAtStart);
    if (!this.isStillCurrent(request.viewId, versionAtStart)) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW',
        message: 'Project context changed while handling the request.'
      });
    }

    if (!resolved.ok) return unresolvedResponse(request, resolved);

    // User approvals cannot be transparently retried after a Worker reconnect.
    if (request.type === 'collab.pairSession' || request.type === 'collab.unpairSession') {
      const stillCurrent = async () => this.isStillCurrent(request.viewId, versionAtStart) &&
        await this.sameProject(resolved.active, versionAtStart) && this.isStillCurrent(request.viewId, versionAtStart);
      const response = await this.pairing.change(request, resolved.active,
        this.deps.getWorkspaceState().environmentId, this.deps.approvePairing, stillCurrent);
      if (response.ok) {
        await this.closeRevokedPulls(resolved.active, request.payload.sessionId);
      } else if (response.error.outcome === 'unknown' && this.activeProject === resolved.active) {
        this.stopPull(request.payload.sessionId);
      }
      if (!this.isStillCurrent(request.viewId, versionAtStart)) {
        return failureResponse(request.requestId, request.viewId, 0, { code: 'INVALID_VIEW', message: '项目已切换。' });
      }
      if (response.ok || response.error.outcome === 'unknown') {
        this.previews.clear();
        this.restorePreviews.clear();
      }
      return response;
    }

    const dispatch = async (target: Extract<ResolvedTarget, { ok: true }>) => {
      const response = await dispatchCollabCommand(request, {
        active: target.active,
        roots: target.roots,
        previews: this.previews,
        restorePreviews: this.restorePreviews,
        clipboard: this.clipboard
      });
      if (response.ok && (request.type === 'collab.leave' || request.type === 'collab.switchGroup' ||
          request.type === 'collab.deleteSession' || request.type === 'collab.deleteGroup')) {
        await this.closeRevokedPulls(target.active);
      }
      return response;
    };
    let response = await dispatch(resolved);
    if (!this.isStillCurrent(request.viewId, versionAtStart)) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW',
        message: 'Project context changed before the response completed.'
      });
    }
    if (!response.ok && !resolved.active.connection.isActive()) {
      if (this.activeProject === resolved.active) this.activeProject = undefined;
      if ((response.error.code === 'WORKER_TIMEOUT' || response.error.code === 'WORKER_FAILED') &&
        response.error.outcome !== 'unknown' && !response.error.clipboardWritten) {
        safeRecord(this.deps.diagnostics, {
          stage: 'collab.host.reconnect', operation: 'open', code: response.error.code
        });
        const reconnected = await this.ensureProject(versionAtStart);
        if (!this.isStillCurrent(request.viewId, versionAtStart)) {
          return failureResponse(request.requestId, request.viewId, 0, {
            code: 'INVALID_VIEW',
            message: 'Project context changed while reconnecting storage.'
          });
        }
        if (!reconnected.ok) return unresolvedResponse(request, reconnected);
        response = await dispatch(reconnected);
        if (!this.isStillCurrent(request.viewId, versionAtStart)) {
          return failureResponse(request.requestId, request.viewId, 0, {
            code: 'INVALID_VIEW',
            message: 'Project context changed before the response completed.'
          });
        }
        if (!response.ok && !reconnected.active.connection.isActive() && this.activeProject === reconnected.active) {
          this.activeProject = undefined;
        }
      }
    }
    if (request.type === 'collab.getSession' && response.ok && response.data && 'detail' in response.data &&
        response.data.bindingSuffix && !request.payload.pendingOnly && !request.payload.beforeSeq) {
      const available = this.deps.getWorkspaceState().environmentId === 'local:win32' &&
        !!this.deps.openPull && await this.deps.codexAvailable?.();
      if (!this.isStillCurrent(request.viewId, versionAtStart)) {
        return failureResponse(request.requestId, request.viewId, 0, { code: 'INVALID_VIEW', message: '项目已切换。' });
      }
      response.data.pullAvailable = available === true;
    }
    return response;
  }

  private async sameProject(active: ActiveProjectBinding, version: number): Promise<boolean> {
    if (this.bindingVersion !== version || this.activeProject !== active) return false;
    const current = await this.ensureProject(version);
    return current.ok && current.active === active && this.bindingVersion === version;
  }

  private async startPull(
    request: Extract<CollabRequest, { type: 'collab.openPull' }>,
    version: number
  ): Promise<CollabResponseMessage> {
    const { requestId, viewId, payload: { sessionId }, expectedStateRevision } = request;
    const unavailable = () => failureResponse(requestId, viewId, 0, {
      code: 'NOT_AUTHORIZED', message: '连接未建立。请检查终端内是否有待处理的提示，核对绑定后重试或手工交接。'
    });
    const cancelled = () => failureResponse(requestId, viewId, 0, {
      code: 'INVALID_STATE', message: '本次拉取启动已取消。'
    });
    // Reserve the session before the first await. Supersede pending launches immediately,
    // but leave an established connection intact until its replacement is validated.
    if (!this.channels.get(sessionId)?.connected) this.stopPull(sessionId);
    const start = Symbol();
    this.pullStarts.set(sessionId, start);
    const ownsStart = () => this.pullStarts.get(sessionId) === start;
    try {
      const resolved = await this.ensureProject(version);
      if (!ownsStart() || !this.isStillCurrent(viewId, version)) return cancelled();
      if (!resolved.ok) return failureResponse(requestId, viewId, 0, resolved.error);
      const open = this.deps.openPull;
      if (!open || this.deps.getWorkspaceState().environmentId !== 'local:win32') return unavailable();
      const { active } = resolved;
      const result = await active.connection.query('getBinding', { sessionId }) as
        WorkerQueryResult<(NativeSource & { id: string }) | undefined>;
      if (!ownsStart() || !this.isStillCurrent(viewId, version) || this.activeProject !== active) return cancelled();
      if (!result.ok || !result.data || result.stateRevision !== expectedStateRevision) return unavailable();

      // From here the channel itself owns cancellation, including the native prompt and handshake.
      this.stopPull(sessionId);
      const controller = new AbortController();
      const channel = { controller, bindingId: result.data.id, connected: false };
      this.channels.set(sessionId, channel);
      const ownsChannel = () => this.channels.get(sessionId) === channel;
      const current = async () => ownsChannel() && await this.sameProject(active, version) && ownsChannel();
      const closed = () => {
        if (ownsChannel()) this.channels.delete(sessionId);
      };
      const connected = await open(active, result.data, controller.signal, current, closed).catch(() => false);
      if (controller.signal.aborted) return cancelled();
      if (!connected || !ownsChannel()) {
        if (ownsChannel()) this.stopPull(sessionId);
        return unavailable();
      }
      channel.connected = true;
      return successResponse(requestId, viewId, expectedStateRevision, null);
    } finally {
      if (ownsStart()) this.pullStarts.delete(sessionId);
    }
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
    const matches = roots.filter(root => root.id === request.payload.rootId);
    const chosen = matches.length === 1 ? matches[0] : undefined;
    if (!chosen) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_INPUT',
        message: 'Selected workspace root is not available.'
      });
    }
    let nextVersion = versionAtStart;
    if (this.selectedRootId !== chosen.id) {
      this.bindingVersion += 1;
      nextVersion = this.bindingVersion;
      this.selectedRootId = chosen.id;
      // Revoke the old connection before persistence yields to a newer selection.
      await Promise.all([this.detachProject(), this.deps.setPersistedRootId?.(chosen.id)]);
      if (!this.isStillCurrent(request.viewId, nextVersion)) {
        return failureResponse(request.requestId, request.viewId, 0, {
          code: 'INVALID_VIEW',
          message: 'Workspace changed during root selection.'
        });
      }
    }
    const resolved = await this.ensureProject(nextVersion);
    if (!this.isStillCurrent(request.viewId, nextVersion)) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW',
        message: 'Workspace changed during root selection.'
      });
    }
    if (!resolved.ok) return unresolvedResponse(request, resolved);
    return buildSnapshot(request.requestId, request.viewId, resolved.active, resolved.roots, {});
  }

  private async ensureProject(versionAtStart: number): Promise<ResolvedTarget> {
    const changed = (): ResolvedTarget => {
      const error: CollabError = { code: 'INVALID_VIEW', message: 'Project changed while resolving storage.' };
      return { ok: false, context: { status: 'unavailable', roots: [], error }, error };
    };
    if (versionAtStart !== this.bindingVersion) return changed();
    const state = this.deps.getWorkspaceState();
    const roots = localRoots(state.roots);
    const options = roots.map(root => ({ id: root.id, label: root.label }));
    if (!state.trusted) {
      if (this.openingProject || this.activeProject || this.lastBoundProject) void this.detachProject();
      const error: CollabError = { code: 'UNTRUSTED', message: 'Workspace is not trusted. Collaboration is paused.' };
      return { ok: false, context: { status: 'untrusted', roots: options, error }, error };
    }
    if (roots.length === 0) {
      if (this.openingProject || this.activeProject || this.lastBoundProject) void this.detachProject();
      const error: CollabError = { code: 'NO_PROJECT', message: 'Open a local workspace folder to use collaboration.' };
      return { ok: false, context: { status: 'no_project', roots: [], error }, error };
    }
    const chosen = this.pickRoot(roots);
    if (!chosen) {
      if (this.openingProject || this.activeProject || this.lastBoundProject) void this.detachProject();
      const error: CollabError = { code: 'ROOT_SELECTION_REQUIRED', message: 'Select a workspace root for collaboration.' };
      return { ok: false, context: { status: 'select_root', roots: options, error }, error };
    }

    // Snapshot values, not references to workspace objects that may change during realpath.
    const { id: rootId, fsPath: rootFsPath } = chosen;
    const defaultPlatform = process.platform === 'win32' ? 'win32' : 'posix';
    const { environmentId, platform = defaultPlatform } = state;
    const dataRoot = this.deps.getDataRoot();
    const current = () => {
      if (versionAtStart !== this.bindingVersion) return false;
      const latest = this.deps.getWorkspaceState();
      const root = this.pickRoot(localRoots(latest.roots));
      return latest.trusted && latest.environmentId === environmentId &&
        (latest.platform ?? defaultPlatform) === platform &&
        root?.id === rootId && root.fsPath === rootFsPath && this.deps.getDataRoot() === dataRoot;
    };
    let realRootPath: string;
    try {
      realRootPath = await this.resolveRealPath(rootFsPath);
    } catch {
      if (!current()) return changed();
      safeRecord(this.deps.diagnostics, {
        stage: 'collab.project.resolve', operation: 'resolve', code: 'INVALID_PROJECT_ROOT'
      });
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

    if (!current()) return changed();
    const identity = resolveProjectIdentity({
      environmentId,
      rootPath: realRootPath,
      platform
    });
    if (!identity.ok) {
      const error: CollabError = { code: 'INVALID_PROJECT_ROOT', message: 'Workspace identity could not be established.' };
      return {
        ok: false,
        context: { status: 'unavailable', roots: options, selectedRootId: chosen.id, projectLabel: chosen.label, error },
        error
      };
    }

    if (this.activeProject &&
      this.activeProject.projectId === identity.projectId &&
      this.activeProject.dataRoot === dataRoot &&
      this.activeProject.rootId === rootId &&
      this.activeProject.rootFsPath === rootFsPath &&
      this.activeProject.connection.isActive()) {
      return { ok: true, active: this.activeProject, roots: options };
    }

    const sameProject = this.lastBoundProject?.rootId === rootId &&
      this.lastBoundProject.dataRoot === dataRoot &&
      this.lastBoundProject.projectId === identity.projectId;

    const opening = this.deps.workerClient.open(dataRoot, identity.projectId);
    this.openingProject = opening;
    const opened = await opening;
    const ownsOpen = this.openingProject === opening;
    if (ownsOpen) this.openingProject = undefined;
    // Check both success and failure before touching shared state. An obsolete failure
    // must never detach a newer project's connection.
    if (!current()) {
      if (ownsOpen && opened.ok && opened.data.isActive()) void this.detachProject();
      return changed();
    }
    if (!opened.ok) {
      safeRecord(this.deps.diagnostics, { stage: 'collab.project.open', operation: 'open', code: opened.code });
      if (ownsOpen) {
        if (sameProject) this.activeProject = undefined;
        else void this.detachProject();
      }
      const error = sanitizeStorageError(opened);
      return {
        ok: false,
        context: { status: 'unavailable', roots: options, selectedRootId: chosen.id, projectLabel: chosen.label, error },
        error
      };
    }
    // The live Worker generation identifies a successful open. Concurrent callers
    // may receive the same connection through different wrapper promises.
    if (!opened.data.isActive()) return changed();
    if (this.activeProject?.connection === opened.data) {
      return { ok: true, active: this.activeProject, roots: options };
    }
    if (!sameProject && this.lastBoundProject) this.clearViewRequests();
    this.lastBoundProject = { rootId, dataRoot, projectId: identity.projectId };
    this.activeProject = {
      rootId,
      rootLabel: chosen.label,
      rootFsPath,
      dataRoot,
      projectId: identity.projectId,
      connection: opened.data
    };
    return { ok: true, active: this.activeProject, roots: options };
  }

  private pickRoot(roots: readonly HostWorkspaceRoot[]): HostWorkspaceRoot | undefined {
    if (roots.length === 1) return roots[0];
    if (!this.selectedRootId) return undefined;
    const matches = roots.filter(root => root.id === this.selectedRootId);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private isStillCurrent(viewId: string, versionAtStart: number): boolean {
    return this.activeViewId === viewId && this.bindingVersion === versionAtStart;
  }
}

function localRoots(roots: readonly HostWorkspaceRoot[]): HostWorkspaceRoot[] {
  return roots.filter(root => root.scheme === 'file' && Boolean(root.fsPath));
}
