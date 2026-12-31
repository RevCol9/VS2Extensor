import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { canonical } from '../adapters/codex-file';
import { claudeInstallation } from '../adapters/claude-file';
import type { OpenPull } from './pull-connections';
import { dialogLanguage, openPullTerminal } from './pull-terminal';
import { sanitizePreviewLabel } from './sanitize';

// Official @anthropic-ai/claude-code-win32-x64 2.1.358. Re-run the identity and
// delivery probes before accepting another build. Never search the workspace PATH.
const verifiedBuild = '3aa9da6362ba934b2fd096415918aab8281aa8c9d0fd03341477de9fbfaf5454';
export const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');

async function executable() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || vscode.env.remoteName ||
      !vscode.workspace.isTrusted) return;
  const configured = vscode.workspace.getConfiguration('extensor', null).inspect<string>('claudeExecutable')?.globalValue;
  const file = configured || join(homedir(), '.local', 'bin', 'claude.exe');
  if (!isAbsolute(file) || !/^[a-z]:[\\/]/i.test(file) || !/[\\/]claude\.exe$/i.test(file)) return;
  const path = await realpath(file);
  if (canonical(path) === canonical(file) && (await stat(path)).size === 328540832) return path;
}

export async function claudeAvailable() {
  return !!await executable().catch(() => undefined);
}

export async function verifiedClaude(file: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest('hex') === verifiedBuild;
}

export function claudeTerminalOptions(file: string, root: string, home: string, relay: string,
  session: string, env: Record<string, string>, allowProposals = false): vscode.TerminalOptions {
  const mcpServers = { extensor: { command: process.execPath, args: [relay, '--claude-mcp'],
    env: { ELECTRON_RUN_AS_NODE: '1' } } };
  const hook = { type: 'command', timeout: 4,
    command: 'ELECTRON_RUN_AS_NODE=1 "$EXTENSOR_NODE" "$EXTENSOR_RELAY" --claude-hook' };
  const matcher = allowProposals ? '^mcp__extensor__(get_context|acknowledge|propose_update)$' :
    '^mcp__extensor__(get_context|acknowledge)$';
  const hooks = { PreToolUse: [{ matcher, hooks: [hook] }] };
  return {
    name: 'Extensor · Claude Code', cwd: root, shellPath: file,
    shellArgs: ['--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers }),
      '--settings', JSON.stringify({ hooks }), '--resume', session],
    env: { ...env, CLAUDE_CONFIG_DIR: home, NODE_OPTIONS: null, NODE_PATH: null,
      EXTENSOR_NODE: process.execPath.replaceAll('\\', '/'), EXTENSOR_RELAY: relay.replaceAll('\\', '/') },
    isTransient: true
  };
}

export function claudeLauncher(relay: string): OpenPull {
  return async (active, binding, signal, current, onClose, owner, prompt) => {
    const file = await executable();
    const home = claudeHome();
    if (!file || binding.environmentId !== 'local:win32' || binding.adapterId !== 'claude-code' ||
        binding.nativeAgentId !== null || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(binding.nativeSessionId) ||
        signal.aborted) return false;
    const en = dialogLanguage() === 'en';
    const action = prompt ? (en ? 'Open and allow proposals' : '启动并允许提案') :
      (en ? 'Open Claude Code terminal' : '打开 Claude Code 终端');
    const title = prompt ? (en ? 'Allow this root session to pull approved updates and submit private proposals?'
      : '允许此根会话拉取已批准的更新，并提交私有候选？') :
      (en ? 'Allow this Claude Code root session to read approved updates on demand?'
        : '允许此 Claude Code 根会话按需读取已批准的更新？');
    const scope = prompt && [sanitizePreviewLabel(prompt.groupName), sanitizePreviewLabel(prompt.sessionName),
      prompt.topics.join(', ')].join(' · ');
    const choice = await vscode.window.showWarningMessage(title, {
      modal: true, detail: (en ? [
        'Workspace ' + active.rootFsPath, 'Session ' + binding.nativeSessionId, 'Executable ' + file,
        ...(scope ? [
          'Group, session and topics — ' + scope,
          'For up to 15 minutes this terminal can propose new rules, changes or retirements, and revise or retract its own pending drafts. Extensor does not read chat logs or publish proposals. Stop pull to revoke access.'
        ] : []),
        'Close other windows using this session first. Claude Code uses its own account, network and history. It may send the content it reads to the model.',
        'This launch loads only built-in services and Extensor MCP and checks the source of tool calls. Settings stay unchanged. Subagents cannot pull updates or acknowledge them directly.',
        'Continue only if you trust the local tool and this project. Select “Stop pull” or close the terminal to disconnect.'
      ] : [
        '工作区 ' + active.rootFsPath, '会话 ' + binding.nativeSessionId, '程序 ' + file,
        ...(scope ? [
          '协作组、会话和主题　' + scope,
          '仅本次终端，最多 15 分钟，可提议新增、变更或废止约定，也可更正或撤回本次提出的待审草案。Extensor 不读取聊天记录，不自动发布。停止拉取即可撤销授权。'
        ] : []),
        '请先关闭其他使用该会话的窗口。Claude Code 会使用自己的登录状态、网络和历史记录，读取的内容可能发往模型。',
        '本次启动只加载内置服务和 Extensor MCP，并临时核对工具调用来源。不会修改配置。子代理不能直接拉取或回执。',
        '仅在信任本机工具与项目时继续。停止拉取或关闭终端即可断开。'
      ]).join('\n')
    }, action);
    if (choice !== action || signal.aborted) return false;
    const [verified, installation] = await Promise.all([verifiedClaude(file, signal), claudeInstallation(home)]);
    if (!verified || installation !== binding.installationId || signal.aborted || await executable() !== file ||
        !await current() || claudeHome() !== home) return false;
    const grant = await prompt?.approve();
    if (prompt && !grant) return false;
    return openPullTerminal(active, binding, signal, current, onClose, owner, env =>
      claudeTerminalOptions(file, active.rootFsPath, home, relay, binding.nativeSessionId, env, !!grant), grant);
  };
}
