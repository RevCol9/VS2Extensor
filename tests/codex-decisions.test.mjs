import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, link, mkdir, mkdtemp, open, realpath, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownWindowsFixture } from './fixtures/windows-owner.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { watchCodexDecisions } from '../src/collaboration/adapters/codex-decisions';
import { findRollouts } from '../src/collaboration/adapters/codex-discovery';
import { currentUser } from '../src/collaboration/adapters/codex-file';

/** @param {string} type @param {object} [fields] */
const event = (type, fields) => ({ type: 'event_msg', payload: { type, ...fields } });
/** @param {object[]} items */
const lines = (...items) => items.map(item => JSON.stringify(item) + '\n').join('');
/** @param {string} root @param {string} [text] @param {string} [id] */
function turn(root, text = '确认 model.box 从 xywh 改为 xyxy', id = String(randomUUID())) {
  const ids = { turn_id: id, root_turn_id: id };
  const start = event('task_started', { ...ids,
    turn_attribution: { ...ids, turn_trigger: 'user', parent_turn_id: null, initiating_agent_path: null }
  });
  const context = { type: 'turn_context', payload: { ...ids, cwd: root } };
  const message = event('user_message', { message: text, images: [], local_images: [], audio: [], local_audio: [], text_elements: [] });
  const end = event('task_complete', { ...ids, last_agent_message: 'Assistant text is never authoritative' });
  return { id, ids, start, context, message, end, text, full: lines(start, context, message, end) };
}

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const scratch = join(await realpath(fileURLToPath(new URL('..', import.meta.url))), '.vscode-test');
  await mkdir(scratch, { recursive: true });
  assert.equal(await realpath(scratch), scratch);
  const dir = await mkdtemp(join(scratch, 'extensor-decisions-'));
  const root = join(dir, 'workspace');
  const home = join(dir, 'home');
  const threadId = randomUUID();
  const file = join(home, 'sessions', '2026', '12', '30', 'rollout-2026-12-30T00-00-00-' + threadId + '.jsonl');
  const header = { type: 'session_meta', payload: { source: 'cli', id: threadId, cwd: root } };
  const clock = new AbortController();
  t.after(async () => {
    clock.abort();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  await Promise.all([mkdir(root), mkdir(dirname(file), { recursive: true })]);
  await writeFile(file, lines(header) + turn(root, 'Earlier decision').full);
  await ownWindowsFixture(dir, [root, file]);
  /** @type {string[][]} */
  const seen = [];
  let invalid = 0;
  const options = {
    file, home, root, threadId, signal: clock.signal, expiresAtMs: Date.now() + 60_000,
    current: async () => true,
    onTurn: async (/** @type {string} */ id, /** @type {string} */ text) => { seen.push([id, text]); },
    onInvalid: () => { invalid++; }
  };
  return { options, clock, file, root, header, seen, invalid: () => invalid };
}

/** @param {()=>boolean} condition */
async function until(condition) {
  const signal = AbortSignal.timeout(8000);
  while (!condition()) await delay(10, undefined, { signal });
}

test('bound Codex lookup checks older directories for duplicate roots and supports cancellation', async t => {
  const { options: { home, root, threadId }, file, clock } = await fixture(t);
  const request = { action: /** @type {const} */ ('discover'), root, home, user: currentUser(), nonce: 'test' };
  const archive = join(home, 'sessions', '2025');
  for (const month of ['01', '02', '03', '04', '05']) {
    await Promise.all(Array.from({ length: 26 }, (_, day) =>
      mkdir(join(archive, month, String(day + 1).padStart(2, '0')), { recursive: true })));
  }
  const lookup = () => findRollouts(request, threadId, clock.signal);
  const first = await lookup();
  assert.equal(first?.incomplete, false);
  assert.equal(first?.candidates.length, 1);
  assert.ok(file.endsWith(first.candidates[0].name));
  await writeFile(join(archive, '01', '01', 'rollout-2025-01-01T00-00-00-' + threadId + '.jsonl'), 'invalid');
  assert.deepEqual(await lookup(), { incomplete: false, candidates: [] });
  clock.abort();
  assert.deepEqual(await lookup(), { incomplete: true, candidates: [] });
});

test('interrupted, skipped and compacted turns break consecutive decision references', async t => {
  const { options, root, file, invalid } = await fixture(t);
  /** @type {number[]} */
  const sequence = [];
  const stop = await watchCodexDecisions({ ...options,
    async onTurn(_id, _text, index) { sequence.push(index); }
  });
  assert.ok(stop);
  const aborted = turn(root);
  const skipped = turn(root);
  await appendFile(file, turn(root).full + turn(root).full +
    lines(aborted.start, aborted.context, aborted.message, event('turn_aborted', aborted.ids)) + turn(root).full +
    lines(skipped.start, skipped.context, skipped.message, skipped.message, skipped.end) + turn(root).full +
    lines({ type: 'compacted' }) + turn(root).full);
  await until(() => sequence.length >= 5 || invalid() > 0);
  assert.deepEqual(sequence, [1, 2, 4, 6, 8]);
  stop();
});

test('M12 reads only complete new root turns, even across split UTF-8 writes, and never replays a turn', async t => {
  const { options, file, root, seen, invalid } = await fixture(t);
  const first = turn(root);
  const second = turn(root, 'Confirmed: api.limit from 10 to 20');
  let reads = 0;
  const stop = await watchCodexDecisions({ ...options, async beforeRead() { reads++; return true; } });
  assert.ok(stop);
  const split = Buffer.from(first.full);
  const boundary = split.indexOf(first.text) + 1;
  await appendFile(file, split.subarray(0, boundary));
  await until(() => reads > 0 || invalid() > 0);
  assert.deepEqual(seen, []);
  await appendFile(file, Buffer.concat([split.subarray(boundary), Buffer.from(first.full + second.full)]));
  await until(() => seen.length >= 2 || invalid() > 0);
  assert.deepEqual(seen, [[first.id, first.text], [second.id, second.text]]);
  assert.equal(invalid(), 0);
  stop();
  stop();
  await appendFile(file, turn(root).full);
  await delay(80);
  assert.equal(seen.length, 2);
});

test('M12 does not promote tool output, generated messages, ambiguous users or aborted and non-user turns', async t => {
  const { options, file, root, seen, invalid } = await fixture(t);
  const old = turn(root);
  await appendFile(file, lines(old.start, old.context));
  assert.ok(await watchCodexDecisions(options));
  let body = lines(old.message, old.end);
  const duplicate = turn(root);
  body += lines(duplicate.start, duplicate.context, duplicate.message, duplicate.message, duplicate.end);
  for (const middle of [
    event('agent_message', { message: 'assistant' }),
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'injected' }] } },
    event('user_message', { message: 'inline image', images: ['attachment'] }),
    event('user_message', { message: 'private', moderation: { moderated: true } }),
    event('user_message', { message: '<extensor-context>handoff</extensor-context>' }),
    event('user_message', { message: 'password=example' }),
    event('user_message', { message: 'x'.repeat(2049) }),
    event('user_message', { message: 'wrong turn', turn_id: 'other' })
  ]) {
    const x = turn(root);
    body += lines(x.start, x.context, middle, x.end);
  }
  for (const interrupt of [event('turn_aborted'), event('error'), { type: 'compacted' }]) {
    const x = turn(root);
    body += lines(x.start, x.context, x.message, interrupt, x.end);
  }
  for (const trigger of ['exec', 'timer', 'unknown']) {
    const x = turn(root);
    body += lines(event('task_started', { ...x.ids, turn_attribution: { ...x.ids, turn_trigger: trigger } }),
      x.context, x.message, x.end);
  }
  const mismatch = turn(root);
  body += lines(mismatch.start, mismatch.context, mismatch.message, turn(root).end);
  const last = turn(root);
  body += last.full;
  await appendFile(file, body);
  await until(() => seen.length > 0 || invalid() > 0);
  assert.deepEqual(seen, [[last.id, last.text]]);
  assert.equal(invalid(), 0);
});

