import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonical, currentUser } from '../adapters/codex-file';
import type { CompactCodex } from './compaction';
import { runCodexCompaction } from '../adapters/codex-app-server';
import { dialogLanguage, openPullTerminal } from './pull-terminal';
import type { NativeSource } from '../storage/store-bindings';
import type { ActiveProjectBinding } from './handlers';
import type { ProposalPrompt } from './pull-connections';
import { sanitizePreviewLabel } from './sanitize';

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

export function compactAvailable() {
  return vscode.extensions.getExtension('openai.chatgpt')?.packageJSON?.version === '26.1218.51550';
}

async function codexLaunch(binding: NativeSource) {
  const executable = localCodex();
  if (!executable || binding.environmentId !== 'local:win32' || binding.adapterId !== 'codex' || binding.nativeAgentId !== null ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(binding.nativeSessionId)) return;
  const home = canonical(await realpath(process.env.CODEX_HOME || join(homedir(), '.codex')));
  if (createHash('sha256').update(JSON.stringify([currentUser(), home])).digest('hex') !== binding.installationId) {
    return;
  }
  if (canonical(await realpath(executable)) !== canonical(executable)) return;
  return { executable, home };
}

export const compactCodex: CompactCodex = async (binding, target) => {
  if (!compactAvailable() || binding.nativeSessionId !== target.thread) return;
  const launch = await codexLaunch(binding);
  if (!launch || target.signal.aborted) return;
  const en = dialogLanguage() === 'en';
  const action = en ? 'Compact in Codex' : '在 Codex 中压缩';
  const title = en ? 'Let Codex compact this root session?' : '让 Codex 压缩这个根会话？';
  const expires = Date.now() + 90_000;
  const choice = await vscode.window.showWarningMessage(title, {
    modal: true, detail: (en ? [
      'Workspace ' + target.root, 'Thread ' + target.thread,
      'Close other terminals and windows using this thread first. Codex will resume it with its own account, model and network connection. This may incur charges and update session history.',
      'Extensor records only the local save time and compaction result. It sends no work notes or shared agreements to Codex. If the outcome is unclear, check the session in Codex first.'
    ] : [
      '工作区 ' + target.root, '线程 ' + target.thread,
      '请先关闭其他使用此线程的终端和窗口。Codex 会恢复该线程，使用自己的登录状态、模型和网络，可能产生费用并更新原生会话历史。',
      'Extensor 只记录本地保存时间和压缩结果，不向 Codex 发送工作笔记或共享约定。结果不明时请先核对原生会话。'
    ]).join('\n')
  }, action);
  if (choice !== action || Date.now() > expires) return false;
  if (target.signal.aborted || !compactAvailable()) return;
  const confirmed = await codexLaunch(binding);
  if (confirmed?.executable !== launch.executable || confirmed.home !== launch.home) return;
  return runCodexCompaction(launch.executable, launch.home, target);
};

export async function startCodexTerminal(relay: string, active: ActiveProjectBinding,
  binding: NativeSource & { id: string }, signal: AbortSignal, current: () => Promise<boolean>, onClose: () => void,
  owner?: string, prompt?: ProposalPrompt) {
  const launch = await codexLaunch(binding);
  if (!launch || signal.aborted) return false;
  const { executable, home } = launch;
  const en = dialogLanguage() === 'en';
  const action = prompt ? (en ? 'Proposals only' : '仅允许提案') : (en ? 'Open Codex terminal' : '打开 Codex 终端');
  const auto = en ? 'Proposals and auto-detection' : '提案并自动识别';
  const local = en ? 'Local detection only' : '仅本地识别';
  const title = prompt ? (en ? 'Allow this Codex root thread to pull approved updates and capture changes?'
    : '允许此 Codex 根线程拉取已批准的更新并整理约定？') :
    (en ? 'Allow this Codex root thread to read approved updates on demand?' : '允许此 Codex 根线程按需读取已批准的更新？');
  const scope = prompt && [sanitizePreviewLabel(prompt.groupName), sanitizePreviewLabel(prompt.sessionName),
    prompt.topics.join(', ')].join(' · ');
  const choice = await vscode.window.showWarningMessage(title, {
    modal: true, detail: (en ? [
      'Workspace ' + active.rootFsPath, 'Thread ' + binding.nativeSessionId,
      ...(scope ? [
        'Group, session and topics — ' + scope,
        'For up to 15 minutes, new rules, changes and retirements go to private review. Only proposal modes let Codex submit, revise or retract its own drafts. Nothing is published.',
        'Both detection modes read new entries in this thread’s local log while connected, even with the sidebar hidden. They check completed turns for explicit user decisions. Local detection adds no model requests or proposal tool. Stop pull ends access.'
      ] : []),
      'Stop using this thread in other windows first. The local Codex CLI will resume the thread and replace the previous connection for this profile.',
      'Codex uses its own account, network and history. Calling get_context may add approved content to the conversation and send it to the model.',
      'Tools are added for this launch only. Settings stay unchanged. Updates and receipts can continue while the sidebar is hidden. Close the terminal or select “Stop pull” to disconnect.'
    ] : [
      '工作区 ' + active.rootFsPath, '线程 ' + binding.nativeSessionId,
      ...(scope ? [
        '协作组、会话和主题　' + scope,
        '仅本次终端，最长 15 分钟。新增、变更和废止约定只生成私有候选。允许提案时，Codex 可更正或撤回本次提出的待审草案。不会自动发布。',
        '仅本地识别不增加模型请求，也不提供提案工具。两种识别方式都会读取此线程本机日志的新增部分，在回合完成后识别用户明确确认的变更。隐藏侧栏仍生效，停止拉取即可撤销。'
      ] : []),
      '将启动本机 Codex CLI 并恢复该线程，接替此档案的旧连接。请先停止其他窗口对同一线程的操作。',
      'Codex 会使用自己的登录状态、网络和历史记录。调用 get_context 后，已批准的内容可能进入对话并发往模型。',
      '仅为本次启动添加工具，不修改配置。连接建立后，隐藏侧栏仍可拉取和回执。关闭终端或选择「停止拉取」可断开连接。'
    ]).join('\n')
  }, ...(prompt ? [local, action, auto] : [action]));
  const detect = !!prompt && (choice === auto || choice === local);
  if ((!detect && choice !== action) || signal.aborted || !await current() || signal.aborted) return false;
  if (prompt) {
    const check = await codexLaunch(binding);
    if (check?.home !== home || check.executable !== executable || signal.aborted) return false;
  }
  const grant = await prompt?.approve(detect ? {
    home, ...(choice === local && { localOnly: true as const }),
    onInvalid() {
      void vscode.window.showWarningMessage(en
        ? 'Extensor stopped automatic detection. Check the thread and pairing. For large or ambiguous histories, reconnect with Proposals only.'
        : 'Extensor 已停止自动识别。请核对线程和绑定。历史目录过大或记录不唯一时，可重新连接并选「仅允许提案」。');
    }
  } : undefined);
  if (prompt && !grant) return false;
  return openPullTerminal(active, binding, signal, current, onClose, owner, env =>
    codexTerminalOptions(executable, active.rootFsPath, home, relay, binding.nativeSessionId, env), grant);
}
