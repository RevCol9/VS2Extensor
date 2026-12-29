import * as vscode from 'vscode';
import { claudeAvailable, claudeLauncher } from './collaboration/host/claude-terminal';
import { codexAvailable, compactAvailable, compactCodex, startCodexTerminal } from './collaboration/host/codex-terminal';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { resolveClaudeDataDirectory, resolveCliDataDirectory, resolveCodexDataDirectory, resolveDataDirectory } from './provider';
import { configuredCollaborationRoot, dashboardSettings } from './settings';
import { computeWorkspaceRootId } from './collaboration/domain/identity';
import { pairingDialog } from './collaboration/host/pairing-dialog';
import { historyDialogs } from './collaboration/host/history-dialog';
import { CollaborationHostController } from './collaboration/host/controller';
import { defaultCollaborationRoot } from './collaboration/host/data-root';
import { isCollabMessage } from './collaboration/host/protocol';
import { CollaborationWorkerClient } from './collaboration/storage/worker-client';
import type {
  CollabInitMessage,
  ExtensionToWebviewMessage,
  UsageSnapshotSuccess,
  WebviewMessage
} from './shared/types';
import { ScanWorkerClient } from './worker/client';
import { createLineDiagnosticsSink, safeRecord, type DiagnosticsSink } from './shared/diagnostics';
import { FileRefreshScheduler, RefreshQueue } from './worker/refresh-queue';
import { getWebviewHtml } from './webview.mjs';
import {
  isUsageScopeMode,
  type UsageScopeMode
} from './workspace/scope';

const VIEW_ID = 'extensor.overview';
const SCOPE_STATE_KEY = 'usageScopeOverride';
const COLLAB_ROOT_STATE_KEY = 'collaborationSelectedRootId';

