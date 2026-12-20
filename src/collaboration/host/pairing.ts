import type { NativeSource } from '../storage/store-bindings';
import type { SessionRecord } from '../storage/types';
import type { WorkerQueryResult } from '../storage/worker-protocol';
import type { ActiveProjectBinding } from './handlers';
import type { CollabErrorCode, CollabRequest, CollabResponseMessage } from './types';
import { failureResponse, mapFailure, successResponse } from './errors';

type PairRequest = Extract<CollabRequest, { type: 'collab.pairSession' | 'collab.unpairSession' }>;
export type ApprovePairing = (target: {
  root: string;
  name: string;
  sessionId: string;
  previous?: string;
  revoke: boolean;
}, signal: AbortSignal) => Promise<NativeSource | 'revoke' | undefined>;

export class Pairing {
  private pending?: AbortController;

  clear() {
    this.pending?.abort();
    this.pending = undefined;
  }

  async change(request: PairRequest, active: ActiveProjectBinding, environmentId: string,
    approve: ApprovePairing | undefined, stillCurrent: () => Promise<boolean>): Promise<CollabResponseMessage> {
    const { requestId, viewId, expectedStateRevision, payload: { sessionId } } = request;
    const fail = (code: CollabErrorCode, message: string) => failureResponse(requestId, viewId, 0, { code, message });
    if (!approve || !environmentId.startsWith('local:')) {
      return fail('NOT_AUTHORIZED', '仅支持本机配对，请使用手动交接。');
    }
    if (this.pending) return fail('CONFLICT', '请先完成当前配对操作。');
    const controller = this.pending = new AbortController();
    const { signal } = controller;
    const expires = performance.now() + 90000;
    const timer = setTimeout(() => controller.abort(), 90000);
    const cancelled = () => fail('INVALID_STATE', '操作已取消或过期，请重新打开会话详情。');
    try {
      const { connection } = active;
      const session = await connection.query('getSession', { sessionId }) as WorkerQueryResult<SessionRecord>;
      if (!session.ok) return mapFailure(request, session);
      if (session.data.agent !== 'Codex') return fail('NOT_AUTHORIZED', '该工具暂时仅支持手动交接。');
      const binding = await connection.query('getBinding', { sessionId }) as
        WorkerQueryResult<(NativeSource & { id: string }) | undefined>;
      if (!binding.ok) return mapFailure(request, binding);
      if (session.stateRevision !== expectedStateRevision || binding.stateRevision !== expectedStateRevision) {
        return fail('REVISION_CONFLICT', '档案已变化，请重新打开详情。');
      }
      const prior = await connection.query('hasCommand', { commandId: requestId });
      if (!prior.ok) return mapFailure(request, prior);
      if (prior.data) return fail('CONFLICT', '请求已使用，请核对绑定状态。');
      const revoke = request.type === 'collab.unpairSession';
      if (revoke && !binding.data) return fail('INVALID_STATE', '该档案尚未绑定。');
      if (signal.aborted) return cancelled();
      const result = await Promise.race([
        approve({ name: session.data.name, sessionId, root: active.rootFsPath,
          previous: binding.data?.nativeSessionId, revoke }, signal),
        new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }))
      ]);
      if (!result || signal.aborted || !await stillCurrent() || !connection.isActive() ||
          signal.aborted || performance.now() >= expires) return cancelled();
      const base = { sessionId, expectedStateRevision };
      let saved;
      if (revoke && result === 'revoke' && binding.data) {
        saved = await connection.mutate('revokeBinding', { ...base, bindingId: binding.data.id }, requestId);
      } else if (!revoke && result !== 'revoke' && result.environmentId === environmentId &&
          result.adapterId === 'codex' && result.nativeAgentId === null) {
        saved = await connection.mutate('bindSession', { ...base, source: result }, requestId);
      } else {
        return fail('NOT_AUTHORIZED', '无法验证本机根会话，请使用手动交接。');
      }
      if (!saved.ok) return mapFailure(request, saved);
      if (saved.replayed) return fail('CONFLICT', '请求已使用，请核对绑定状态。');
      return successResponse(requestId, viewId, saved.stateRevision, { sessionId });
    } catch {
      return fail('NOT_AUTHORIZED', '未能核对该文件的来源、根会话或项目，请使用手动交接。');
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (this.pending === controller) this.pending = undefined;
    }
  }
}
