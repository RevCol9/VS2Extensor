import { randomUUID } from 'node:crypto';

export const model = 'claude-sonnet-4-6';

/** @param {import('node:http').ServerResponse} res @param {{ type: string, id: string, name: string, input: object } | null} next */
export function respond(res, next) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  /** @param {string} type @param {object} [data] */
  function emit(type, data) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  }
  emit('message_start', { message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 0 } } });
  emit('content_block_start', { index: 0, content_block: next ? { ...next, input: {} } : { type: 'text', text: '' } });
  emit('content_block_delta', { index: 0, delta: next
    ? { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } : { type: 'text_delta', text: 'done' } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: next ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 10 } });
  emit('message_stop');
  res.end();
}
