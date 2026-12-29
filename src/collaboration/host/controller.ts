import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { safeRecord, type DiagnosticsSink } from '../../shared/diagnostics';
import type { DisplayLanguage } from '../../shared/language';
import { resolveProjectIdentity } from '../domain/identity';
import type { WorkspacePlatform } from '../../workspace/scope';
import type { CollaborationWorkerClient } from '../storage/worker-client';
import { compactSession, type CompactCodex } from './compaction';
import { PullConnections, type OpenPull, type ProposalScope } from './pull-connections';
import { failureResponse, sanitizeStorageError, successResponse } from './errors';
import {
  buildSnapshot,
  dispatchCollabCommand,
  type ActiveProjectBinding
} from './handlers';
import { MemoryTransfers, type PickMemoryFile } from './memory-transfers';
import { HistoryBrowser, isHistoryRequest, type HistoryDialogs } from './history';
import type { HistoryTool } from '../adapters/history';
import { Pairing, type ApprovePairing } from './pairing';
import { PreviewStore } from './previews';
import { ClipboardRequests } from './requests';
import { decodeCollabRequest } from './protocol';
import { RestorePreviewStore } from './restore-previews';
import type {
  CollabError,
  CollabProjectContext,
  CollabPullStatusMessage,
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
  getDataRoot(): string | undefined;
  getHistoryHome?(tool: HistoryTool): string | undefined;
  historyWorkerPath?: string;
  historyDialogs?: HistoryDialogs;
  resolveDefaultDataRoot?(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  pickMemoryFile?: PickMemoryFile;
  approvePairing?: ApprovePairing;
  codexAvailable?(): Promise<boolean>;
  claudeAvailable?(): Promise<boolean>;
  openPull?: OpenPull;
  openClaudePull?: OpenPull;
  compactAvailable?(): boolean;
  compactCodex?: CompactCodex;
  onPullStatus?(message: CollabPullStatusMessage): void;
  resolveRealPath?(path: string): Promise<string>;
  now?(): number;
  newId?(): string;
  getPersistedRootId?(): string | undefined;
  setPersistedRootId?(rootId: string | undefined): PromiseLike<void> | void;
  onProjectChanged?(): void;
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

function previewStores(deps: CollaborationHostDependencies, language: DisplayLanguage) {
  const { now = Date.now, newId = randomUUID, writeClipboard } = deps;
  const manual = new PreviewStore(now, newId, writeClipboard, language);
  const restore = new RestorePreviewStore(now, newId, writeClipboard, language);
  return { language, manual, restore, clear() { manual.clear(); restore.clear(); } };
}

export class CollaborationHostController {
  private readonly resolveRealPath: (path: string) => Promise<string>;
  private readonly clipboard: ClipboardRequests;
  private previews: ReturnType<typeof previewStores>;
  private readonly pairing = new Pairing();
  private readonly compactions = new Map<string, AbortController>();
  private readonly pullStarts = new Map<string, symbol>();
  private readonly pulls = new PullConnections((sessionId, pullStatus, pullVersion, proposalExpiresAtMs) => {
    const viewId = this.activeViewId;
    if (viewId) this.deps.onPullStatus?.({
      protocol: 1, type: 'collab.pullStatus', viewId, sessionId, pullStatus, pullVersion,
      ...(proposalExpiresAtMs && { proposalExpiresAtMs })
    });
  });
  private pendingTransfer?: { requestId: string };
  private readonly transfers: MemoryTransfers;
  private readonly history: HistoryBrowser;
  private activeViewId: string | undefined;
  private selectedRootId: string | undefined;
  private activeProject: ActiveProjectBinding | undefined;
  private defaultDataRoot?: string;
  private openingProject?: ReturnType<CollaborationWorkerClient['open']>;
  private lastBoundProjectId?: string;
  private projectKey?: string;
  private workspaceVersion = 0;
  private bindingVersion = 0;

  constructor(private readonly deps: CollaborationHostDependencies) {
    this.resolveRealPath = deps.resolveRealPath ?? (path => realpath(path));
    const now = deps.now ?? Date.now;
    const newId = deps.newId ?? randomUUID;
    this.clipboard = new ClipboardRequests(now);
    this.previews = previewStores(deps, 'zh-CN');
    this.transfers = new MemoryTransfers(now, newId, deps.pickMemoryFile);
    this.history = new HistoryBrowser(now, tool => deps.getHistoryHome?.(tool), deps.historyWorkerPath);
    this.selectedRootId = deps.getPersistedRootId?.();
  }

  recheckPulls() {
    if (this.activeProject) return this.pulls.recheck(this.activeProject);
  }

  private clearViewRequests(reason: 'rotate' | 'reset' = 'reset'): void {
    // A discarded Webview loses pending approvals. Established terminals survive page rotation.
    for (const attempt of this.compactions.values()) attempt.abort();
    this.compactions.clear();
    this.pullStarts.clear();
    this.pulls.clear(reason);
    this.pairing.clear();
    this.history.clear(reason === 'rotate');
    this.previews.clear();
    this.pendingTransfer = undefined;
    this.transfers.clear();
    this.clipboard.clear();
  }

  get viewId(): string | undefined {
    return this.activeViewId;
  }

  invalidateHistory(): boolean {
    const open = this.history.open;
    this.history.clear();
    if (open && this.activeViewId) this.activeViewId = 'view-' + randomUUID();
    return open;
  }

  bindView(viewId = 'view-' + randomUUID(), language = this.previews.language): CollabProjectContext {
    const context = this.invalidateEnvironment();
    this.activeViewId = viewId;
    this.clearViewRequests('rotate');
    if (this.previews.language !== language) this.previews = previewStores(this.deps, language);
    return context;
  }

  unbindView(viewId: string): void {
    if (this.activeViewId !== viewId) return;
    this.activeViewId = undefined;
    this.clearViewRequests();
  }

  private detachProject() {
    this.openingProject = undefined;
    this.activeProject = undefined;
    this.lastBoundProjectId = undefined;
    this.clearViewRequests();
    return this.deps.workerClient.close();
  }

  private readWorkspace() {
    const state = this.deps.getWorkspaceState();
    const roots = localRoots(state.roots);
    const chosen = this.pickRoot(roots);
    const platform = state.platform ?? (process.platform === 'win32' ? 'win32' : 'posix');
    const dataRoot = this.deps.getDataRoot();
    // Pin the target before the first async open. Labels and the order of other roots are presentation only.
    const key = JSON.stringify([state.trusted, state.environmentId, platform, dataRoot,
      chosen ? { id: chosen.id, path: chosen.fsPath } : roots.map(root => root.id).sort()]);
    return { ...state, roots, chosen, platform, dataRoot, key };
  }

  private changeProject(key: string) {
    this.projectKey = key;
    this.bindingVersion++;
    // Revoke messages still in transit as well as work already awaiting a result.
    if (this.activeViewId) this.activeViewId = 'view-' + randomUUID();
    return this.detachProject();
  }

  // A workspace change can precede its event, and a symlink can change without one.
  private checkProject(key: string, projectId?: string): boolean {
    if (key === this.projectKey &&
        (!projectId || !this.lastBoundProjectId || this.lastBoundProjectId === projectId)) return true;
    void this.changeProject(key);
    this.deps.onProjectChanged?.();
    return false;
  }

  invalidateEnvironment(): CollabProjectContext {
    this.workspaceVersion++;
    const workspace = this.readWorkspace();
    const { roots, key } = workspace;
    if (this.selectedRootId && roots.filter(root => root.id === this.selectedRootId).length !== 1) {
      this.selectedRootId = undefined;
      void this.deps.setPersistedRootId?.(undefined);
    }
    if (this.projectKey === undefined) this.projectKey = key;
    else if (key !== this.projectKey) void this.changeProject(key);
    return this.describeContextSync(workspace);
  }

  async dispose(): Promise<void> {
    this.bindingVersion += 1;
    this.activeViewId = undefined;
    this.openingProject = undefined;
    this.activeProject = undefined;
    this.lastBoundProjectId = undefined;
    this.clearViewRequests();
    await this.deps.workerClient.dispose();
  }

  describeContextSync(workspace = this.readWorkspace()): CollabProjectContext {
    const { trusted, roots, chosen } = workspace;
    const options = roots.map(root => ({ id: root.id, label: root.label }));
    if (!trusted) {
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
    const decoded = decodeCollabRequest(raw, this.activeViewId);
    if (!decoded.ok) {
      safeRecord(this.deps.diagnostics, {
        stage: decoded.error.code === 'INVALID_VIEW' ? 'collab.view' : 'collab.protocol',
        operation: 'decode', code: decoded.error.code
      });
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
    if (request.type === 'collab.closeHistory') {
      this.history.clear(true);
      return successResponse(request.requestId, request.viewId, request.expectedStateRevision ?? 0, null);
    }
    const historyRequest = isHistoryRequest(request) ? this.history.begin() : undefined;
    if (request.type === 'collab.cancelMemoryTransfer') {
      const { previewRequestId } = request.payload;
      if (this.pendingTransfer?.requestId === previewRequestId) this.pendingTransfer = undefined;
      this.transfers.cancel(request.viewId, previewRequestId);
      return successResponse(request.requestId, request.viewId, request.expectedStateRevision ?? 0, null);
    }
    if (request.type === 'collab.selectRoot') {
      return this.handleSelectRoot(request);
    }
    if (request.type === 'collab.stopPull') {
      // Stop is local. Do not let a delayed project lookup cancel a later start.
      this.pullStarts.delete(request.payload.sessionId);
      this.pulls.stop(request.payload.sessionId, 'bound');
      return successResponse(request.requestId, request.viewId, request.expectedStateRevision, null);
    }
    if (request.type === 'collab.openPull' || request.type === 'collab.openProposalPull') {
      return this.startPull(request, versionAtStart);
    }

    // Cancellation must also cover the gap before the picker or Worker is started.
    const pending = request.type === 'collab.previewMemoryTransfer' ? { requestId: request.requestId } : undefined;
    if (pending) {
      this.transfers.clear();
      this.pendingTransfer = pending;
    }
    const resolved = await this.ensureProject(versionAtStart);
    if (!this.isStillCurrent(request.viewId, versionAtStart)) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_VIEW',
        message: 'Project context changed while handling the request.'
      });
    }

    if (pending) {
      if (pending !== this.pendingTransfer) {
        return successResponse(request.requestId, request.viewId, request.expectedStateRevision ?? 0, { cancelled: true });
      }
      this.pendingTransfer = undefined;
    }
    if (!resolved.ok) return unresolvedResponse(request, resolved);

    const memoryScope = (active: ActiveProjectBinding) => ({
      sameProject: async () => this.isStillCurrent(request.viewId, versionAtStart) &&
        await this.sameProject(active, versionAtStart),
      isCurrent: () => this.isStillCurrent(request.viewId, versionAtStart) &&
        this.activeProject === active && this.checkProject(this.readWorkspace().key)
    });
    if (isHistoryRequest(request)) {
      if (!historyRequest || historyRequest.aborted) return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_STATE', message: 'History request cancelled.'
      });
      const workspace = this.readWorkspace();
      if (workspace.environmentId !== 'local:' + process.platform) {
        return failureResponse(request.requestId, request.viewId, 0, {
          code: 'NOT_AUTHORIZED', message: 'History requires a trusted local project.'
        });
      }
      const response = await this.history.handle(request, resolved.active, workspace.roots,
        memoryScope(resolved.active), historyRequest, this.previews.language, this.deps.historyDialogs);
      if ((request.type === 'collab.joinHistory' || request.type === 'collab.unlinkHistory') &&
          (response.ok || response.error.outcome === 'unknown')) {
        this.previews.clear();
        if (this.activeProject === resolved.active) await this.pulls.recheck(resolved.active);
      }
      if (!this.isStillCurrent(request.viewId, versionAtStart)) {
        return failureResponse(request.requestId, request.viewId, 0, { code: 'INVALID_VIEW', message: 'Project changed.' });
      }
      return response;
    }
    if (request.type === 'collab.previewMemoryTransfer' || request.type === 'collab.confirmMemoryTransfer') {
      const response = await this.transfers.handle(request, resolved.active, memoryScope(resolved.active));
      if (!this.isStillCurrent(request.viewId, versionAtStart)) {
        return failureResponse(request.requestId, request.viewId, 0, { code: 'INVALID_VIEW', message: '项目已切换。' });
      }
      if (request.type === 'collab.confirmMemoryTransfer' && request.payload.direction === 'import' &&
          (response.ok || response.error.outcome === 'unknown')) {
        this.previews.clear();
      }
      return response;
    }

    if (request.type === 'collab.compactCodex') {
      const { sessionId } = request.payload;
      const { active } = resolved;
      const run = this.deps.compactCodex;
      if (!run || !this.deps.compactAvailable?.() || this.deps.getWorkspaceState().environmentId !== 'local:win32' ||
          this.compactions.has(sessionId) || this.pullStarts.has(sessionId) || this.pulls.connected(sessionId)) {
        return failureResponse(request.requestId, request.viewId, 0, {
          code: 'INVALID_STATE', message: '当前无法压缩。请核对工具版本、拉取连接和正在进行的操作。'
        });
      }
      const attempt = new AbortController();
      this.compactions.set(sessionId, attempt);
      try {
        const signal = AbortSignal.any([attempt.signal, active.connection.invalidated]);
        const response = await compactSession(request, active, run, signal, async () =>
          this.isStillCurrent(request.viewId, versionAtStart) && await this.sameProject(active, versionAtStart));
        if (response.ok) {
          this.previews.clear();
        }
        return response;
      } finally {
        if (this.compactions.get(sessionId) === attempt) this.compactions.delete(sessionId);
      }
    }

    // User approvals cannot be transparently retried after a Worker reconnect.
    if (request.type === 'collab.pairSession' || request.type === 'collab.unpairSession') {
      const stillCurrent = async () => this.isStillCurrent(request.viewId, versionAtStart) &&
        await this.sameProject(resolved.active, versionAtStart) && this.isStillCurrent(request.viewId, versionAtStart);
      const response = await this.pairing.change(request, resolved.active,
        this.deps.getWorkspaceState().environmentId, this.deps.approvePairing, stillCurrent);
      if (response.ok || response.error.outcome === 'unknown') this.compactions.get(request.payload.sessionId)?.abort();
      if (response.ok && this.activeProject === resolved.active) {
        await this.pulls.recheck(resolved.active, request.payload.sessionId);
      } else if (!response.ok && response.error.outcome === 'unknown' && this.activeProject === resolved.active) {
        this.pulls.stop(request.payload.sessionId, 'unknown');
      }
      if (!this.isStillCurrent(request.viewId, versionAtStart)) {
        return failureResponse(request.requestId, request.viewId, 0, { code: 'INVALID_VIEW', message: '项目已切换。' });
      }
      if (response.ok || response.error.outcome === 'unknown') {
        this.previews.clear();
      }
      return response;
    }

    const dispatch = async (target: Extract<ResolvedTarget, { ok: true }>) => {
      if (request.type === 'collab.publish' && request.payload.historyRef && !this.history.canPublish(request)) {
        return failureResponse(request.requestId, request.viewId, 0, {
          code: 'INVALID_STATE', message: 'The history comparison expired. Review the source again.'
        });
      }
      const response = await dispatchCollabCommand(request, {
        active: target.active,
        memoryScope: memoryScope(target.active),
        roots: target.roots,
        pulls: this.pulls,
        previews: this.previews.manual,
        restorePreviews: this.previews.restore,
        clipboard: this.clipboard
      });
      if (response.ok && (request.type === 'collab.leave' || request.type === 'collab.switchGroup' ||
          request.type === 'collab.saveProfile' && (request.payload.topics || request.payload.mode === 'paused') ||
          request.type === 'collab.deleteSession' || request.type === 'collab.deleteGroup')) {
        if (this.activeProject === target.active) await this.pulls.recheck(target.active);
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
        !request.payload.pendingOnly && !request.payload.beforeSeq) {
      const claude = response.data.detail.session.agent === 'Claude Code';
      if (!response.data.bindingSuffix && !claude) return response;
      const available = this.deps.getWorkspaceState().environmentId === 'local:win32' &&
        await (claude ? this.deps.claudeAvailable?.() : this.deps.codexAvailable?.());
      if (!this.isStillCurrent(request.viewId, versionAtStart)) {
        return failureResponse(request.requestId, request.viewId, 0, { code: 'INVALID_VIEW', message: '项目已切换。' });
      }
      if (claude) response.data.claudeAvailable = available === true;
      if (response.data.bindingSuffix) {
        response.data.pullAvailable = available === true && !!(claude ? this.deps.openClaudePull : this.deps.openPull);
      }
      if (!claude && available && this.deps.compactCodex && this.deps.compactAvailable?.() &&
          response.data.detail.session.mode !== 'paused') response.data.compactAvailable = true;
    }
    return response;
  }

  private async sameProject(active: ActiveProjectBinding, version: number): Promise<boolean> {
    if (this.bindingVersion !== version || this.activeProject !== active) return false;
    const current = await this.ensureProject(version);
    return current.ok && current.active === active && this.bindingVersion === version;
  }

  private async startPull(
    request: Extract<CollabRequest, { type: 'collab.openPull' | 'collab.openProposalPull' }>,
    version: number
  ): Promise<CollabResponseMessage> {
    const { requestId, viewId, payload: { sessionId }, expectedStateRevision } = request;
    const unavailable = () => failureResponse(requestId, viewId, 0, {
      code: 'NOT_AUTHORIZED', message: '连接未建立。请检查终端内是否有待处理的提示，核对绑定后重试或手工交接。'
    });
    const cancelled = () => failureResponse(requestId, viewId, 0, {
      code: 'INVALID_STATE', message: '本次拉取启动已取消。'
    });
    if (this.compactions.has(sessionId)) return unavailable();
    // Reserve the session before the first await. Supersede pending launches immediately,
    // but leave an established connection intact until its replacement is validated.
    this.pulls.cancelPending(sessionId);
    const start = Symbol();
    this.pullStarts.set(sessionId, start);
    const ownsStart = () => this.pullStarts.get(sessionId) === start;
    try {
      const resolved = await this.ensureProject(version);
      if (!ownsStart() || !this.isStillCurrent(viewId, version)) return cancelled();
      if (!resolved.ok) return failureResponse(requestId, viewId, 0, resolved.error);
      if (this.deps.getWorkspaceState().environmentId !== 'local:win32') return unavailable();
      const { active } = resolved;
      const result = await active.connection.query('getBinding', { sessionId });
      if (!ownsStart() || !this.isStillCurrent(viewId, version) || this.activeProject !== active) return cancelled();
      if (!result.ok || !result.data || result.stateRevision !== expectedStateRevision) return unavailable();
      const { adapterId, nativeAgentId } = result.data;
      const open = adapterId === 'claude-code' ? this.deps.openClaudePull :
        adapterId === 'codex' ? this.deps.openPull : undefined;
      if (!open || nativeAgentId !== null) return unavailable();
      let scope: ProposalScope | undefined;
      if (request.type === 'collab.openProposalPull') {
        if (adapterId !== 'claude-code' || result.data.environmentId !== 'local:win32') return unavailable();
        const detail = await active.connection.query('getSessionDetail', { sessionId });
        if (!ownsStart() || !this.isStillCurrent(viewId, version) || this.activeProject !== active) return cancelled();
        if (!detail.ok || detail.stateRevision !== expectedStateRevision) return unavailable();
        const { session, membership } = detail.data;
        if (session.agent !== 'Claude Code' || session.mode === 'paused' || !membership?.topics.length ||
            membership.membershipId !== request.payload.membershipId) return unavailable();
        scope = {
          membershipId: membership.membershipId, groupName: membership.groupName, sessionName: session.name,
          topics: membership.topics, expectedStateRevision
        };
      }

      // Keep the reservation through the prompt and handshake so compaction cannot race the launch.
      const resultStatus = await this.pulls.open(sessionId, active, result.data, open,
        () => this.sameProject(active, version), scope);
      if (resultStatus === 'cancelled') return cancelled();
      if (resultStatus !== 'connected') return unavailable();
      return successResponse(requestId, viewId, expectedStateRevision, null);
    } finally {
      if (ownsStart()) this.pullStarts.delete(sessionId);
    }
  }

  private async handleSelectRoot(
    request: Extract<CollabRequest, { type: 'collab.selectRoot' }>
  ): Promise<CollabResponseMessage> {
    const { trusted, roots, key } = this.readWorkspace();
    const changed = () => failureResponse(request.requestId, request.viewId, 0, {
      code: 'INVALID_VIEW', message: 'Workspace changed during root selection.'
    });
    if (!this.checkProject(key)) return changed();
    if (!trusted) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'UNTRUSTED',
        message: 'Workspace is not trusted.'
      });
    }
    const matches = roots.filter(root => root.id === request.payload.rootId);
    const chosen = matches.length === 1 ? matches[0] : undefined;
    if (!chosen) {
      return failureResponse(request.requestId, request.viewId, 0, {
        code: 'INVALID_INPUT',
        message: 'Selected workspace root is not available.'
      });
    }
    const workspaceAtStart = this.workspaceVersion;
    let viewId = request.viewId;
    if (this.selectedRootId !== chosen.id) {
      this.selectedRootId = chosen.id;
      const next = this.readWorkspace();
      const closing = next.key === key ? undefined : this.changeProject(next.key);
      viewId = this.activeViewId!;
      await Promise.all([closing, this.deps.setPersistedRootId?.(chosen.id)]);
      if (this.activeViewId !== viewId || workspaceAtStart !== this.workspaceVersion) return changed();
    }
    const version = this.bindingVersion;
    const resolved = await this.ensureProject(version);
    if (!this.isStillCurrent(viewId, version)) return changed();
    const response = resolved.ok
      ? await buildSnapshot(request.requestId, request.viewId, resolved.active, resolved.roots, {})
      : unresolvedResponse(request, resolved);
    if (!this.isStillCurrent(viewId, version)) return changed();
    return viewId === request.viewId ? response : { ...response, nextViewId: viewId };
  }

  private async ensureProject(versionAtStart: number): Promise<ResolvedTarget> {
    const changed = (): ResolvedTarget => {
      const error: CollabError = { code: 'INVALID_VIEW', message: 'Project changed while resolving storage.' };
      return { ok: false, context: { status: 'unavailable', roots: [], error }, error };
    };
    if (versionAtStart !== this.bindingVersion) return changed();
    const workspace = this.readWorkspace();
    const { environmentId, platform, chosen, key } = workspace;
    if (!this.checkProject(key)) return changed();
    if (!workspace.trusted || !chosen) {
      const context = this.describeContextSync(workspace);
      return { ok: false, context, error: context.error! };
    }
    const options = workspace.roots.map(root => ({ id: root.id, label: root.label }));

    // Snapshot values, not references to workspace objects that may change during realpath.
    const { id: rootId, fsPath: rootFsPath } = chosen;
    const current = () => versionAtStart === this.bindingVersion && this.checkProject(this.readWorkspace().key);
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

    // Resolve an implicit root lazily. Never create directories in an untrusted
    // workspace or fall back from a broken explicit configuration.
    let dataRoot = workspace.dataRoot;
    if (dataRoot === undefined) {
      let candidate: string | undefined;
      try {
        candidate = this.defaultDataRoot ?? await this.deps.resolveDefaultDataRoot?.();
      } catch {
        // Report the same path-free error as a failed storage open.
      }
      if (!current()) return changed();
      // A newer lookup may have pinned the default while this request was awaiting storage.
      dataRoot = this.defaultDataRoot ??= candidate;
      if (!dataRoot) {
        const error: CollabError = { code: 'STORAGE_IO', message: '无法初始化本地协作目录，请检查存储权限。' };
        return { ok: false, context: { status: 'unavailable', roots: options, selectedRootId: rootId,
          projectLabel: chosen.label, error }, error };
      }
    }

    if (this.activeProject &&
      this.activeProject.projectId === identity.projectId &&
      this.activeProject.dataRoot === dataRoot &&
      this.activeProject.rootId === rootId &&
      this.activeProject.rootFsPath === rootFsPath &&
      this.activeProject.connection.isActive()) {
      return { ok: true, active: this.activeProject, roots: options };
    }

    if (!this.checkProject(key, identity.projectId)) return changed();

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
        if (this.lastBoundProjectId) this.activeProject = undefined;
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
    this.lastBoundProjectId = identity.projectId;
    opened.data.invalidated.addEventListener('abort', () => {
      if (this.activeProject?.connection !== opened.data) return;
      this.pullStarts.clear();
      this.pulls.clear('invalidated');
    }, { once: true });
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