test('M12 accepts a bounded Codex TUI client_id without forwarding it', async t => {
  const { options, file, root, seen, invalid } = await fixture(t);
  assert.ok(await watchCodexDecisions(options));
  const valid = turn(root);
  let body = '';
  for (const client_id of [null, 7, {}, '', 'x'.repeat(257)]) {
    const x = turn(root);
    body += lines(x.start, x.context, event('user_message', { message: x.text, client_id }), x.end);
  }
  body += lines(valid.start, valid.context,
    event('user_message', { ...valid.message.payload, client_id: randomUUID() }), valid.end);
  await appendFile(file, body);
  await until(() => seen.length > 0 || invalid() > 0);
  assert.deepEqual(seen, [[valid.id, valid.text]]);
  assert.equal(invalid(), 0);
});

test('M12 refuses expired or excessive grants, ambiguous paths, hard links and forked transcripts', async t => {
  const { options, file, header, seen } = await fixture(t);
  for (const fields of [{ threadId: randomUUID() }, { root: options.home }, { expiresAtMs: Date.now() - 1 },
    { expiresAtMs: Date.now() + 16 * 60_000 }, { current: async () => false }, { signal: AbortSignal.abort() }]) {
    assert.equal(await watchCodexDecisions({ ...options, ...fields }), undefined);
  }
  const sibling = join(options.home, 'copy.jsonl');
  await link(file, sibling);
  assert.equal(await watchCodexDecisions(options), undefined);
  await rm(sibling);
  await writeFile(file, lines({ ...header, payload: { ...header.payload, forked_from_id: randomUUID() } }));
  assert.equal(await watchCodexDecisions(options), undefined);
  assert.deepEqual(seen, []);
});

