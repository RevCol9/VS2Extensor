import * as vscode from 'vscode';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { threadId } from '../adapters/codex-file';
import { pairCodexFile } from '../adapters/local-pipe';
import type { ApprovePairing } from './pairing';

export function pairingDialog(worker: string): ApprovePairing {
  return async ({ name, sessionId, root, previous, revoke }, signal) => {
    if (vscode.env.remoteName || !vscode.workspace.isTrusted || signal.aborted) return;
    const home = process.env.CODEX_HOME || join(homedir(), '.codex');
    if (!revoke && (!isAbsolute(home) || /^[\\/]{2}/.test(home))) throw Error();
    let file: string | undefined;
    if (!revoke) {
      const selected = await vscode.window.showOpenDialog({
        title: '选择当前项目的 Codex 根会话文件', defaultUri: vscode.Uri.file(join(home, 'sessions')),
        filters: { 'Codex rollout': ['jsonl'] }, canSelectMany: false, canSelectFolders: false
      });
      if (signal.aborted || !selected) return;
      if (selected.length !== 1 || selected[0].scheme !== 'file' || selected[0].authority) throw Error();
      file = selected[0].fsPath;
      if (!threadId(file)) throw Error();
    }
    const action = revoke ? '解除绑定' : previous ? '替换绑定' : '确认绑定';
    const detail = [
      '项目 ' + root, '档案 ' + name + '  #' + sessionId,
      previous && '原线程 ' + previous,
      file && '目标线程 ' + threadId(file),
      previous && '原绑定立即失效。',
      file && '只核对所选文件的首条元数据。不会启动 Codex，也不授予记忆读取权限。'
    ].filter(Boolean).join('\n');
    const choice = await vscode.window.showWarningMessage('Extensor · ' + action, { modal: true, detail }, action);
    if (choice !== action || signal.aborted) return;
    if (!file) return 'revoke';
    const source = await pairCodexFile(worker, root, home, file, signal);
    if (!source) throw Error();
    return source;
  };
}
