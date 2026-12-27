import { randomUUID } from 'node:crypto';
import { link, lstat, open, unlink } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { isMemoryTransfer, maxTransferBytes, type MemoryTransfer } from '../storage/store-transfer';
import { failureResponse, mapFailure, successResponse } from './errors';
import type { ActiveProjectBinding, MemoryScope } from './handlers';
import type { CollabErrorCode, CollabResponseMessage, TransferRequest, TransferTarget } from './types';

export type PickMemoryFile = (direction: TransferTarget['direction']) => Promise<string | undefined>;

interface Ticket extends TransferTarget {
  id: string;
  binding: ActiveProjectBinding;
  revision: number;
  expires: number;
  document: MemoryTransfer;
}

export function isLocalJsonPath(path: string): boolean {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || extname(path).toLowerCase() !== '.json') return false;
  // A file URI can name a share, a device or an NTFS stream on an existing file.
  return process.platform !== 'win32' || (/^[a-z]:[\\/][^:]*$/i.test(path) &&
    !/[\\/](?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:[ .\\/]|$)/i.test(path));
}

async function readDocument(path: string): Promise<unknown> {
  if (!isLocalJsonPath(path) || !(await lstat(path)).isFile()) return;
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

// The generation object identifies a single preview through selection, approval and publication.
export class MemoryTransfers {
  private generation?: { viewId: string; requestId: string; ticket?: Ticket };

  constructor(
    private readonly now: () => number,
    private readonly newId: () => string,
    private readonly pick?: PickMemoryFile
  ) {}

  clear() {
    this.generation = undefined;
  }

  cancel(viewId: string, previewRequestId: string): void {
    if (this.generation?.viewId === viewId && this.generation.requestId === previewRequestId) {
      this.clear();
    }
  }

  async handle(
    request: TransferRequest, active: ActiveProjectBinding, scope: MemoryScope
  ): Promise<CollabResponseMessage> {
    const { requestId, viewId, expectedStateRevision: revision } = request;
    const { direction, groupId } = request.payload;
    const { connection, projectId } = active;
    const fail = (code: CollabErrorCode, message: string) => failureResponse(requestId, viewId, revision, { code, message });
    const stale = () => fail('PREVIEW_STALE', '预览已失效，请重新核对内容。');
    const cancelled = () => successResponse(requestId, viewId, revision, { cancelled: true });
    if (!this.pick) return fail('INVALID_STATE', '当前环境无法选择本地文件。');
    if (request.type === 'collab.previewMemoryTransfer') {
      this.generation = { viewId, requestId };
    }
    const generation = this.generation;
    if (!generation || generation.viewId !== viewId) return stale();
    const { ticket } = generation;
    const live = () => generation === this.generation && active.connection === connection &&
      active.projectId === projectId && connection.projectId === projectId && connection.isActive() && scope.isCurrent() &&
      (!ticket || (ticket.binding === active && ticket.expires > this.now()));
    // Resolve the workspace before the last database read. Recheck live() synchronously at each commit.
    const recheck = async () => {
      if (!live() || !await scope.sameProject() || !live()) return stale();
      const latest = await connection.query('getStateRevision');
      if (!latest.ok) return mapFailure(request, latest);
      if (latest.stateRevision !== revision) return stale();
    };
    try {
      if (request.type === 'collab.previewMemoryTransfer') {
        let document: MemoryTransfer | undefined;
        if (direction === 'import') {
          if (!live()) return stale();
          const path = await this.pick('import');
          if (!path) return cancelled();
          if (!live() || !await scope.sameProject() || !live()) return stale();
          const value = await readDocument(path);
          if (!isMemoryTransfer(value)) return fail('INVALID_INPUT', '请选择有效的本地 Extensor 记忆 JSON 文件（最大 512 KiB）。');
          document = value;
        }
        if (!live() || !await scope.sameProject() || !live()) return stale();
        const preview = await connection.query('previewMemoryTransfer', { groupId, expectedStateRevision: revision,
          ...(document && { document }) });
        if (!preview.ok) return mapFailure(request, preview);
        if (preview.stateRevision !== revision) return stale();
        const error = await recheck();
        if (error || !live()) return error ?? stale();
        const { conflicts, invalid, document: approved } = preview.data;
        if (!invalid && !conflicts.length && approved.items.length) {
          generation.ticket = { id: 'transfer-' + this.newId(), binding: active, groupId, direction, revision,
            expires: this.now() + 300_000, document: approved };
        }
        return successResponse(requestId, viewId, revision, {
          transfer: { ...preview.data, ...(generation.ticket && { previewId: generation.ticket.id }) }
        });
      }
      if (!ticket || request.payload.previewId !== ticket.id || ticket.binding !== active || ticket.groupId !== groupId ||
          ticket.direction !== direction || ticket.revision !== revision) return stale();
      generation.ticket = undefined; // Consume once, but allow cancellation until dispatch.
      if (!live()) return stale();
      const transferred = ticket.document.items.length;
      if (direction === 'import') {
        const error = await recheck();
        if (error || !live()) return error ?? stale();
        const result = await connection.mutate('importMemory', {
          groupId, expectedStateRevision: revision, document: ticket.document
        }, requestId);
        if (!result.ok) return mapFailure(request, result);
        return successResponse(requestId, viewId, result.stateRevision, { transferred });
      }
      const path = await this.pick('export');
      if (!path) return cancelled();
      if (!isLocalJsonPath(path)) return fail('INVALID_INPUT', '请选择本地目录中的新 .json 文件。');
      const json = JSON.stringify(ticket.document);
      if (Buffer.byteLength(json) > maxTransferBytes) return fail('INVALID_INPUT', '导出内容超过 512 KiB。');
      const error = await recheck();
      if (error || !live()) return error ?? stale();

      const temp = join(dirname(path), '.extensor-' + randomUUID() + '.tmp');
      const file = await open(temp, 'wx', 0o600);
      try {
        try {
          if (!live()) return stale();
          await file.writeFile(json);
        } finally {
          await file.close();
        }
        const changed = await recheck();
        if (changed || !live()) return changed ?? stale();
        // link publishes the complete file exclusively. Never fall back to a replacing rename.
        await link(temp, path);
        return successResponse(requestId, viewId, revision, { transferred });
      } finally {
        await unlink(temp);
      }
    } catch {
      return direction === 'import'
        ? fail('INVALID_INPUT', '读取失败，请检查文件权限、UTF-8 编码与 JSON 格式。')
        : fail('STORAGE_IO', '导出失败，请选择支持硬链接的可写本地目录和新文件名。不会覆盖已有文件。');
    }
  }
}
