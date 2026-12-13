import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  resolveClaudeDataDirectory,
  resolveCodexDataDirectory,
  resolveDataDirectory
} from './provider';
import type {
  ExtensionToWebviewMessage,
  WebviewMessage
} from './shared/types';
import { ScanWorkerClient } from './worker/client';
import { RefreshQueue } from './worker/refresh-queue';
import { getWebviewHtml } from './webview.mjs';
import {
  isUsageScopeMode,
  type UsageScopeMode
} from './workspace/scope';

const VIEW_ID = 'extensor.overview';
const SCOPE_STATE_KEY = 'usageScopeOverride';

class UsageViewProvider implements vscode.Disposable {
  private readonly status: vscode.StatusBarItem;
  private readonly scanWorker: ScanWorkerClient;
  private readonly refreshQueue = new RefreshQueue<boolean>(
    (queued, incoming) => queued || incoming
  );
  private view: vscode.WebviewView | undefined;
  private webviewReady = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private watchers: vscode.FileSystemWatcher[] = [];
  private viewDisposables: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 85);
    this.status.command = 'extensor.openDashboard';
    this.status.name = 'Extensor';
    this.status.text = '$(graph) Extensor';
    this.status.show();
    this.scanWorker = new ScanWorkerClient(
      vscode.Uri.joinPath(context.extensionUri, 'dist', 'scan-worker.cjs').fsPath
    );
    this.configureRefreshTimer();
    this.configureWatchers();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    for (const watcher of this.watchers) watcher.dispose();
    for (const disposable of this.viewDisposables) disposable.dispose();
    this.scanWorker.dispose();
    this.status.dispose();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    for (const disposable of this.viewDisposables) disposable.dispose();
    this.view = view;
    this.webviewReady = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')]
    };
    const nonce = randomBytes(16).toString('base64');
    view.webview.html = getWebviewHtml(nonce);

    this.viewDisposables = [
      view.webview.onDidReceiveMessage((message: WebviewMessage) => {
        if (message?.type === 'ready') {
          this.webviewReady = true;
          void this.refresh(false);
        } else if (message?.type === 'refresh') {
          void this.refresh(message.type === 'refresh');
        } else if (message?.type === 'openSettings') {
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            '@ext:revcol.extensor'
          );
        } else if (message?.type === 'setScope' && isUsageScopeMode(message.scope)) {
          void this.setScope(message.scope);
        }
      }),
      view.onDidChangeVisibility(() => {
        if (view.visible && this.webviewReady) void this.refresh(false);
      }),
      view.onDidDispose(() => {
        if (this.view === view) {
          this.view = undefined;
          this.webviewReady = false;
        }
      })
    ];
  }

  private config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('extensor');
  }

  private async setScope(scope: UsageScopeMode): Promise<void> {
    await this.context.workspaceState.update(SCOPE_STATE_KEY, scope);
    await this.refresh(false);
  }

  private scope(): UsageScopeMode {
    const override = this.context.workspaceState.get<unknown>(SCOPE_STATE_KEY);
    if (isUsageScopeMode(override)) return override;
    const configured = this.config().get<unknown>('usageScope');
    return isUsageScopeMode(configured) ? configured : 'current';
  }

  async refresh(force = false): Promise<void> {
    await this.refreshQueue.request(
      force,
      nextForce => this.performRefresh(nextForce)
    );
  }

  refreshIfReady(force = false): void {
    if (this.webviewReady && this.view?.visible) void this.refresh(force);
  }

  private async performRefresh(force: boolean): Promise<void> {
    const view = this.view;
    if (view?.visible) {
      const message: ExtensionToWebviewMessage = { type: 'loading', force };
      void view.webview.postMessage(message);
    }

    const config = this.config();
    const snapshot = await this.scanWorker.scan({
      dataDirectory: config.get<string>('antigravityDataDir', ''),
      codexDataDirectory: config.get<string>('codexDataDir', ''),
      claudeDataDirectory: config.get<string>('claudeDataDir', ''),
      includeCli: config.get<boolean>('includeCli', true),
      includeCodex: config.get<boolean>('includeCodex', true),
      includeClaude: config.get<boolean>('includeClaude', true),
      force,
      scope: this.scope(),
      workspaceFolders: vscode.workspace.workspaceFolders?.map(
        folder => folder.uri.fsPath
      ) ?? []
    });

    if (this.view === view && view) {
      const message = { type: 'snapshot', ...snapshot } as ExtensionToWebviewMessage;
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
      this.status.tooltip = [
        `Extensor (${snapshot.scope})`,
        ...snapshot.providers.map(provider =>
          `${provider.label}: ${provider.status}` +
          `${provider.path ? ` - ${provider.path}` : ''}` +
          `${provider.message ? ` - ${provider.message}` : ''}`
        )
      ].join('\n');
    } else {
      this.status.text = '$(graph) Extensor: no data';
      this.status.tooltip = snapshot.message;
    }
  }

  private configureRefreshTimer(): void {
    if (this.timer) clearInterval(this.timer);
    const configured = this.config().get<number>('refreshIntervalMinutes', 5);
    const minutes = Math.max(1, Math.min(60, Number(configured) || 5));
    this.timer = setInterval(() => {
      if (this.webviewReady && this.view?.visible) void this.refresh(false);
    }, minutes * 60_000);
  }

  private configureWatchers(): void {
    for (const watcher of this.watchers) watcher.dispose();
    this.watchers = [];

    const config = this.config();
    const dataDir = resolveDataDirectory(
      config.get<string>('antigravityDataDir', '')
    );
    const roots = [join(dataDir, 'conversations')];
    if (config.get<boolean>('includeCli', true)) {
      roots.push(join(dataDir, '..', 'antigravity-cli', 'conversations'));
    }

    for (const root of roots) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(root), '*.db')
      );
      const schedule = (): void => {
        if (this.webviewReady && this.view?.visible) void this.refresh(false);
      };
      watcher.onDidCreate(schedule);
      watcher.onDidChange(schedule);
      watcher.onDidDelete(schedule);
      this.watchers.push(watcher);
    }

    if (config.get<boolean>('includeCodex', true)) {
      const codexSessions = join(
        resolveCodexDataDirectory(config.get<string>('codexDataDir', '')),
        'sessions'
      );
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(codexSessions), '**/*.jsonl')
      );
      const schedule = (): void => {
        if (this.webviewReady && this.view?.visible) void this.refresh(false);
      };
      watcher.onDidCreate(schedule);
      watcher.onDidChange(schedule);
      watcher.onDidDelete(schedule);
      this.watchers.push(watcher);
    }

    if (config.get<boolean>('includeClaude', true)) {
      const claudeProjects = join(
        resolveClaudeDataDirectory(config.get<string>('claudeDataDir', '')),
        'projects'
      );
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(claudeProjects), '**/*.jsonl')
      );
      const schedule = (): void => {
        if (this.webviewReady && this.view?.visible) void this.refresh(false);
      };
      watcher.onDidCreate(schedule);
      watcher.onDidChange(schedule);
      watcher.onDidDelete(schedule);
      this.watchers.push(watcher);
    }
  }

  reloadConfiguration(): void {
    this.configureRefreshTimer();
    this.configureWatchers();
    void this.refresh(false);
  }
}

function compact(value: number): string {
  const number = Number(value) || 0;
  if (number < 1000) return String(number);
  if (number < 1e6) return (number / 1000).toFixed(number < 1e4 ? 1 : 0) + 'K';
  if (number < 1e9) return (number / 1e6).toFixed(number < 1e7 ? 1 : 0) + 'M';
  return (number / 1e9).toFixed(1) + 'B';
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new UsageViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider),
    vscode.commands.registerCommand('extensor.refresh', () => provider.refresh(true)),
    vscode.commands.registerCommand('extensor.openDashboard', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.extensor');
      provider.refreshIfReady(false);
    }),
    vscode.commands.registerCommand('extensor.configureDataDirectory', () =>
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        'extensor.antigravityDataDir'
      )),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('extensor')) provider.reloadConfiguration();
    }),
    provider
  );
}

export function deactivate(): void {}
