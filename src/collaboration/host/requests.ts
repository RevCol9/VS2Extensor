import { createHash } from 'node:crypto';
import { failureResponse } from './errors';
import type { CollabRequest, CollabResponseMessage } from './types';

// Persistent IDs survive a lost reply and a new host process. Preview IDs stay random.
export function resourceId(
  prefix: 'grp' | 'ses' | 'mem' | 'rst',
  projectId: string,
  request: CollabRequest
): string {
  const previewId = 'previewId' in request.payload ? request.payload.previewId : undefined;
  const key = JSON.stringify([projectId, request.type, request.requestId, previewId]);
  return prefix + '-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
}

type CopyRequest = Extract<CollabRequest, { type: 'collab.copy' | 'collab.copyRestore' | 'collab.executeHandoff' }>;

interface CopyEntry {
  type: CopyRequest['type'];
  previewId: string;
  result: Promise<CollabResponseMessage>;
  expiresAt: number;
}

// Clipboard writes cannot participate in the SQLite transaction. Keep only responses,
// never preview text, for the current view and project.
export class ClipboardRequests {
  private readonly entries = new Map<string, CopyEntry>();

  constructor(private readonly now: () => number) {}

  clear(): void {
    this.entries.clear();
  }

  async run(request: CopyRequest, execute: () => Promise<CollabResponseMessage>): Promise<CollabResponseMessage> {
    const { requestId, viewId, type, payload: { previewId } } = request;
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id);
    }
    const prior = this.entries.get(requestId);
    if (prior) {
      if (prior.type === type && prior.previewId === previewId) return prior.result;
      return failureResponse(requestId, viewId, 0, {
        code: 'IDEMPOTENCY_MISMATCH', message: '同一请求标识不能用于不同的复制操作。'
      });
    }
    if (this.entries.size >= 48) {
      const oldest = [...this.entries].find(([, entry]) => Number.isFinite(entry.expiresAt));
      if (!oldest) return failureResponse(requestId, viewId, 0, {
        code: 'INVALID_STATE', message: '请等待正在进行的复制操作完成。'
      });
      this.entries.delete(oldest[0]);
    }
    const entry = { type, previewId, result: execute(), expiresAt: Infinity };
    this.entries.set(requestId, entry);
    try {
      const response = await entry.result;
      if (response.ok || response.error.clipboardWritten) entry.expiresAt = this.now() + 5 * 60 * 1000;
      return response;
    } finally {
      if (entry.expiresAt === Infinity && this.entries.get(requestId) === entry) this.entries.delete(requestId);
    }
  }
}
