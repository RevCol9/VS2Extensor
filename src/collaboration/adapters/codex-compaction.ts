import { asRecord } from '../../model/usage';
import { isOpaqueId } from '../storage/validation';

// One verified stdio thread/compact/start request. The RPC result and final turn
// contain no item ID, so only the paired contextCompaction notifications supply it.
export function createCodexCompaction(
  threadId: string,
  started: (itemId: string) => void,
  finished: (itemId: string | undefined) => void
): (message: unknown) => void {
  let turnId: string | undefined;
  let itemId: string | undefined;
  let itemCompleted = false;
  let done = false;

  function finish(id?: string) {
    done = true;
    finished(id);
  }

  return message => {
    if (done) return;
    const event = asRecord(message);
    if (!event || 'id' in event || 'result' in event || 'error' in event) return;
    const { method } = event;
    const params = asRecord(event.params);
    if (!params || params.threadId !== threadId || !isOpaqueId(threadId)) return;

    if (method === 'error') return finish();
    if (method === 'turn/started' || method === 'turn/completed') {
      const turn = asRecord(params.turn);
      if (!turn || !isOpaqueId(turn.id) || (turnId && turn.id !== turnId)) return finish();
      if (method === 'turn/completed') {
        const success = itemCompleted && turn.status === 'completed' && turn.error === null;
        return finish(success ? itemId : undefined);
      }
      if (turn.status !== 'inProgress' || turn.error != null) return finish();
      turnId = turn.id;
      return;
    }

    if (method !== 'item/started' && method !== 'item/completed') return;
    const item = asRecord(params.item);
    if (item?.type !== 'contextCompaction') return;
    if (!turnId || params.turnId !== turnId || !isOpaqueId(item.id) ||
        item.id === turnId || (itemId && item.id !== itemId)) return finish();
    if (method === 'item/completed') {
      if (!itemId) return finish();
      itemCompleted = true;
    } else if (!itemId) {
      itemId = item.id;
      started(itemId);
    }
  };
}