class UsageViewProvider implements vscode.Disposable {
  private readonly status: vscode.StatusBarItem;
  private readonly scanWorker: ScanWorkerClient;
  private collab?: CollaborationHostController;
  private settings: ReturnType<typeof dashboardSettings>;
  private documentUsageEnabled?: boolean;
  private readonly refreshQueue = new RefreshQueue<number>();
  private pendingForce?: symbol;
  private view: vscode.WebviewView | undefined;
  private webviewReady = false;
  private revision = 0;
  private lastUsage?: UsageSnapshotSuccess;
  private usageDirty = false;
  private scanningRevision: number | undefined;
  private scopeOverride: UsageScopeMode | undefined;
  private readonly fileRefresh = new FileRefreshScheduler(() => this.refreshIfReady());
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private watchers: vscode.FileSystemWatcher[] = [];
  private viewDisposables: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext, private readonly diagnostics?: DiagnosticsSink) {
    this.settings = dashboardSettings(this.config(), vscode.env?.language);
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 85);
    this.status.command = 'extensor.openDashboard';
    this.status.name = 'Extensor';
    this.status.text = '$(graph) Extensor';
    if (this.settings.usageEnabled) this.status.show();
    this.scanWorker = new ScanWorkerClient(
      vscode.Uri.joinPath(context.extensionUri, 'dist', 'scan-worker.cjs').fsPath, diagnostics
    );
    if (this.settings.collaborationEnabled) this.collab = this.createCollaboration();
  }

  private createCollaboration(): CollaborationHostController {
    const { context, diagnostics } = this;
    const collabWorker = new CollaborationWorkerClient(
      vscode.Uri.joinPath(context.extensionUri, 'dist', 'collaboration-worker.cjs').fsPath, { diagnostics }
    );
    return new CollaborationHostController({
      diagnostics,
      workerClient: collabWorker,
      historyWorkerPath: vscode.Uri.joinPath(context.extensionUri, 'dist', 'pairing-worker.cjs').fsPath,
      historyDialogs,
      getHistoryHome: tool => {
        const { sources } = this.settings;
        if (tool === 'codex') return resolveCodexDataDirectory(sources.codexDataDirectory);
        if (tool === 'claude-code') return resolveClaudeDataDirectory(sources.claudeDataDirectory);
        const desktop = resolveDataDirectory(sources.dataDirectory);
        return tool === 'agy' ? resolveCliDataDirectory(desktop) : desktop;
      },
      pickMemoryFile: async direction => {
        const filters = { 'Extensor JSON': ['json'] };
        const uri = direction === 'import'
          ? (await vscode.window.showOpenDialog({
            title: this.settings.language === 'en' ? 'Preview shared memory import' : '预览导入共享记忆',
            canSelectMany: false, canSelectFolders: false, filters
          }))?.[0]
          : await vscode.window.showSaveDialog({
            title: this.settings.language === 'en' ? 'Export shared memory to a new file' : '导出共享记忆到新文件', filters
          });
        if (uri && uri.scheme !== 'file') throw new Error('A local file is required.');
        return uri?.fsPath;
      },
      approvePairing: pairingDialog(vscode.Uri.joinPath(context.extensionUri, 'dist', 'pairing-worker.cjs').fsPath),
      codexAvailable, claudeAvailable, compactAvailable, compactCodex,
      openClaudePull: claudeLauncher(vscode.Uri.joinPath(context.extensionUri, 'dist', 'context-mcp.cjs').fsPath),
      openPull: (active, binding, signal, current, closed, owner) => startCodexTerminal(
        vscode.Uri.joinPath(context.extensionUri, 'dist', 'context-mcp.cjs').fsPath, active, binding, signal, current, closed, owner),
      onPullStatus: message => {
        if (!this.disposed && this.webviewReady && this.collab?.viewId === message.viewId) {
          void this.view?.webview.postMessage(message);
        }
      },
      getWorkspaceState: () => this.readWorkspaceState(),
      onProjectChanged: () => this.postCollabInit(),
      getDataRoot: () => configuredCollaborationRoot(this.config()),
      resolveDefaultDataRoot: () => defaultCollaborationRoot(resolveDataDirectory(), context.globalStorageUri.fsPath),
      writeClipboard: async text => {
        if (!vscode.env?.clipboard?.writeText) {
          throw new Error('Clipboard unavailable.');
        }
        await vscode.env.clipboard.writeText(text);
      },
      getPersistedRootId: () => {
        const saved = this.context.workspaceState.get<unknown>(COLLAB_ROOT_STATE_KEY);
        return typeof saved === 'string' && saved ? saved : undefined;
      },
      setPersistedRootId: async rootId => {
        await this.context.workspaceState.update(COLLAB_ROOT_STATE_KEY, rootId);
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.invalidate();
    this.stopMonitoring();
    for (const disposable of this.viewDisposables) disposable.dispose();
    this.scanWorker.dispose();
    void this.collab?.dispose();
    this.status.dispose();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    for (const disposable of this.viewDisposables) disposable.dispose();
    if (this.collab?.viewId) this.collab.unbindView(this.collab.viewId);
    this.view = view;

    this.viewDisposables = [
      view.webview.onDidReceiveMessage((message: WebviewMessage) => {
        if (this.disposed || this.view !== view) return;
        const currentViewId = this.collab?.viewId;
        if (message?.type === 'ready') {
          this.webviewReady = true;
          if (this.documentUsageEnabled !== this.settings.usageEnabled) this.sendUsageMode();
          this.postCollabInit();
          this.resumeUsage();
        } else if (message?.type === 'refresh') {
          if (this.webviewReady && view.visible) void this.refreshAll();
        } else if (message?.type === 'openSettings') {
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            '@ext:revcol.extensor'
          );
        } else if (message?.type === 'setScope' && this.settings.usageEnabled && isUsageScopeMode(message.scope)) {
          void this.setScope(message.scope);
        } else if (this.webviewReady && currentViewId && isCollabMessage(message)) {
          void this.handleCollabMessage(view, currentViewId, message);
        }
      }),
      vscode.window.onDidChangeWindowState(event => {
        if (event.focused && this.view === view && this.webviewReady) void this.collab?.recheckPulls();
      }),
      view.onDidChangeVisibility(() => {
        if (view.visible) {
          this.resumeUsage();
        } else {
          // The document goes away, but a scan for the same workspace can finish.
          // Keep the watchers passive so a quick return can reuse the result.
          this.webviewReady = false;
          this.pauseTimer();
          if (this.scanningRevision !== this.revision) this.fileRefresh.cancel();
          if (this.view === view) this.collab?.bindView();
        }
      }),
      view.onDidDispose(() => {
        if (this.view === view) {
          this.invalidate();
          this.stopMonitoring();
          if (this.collab?.viewId) this.collab.unbindView(this.collab.viewId);
          const toDispose = this.viewDisposables;
          this.viewDisposables = [];
          for (const disposable of toDispose) disposable.dispose();
          this.view = undefined;
          this.webviewReady = false;
        }
      })
    ];
    // VS Code can render the current document when options change, before
    // the full sidebar arrives. Keep this initial document inert as well.
    view.webview.html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'">`;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')]
    };
    this.loadDocument(view);
  }

  private loadDocument(view: vscode.WebviewView): void {
    this.invalidate();
    this.stopMonitoring();
    this.webviewReady = false;
    const { language, usageEnabled, collaborationEnabled } = this.settings;
    this.collab?.bindView(undefined, language);
    this.documentUsageEnabled = usageEnabled;
    view.webview.html = getWebviewHtml(randomBytes(16).toString('base64'), { language, usageEnabled, collaborationEnabled });
  }

  private sendUsageMode(): void {
    if (!this.webviewReady || !this.view) return;
    const message: ExtensionToWebviewMessage = { type: 'usageEnabled', enabled: this.settings.usageEnabled };
    void this.view.webview.postMessage(message);
  }

  private readWorkspaceState() {
    const trusted = typeof vscode.workspace.isTrusted === 'boolean'
      ? vscode.workspace.isTrusted
      : true;
    const remoteName = typeof vscode.env?.remoteName === 'string' && vscode.env.remoteName
      ? `remote:${vscode.env.remoteName}`
      : 'local';
    const platform = process.platform === 'win32' ? 'win32' : 'posix';
    const folders = vscode.workspace.workspaceFolders ?? [];
    const roots = folders.map((folder, index) => {
      const scheme = folder.uri.scheme || 'file';
      return {
        id: computeWorkspaceRootId(scheme, folder.uri.fsPath, platform),
        label: folder.name || basename(folder.uri.fsPath) || `Root ${index + 1}`,
        fsPath: folder.uri.fsPath,
        scheme
      };
    });
    return {
      trusted,
      environmentId: `${remoteName}:${process.platform}`,
      roots
    };
  }

  private postCollabInit(context = this.collab?.describeContextSync()): void {
    const viewId = this.collab?.viewId;
    if (this.disposed || !this.view || !viewId || !context || !this.webviewReady) return;
    const init: CollabInitMessage = {
      protocol: 1,
      type: 'collab.init',
      viewId,
      context
    };
    void this.view.webview.postMessage(init);
  }

  private async handleCollabMessage(
    view: vscode.WebviewView,
    viewId: string,
    message: unknown
  ): Promise<void> {
    const response = await this.collab?.handleRawMessage(message);
    if (!response) return;
    if (this.disposed || this.view !== view || !this.webviewReady) return;
    if (this.collab?.viewId !== (response.nextViewId ?? viewId)) return;
    void view.webview.postMessage(response);
  }

  private invalidate(): void {
    this.revision++;
    this.scanWorker.cancel();
    this.fileRefresh.cancel();
  }

  private resetUsage(): void {
    this.invalidate();
    this.scanWorker.retainSources(this.scanOptions(false));
    this.lastUsage = undefined;
    this.status.text = '$(graph) Extensor';
    this.status.tooltip = undefined;
    if (this.settings.usageEnabled && this.view?.visible && this.webviewReady) {
      const message: ExtensionToWebviewMessage = { type: 'usageReset' };
      void this.view.webview.postMessage(message);
    }
  }

  workspaceChanged(): void {
    this.collab?.invalidateHistory();
    if (this.settings.usageEnabled) this.resetUsage();
    this.postCollabInit(this.collab?.invalidateEnvironment());
    this.refreshIfReady();
  }

  private config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('extensor', null);
  }

  private async setScope(scope: UsageScopeMode): Promise<void> {
    this.scopeOverride = scope;
    // Usage scope changes must stay isolated from collaboration state, previews, and unsaved drafts (U09).
    this.resetUsage();
    this.refreshIfReady();
    await this.context.workspaceState.update(SCOPE_STATE_KEY, scope);
  }

  private scope(): UsageScopeMode {
    const override = this.scopeOverride ?? this.context.workspaceState.get<unknown>(SCOPE_STATE_KEY);
    if (isUsageScopeMode(override)) return override;
    return this.settings.scope;
  }

  refreshAll(): Promise<void> {
    const viewId = this.collab?.viewId;
    if (!this.disposed && this.webviewReady && this.view?.visible && viewId) {
      const message: ExtensionToWebviewMessage = { protocol: 1, type: 'collab.refresh', viewId };
      void this.view.webview.postMessage(message);
    }
    return this.refresh(true);
  }

  private async refresh(force = false): Promise<void> {
    if (this.disposed || !this.settings.usageEnabled) return;
    // A reload can cancel a scan before the replacement document is ready.
    // Only a current scan may consume the manual request it started with.
    if (force) this.pendingForce = Symbol();
    await this.refreshQueue.request(this.revision, async revision => {
      if (revision !== this.revision) return;
      const manual = this.pendingForce;
      await this.performRefresh(manual !== undefined);
      if (revision === this.revision && manual === this.pendingForce) this.pendingForce = undefined;
    });
  }

  private refreshIfReady(): void {
    if (this.webviewReady && this.view?.visible && this.scanningRevision !== this.revision) {
      void this.refresh();
    }
  }

  private usageForToday(): UsageSnapshotSuccess | undefined {
    const last = this.lastUsage;
    return last && new Date(last.data.generatedAt).toDateString() === new Date().toDateString() ? last : undefined;
  }

  private resumeUsage(): void {
    // Visibility and the new document's ready message may arrive in either order.
    if (!this.settings.usageEnabled || !this.webviewReady || !this.view?.visible || this.timer !== undefined) return;
    const last = this.usageForToday();
    const { intervalMs } = this.settings;
    const age = last ? Date.now() - last.data.generatedAt : Infinity;
    const fresh = age >= 0 && age < intervalMs;
    this.startMonitoring(fresh ? intervalMs - age : intervalMs);
    if (last) {
      const message: ExtensionToWebviewMessage = { type: 'snapshot', ...last };
      void this.view.webview.postMessage(message);
      if (fresh && !this.usageDirty && !last.refreshFailure && !this.pendingForce) return;
    }
    if (this.scanningRevision === this.revision) {
      this.postLoading(this.pendingForce !== undefined);
    } else {
      this.refreshIfReady();
    }
  }

  private readonly scheduleFileRefresh = (): void => {
    if (!this.settings.usageEnabled) return;
    this.usageDirty = true;
    if (this.webviewReady && this.view?.visible) this.fileRefresh.changed();
  };

  private scanOptions(force: boolean) {
    return {
      ...this.settings.sources,
      force,
      scope: this.scope(),
      workspaceFolders: vscode.workspace.workspaceFolders?.map(
        folder => folder.uri.fsPath
      ) ?? []
    };
  }

  private postLoading(force: boolean): void {
    if (!this.view?.visible || !this.webviewReady) return;
    const message: ExtensionToWebviewMessage = { type: 'loading', force };
    void this.view.webview.postMessage(message);
  }

  private async performRefresh(force: boolean): Promise<void> {
    const view = this.view;
    if (this.disposed || (!force && (!view?.visible || !this.webviewReady))) return;
    this.usageDirty = false;
    this.fileRefresh.scanStarted();
    const revision = this.revision;
    this.scanningRevision = revision;
    this.postLoading(force);

    let snapshot = await this.scanWorker.scan(this.scanOptions(force));

    this.scanningRevision = undefined;
    if (revision !== this.revision) return;
    if (view?.visible && this.webviewReady) {
      // A write can arrive while hidden and the same scan can still be running on return.
      if (this.usageDirty) this.fileRefresh.changed();
      this.fileRefresh.scanFinished();
      this.startMonitoring();
    } else {
      this.fileRefresh.cancel();
    }
    if (!snapshot.ok || snapshot.providerFailures?.length) safeRecord(this.diagnostics, {
      stage: 'usage.refresh', operation: 'refresh', durationMs: snapshot.durationMs,
      code: snapshot.ok ? 'PROVIDER_FAILED' : snapshot.code,
      count: snapshot.ok ? snapshot.providerFailures?.length : undefined
    });
    // Only the host chooses the displayed snapshot. A crashed worker cannot
    // recompute relative ranges, so never reuse yesterday's aggregate here.
    const last = this.usageForToday();
    if (!snapshot.ok && snapshot.code.startsWith('WORKER_') && last) {
      snapshot = {
        ...last, refreshFailure: snapshot.message, durationMs: snapshot.durationMs,
        providers: last.providers.map(provider => ({
          ...provider, stale: provider.stale || provider.lastSuccessAtMs !== undefined, status: 'error'
        }))
      };
    }
    this.lastUsage = snapshot.ok ? snapshot : undefined;
    if (view?.visible && this.webviewReady) {
      const message: ExtensionToWebviewMessage = { type: 'snapshot', ...snapshot };
      void view.webview.postMessage(message);
    }

    if (snapshot.ok) {
      const providerIssue = snapshot.providers.find(
        provider => provider.status !== 'ok'
      );
      const statusIcon = providerIssue?.status === 'error'
        ? '$(error)'
        : providerIssue
          ? '$(warning)'
          : '$(graph)';
      this.status.text = `${statusIcon} ${compact(snapshot.data.totalRequests)} req / ` +
        `${compact(snapshot.data.totalTokens)} tok`;
      const en = this.settings.language === 'en';
      this.status.tooltip = [
        `Extensor (${snapshot.scope})`,
        ...(snapshot.refreshFailure ? [snapshot.refreshFailure] : []),
        ...snapshot.providers.map(provider =>
          `${provider.label}: ${provider.status}` +
          (provider.stale ? (en ? ' · Stale, ' : ' · 已过期，') + (provider.lastSuccessAtMs === undefined
            ? (en ? 'last complete read unknown' : '上次完整读取时间未知')
            : (en ? 'last success ' : '上次成功 ') + new Date(provider.lastSuccessAtMs).toLocaleString()) : '') +
          `${provider.path ? ` - ${provider.path}` : ''}` +
          `${provider.message ? ` - ${provider.message}` : ''}`
        )
      ].join('\n');
    } else {
      this.status.text = '$(graph) Extensor: no data';
      this.status.tooltip = snapshot.message;
    }
  }

  private pauseTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private stopMonitoring(): void {
    this.pauseTimer();
    if (this.watchers.length) this.usageDirty = true;
    for (const watcher of this.watchers) watcher.dispose();
    this.watchers = [];
  }

  private startMonitoring(delay = this.settings.intervalMs): void {
    if (!this.settings.usageEnabled || !this.webviewReady || !this.view?.visible) return;
    this.pauseTimer();
    this.timer = setTimeout(() => this.refreshIfReady(), delay);
    if (this.watchers.length) return;
    for (const { root, pattern } of this.settings.targets) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(root), pattern)
      );
      watcher.onDidCreate(this.scheduleFileRefresh);
      watcher.onDidChange(this.scheduleFileRefresh);
      watcher.onDidDelete(this.scheduleFileRefresh);
      this.watchers.push(watcher);
    }
  }

  reloadConfiguration(event: vscode.ConfigurationChangeEvent): void {
    if (this.disposed) return;
    const previous = this.settings;
    const config = this.config();
    const next = dashboardSettings(config, vscode.env?.language);
    this.settings = next;
    const changeCollaboration = previous.collaborationEnabled !== next.collaborationEnabled;
    const changeUsage = previous.usageEnabled !== next.usageEnabled;
    const reloadPage = changeCollaboration || previous.language !== next.language;

    if (changeCollaboration) {
      // dispose() revokes the old view and pending permissions before its first await.
      void this.collab?.dispose();
      this.collab = next.collaborationEnabled ? this.createCollaboration() : undefined;
    }
    if (changeUsage) {
      if (next.usageEnabled) this.status.show();
      else {
        this.pendingForce = undefined;
        this.status.hide();
      }
      if (!reloadPage) this.sendUsageMode();
    }
    if (reloadPage && this.view) this.loadDocument(this.view);

    // Desktop and CLI can use the same directory but attribute usage differently.
    if (changeUsage || previous.scope !== next.scope ||
        previous.sources.includeAntigravity !== next.sources.includeAntigravity ||
        JSON.stringify(previous.targets) !== JSON.stringify(next.targets)) {
      this.stopMonitoring();
      this.resetUsage();
      this.startMonitoring();
      this.refreshIfReady();
    } else if (previous.intervalMs !== next.intervalMs) {
      this.startMonitoring();
    }
    const customRoot = config.get<unknown>('collaborationDataDir', '');
    const historyChanged = previous.sources.codexDataDirectory !== next.sources.codexDataDirectory ||
      previous.sources.claudeDataDirectory !== next.sources.claudeDataDirectory ||
      previous.sources.dataDirectory !== next.sources.dataDirectory;
    if (!reloadPage && this.collab && ((historyChanged && this.collab.invalidateHistory()) ||
        event.affectsConfiguration('extensor.collaborationDataDir') ||
        (event.affectsConfiguration('extensor.antigravityDataDir') && typeof customRoot === 'string' && !customRoot.trim()))) {
      this.postCollabInit(this.collab.invalidateEnvironment());
    }
  }
}

