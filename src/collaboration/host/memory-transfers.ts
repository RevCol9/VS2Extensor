import { lstat, open, writeFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { isMemoryTransfer, maxTransferBytes, type MemoryTransfer } from '../storage/store-transfer';
import { failureResponse, mapFailure, successResponse } from './errors';
import type { ActiveProjectBinding } from './handlers';
import type { CollabErrorCode, CollabResponseMessage, TransferRequest, TransferTarget } from './types';

export type PickMemoryFile = (direction: TransferTarget['direction']) => Promise<string | undefined>;

interface Ticket extends TransferTarget {
  id: string;
  projectId: string;
  viewId: string;
  revision: number;
  expires: number;
  document: MemoryTransfer;
}

async function readDocument(path: string): Promise<unknown> {
  if (extname(path).toLowerCase() !== '.json' || !(await lstat(path)).isFile()) return;
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxTransferBytes) return;
    // Bound the actual read too, even if a file grows while the picker is open.
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) return;
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, offset)));
  } finally {
    await file.close();
  }
}

// A view holds at most one approval. Neither document bytes nor paths come from Webview messages.
export class MemoryTransfers {
  private ticket?: Ticket;
  private generation = 0;

  constructor(
    private readonly now: () => number,
    private readonly newId: () => string,
    private readonly pick?: PickMemoryFile
  ) {}

  clear() {
    this.generation++;
    this.ticket = undefined;
  }

  async handle(
    request: TransferRequest, active: ActiveProjectBinding, current: () => Promise<boolean>
  ): Promise<CollabResponseMessage> {
    const { requestId, viewId, expectedStateRevision: revision } = request;
    const { direction, groupId } = request.payload;
    const { connection, projectId } = active;
    const fail = (code: CollabErrorCode, message: string) => failureResponse(requestId, viewId, revision, { code, message });
    const stale = () => fail('PREVIEW_STALE', '预览已失效，请重新核对内容。');
    const cancelled = () => successResponse(requestId, viewId, revision, { cancelled: true });
    if (!this.pick) return fail('INVALID_STATE', '当前环境无法选择本地文件。');
    const ticket = this.ticket;
    this.clear();
    const generation = this.generation;
    const valid = async () => await current() && generation === this.generation;
    try {
      if (request.type === 'collab.previewMemoryTransfer') {
        let document: MemoryTransfer | undefined;
        if (direction === 'import') {
          const path = await this.pick('import');
          if (!path) return cancelled();
          if (!await valid()) return stale();
          const value = await readDocument(path);
          if (!isMemoryTransfer(value)) return fail('INVALID_INPUT', '请选择有效的 Extensor 记忆 JSON 文件（最大 512 KiB）。');
          document = value;
        }
        if (!await valid()) return stale();
        const preview = await connection.query('previewMemoryTransfer', { groupId, expectedStateRevision: revision,
          ...(document && { document }) });
        if (!preview.ok) return mapFailure(request, preview);
        const latest = await connection.query('getStateRevision');
        if (!latest.ok) return mapFailure(request, latest);
        if (preview.stateRevision !== revision || latest.stateRevision !== revision || !await valid()) return stale();
        const { conflicts, invalid } = preview.data;
        const approved = preview.data.document;
        if (!invalid && !conflicts.length && approved.items.length) {
          this.ticket = { id: 'transfer-' + this.newId(), projectId, viewId, groupId, direction, revision,
            expires: this.now() + 300_000, document: approved };
        }
        return successResponse(requestId, viewId, revision, {
          transfer: { ...preview.data, ...(this.ticket && { previewId: this.ticket.id }) }
        });
      }
      if (!ticket || request.payload.previewId !== ticket.id || ticket.projectId !== projectId ||
          ticket.viewId !== viewId || ticket.groupId !== groupId || ticket.direction !== direction ||
          ticket.revision !== revision || ticket.expires <= this.now()) return stale();

      const transferred = ticket.document.items.length;
      if (direction === 'import') {
        if (!await valid() || ticket.expires <= this.now()) return stale();
        const result = await connection.mutate('importMemory', {
          groupId, expectedStateRevision: revision, document: ticket.document
        }, requestId);
        if (!result.ok) return mapFailure(request, result);
        return successResponse(requestId, viewId, result.stateRevision, { transferred });
      }
      const path = await this.pick('export');
      if (!path) return cancelled();
      if (extname(path).toLowerCase() !== '.json') return fail('INVALID_INPUT', '请保存为 .json 文件。');
      const latest = await connection.query('getStateRevision');
      if (!latest.ok) return mapFailure(request, latest);
      if (latest.stateRevision !== revision || !await valid() || ticket.expires <= this.now()) return stale();
      const json = JSON.stringify(ticket.document);
      if (Buffer.byteLength(json) > maxTransferBytes) return fail('INVALID_INPUT', '导出内容超过 512 KiB。');
      await writeFile(path, json, { flag: 'wx', mode: 0o600 });
      return successResponse(requestId, viewId, revision, { transferred });
    } catch {
      return direction === 'import'
        ? fail('INVALID_INPUT', '读取失败，请检查文件权限、UTF-8 编码与 JSON 格式。')
        : fail('STORAGE_IO', '导出失败，请选择可写目录中的新文件名。不会覆盖已有文件。');
    }
  }
}
