import * as vscode from 'vscode';
import { displayLanguage } from '../../shared/language';
import { openPullChannel } from '../adapters/context-mcp';
import type { NativeSource } from '../storage/store-bindings';
import type { ActiveProjectBinding } from './handlers';
import type { ProposalGrant } from './pull-connections';

export function dialogLanguage() {
  const settings = vscode.workspace?.getConfiguration?.('extensor', null);
  return displayLanguage(settings?.get?.('language', 'zh-CN'), vscode.env?.language);
}

export function openPullTerminal(active: ActiveProjectBinding, binding: NativeSource & { id: string },
  signal: AbortSignal, current: () => Promise<boolean>, onClose: () => void, owner: string | undefined,
  options: (env: Record<string, string>) => vscode.TerminalOptions, proposalGrant?: ProposalGrant) {
  let listener: vscode.Disposable | undefined;
  let closed = false;
  return openPullChannel({
    ...(binding.adapterId === 'claude-code' && { claudeRoot: active.rootFsPath }),
    proposalGrant,
    connection: active.connection, bindingId: binding.id, threadId: binding.nativeSessionId, owner, signal, current,
    onClose() {
      closed = true;
      listener?.dispose();
      onClose();
    },
    async launch(env, close) {
      // Another window can revoke or re-pair even the same thread while the prompt or pipe opens.
      const check = await active.connection.query('getPullOwners', { bindingIds: [binding.id] });
      if (closed || signal.aborted || !active.connection.isActive() || !check.ok || check.data[0]?.id !== binding.id) return;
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
