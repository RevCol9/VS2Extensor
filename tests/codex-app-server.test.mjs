import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { PassThrough } from 'node:stream';
import { buildSync } from 'esbuild';

const bundle = buildSync({
  entryPoints: ['src/collaboration/adapters/codex-app-server.ts'],
  bundle: true, platform: 'node', write: false, external: ['./codex-file']
}).outputFiles[0].text;
const require = createRequire(import.meta.url);

// Drive the production stdio parser in memory, including on Linux CI. No executable,
// profile, real chat or external model is used here.
async function exercise(fault = '') {
  const root = 'C:\\project', home = 'C:\\home', thread = 'thread';
  const file = home + '\\sessions\\rollout.jsonl';
  const abort = new AbortController();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true
  });
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const starts = [];
  const module = { exports: /** @type {typeof import('../src/collaboration/adapters/codex-app-server')} */ ({}) };
  runInNewContext(bundle, {
    module, process: { env: {} }, Buffer, setTimeout, clearTimeout,
    require: (/** @type {string} */ name) => name === 'node:child_process' ? { spawn: () => child }
      : name === './codex-file' ? {
        currentUser: () => 'owner', rolloutScope: () => ({ project: root, directory: home }),
        canonical: String, threadId: () => thread, readRollout: () => ({ source: fault === 'file' ? 'cli' : 'vscode' })
      } : require(name)
  });
  child.stdin.on('finish', () => child.emit('exit', 0));
  const reply = (/** @type {object} */ msg) => {
    const frame = Buffer.from(JSON.stringify(msg) + '\n');
    child.stdout.write(frame.subarray(0, 4));
    child.stdout.write(frame.subarray(4));
  };
  child.stdin.on('data', chunk => {
    const { id, method, params } = JSON.parse(chunk.toString());
    calls.push(method);
    if (!id) return;
    if (id === 1) {
      if (fault === 'overflow') return child.stdout.write(Buffer.alloc(300000, 65).toString() + '\n');
      reply({ id, result: { userAgent: fault === 'version' ? 'extensor/0.180.0-alpha.5.10 (bad)'
        : 'extensor/0.180.0-alpha.5.1 (Windows)', platformFamily: 'windows', platformOs: 'windows', codexHome: fault === 'home' ? root : home } });
    } else if (id === 2 || id === 3) {
      assert.deepEqual(params, id === 2 ? { threadId: thread, includeTurns: false } : { threadId: thread, excludeTurns: true });
      const data = { id: thread, sessionId: thread, source: 'vscode', ephemeral: false, cwd: root, turns: [],
        parentThreadId: fault === 'child' ? 'parent' : null, agentRole: null, agentNickname: null,
        status: { type: id === 2 ? 'notLoaded' : 'idle' }, path: id === 2 ? file : '\\\\?\\' + file };
      if (id === 3) {
        if (fault === 'thread') data.id = 'wrong';
        if (fault === 'root') data.cwd = home;
        if (fault === 'path') data.path = file + '.other';
        if (fault === 'busy') data.status.type = 'active';
        if (fault === 'aborted') abort.abort();
      }
      reply({ id, result: { thread: data, cwd: root } });
    } else {
      assert.deepEqual(params, { threadId: thread });
      reply(fault === 'rpc' ? { id, error: { code: -1 } } : { id, result: {} });
      const item = { type: 'contextCompaction', id: 'compact-id' };
      const turn = { id: 'turn', status: 'inProgress', error: null };
      reply({ method: 'turn/started', params: { threadId: thread, turn } });
      reply({ method: 'item/started', params: { threadId: thread, turnId: turn.id, item } });
      reply({ method: 'item/completed', params: { threadId: thread, turnId: turn.id, item } });
      turn.status = 'completed';
      reply({ method: 'turn/completed', params: { threadId: thread, turn } });
    }
  });
  const result = await module.exports.runCodexCompaction('trusted', home, {
    root, thread, signal: abort.signal, current: async () => !(fault === 'revoked' && calls.includes('thread/resume')),
    started(id) { starts.push(id); }
  });
  return { calls, starts, result };
}

test('M08-05 stdio only accepts a verified root, metadata-only resume and successful RPC', { timeout: 5000 }, async () => {
  const ok = await exercise();
  assert.deepEqual(ok.calls, ['initialize', 'initialized', 'thread/read', 'thread/resume', 'thread/compact/start']);
  assert.deepEqual(ok.starts, ['compact-id']);
  assert.equal(ok.result, 'compact-id');
  for (const fault of ['overflow', 'version', 'home', 'child', 'file', 'thread', 'root', 'path', 'busy', 'revoked', 'aborted', 'rpc']) {
    const { calls, starts, result } = await exercise(fault);
    assert.equal(calls.includes('thread/compact/start'), fault === 'rpc', fault);
    assert.equal(result, undefined, fault);
    assert.deepEqual(starts, [], fault);
  }
});
