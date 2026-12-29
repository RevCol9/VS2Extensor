import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { findWorkspaceForPath } from '../../workspace/scope';
import type { HistoryScope } from './history';
import { canonical, codexIdentityIssue, rolloutIdentity } from './codex-file';
import { claudeHeaderRow } from './claude-file';
import { sameFileDevice } from './file-device';
import { redactCredentials } from '../host/sanitize';

export type HistoryMessage = { role: 'user' | 'assistant'; text: string };
export interface HistoryPage {
  messages: HistoryMessage[];
  next?: number;
  incomplete: boolean;
}

type Row = Record<string, unknown>;

export function local(value: string) {
  return isAbsolute(value) && !/^[\\/]{2}|[\\/]\.\.?(?:[\\/]|$)|[\x00-\x1f]/.test(value) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(value));
}

export function owned(info: BigIntStats) {
  return process.platform === 'win32' || (process.getuid && info.uid === BigInt(process.getuid()));
}

function fileVersion(info: BigIntStats) {
  if (!info.isFile() || !owned(info) || info.nlink !== 1n) throw Error();
  return [info.ino, info.ctimeNs, info.mtimeNs, info.size].join('.');
}

export function stamp(info: BigIntStats) {
  return info.dev + '.' + fileVersion(info);
}

export async function checkedFile<T>(item: { file: string; stamp: string }, signal: AbortSignal,
  read: (file: FileHandle, size: number) => Promise<T>) {
  const { file } = item;
  const current = async () => {
    signal.throwIfAborted();
    const info = await lstat(file, { bigint: true });
    if (stamp(info) !== item.stamp || canonical(await realpath(file)) !== file) throw Error();
    return info;
  };
  const before = await current();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (fileVersion(opened) !== fileVersion(before) || !await sameFileDevice(file, before.dev, opened.dev) ||
        canonical(await realpath(file)) !== file) throw Error();
    const result = await read(handle, Number(opened.size));
    await current();
    return result;
  } finally {
    await handle.close();
  }
}

export function group(cwd: string | undefined, scope: HistoryScope) {
  if (!cwd || !local(cwd)) return '';
  const folder = findWorkspaceForPath(cwd, scope.workspaceFolders);
  return canonical(folder?.path ?? cwd);
}

