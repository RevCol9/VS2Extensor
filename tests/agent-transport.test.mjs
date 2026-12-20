import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, link } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { exchange, pairCodexFile } from '../src/collaboration/adapters/local-pipe';
import { currentUser } from '../src/collaboration/adapters/codex-file';

const worker = resolve('dist/pairing-worker.cjs');

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'extensor-pair-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(base, 'project');
  const home = join(base, '.codex');
  const dir = join(home, 'sessions', '2026', '12', '20');
  await Promise.all([mkdir(root), mkdir(dir, { recursive: true })]);
  const id = randomUUID();
  const file = join(dir, 'rollout-2026-12-20T00-10-20-' + id + '.jsonl');
  const cwd = process.platform === 'win32' ? root.replace(/^[A-Z]:/, drive => drive.toLowerCase()) : root;
  const payload = { id, source: 'vscode', cwd };
  const challenge = { user: currentUser(), file, home, root, nonce: randomUUID() };
  return { base, file, root, home, payload, challenge };
}

test('M06-03 packaged child checks one selected root without modifying the file', async t => {
  const { file, root, home, payload, challenge } = await fixture(t);
  const contents = JSON.stringify({ type: 'session_meta', payload }) + '\nnot-json-or-readable-as-a-record\n';
  await writeFile(file, contents);
  const source = await pairCodexFile(worker, root, home, file, new AbortController().signal);
  assert.equal(source?.nativeSessionId, payload.id);
  assert.equal(source?.nativeAgentId, null);
  assert.equal(JSON.stringify(source).includes(home), false);
  assert.equal(await readFile(file, 'utf8'), contents);
  assert.equal(await exchange(worker, { ...challenge, user: 'another-user' }, new AbortController().signal), false);
  await link(file, join(root, 'alias.jsonl'));
  assert.equal(await exchange(worker, challenge, new AbortController().signal), false);
});

test('M06-03 unknown, child, mismatched and oversized metadata fail closed', async t => {
  const { file, challenge, payload, home } = await fixture(t);
  for (const extra of [{ id: randomUUID() }, { source: 'unknown' }, { source: { subagent: {} } },
    { agent_id: 'child' }, { parent_thread_id: 'other' }, { cwd: home }, { padding: 'x'.repeat(131072) }]) {
    await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { ...payload, ...extra } }) + '\n');
    assert.equal(await exchange(worker, challenge, new AbortController().signal), false);
  }
});

test('M06-03 one-use pipe rejects replay, oversized frames, timeout, disconnect and abort', async t => {
  const { base, challenge } = await fixture(t);
  const fake = join(base, 'stub.cjs');
  const signal = new AbortController().signal;
  await writeFile(fake, 'process.stdin.resume();process.stdout.write(' + JSON.stringify(challenge.nonce) + ')');
  assert.equal(await exchange(fake, { ...challenge, nonce: randomUUID() }, signal), false);
  assert.equal(await exchange(fake, { ...challenge, file: 'x'.repeat(16384) }, signal), false);
  await writeFile(fake, 'process.stdin.resume();process.stdout.write("x".repeat(65536))');
  assert.equal(await exchange(fake, challenge, signal), false);
  await writeFile(fake, 'process.exit(1)');
  assert.equal(await exchange(fake, challenge, signal), false);
  await writeFile(fake, 'setInterval(() => {}, 1000)');
  assert.equal(await exchange(fake, challenge, signal, 40), false);
  const controller = new AbortController();
  const pending = exchange(fake, challenge, controller.signal);
  controller.abort();
  assert.equal(await pending, false);
});