function compact(value: number): string {
  const number = Number(value) || 0;
  if (number < 1000) return String(number);
  if (number < 1e6) return (number / 1000).toFixed(number < 1e4 ? 1 : 0) + 'K';
  if (number < 1e9) return (number / 1e6).toFixed(number < 1e7 ? 1 : 0) + 'M';
  return (number / 1e9).toFixed(1) + 'B';
}

export function activate(context: vscode.ExtensionContext, options: { diagnostics?: DiagnosticsSink } = {}): void {
  let diagnostics = options.diagnostics;
  if (!diagnostics && vscode.window.createOutputChannel) {
    const output = vscode.window.createOutputChannel('Extensor');
    context.subscriptions.push(output);
    diagnostics = createLineDiagnosticsSink(line => output.appendLine(line));
  }
  const provider = new UsageViewProvider(context, diagnostics);
  const disposables: vscode.Disposable[] = [
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider),
    vscode.commands.registerCommand('extensor.refresh', () => provider.refreshAll()),
    vscode.commands.registerCommand('extensor.openDashboard', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.extensor');
    }),
    vscode.commands.registerCommand('extensor.configureDataDirectory', () =>
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        'extensor.antigravityDataDir'
      )),
    vscode.workspace.onDidChangeWorkspaceFolders(() => provider.workspaceChanged()),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('extensor')) {
        provider.reloadConfiguration(event);
      }
    }),
    provider
  ];
  if (typeof vscode.workspace.onDidGrantWorkspaceTrust === 'function') {
    disposables.push(vscode.workspace.onDidGrantWorkspaceTrust(() => provider.workspaceChanged()));
  }
  context.subscriptions.push(...disposables);
}

export function deactivate(): void {}