// A history excerpt may be published later. Mask even short assignments
// (such as CLI passwords) beyond the shared high-confidence credential rules.
const assignedSecret = /(\b(?:[\w-]{0,32}_)?(?:api[_-]?key|token|password|passwd|secret)|密码|密钥)(["']?[ \t]*[:=：][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi;
const argumentSecret = /(--(?:[\w-]{1,32}-)?(?:password|passwd|token|api[-_]?key|secret|auth)(?:[ \t]*=[ \t]*|[ \t]+))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi;
const authorization = /(\bauthorization["']?[ \t]*[:=][ \t]*["']?(?:(?:basic|bearer|token)[ \t]+)?)[^\s"',;]+/gi;
function privateText(text: string) {
  return redactCredentials(text).text
    .replace(authorization, '$1[redacted:credential]')
    .replace(argumentSecret, '$1[redacted:credential]')
    .replace(assignedSecret, '$1$2[redacted:credential]');
}

export function displayTitle(title: string, modifiedMs: number, tool: string) {
  const clean = privateText(title.length <= 4096 ? title : '')
    .replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  return clean.slice(0, 120) || tool + ' ' + new Date(modifiedMs).toISOString().slice(0, 10);
}

function object(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Only complete UTF-8 lines can attest to a session or be displayed. Keep a
// bounded carry even when a tool appends a large binary or unterminated row.
export async function* rows(handle: FileHandle, size: number, start: number, signal: AbortSignal, header = false) {
  const max = header ? 128 * 1024 : 4 * 1024 * 1024;
  const chunk = Buffer.alloc(header ? 4096 : 64 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = start;
  let carry: Buffer[] = [];
  for (let pos = start; pos < size;) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(chunk, 0, Math.min(size - pos, chunk.length), pos);
    if (!bytesRead) {
      if (header) return;
      throw Error();
    }
    const data = chunk.subarray(0, bytesRead);
    let index = 0;
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, index)) {
      if (pos + end - line > max) throw Error();
      const bytes = data.subarray(index, end);
      const value: unknown = JSON.parse(decoder.decode(carry.length ? Buffer.concat([...carry, bytes]) : bytes));
      if (!object(value)) throw Error();
      yield { row: value, offset: line };
      carry = [];
      index = end + 1;
      line = pos + index;
    }
    pos += bytesRead;
    if (pos - line > max) throw Error();
    if (index < bytesRead) carry.push(Buffer.from(data.subarray(index)));
  }
  if (!header && carry.length) throw Error();
}

interface HistoryHeader {
  cwd?: string;
  title: string;
  issue?: 'conflict' | 'unverified' | 'unsupported';
}

export async function historyHeader(handle: FileHandle, codex: boolean, id: string,
  signal: AbortSignal): Promise<HistoryHeader | undefined> {
  let count = 0;
  let title = '';
  for await (const { row } of rows(handle, 128 * 1024, 0, signal, true)) {
    if (codex) {
      const identity = rolloutIdentity(row, id);
      if (identity.issue || !object(row.payload)) return { title: '', issue: identity.issue };
      const name = row.payload.thread_name ?? row.payload.title;
      return { cwd: identity.cwd, title: typeof name === 'string' ? name : '' };
    }
    const cwd = claudeHeaderRow(row, id);
    if (cwd === false) {
      return { title: '', issue: row.sessionId != null && row.sessionId !== id ? 'conflict' : 'unverified' };
    }
    if (cwd) return { cwd, title };
    if (row.type === 'custom-title' && row.sessionId === id && typeof row.customTitle === 'string') {
      title = row.customTitle;
    }
    if (++count === 16) return;
  }
}

function visibleCodexMessage({ phase, moderation }: Row) {
  return (phase == null || phase === 'commentary' || phase === 'final_answer') &&
    (moderation == null || (object(moderation) && moderation.moderated === false));
}

function codexMessage(row: Row, id: string, cwd: string, offset: number): HistoryMessage | undefined {
  // Response items also contain IDE-injected instructions, tools and duplicate
  // messages. Only the user-facing event stream is a preview source.
  if (row.type === 'session_meta' && offset !== 0) throw Error();
  const p = row.payload;
  if (!object(p)) return;
  if (row.type === 'turn_context') {
    if (codexIdentityIssue(p, id) ||
        ('cwd' in p && (typeof p.cwd !== 'string' || !local(p.cwd) || canonical(p.cwd) !== cwd))) throw Error();
    return;
  }
  if (row.type !== 'event_msg') return;
  if (p.type === 'item_completed') {
    const item = p.item;
    if (!object(item) || (item.type !== 'UserMessage' && item.type !== 'AgentMessage')) return;
    if (p.thread_id !== id || codexIdentityIssue(p, id) || codexIdentityIssue(item, id)) throw Error();
    if (!visibleCodexMessage(p) || !visibleCodexMessage(item) || !Array.isArray(item.content)) return;
    const user = item.type === 'UserMessage';
    const parts: string[] = [];
    for (const part of item.content) {
      if (object(part) && part.type === (user ? 'text' : 'Text') && typeof part.text === 'string') parts.push(part.text);
    }
    // Native text parts are contiguous. Reassemble before masking credentials.
    if (parts.length) return { role: user ? 'user' : 'assistant', text: parts.join('') };
    return;
  }
  if (typeof p.message !== 'string') return;
  if (p.type !== 'user_message' && p.type !== 'agent_message') return;
  if (codexIdentityIssue(p, id)) throw Error();
  if (!visibleCodexMessage(p)) return;
  if (p.type === 'user_message') return { role: 'user', text: p.message };
  return { role: 'assistant', text: p.message };
}

const controlMessage = /<(?:local-command-[\w-]+|command-(?:name|args|message)|system-reminder|ide_[\w-]+|task-notification|tool_result|user-prompt-submit-hook)\b|^\s*\/[\w:-]+(?:\s|$)/i;

function claudeMessage(row: Row, id: string, cwd: string): HistoryMessage | undefined {
  const path = claudeHeaderRow(row, id);
  if (path !== undefined && path !== cwd) throw Error();
  const role = row.type;
  if ((role !== 'user' && role !== 'assistant') || row.isMeta || row.isCompactSummary || row.isTranscriptOnly ||
      row.isSynthetic || row.isApiErrorMessage || row.sourceToolAssistantUUID ||
      row.toolUseResult || !object(row.message) || ('role' in row.message && row.message.role !== role)) return;
  const content = row.message.content;
  const visible = (text: string) => role === 'assistant' || !controlMessage.test(text);
  if (typeof content === 'string') return visible(content) ? { role, text: content } : undefined;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (object(item) && item.type === 'text' && typeof item.text === 'string' && visible(item.text)) {
        parts.push(item.text);
      }
    }
    if (parts.length) return { role, text: parts.join('\n') };
  }
}

export function addMessage(page: HistoryPage, msg: HistoryMessage, offset: number): boolean {
  if (page.next !== undefined) return false;
  if (msg.text.length > 128 * 1024) {
    page.incomplete = true;
    return true;
  }
  let text = privateText(msg.text).replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  if (text.length > 8192) {
    text = text.slice(0, 8192).replace(/[\uD800-\uDBFF]$/, '') + '…';
    page.incomplete = true;
  }
  if (!text.trim()) {
    page.incomplete = true;
    return true;
  }
  const message = { role: msg.role, text };
  // The extension sends JSON. Control characters and quotes can otherwise
  // expand a page well beyond its size in memory.
  if (page.messages.length === 16 ||
      Buffer.byteLength(JSON.stringify([...page.messages, message])) > 32 * 1024) {
    page.next = offset;
    return false;
  }
  page.messages.push(message);
  return true;
}

export async function historyPage(handle: FileHandle, size: number, codex: boolean, id: string, cwd: string,
  start: number, signal: AbortSignal): Promise<HistoryPage> {
  const page: HistoryPage = { messages: [], incomplete: false };
  // A later turn can change workspace. On first selection check the whole
  // snapshot before disclosing even its first page. Keep no transcript cache.
  for await (const { row, offset } of rows(handle, size, start, signal)) {
    const msg = codex ? codexMessage(row, id, cwd, offset) : claudeMessage(row, id, cwd);
    if (msg?.text && !addMessage(page, msg, offset) && start) break;
  }
  if (!page.messages.length) page.incomplete = true;
  return page;
}
