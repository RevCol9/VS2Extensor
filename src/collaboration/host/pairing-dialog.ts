import * as vscode from 'vscode';
import { basename, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { claudeAvailable, claudeHome } from './claude-terminal';
import { pairClaudeFile } from '../adapters/claude-file';
import { threadId } from '../adapters/codex-file';
import { discoverCodexSessions, pairCodexFile } from '../adapters/local-pipe';
import type { ApprovePairing } from './pairing';
import { dialogLanguage } from './pull-terminal';

type SessionChoice = vscode.QuickPickItem & { file?: string };

async function chooseSession(worker: string, root: string, home: string, previous: string | undefined,
  signal: AbortSignal, en: boolean): Promise<string | undefined> {
  const scan = new AbortController();
  const token = new vscode.CancellationTokenSource();
  const cancel = () => { scan.abort(); token.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  let choice: SessionChoice | undefined;
  try {
    const items = discoverCodexSessions(worker, root, home, scan.signal).catch(() => undefined).then(result => {
      const choices: SessionChoice[] = [];
      for (const { file, modifiedMs, source } of result?.candidates ?? []) {
        const id = threadId(file);
        if (!id) continue;
        choices.push({
          label: (source === 'vscode' ? 'VS Code' : 'Codex CLI') + ' · …' + id.slice(-12),
          description: (id === previous ? (en ? 'Currently paired · ' : '当前绑定 · ') : '') +
            (en ? 'File modified ' : '文件修改于 ') + new Date(modifiedMs).toLocaleString(en ? 'en' : undefined),
          file
        });
      }
      let detail: string;
      if (!result) {
        detail = en ? 'Discovery is unavailable. Choose a file or cancel to hand off manually.' : '自动查找不可用，仍可手选文件或取消后手工交接。';
      } else if (result.incomplete) {
        detail = en ? 'Only some records were checked. The list may be incomplete.' : '仅检查了部分记录，列表可能不完整。';
      } else if (choices.length) {
        detail = en ? 'Choose a rollout file in the local Codex sessions directory.' : '在本机 Codex 会话目录中选择 rollout 文件。';
      } else {
        detail = en ? 'No verifiable root sessions found for this project.' : '未找到当前项目的可核验根会话。';
      }
      choices.push({
        label: en ? '$(folder-opened) Choose a session file…' : '$(folder-opened) 手动选择会话文件…',
        alwaysShow: true, detail
      });
      return choices;
    });
    choice = await vscode.window.showQuickPick(items, {
      title: en ? 'Extensor · Choose a Codex root session for this project' : 'Extensor · 选择当前项目的 Codex 根会话',
      placeHolder: en ? 'Filter by thread suffix or source. File timestamps cannot tell you if a session is online.'
        : '按线程尾号或来源筛选。文件修改时间不代表在线状态。',
      matchOnDescription: true
    }, token.token);
  } finally {
    signal.removeEventListener('abort', cancel);
    scan.abort();
    token.dispose();
  }
  if (!choice || signal.aborted) return;
  if (choice.file) return choice.file;
  const selected = await vscode.window.showOpenDialog({
    title: en ? 'Choose a Codex root session file for this project' : '选择当前项目的 Codex 根会话文件',
    defaultUri: vscode.Uri.file(join(home, 'sessions')),
    filters: { 'Codex rollout': ['jsonl'] }, canSelectMany: false, canSelectFolders: false
  });
  if (!selected || signal.aborted) return;
  if (selected.length !== 1 || selected[0].scheme !== 'file' || selected[0].authority) throw Error();
  return selected[0].fsPath;
}

export function pairingDialog(worker: string): ApprovePairing {
  return async ({ name, sessionId, root, previous, revoke, adapterId }, signal) => {
    if (vscode.env.remoteName || !vscode.workspace.isTrusted || signal.aborted) return;
    const en = dialogLanguage() === 'en';
    const claude = adapterId === 'claude-code';
    const home = claude ? claudeHome() : process.env.CODEX_HOME || join(homedir(), '.codex');
    if (!revoke && (!isAbsolute(home) || /^[\\/]{2}/.test(home))) throw Error();
    let file: string | undefined;
    if (!revoke) {
      if (claude) {
        if (!await claudeAvailable() || signal.aborted) return;
        const choice = await vscode.window.showOpenDialog({
          title: en ? 'Choose a Claude Code root session file for this project' : '选择本项目的 Claude Code 根会话文件',
          defaultUri: vscode.Uri.file(join(home, 'projects')),
          filters: { 'Claude Code': ['jsonl'] }, canSelectMany: false, canSelectFolders: false
        });
        if (choice?.length !== 1 || choice[0].scheme !== 'file' || signal.aborted) return;
        file = choice[0].fsPath;
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.jsonl$/.test(basename(file))) throw Error();
      } else {
        file = await chooseSession(worker, root, home, previous, signal, en);
        if (!file || signal.aborted) return;
        if (!threadId(file)) throw Error();
      }
    }
    const action = en ? (revoke ? 'Unpair' : previous ? 'Replace pairing' : 'Confirm pairing')
      : revoke ? '解除绑定' : previous ? '替换绑定' : '确认绑定';
    const target = file && (claude ? basename(file, '.jsonl') : threadId(file));
    const detail = (en ? [
      'Project ' + root, 'Profile ' + name + '  #' + sessionId,
      previous && 'Previous thread ' + previous,
      file && 'Target thread ' + target,
      previous && 'The previous pairing will end immediately.',
      file && (claude ? 'Extensor checks only the root session metadata at the start of this file. Pairing does not start Claude Code or grant read access.'
        : 'Extensor will recheck the first metadata record after confirmation. Pairing does not start Codex or grant access to shared memory.')
    ] : [
      '项目 ' + root, '档案 ' + name + '  #' + sessionId,
      previous && '原线程 ' + previous,
      file && '目标线程 ' + target,
      previous && '原绑定立即失效。',
      file && (claude ? '只核对所选文件开头的根会话元数据。不会启动 Claude Code 或授予读取权限。' :
        '确认后将重新核对文件首条元数据。不会启动 Codex，也不授予记忆读取权限。')
    ]).filter(Boolean).join('\n');
    const choice = await vscode.window.showWarningMessage('Extensor · ' + action, { modal: true, detail }, action);
    if (choice !== action || signal.aborted) return;
    if (!file) return 'revoke';
    const source = claude ? await pairClaudeFile(root, home, file, signal) :
      await pairCodexFile(worker, root, home, file, signal);
    if (signal.aborted) return;
    if (!source) throw Error();
    return source;
  };
}
