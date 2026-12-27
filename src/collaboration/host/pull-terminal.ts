import * as vscode from 'vscode';
import { openPullChannel } from '../adapters/context-mcp';
import type { NativeSource } from '../storage/store-bindings';
import type { ActiveProjectBinding } from './handlers';

export function openPullTerminal(active: ActiveProjectBinding, binding: NativeSource & { id: string },
  signal: AbortSignal, current: () => Promise<boolean>, onClose: () => void, owner: string | undefined,
  options: (env: Record<string, string>) => vscode.TerminalOptions) {
  let listener: vscode.Disposable | undefined;
  return openPullChannel({
    ...(binding.adapterId === 'claude-code' && { claudeRoot: active.rootFsPath }),
    connection: active.connection, bindingId: binding.id, threadId: binding.nativeSessionId, owner, signal, current,
    onClose() {
      listener?.dispose();
      onClose();
    },
    async launch(env, close) {
      const terminal = vscode.window.createTerminal(options(env));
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
