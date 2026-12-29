import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { discoverHistory, readHistory, selectHistoryProject, verifyHistory } from '../src/collaboration/adapters/history';
import { ownWindowsFixture } from './fixtures/windows-owner.mjs';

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
  await ownWindowsFixture(dir, [file, history]);
  const scope = { home, root, workspaceFolders: [{ path: root }], workerPath: resolve('dist/pairing-worker.cjs') };
  return { dir, scope, file, history, prompt, rows, user, assistant, id };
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

test('Google cross-project selection checks the transcript header only after selecting a source', async t => {
  const { dir, scope, file, history, prompt, user } = await fixture(t);
  const root = join(dir, 'other');
  await mkdir(root);
  const target = { ...scope, root, workspaceFolders: [{ path: root }] };
  for (const tool of /** @type {const} */ (['antigravity-app', 'agy'])) {
    const [locked] = (await discoverHistory(tool, target, signal)).entries;
    assert.equal(locked.issue, 'other-project');
    assert.equal(selectHistoryProject(locked, target), undefined);
    assert.equal(selectHistoryProject({ ...locked }, scope), undefined);
    const selected = selectHistoryProject(locked, scope);
    assert.ok(selected && !selected.issue);
    assert.equal(await readHistory(locked, scope, 0, signal), undefined);
    assert.equal(await readHistory(selected, target, 0, signal), undefined);
    assert.equal((await readHistory(selected, scope, 0, signal))?.messages[1]?.text, 'use next');
    assert.equal(await verifyHistory(selected, scope, signal), true);
    await appendFile(history, jsonl([{ ...prompt, workspace: root }]));
    assert.equal(await verifyHistory(selected, scope, signal), false);
    const [conflict] = (await discoverHistory(tool, target, signal)).entries;
    assert.equal(selectHistoryProject(conflict, scope), undefined);
    await writeFile(history, jsonl([prompt]));
  }
  for (const rows of [[], [{ ...user, content: 'a'.repeat(129 * 1024) }], [{ ...user, parentConversationId: randomUUID() }]]) {
    await writeFile(file, jsonl(rows));
    const [locked] = (await discoverHistory('antigravity-app', target, signal)).entries;
    assert.equal(locked.issue, 'other-project');
    const selected = selectHistoryProject(locked, scope);
    assert.ok(selected);
    assert.equal(await readHistory(selected, scope, 0, signal), undefined);
    assert.equal(await verifyHistory(selected, scope, signal), false);
  }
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

test('agy 1.6.4 exposes only the user request from the native envelope, never its appended context', async t => {
  const { scope, file, user, assistant } = await fixture(t);
  const request = '<USER_REQUEST>\n  pagination?\nnext line  \n</USER_REQUEST>\n' +
    '<ADDITIONAL_METADATA>private path</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>private model</USER_SETTINGS_CHANGE>';
  await writeFile(file, jsonl([
    { ...user, content: request },
    { ...assistant, content: undefined },
    { ...assistant, step_index: 2 },
    { ...user, step_index: 3, content: '<USER_REQUEST>\r\nsecond\r\n</USER_REQUEST>' }
  ]));
  const list = () => discoverHistory('agy', scope, signal);
  const page = await readHistory((await list()).entries[0], scope, 0, signal);
  assert.deepEqual(page, { messages: [
    { role: 'user', text: '  pagination?\nnext line  ' },
    { role: 'assistant', text: 'use next' },
    { role: 'user', text: 'second' }
  ], incomplete: false });
  await writeFile(file, jsonl([
    { ...user, content: '<USER_REQUEST>\nmissing closing tag\n<ADDITIONAL_METADATA>private' },
    { ...user, step_index: 1, content: '<USER_SETTINGS_CHANGE>private</USER_SETTINGS_CHANGE>' },
    { ...assistant, step_index: 2 }
  ]));
  assert.deepEqual(await readHistory((await list()).entries[0], scope, 0, signal), {
    messages: [{ role: 'assistant', text: 'use next' }], incomplete: true
  });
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

test('full-only Google logs are supported without double-counting or falling back around unsafe files', async t => {
  const { dir, scope, file, rows } = await fixture(t);
  const full = join(dirname(file), 'transcript_full.jsonl');
  await rename(file, full);
  const list = () => discoverHistory('agy', scope, signal);
  const directory = await list();
  assert.equal(directory.entries.length, 1);
  const entry = directory.entries[0];
  assert.equal((await readHistory(entry, scope, 0, signal))?.messages.length, 2);
  await writeFile(file, jsonl(rows));
  await ownWindowsFixture(dir, [file]);
  assert.equal(await verifyHistory(entry, scope, signal), false);
  assert.equal((await list()).entries.length, 1);
  await writeFile(file, 'invalid\n');
  const broken = (await list()).entries[0];
  assert.equal(broken.issue, 'unsupported');
  assert.equal(await verifyHistory(broken, scope, signal), false);
});

test('verifying a Google selection before joining keeps the next page and marks cleared turns incomplete', async t => {
  const { scope, file, user, assistant } = await fixture(t);
  const complete = Array.from({ length: 34 }, (_, i) => ({
    ...(i % 2 ? assistant : user), step_index: i, content: 'turn ' + i
  }));
  await writeFile(file, jsonl([...complete, { ...user, step_index: 34, status: 'CLEARED', content: undefined }]));
  const entry = (await discoverHistory('agy', scope, signal)).entries[0];
  const first = await readHistory(entry, scope, 0, signal);
  assert.ok(first?.next);
  const second = await readHistory(entry, scope, first.next, signal);
  assert.ok(second?.next);
  assert.equal(await verifyHistory(entry, scope, signal), true);
  const last = await readHistory(entry, scope, second.next, signal);
  assert.deepEqual(last?.messages.map(msg => msg.text), ['turn 32', 'turn 33']);
  assert.equal(last?.incomplete, true);
});

test('an Antigravity desktop conversation can prove its project without a prompt history index', async t => {
  const { dir: base, scope, history, id } = await fixture(t);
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
  await ownWindowsFixture(base, [file]);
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

test('metadata-only Google histories explain the lack of transcripts without exposing the index', async t => {
  const { scope, id, file, history } = await fixture(t);
  await rm(file);
  const empty = { entries: [], incomplete: false, unavailable: 'metadata' };
  assert.deepEqual(await discoverHistory('agy', scope, signal), empty);
  const conversations = join(scope.home, 'conversations');
  await mkdir(conversations);
  await Promise.all([
    rm(history), rm(join(scope.home, 'brain'), { recursive: true }),
    writeFile(join(conversations, id + '.db'), 'private conversation')
  ]);
  assert.deepEqual(await discoverHistory('antigravity-app', scope, signal), empty);
  await rm(join(conversations, id + '.db'));
  assert.equal((await discoverHistory('antigravity-app', scope, signal)).unavailable, 'unavailable');
});

test('malformed project URIs block only their own Google conversation and cannot hide traversal', async t => {
  const { dir, scope, id, file, history, prompt, rows } = await fixture(t);
  const other = randomUUID();
  const foreign = file.replace(id, other);
  await mkdir(dirname(foreign), { recursive: true });
  const workspace = pathToFileURL(scope.root).href;
  await Promise.all([writeFile(foreign, jsonl(rows)), writeFile(history, jsonl([
    { ...prompt, workspace }, { ...prompt, conversationId: other, workspace: 'file:///junk%ZZ' }
  ]))]);
  await ownWindowsFixture(dir, [foreign]);
  const list = () => discoverHistory('antigravity-app', scope, signal);
  const first = await list();
  assert.equal(first.entries.length, 2);
  const selected = first.entries.find(item => item.source.nativeSessionId === id);
  assert.ok(selected && !selected.issue);
  assert.equal((await readHistory(selected, scope, 0, signal))?.messages[0]?.text, 'pagination?');
  assert.equal(first.entries.find(item => item.source.nativeSessionId === other)?.issue, 'unverified');
  await writeFile(history, jsonl([
    { ...prompt, workspace: workspace + '/nested/%2e%2e' },
    { ...prompt, conversationId: other, workspace: workspace + '?redirect' }
  ]));
  const second = await list();
  assert.deepEqual(second.entries.map(item => item.issue), ['unverified', 'unverified']);
  assert.equal(await verifyHistory(selected, scope, signal), false);
});

test('desktop compact logs omit rewritten steps across pages and require refresh after append', async t => {
  const { scope, file, user, assistant, rows } = await fixture(t);
  const turns = Array.from({ length: 22 }, (_, i) => ({
    ...(i % 2 ? assistant : user), step_index: i, content: 'turn ' + i
  }));
  await writeFile(file, jsonl([
    ...turns, { ...user, step_index: 2, content: 'replacement' },
    { ...rows[2], step_index: 18 }, { ...assistant, step_index: 19, status: 'CLEARED' },
    { ...assistant, step_index: 22, content: 'after edits' }
  ]));
  const discover = async () => (await discoverHistory('antigravity-app', scope, signal)).entries[0];
  const entry = await discover();
  const page = await readHistory(entry, scope, 0, signal);
  assert.ok(page?.incomplete && page.next);
  assert.equal(page.messages.length, 16);
  assert.equal(await verifyHistory(entry, scope, signal), true);
  const tail = await readHistory(entry, scope, page.next, signal);
  assert.ok(tail?.incomplete && tail.next === undefined);
  assert.deepEqual([...page.messages, ...tail.messages].map(m => m.text),
    [...turns.filter(row => ![2, 18, 19].includes(row.step_index)).map(row => row.content), 'after edits']);
  await appendFile(file, jsonl([{ ...user, step_index: 23, content: 'new turn' }]));
  assert.equal(await verifyHistory(entry, scope, signal), false);
  assert.equal(await readHistory(entry, scope, 0, signal), undefined);
  const updated = await discover();
  assert.deepEqual(updated.source, entry.source);
  const refreshed = await readHistory(updated, scope, 0, signal);
  assert.ok(refreshed?.next);
  const end = await readHistory(updated, scope, refreshed.next, signal);
  assert.equal(end?.messages.at(-1)?.text, 'new turn');
});

test('desktop rewrites never excuse missing steps, root resets or conflicting identities', async t => {
  const { scope, file, user, assistant, rows } = await fixture(t);
  for (const bad of [
    user, { ...assistant, step_index: -1 }, { ...assistant, step_index: 4 },
    { ...assistant, rootConversationId: randomUUID() }, { ...assistant, parentConversationId: randomUUID() }
  ]) {
    await writeFile(file, jsonl([...rows, assistant, bad]));
    const item = (await discoverHistory('antigravity-app', scope, signal)).entries[0];
    assert.equal(await readHistory(item, scope, 0, signal), undefined);
  }
  await writeFile(file, jsonl([...rows, assistant]));
  const cli = (await discoverHistory('agy', scope, signal)).entries[0];
  assert.equal(await readHistory(cli, scope, 0, signal), undefined);
});
