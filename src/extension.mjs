import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readUsageSnapshot, resolveDataDirectory } from './provider.mjs';
import { getWebviewHtml } from './webview.mjs';

const VIEW_ID = 'extensor.overview';

class UsageViewProvider {
  constructor(context) {
    this.context = context;
    this.view = null;
    this.refreshing = false;
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 85);
    this.status.command = 'extensor.openDashboard';
    this.status.name = 'Extensor';
    this.status.text = '$(graph) Extensor';
    this.status.show();
    this.timer = null;
    this.watchers = [];
    this.configureRefreshTimer();
    this.configureWatchers();
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    for (const watcher of this.watchers) watcher.dispose();
    this.status.dispose();
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    const nonce = randomBytes(16).toString('base64');
    view.webview.html = getWebviewHtml(nonce);
    view.webview.onDidReceiveMessage(async message => {
      if (message?.type === 'ready' || message?.type === 'refresh') {
        await this.refresh(message.type === 'refresh');
      } else if (message?.type === 'openSettings') {
        await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:revcol.extensor');
      }
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) void this.refresh(false);
    });
    void this.refresh(false);
  }

  config() {
    return vscode.workspace.getConfiguration('extensor');
  }

  async refresh(force = false) {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      if (this.view?.visible) {
        void this.view.webview.postMessage({ type: 'loading', force });
      }
      await new Promise(resolve => setTimeout(resolve, 0));
      const config = this.config();
      const snapshot = readUsageSnapshot({
        dataDirectory: config.get('antigravityDataDir', ''),
        includeCli: config.get('includeCli', true),
        force
      });
      if (this.view) {
        void this.view.webview.postMessage({ type: 'snapshot', ...snapshot });
      }
      if (snapshot.ok) {
        this.status.text = `$(graph) ${compact(snapshot.data.totalRequests)} req / ${compact(snapshot.data.totalTokens)} tok`;
        this.status.tooltip = `Extensor: ${snapshot.dataDir}`;
      } else {
        this.status.text = '$(graph) Extensor: no data';
        this.status.tooltip = snapshot.message;
      }
    } finally {
      this.refreshing = false;
    }
  }

  configureRefreshTimer() {
    if (this.timer) clearInterval(this.timer);
    const minutes = Math.max(1, Math.min(60, Number(this.config().get('refreshIntervalMinutes', 5)) || 5));
    this.timer = setInterval(() => {
      if (this.view?.visible) void this.refresh(false);
    }, minutes * 60_000);
  }

  configureWatchers() {
    for (const watcher of this.watchers) watcher.dispose();
    this.watchers = [];
    const config = this.config();
    const dataDir = resolveDataDirectory(config.get('antigravityDataDir', ''));
    const roots = [join(dataDir, 'conversations')];
    if (config.get('includeCli', true)) roots.push(join(dataDir, '..', 'antigravity-cli', 'conversations'));
    for (const root of roots) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(root), '*.db')
      );
      const schedule = () => {
        if (this.view?.visible) void this.refresh(false);
      };
      watcher.onDidCreate(schedule);
      watcher.onDidChange(schedule);
      watcher.onDidDelete(schedule);
      this.watchers.push(watcher);
    }
  }

  reloadConfiguration() {
    this.configureRefreshTimer();
    this.configureWatchers();
    void this.refresh(false);
  }
}

function compact(value) {
  const number = Number(value) || 0;
  if (number < 1000) return String(number);
  if (number < 1e6) return (number / 1000).toFixed(number < 1e4 ? 1 : 0) + 'K';
  if (number < 1e9) return (number / 1e6).toFixed(number < 1e7 ? 1 : 0) + 'M';
  return (number / 1e9).toFixed(1) + 'B';
}

export function activate(context) {
  const provider = new UsageViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider),
    vscode.commands.registerCommand('extensor.refresh', () => provider.refresh(true)),
    vscode.commands.registerCommand('extensor.openDashboard', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.extensor');
      await provider.refresh(false);
    }),
    vscode.commands.registerCommand('extensor.configureDataDirectory', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', 'extensor.antigravityDataDir')),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('extensor')) provider.reloadConfiguration();
    }),
    provider
  );
}

export function deactivate() {}
