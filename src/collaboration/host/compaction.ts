import { beforeCompaction } from '../adapters/precompact';
import { createRestoreAdapter } from '../adapters/restore';
import type { CompactTarget } from '../adapters/codex-app-server';
import type { NativeSource } from '../storage/store-bindings';
import type { ActiveProjectBinding } from './handlers';
import { failureResponse, successResponse } from './errors';
import type { CollabRequest } from './types';

export type CompactCodex = (binding: NativeSource, target: CompactTarget) =>
  Promise<string | undefined | false>;

type Request = Extract<CollabRequest, { type: 'collab.compactCodex' }>;

// The Webview can ask to show the native confirmation, never assert a compaction.
// The approval is valid only for this view, project, binding and displayed revision.
export async function compactSession(request: Request, active: ActiveProjectBinding,
  run: CompactCodex, signal: AbortSignal, current: () => Promise<boolean>) {
  const { requestId, viewId, expectedStateRevision, payload: { sessionId } } = request;
  const { connection, rootFsPath: root } = active;
  const fail = (message: string) => failureResponse(requestId, viewId, 0, { code: 'INVALID_STATE', message });
  const unknown = () => failureResponse(requestId, viewId, 0, {
    code: 'OUTCOME_UNKNOWN', outcome: 'unknown', message: '无法确认压缩结果，请先核对 Codex 中的进度。'
  });
  const live = () => !signal.aborted && connection.isActive();
  try {
    const result = await connection.query('getBinding', { sessionId });
    if (!result.ok || !result.data || result.stateRevision !== expectedStateRevision || !live() ||
        result.data.adapterId !== 'codex' || result.data.nativeAgentId !== null || result.data.environmentId !== 'local:win32') {
      return fail('请重新打开详情，核对当前 Codex 根会话。');
    }
    const { data: binding } = result;
    const { id: bindingId, nativeSessionId: thread } = binding;
    async function eligible(beforeLaunch: boolean) {
      if (!live() || !await current() || !live()) return false;
      const [owners, session] = await Promise.all([
        connection.query('getPullOwners', { bindingIds: [bindingId] }),
        connection.query('getSession', { sessionId })
      ]);
      return owners.ok && owners.data[0]?.id === bindingId && !owners.data[0].owner &&
        session.ok && session.data.mode !== 'paused' && live() &&
        (!beforeLaunch || (owners.stateRevision === expectedStateRevision && session.stateRevision === expectedStateRevision));
    }
    if (!await eligible(true)) return fail('请停止拉取、核对接收状态并重新打开详情。');
    const channel = { active, sessionId, bindingId, isCurrent: live };
    const identity = { cwd: root, session_id: thread, agent_id: null };
    let started: string | undefined;
    let checkpoint: Promise<string | undefined> | undefined;
    const item = await run(binding, {
      root, thread, signal, current: () => eligible(true),
      started(id) {
        if (checkpoint || !live()) return;
        started = id;
        checkpoint = beforeCompaction(channel, { ...identity, hook_event_name: 'PreCompact' }, id);
      }
    });
    if (item === false) return fail('已取消本次压缩。');
    if (!item || !checkpoint || item !== started) return unknown();
    await checkpoint;
    if (!await eligible(false)) return unknown();
    const mode = await createRestoreAdapter(channel).handle({ ...identity, hook_event_name: 'PostCompact' }, item);
    if (mode !== 'manual' || !live()) return unknown();
    const revision = await connection.query('getStateRevision');
    if (revision.ok && live()) return successResponse(requestId, viewId, revision.stateRevision, null);
  } catch { /* Never reflect native errors, file paths or model output to the sidebar. */ }
  return unknown();
}
