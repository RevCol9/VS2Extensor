import * as vscode from 'vscode';
import type { HistoryConfirmation } from './history';

// Show control and direction marks explicitly so a path cannot silently appear
// identical to another one or insert a new label in the confirmation.
function visible(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f]/gu, char =>
    '[U+' + char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0') + ']');
}

export const historyDialogs = {
  async confirm(request: HistoryConfirmation): Promise<boolean> {
    const en = request.language === 'en';
    const lines = [(en ? 'Source project  ' : '来源项目　') + visible(request.source)];
    let action: string;
    if (request.action === 'open') {
      action = en ? 'Open in New Window' : '在新窗口打开';
      lines.push('', en
        ? 'VS Code will open this folder in a new window. Your current workspace will stay open.'
        : 'VS Code 将在新窗口打开此文件夹，当前工作区会保持打开。');
    } else if (request.action === 'preview') {
      action = en ? 'View Conversation' : '查看对话';
      lines.push((en ? 'Current project  ' : '当前项目　') + visible(request.target), '', en
        ? 'Allow previews of local conversations from this source project in the current project until you close or refresh the list or switch sources. This does not share conversations or add them to a group.'
        : '允许在当前项目预览此来源项目的本地对话。关闭或刷新列表、切换来源后需要重新确认。不会自动共享对话或将其加入协作组。');
    } else {
      const tool = { codex: 'Codex', 'claude-code': 'Claude Code', 'antigravity-app': 'Antigravity', agy: 'agy CLI' }[request.tool];
      action = request.previousGroup ? (en ? 'Move Session Profile' : '确认换组') : (en ? 'Link Session Profile' : '关联会话档案');
      lines.push(
        (en ? 'Target project  ' : '目标项目　') + visible(request.target),
        (en ? 'Target group  ' : '目标协作组　') + visible(request.group),
        (en ? 'Conversation  ' : '历史会话　') + tool + ' · ' + visible(request.title) + ' · ' + visible(request.identityLabel)
      );
      if (request.previousGroup) {
        lines.push((en ? 'Previous group  ' : '原协作组　') + visible(request.previousGroup), '', en
          ? 'The profile will leave its previous group and lose permissions for that group.'
          : '会话档案将退出原协作组，原组许可会被撤销。');
      } else {
        lines.push('', en ? 'Only the session profile will be linked.' : '只关联会话档案。');
      }
      lines.push(en ? 'The original conversation is not shared automatically. No read access is granted.'
        : '不会自动共享原始对话，也不会授予读取权限。');
    }
    const choice = await vscode.window.showWarningMessage('Extensor · ' + action, {
      modal: true, detail: lines.join('\n')
    }, action);
    return choice === action;
  },

  async openFolder(path: string): Promise<void> {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(path), { forceNewWindow: true });
  }
};
