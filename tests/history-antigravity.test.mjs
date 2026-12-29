import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { discoverHistory, readHistory, verifyHistory } from '../src/collaboration/adapters/history';

const signal = new AbortController().signal;

/** @param {object[]} records */
const jsonl = records => records.map(row => JSON.stringify(row) + '\n').join('');

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const staging = resolve('.vscode-test');
  await mkdir(staging, { recursive: true });
  const dir = await mkdtemp(join(await realpath(staging), 'history-antigravity-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(dir, 'orders');
  const home = join(dir, 'antigravity');
  const id = randomUUID();
  const logs = join(home, 'brain', id, '.system_generated', 'logs');
  await Promise.all([mkdir(root), mkdir(logs, { recursive: true })]);
  const file = join(logs, 'transcript.jsonl');
  const history = join(home, 'history.jsonl');
  const prompt = { conversationId: id, workspace: root, display: 'do not use as title', timestamp: 1700000000000 };
  const user = { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'pagination?' };
  const assistant = { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
    content: 'use next', thinking: 'hidden analysis', tool_calls: [{ args: 'hidden input' }] };
  const tool = { step_index: 2, source: 'SYSTEM', type: 'RUN_COMMAND', content: 'private result', status: 'DONE' };
  const rows = [user, assistant, tool];
  await Promise.all([writeFile(file, jsonl(rows)), writeFile(history, jsonl([prompt]))]);
  const scope = { home, root, workspaceFolders: [{ path: root }], workerPath: resolve('dist/pairing-worker.cjs') };
  return { scope, file, history, prompt, rows, user, assistant, id };
}

test('Antigravity and agy use separate identities and only show explicit user and visible model text', async t => {
  const { scope, file, rows } = await fixture(t);
  const app = await discoverHistory('antigravity-app', scope, signal);
  assert.equal(app.entries.length, 1);
  assert.doesNotMatch(JSON.stringify(app), /pagination|do not use|analysis|result|transcript|use next/);
  const entry = app.entries[0];
  assert.equal(entry.issue, undefined);
  const page = await readHistory(entry, scope, 0, signal);
  assert.deepEqual(page?.messages, [{ role: 'user', text: 'pagination?' }, { role: 'assistant', text: 'use next' }]);
  assert.equal(await verifyHistory(entry, scope, signal), true);
  assert.equal(await readFile(file, 'utf8'), jsonl(rows));
  const cli = await discoverHistory('agy', scope, signal);
  assert.notDeepEqual(entry.source, cli.entries[0].source);
  await appendFile(file, jsonl([{ ...rows[0], step_index: 3 }]));
  assert.equal(await verifyHistory(entry, scope, signal), false);
});

test('ambiguous projects, nested agents and foreign transcript references never yield a preview', async t => {
  const { scope, prompt, file, history, rows, user } = await fixture(t);
  const list = () => discoverHistory('antigravity-app', scope, signal);
  const selected = (await list()).entries[0];
  await appendFile(history, jsonl([{ ...prompt, workspace: join(scope.root, 'other') }]));
  assert.equal(await readHistory(selected, scope, 0, signal), undefined);
  const ambiguous = (await list()).entries[0];
  assert.equal(ambiguous.issue, 'conflict');
  assert.equal(await verifyHistory(ambiguous, scope, signal), false);
  await writeFile(history, jsonl([prompt]));
  await writeFile(file, jsonl([{ ...user, source: 'SYSTEM' }]));
  assert.equal((await list()).entries[0].issue, 'unverified');
  await writeFile(file, jsonl([...rows, { ...user, step_index: 3, rootConversationId: randomUUID() }]));
  const mismatch = (await list()).entries[0];
  assert.equal(await readHistory(mismatch, scope, 0, signal), undefined);
  await writeFile(history, jsonl([{ ...prompt, conversationId: randomUUID() }]));
  assert.equal((await list()).entries[0].issue, 'unverified');
});

test('Google conversation pages exclude implicit instructions, incomplete steps and later file replacements', async t => {
  const { scope, file, user, assistant } = await fixture(t);
  await writeFile(file, jsonl(Array.from({ length: 22 }, (_, i) => ({
    ...(i % 2 ? assistant : user), step_index: i, content: 'turn ' + i,
    ...(i === 16 && { source: 'USER_IMPLICIT' }), ...(i === 19 && { status: 'RUNNING' })
  }))));
  const item = (await discoverHistory('agy', scope, signal)).entries[0];
  const page = await readHistory(item, scope, 0, signal);
  assert.ok(page?.next);
  assert.equal(page.messages.length, 16);
  assert.equal(await readHistory(item, scope, page.next + 1, signal), undefined);
  const second = await readHistory(item, scope, page.next, signal);
  assert.deepEqual(second?.messages.map(m => m.text), ['turn 17', 'turn 18', 'turn 20', 'turn 21']);
  assert.equal(second?.incomplete, true);
  await writeFile(file, 'bad data');
  assert.equal(await readHistory(item, scope, page.next, signal), undefined);
});

test('an Antigravity desktop conversation can prove its project without a prompt history index', async t => {
  const { scope, history, id } = await fixture(t);
  await rm(history);
  const dir = join(scope.home, 'conversations');
  await mkdir(dir);
  const file = join(dir, id + '.db');
  const db = new DatabaseSync(file);
  try {
    const path = Buffer.from(scope.root);
    // Field 7 is a repeated local workspace path in the legacy metadata format.
    const len = path.length < 128 ? [path.length] : [128 | (path.length & 127), path.length >>> 7];
    db.exec('CREATE TABLE trajectory_metadata_blob(id TEXT PRIMARY KEY, data BLOB)');
    db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.concat([Buffer.from([58, ...len]), path]));
  } finally { db.close(); }
  const before = await readFile(file);
  const result = await discoverHistory('antigravity-app', scope, signal);
  const item = result.entries[0];
  assert.equal(item.issue, undefined);
  const page = await readHistory(item, scope, 0, signal);
  assert.equal(page?.messages[1]?.text, 'use next');
  assert.deepEqual(await readFile(file), before);
  await writeFile(file + '-wal', 'uncommitted');
  assert.equal(await verifyHistory(item, scope, signal), false);
});