test('M12 a disconnected terminal cannot leak queued input after a delayed ownership check', async t => {
  const { options, clock, file, root, seen, invalid } = await fixture(t);
  let checking = 0;
  /** @type {() => void} */
  let release = () => {};
  const blocked = new Promise(resolve => { release = () => resolve(true); });
  const beforeRead = async () => {
    if (++checking > 1) await blocked;
    return true;
  };
  assert.ok(await watchCodexDecisions({ ...options, beforeRead }));
  await appendFile(file, turn(root).full);
  await until(() => checking >= 2 || invalid() > 0);
  clock.abort();
  release();
  await delay(50);
  assert.deepEqual(seen, []);
  assert.equal(invalid(), 0);
});

test('M12 waits for the authenticated owner before parsing new lines and stops on a failed check', async t => {
  const { options, file, root, seen, invalid } = await fixture(t);
  let checks = 0;
  const stop = await watchCodexDecisions({ ...options, async beforeRead() { checks++; return false; } });
  assert.ok(stop);
  await appendFile(file, '{malformed}\n');
  await until(() => checks > 0);
  await appendFile(file, turn(root).full);
  await delay(80);
  assert.equal(checks, 1);
  assert.equal(invalid(), 1);
  assert.deepEqual(seen, []);
});

test('M12 reports a lost project before releasing an already parsed turn', async t => {
  const { options, file, root, seen, invalid } = await fixture(t);
  let checks = 0;
  assert.ok(await watchCodexDecisions({ ...options, async beforeRead() { return ++checks === 1; } }));
  await appendFile(file, turn(root).full);
  await until(() => invalid() > 0 || seen.length > 0);
  assert.equal(checks, 2);
  assert.equal(invalid(), 1);
  assert.deepEqual(seen, []);
});

for (const acrossBatches of [false, true]) {
  test('M12 rejects a changed user line outside the tail ' + (acrossBatches ? 'across batches' : 'at release'), async t => {
    const { options, file, root, seen, invalid } = await fixture(t);
    const x = turn(root, 'confirmed api.limit from 10 to 20');
    const tail = event('agent_message', { message: 'x'.repeat(512) });
    const first = turn(root);
    const prefix = (acrossBatches ? first.full : '') + lines(x.start, x.context);
    const position = (await stat(file)).size + Buffer.byteLength(prefix);
    const changed = event('user_message', { ...x.message.payload, message: 'confirmed api.limit from 10 to 30' });
    async function rewrite() {
      // Keep both the original boundary and the final 256 bytes intact. In
      // the two-batch case append the completion in the very same write.
      const replacement = Buffer.from(lines(changed, tail, x.end));
      const handle = await open(file, 'r+');
      try { await handle.write(replacement, 0, replacement.length, position); }
      finally { await handle.close(); }
    }
    let checks = 0;
    assert.ok(await watchCodexDecisions({ ...options, async beforeRead() {
      if (!acrossBatches && ++checks === 2) await rewrite();
      return true;
    } }));
    await appendFile(file, prefix + lines(x.message, tail) + (acrossBatches ? '' : lines(x.end)));
    if (acrossBatches) {
      await until(() => seen.length > 0 || invalid() > 0);
      assert.equal(invalid(), 0);
      await rewrite();
    }
    await until(() => invalid() > 0 || seen.length > Number(acrossBatches));
    assert.equal(invalid(), 1);
    assert.deepEqual(seen, acrossBatches ? [[first.id, first.text]] : []);
  });
}

for (const problem of ['truncated', 'replaced', 'rewritten', 'overwrite', 'project', 'identity',
  'fork', 'oversized', 'malformed', 'rollback']) {
  test('M12 stops before releasing text on Codex source change (' + problem + ')', async t => {
    const { options, file, root, header, seen, invalid } = await fixture(t);
    assert.ok(await watchCodexDecisions(options));
    const x = turn(root);
    switch (problem) {
      case 'truncated': await truncate(file, 0); break;
      case 'rollback': await appendFile(file, x.full + lines(event('thread_rolled_back'))); break;
      case 'overwrite': {
        const handle = await open(file, 'r+');
        try { await handle.write(Buffer.from('X'), 0, 1, 10); }
        finally { await handle.close(); }
        break;
      }
      case 'replaced':
        await rename(file, file + '.saved');
        await writeFile(file, lines(header) + x.full);
        break;
      case 'rewritten': await writeFile(file, lines(header) + turn(root, 'a'.repeat(300)).full + x.full); break;
      case 'project': await appendFile(file, x.full + lines({ type: 'turn_context', payload: { cwd: options.home } })); break;
      case 'identity': await appendFile(file, x.full + lines(event('user_message', { thread_id: randomUUID() }))); break;
      case 'fork': await appendFile(file, x.full + lines(header)); break;
      case 'oversized': await appendFile(file, 'a'.repeat(1024 * 1024 + 1)); break;
      case 'malformed': await appendFile(file, x.full + '{invalid}\n'); break;
    }
    await until(() => invalid() > 0);
    assert.deepEqual(seen, []);
    assert.equal(invalid(), 1);
  });
}
