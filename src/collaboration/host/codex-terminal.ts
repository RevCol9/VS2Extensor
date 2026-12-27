import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonical, currentUser } from '../adapters/codex-file';
import { openPullChannel } from '../adapters/context-mcp';
import type { NativeSource } from '../storage/store-bindings';
import type { ActiveProjectBinding } from './handlers';

function localCodex() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || vscode.env.remoteName ||
      !vscode.workspace.isTrusted) return;
  const installed = vscode.extensions.getExtension('openai.chatgpt');
  if (installed?.extensionUri.scheme === 'file') {
    return join(installed.extensionPath, 'bin', 'windows-x86_64', 'codex.exe');
  }
}

export async function codexAvailable() {
  const executable = localCodex();
  return !!executable && await realpath(executable).then(path => canonical(path) === canonical(executable), () => false);
}

export function codexTerminalOptions(executable: string, root: string, home: string, relay: string,
  threadId: string, env: Record<string, string>): vscode.TerminalOptions {
  const quote = JSON.stringify;
  const config = 'mcp_servers.extensor={command=' + quote(process.execPath) +
    ',args=[' + quote(relay) + '],cwd=' + quote(root) +
    ',env={ELECTRON_RUN_AS_NODE="1"},env_vars=["EXTENSOR_PIPE","EXTENSOR_TICKET"]}';
  return {
    name: 'Extensor · Codex', cwd: root, shellPath: executable,
    shellArgs: ['-c', config, 'resume', threadId],
    env: { ...env, CODEX_HOME: home, NODE_OPTIONS: null, NODE_PATH: null },
    isTransient: true
  };
}

export async function startCodexTerminal(relay: string, active: ActiveProjectBinding,
  binding: NativeSource & { id: string }, signal: AbortSignal, current: () => Promise<boolean>, onClose: () => void,
  owner?: string) {
  const executable = localCodex();
  if (!executable || binding.environmentId !== 'local:win32' || binding.adapterId !== 'codex' || binding.nativeAgentId !== null ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(binding.nativeSessionId)) return false;
  const home = canonical(await realpath(process.env.CODEX_HOME || join(homedir(), '.codex')));
  if (createHash('sha256').update(JSON.stringify([currentUser(), home])).digest('hex') !== binding.installationId) {
    return false;
  }
  if (canonical(await realpath(executable)) !== canonical(executable) || signal.aborted) return false;
  const action = '打开 Codex 终端';
  const choice = await vscode.window.showWarningMessage('允许此 Codex 根线程按需读取已批准的更新？', {
    modal: true, detail: [
      '工作区 ' + active.rootFsPath, '线程 ' + binding.nativeSessionId,
      '将启动本机 Codex CLI 并恢复该线程，接替此档案的旧连接。请先停止其他窗口对同一线程的操作。',
      'Codex 会使用自己的登录状态、网络和历史记录。调用 get_context 后，已批准的内容可能进入对话并发往模型。',
      '仅为本次启动添加工具，不修改配置。连接建立后，隐藏侧栏仍可拉取和回执。关闭终端或选择「停止拉取」可断开连接。'
    ].join('\n')
  }, action);
  if (choice !== action || signal.aborted || !await current() || signal.aborted) return false;
  const root = active.rootFsPath;
  let listener: vscode.Disposable | undefined;
  return openPullChannel({
    connection: active.connection, bindingId: binding.id, threadId: binding.nativeSessionId, owner, signal, current,
    onClose() {
      listener?.dispose();
      onClose();
    },
    async launch(env, close) {
      const terminal = vscode.window.createTerminal(
        codexTerminalOptions(executable, root, home, relay, binding.nativeSessionId, env));
      const pid = Promise.resolve(terminal.processId).catch(() => undefined);
      if (signal.aborted || terminal.exitStatus) return;
      listener = vscode.window.onDidCloseTerminal(closed => {
        if (closed === terminal) close();
      });
      terminal.show();
      return pid;
    }
  });
}
