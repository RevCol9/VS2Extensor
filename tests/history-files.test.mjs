import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverHistory, readHistory, verifyHistory } from '../src/collaboration/adapters/history';
import { pairClaudeFile } from '../src/collaboration/adapters/claude-file';
import { ownedPaths } from '../src/collaboration/adapters/history-owners';

const signal = new AbortController().signal;

/** @param {...object} records */
function jsonl(...records) {
  return records.map(record => JSON.stringify(record) + '\n').join('');
}

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const scratch = join(await realpath(fileURLToPath(new URL('..', import.meta.url))), '.vscode-test');
  await mkdir(scratch, { recursive: true });
  const base = await mkdtemp(join(scratch, 'history-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(base, 'home');
  const root = join(base, 'project');
  const scope = { root, home, workspaceFolders: [{ path: root }] };
  await Promise.all([mkdir(root), mkdir(home)]);
  return { root, home, scope };
}

/** @param {string} home @param {string} cwd @param {string} [id] */
async function codex(home, cwd, id = randomUUID().toString()) {
  const file = join(home, 'sessions', '2026', '11', '02', 'rollout-2026-11-02T09-30-00-' + id + '.jsonl');
  await mkdir(dirname(file), { recursive: true });
  const header = { type: 'session_meta', payload: { id, cwd, source: 'cli' } };
  return { file, id, header };
}

/** @param {string} type @param {string} message */
const event = (type, message) => ({ type: 'event_msg', payload: { type, message } });

test('Codex directory separates private, unbilled conversation text from the visible page', async t => {
  const { scope, home, root } = await fixture(t);
  const { id, file, header } = await codex(home, root);
  const original = jsonl(header,
    event('user_message', '<script>讨论 API</script>'),
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'private' }] } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'tool-secret' } },
    event('agent_reasoning', 'thoughts'),
    event('agent_message', 'password=purely-synthetic-secret'));
  await writeFile(file, original);
  const result = await discoverHistory('codex', scope, signal);
  assert.equal(result.entries.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /script>|private|tool-secret|thoughts|password/);
  const entry = result.entries[0];
  assert.equal(entry.source.nativeSessionId, id);
  assert.equal(entry.issue, undefined);
  assert.equal(entry.project, root);
  assert.match(entry.title, /Codex/);
  assert.equal(await verifyHistory(entry, scope, signal), true);
  const page = await readHistory(entry, scope, 0, signal);
  assert.deepEqual(page?.messages, [
    { role: 'user', text: '<script>讨论 API</script>' },
    { role: 'assistant', text: 'password=[redacted:credential]' }
  ]);
  assert.equal(await readFile(file, 'utf8'), original);
});

test('Claude root ownership and metadata match pairing while messages omit tools and hidden reasoning', async t => {
  const { home, root, scope } = await fixture(t);
  const id = randomUUID();
  const file = join(home, 'projects', 'project', id + '.jsonl');
  const base = { sessionId: id, cwd: root, isSidechain: false };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, jsonl(
    { type: 'queue-operation', sessionId: id, content: 'private queue' },
    { type: 'custom-title', sessionId: id, customTitle: 'Same title' },
    { ...base, type: 'user', message: { role: 'user', content: 'real request' } },
    { ...base, type: 'user', isMeta: true, message: { content: 'internal' } },
    { ...base, type: 'user', isCompactSummary: true, message: { content: 'compact' } },
    { ...base, type: 'user', message: { content: '<local-command-stdout>hidden</local-command-stdout>' } },
    { ...base, type: 'user', message: { content: '<command-name>/login</command-name>' } },
    { ...base, type: 'user', message: { content: '/login private' } },
    { ...base, type: 'user', message: { content: [{ type: 'text', text: '<ide_selection>private</ide_selection>' }] } },
    { ...base, type: 'user', message: { content: '<system-reminder>private</system-reminder>' } },
    { ...base, type: 'user', message: { content: [{ type: 'tool_result', content: 'unsafe' }] } },
    { ...base, type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'one' },
      { type: 'tool_use', input: { arg: 'secret' } }, { type: 'text', text: 'two' }
    ] } }
  ));
  const result = await discoverHistory('claude-code', scope, signal);
  const entry = result.entries[0];
  assert.equal(entry.title, 'Same title');
  assert.doesNotMatch(JSON.stringify(entry), /private queue|real request|unsafe|hidden|secret|jsonl/);
  assert.deepEqual(entry.source, await pairClaudeFile(root, home, file, signal));
  assert.deepEqual((await readHistory(entry, scope, 0, signal))?.messages, [
    { role: 'user', text: 'real request' },
    { role: 'assistant', text: 'one\ntwo' }
  ]);
  assert.equal(await verifyHistory(entry, scope, signal), true);
  await appendFile(file, jsonl({ ...base, type: 'assistant', isSidechain: true, message: { content: 'child' } }));
  const newer = (await discoverHistory('claude-code', scope, signal)).entries[0];
  assert.equal(await readHistory(newer, scope, 0, signal), undefined);
});

test('deepest verified workspace wins, duplicate roots and missing paths stay locked', async t => {
  const { home, root, scope } = await fixture(t);
  const child = join(root, 'project');
  const nested = join(child, 'src');
  await mkdir(nested, { recursive: true });
  scope.workspaceFolders.push({ path: child });
  const items = await Promise.all([nested, '', join(home, 'outside'), root, root].map(path => codex(home, path)));
  await Promise.all(items.map(({ file, header }, index) => writeFile(file, jsonl(
    index === 4 ? { ...header, payload: { ...header.payload, agent_id: 'child' } } : header,
    event('user_message', 'private')
  ))));
  await writeFile(items[3].file.replace('09-30-00', '09-30-01'), jsonl(items[3].header));
  const { entries } = await discoverHistory('codex', scope, signal);
  const byId = new Map(entries.map(entry => [entry.source.nativeSessionId, entry]));
  assert.equal(entries.length, 5);
  assert.equal(byId.get(items[0].id)?.project, child);
  assert.equal(byId.get(items[2].id)?.project, join(home, 'outside'));
  assert.deepEqual(items.map(({ id }) => byId.get(id)?.issue), [
    'other-project', 'unverified', 'other-project', 'conflict', 'unverified'
  ]);
  for (const entry of entries) {
    assert.equal(await readHistory(entry, scope, 0, signal), undefined);
    assert.equal(await verifyHistory(entry, scope, signal), false);
  }
  const active = { ...scope, root: child };
  const newEntry = (await discoverHistory('codex', active, signal)).entries.find(row => row.source.nativeSessionId === items[0].id);
  assert.ok(newEntry);
  assert.equal((await readHistory(newEntry, active, 0, signal))?.messages[0].text, 'private');
  assert.equal(await readHistory(newEntry, scope, 0, signal), undefined);
  assert.equal(await readHistory({ ...newEntry }, active, 0, signal), undefined);
});

test('no paging leaks across a later project change, truncation, append or replaced file', async t => {
  const { home, root, scope } = await fixture(t);
  const { file, header } = await codex(home, root);
  const rows = Array.from({ length: 17 }, (_, i) => event('user_message', 'page-' + i));
  const before = jsonl(header, ...rows);
  await writeFile(file, before);
  const first = (await discoverHistory('codex', scope, signal)).entries[0];
  const page = await readHistory(first, scope, 0, signal);
  assert.equal(page?.messages.length, 16);
  assert.ok(page?.next);
  assert.equal(await readHistory(first, scope, page.next - 1, signal), undefined);
  assert.deepEqual((await readHistory(first, scope, page.next, signal))?.messages, [{ role: 'user', text: 'page-16' }]);
  await appendFile(file, jsonl({ type: 'turn_context', payload: { cwd: home } }, event('agent_message', 'secret')));
  assert.equal(await readHistory(first, scope, page.next, signal), undefined);
  assert.equal(await verifyHistory(first, scope, signal), false);
  const second = (await discoverHistory('codex', scope, signal)).entries[0];
  assert.equal(await readHistory(second, scope, 0, signal), undefined);
  await writeFile(file, before);
  assert.equal(await readHistory(second, scope, 0, signal), undefined);
  const third = (await discoverHistory('codex', scope, signal)).entries[0];
  await rename(file, file + '.old');
  await writeFile(file, before);
  assert.equal(await verifyHistory(third, scope, signal), false);
  const last = (await discoverHistory('codex', scope, signal)).entries[0];
  await rm(file);
  assert.equal(await readHistory(last, scope, 0, signal), undefined);
});

test('only explicitly assigned thread names are used, never the first prompt or index contents for another ID', async t => {
  const { home, root, scope } = await fixture(t);
  const { file, header, id } = await codex(home, root);
  await Promise.all([
    writeFile(file, jsonl(header, event('user_message', 'private first message'))),
    writeFile(join(home, 'session_index.jsonl'), jsonl(
      { id, thread_name: 'old name' }, { id, thread_name: 'Final name' },
      { id: randomUUID(), thread_name: 'unrelated' }
    ))
  ]);
  const { entries } = await discoverHistory('codex', scope, signal);
  assert.equal(entries[0].title, 'Final name');
});

test('cancellation, unsafe homes, hard links and incomplete files do not leak native data', async t => {
  const { home, root, scope } = await fixture(t);
  const { file, header } = await codex(home, root);
  await writeFile(file, jsonl(header, event('user_message', 'secret')));
  const { entries: [entry] } = await discoverHistory('codex', scope, signal);
  const controller = new AbortController();
  const reading = readHistory(entry, scope, 0, controller.signal);
  controller.abort();
  assert.equal(await reading, undefined);
  assert.equal(await verifyHistory(entry, scope, controller.signal), false);
  assert.deepEqual((await discoverHistory('codex', scope, controller.signal)).entries, []);
  for (const unsafe of [join(home, 'not-found'), root, '', '.']) {
    const result = await discoverHistory('codex', { ...scope, home: unsafe }, signal);
    assert.equal(result.unavailable, 'unavailable');
    assert.deepEqual(result.entries, []);
    assert.doesNotMatch(JSON.stringify(result), /not-found|private|ENOENT/i);
  }
  await link(file, join(root, 'copy'));
  assert.equal(await readHistory(entry, scope, 0, signal), undefined);
  assert.deepEqual((await discoverHistory('codex', scope, signal)).entries, []);
  await rm(join(root, 'copy'));
  await writeFile(file, jsonl(header) + '{"private-key');
  const { entries: [partial] } = await discoverHistory('codex', scope, signal);
  assert.equal(await readHistory(partial, scope, 0, signal), undefined);
  assert.equal(await verifyHistory(partial, scope, signal), false);
});

test('byte limits preserve complete UTF-8 slices, cursor order and redaction', async t => {
  const { home, root, scope } = await fixture(t);
  const { file, header } = await codex(home, root);
  const title = 'token=secret-value';
  const long = '文'.repeat(8191) + '🌞'.repeat(5000);
  await writeFile(file, jsonl({ ...header, payload: { ...header.payload, title } },
    event('user_message', long), event('agent_message', long), event('user_message', 'tail')));
  const { entries: [entry] } = await discoverHistory('codex', scope, signal);
  assert.doesNotMatch(entry.title, /secret-value/);
  const page = await readHistory(entry, scope, 0, signal);
  assert.ok(page?.incomplete);
  assert.ok(page.next);
  assert.equal(page.messages.length, 1);
  assert.ok(Buffer.byteLength(page.messages[0].text) <= 32 * 1024);
  assert.equal(page.messages[0].text, '文'.repeat(8191) + '…');
  const last = await readHistory(entry, scope, page.next, signal);
  assert.deepEqual(last?.messages.map(item => item.role), ['assistant', 'user']);
  assert.equal(last?.messages[1].text, 'tail');
  assert.equal(last?.next, undefined);
});

test('late duplicate identities and mismatched native message IDs cannot be joined', async t => {
  const { home, root, scope } = await fixture(t);
  const { file, header } = await codex(home, root);
  const valid = jsonl(header, event('user_message', 'first'));
  await writeFile(file, valid);
  const { entries: [entry] } = await discoverHistory('codex', scope, signal);
  const other = file.replace('09-30-00', '09-30-01');
  await writeFile(other, valid);
  assert.equal(await verifyHistory(entry, scope, signal), false);
  await rm(other);
  for (const fields of [{ thread_id: randomUUID() }, { agent_id: 'child' }, { session_id: randomUUID() }]) {
    await writeFile(file, valid + jsonl({ type: 'event_msg', payload: { ...fields, type: 'agent_message', message: 'foreign' } }));
    const { entries: [mixed] } = await discoverHistory('codex', scope, signal);
    assert.equal(await readHistory(mixed, scope, 0, signal), undefined);
    assert.equal(await verifyHistory(mixed, scope, signal), false);
  }
});

test('Codex transcript with no displayable events stays metadata-only', async t => {
  const { home, root, scope } = await fixture(t);
  const { file, header } = await codex(home, root);
  await writeFile(file, jsonl(header,
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hidden' }] } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'reasoning', phase: 'analysis' } }
  ));
  const { entries: [entry] } = await discoverHistory('codex', scope, signal);
  assert.deepEqual(await readHistory(entry, scope, 0, signal), { messages: [], incomplete: true });
});

test('escaped message pages stay bounded and earlier cursors expire when paging forward', async t => {
  const { home, root, scope } = await fixture(t);
  const { file, header } = await codex(home, root);
  const heavy = Array.from({ length: 18 }, (_, i) => event('agent_message', '"'.repeat(8191) + i));
  await writeFile(file, jsonl(header, ...heavy));
  const { entries: [entry] } = await discoverHistory('codex', scope, signal);
  const page = await readHistory(entry, scope, 0, signal);
  assert.ok(page?.next);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 64 * 1024);
  const following = await readHistory(entry, scope, page.next, signal);
  assert.ok(following?.next);
  assert.equal(await readHistory(entry, scope, page.next, signal), undefined);
});

test('a changed project in an otherwise trusted directory stays locked after a root switch', async t => {
  const { home, root, scope } = await fixture(t);
  const subfolder = join(root, 'subfolder');
  const other = join(root, 'subproject');
  await Promise.all([mkdir(subfolder), mkdir(other)]);
  const { file, header } = await codex(home, subfolder);
  await writeFile(file, jsonl(header, event('user_message', 'private')));
  const { entries: [entry] } = await discoverHistory('codex', scope, signal);
  assert.equal(entry.project, root);
  scope.workspaceFolders.push({ path: subfolder });
  assert.equal(await readHistory(entry, scope, 0, signal), undefined);
  assert.equal(await verifyHistory(entry, scope, signal), false);
  scope.root = other;
  assert.equal(await verifyHistory(entry, scope, signal), false);
});

test('Windows verifies mixed owner batches with long Unicode paths and never interpolates their names', {
  skip: process.platform !== 'win32'
}, async t => {
  const { home } = await fixture(t);
  const directory = join(home, '名字 [literal] $x; ' + 'a'.repeat(80), 'long'.repeat(30));
  await mkdir(directory, { recursive: true });
  const paths = Array.from({ length: 150 }, (_, i) => join(directory, "owner's test " + i + '.jsonl'));
  for (let i = 0; i < paths.length; i += 10) {
    await Promise.all(paths.slice(i, i + 10).map(file => writeFile(file, '')));
  }
  const missing = join(directory, 'missing');
  assert.deepEqual(await ownedPaths([missing, directory, ...paths, missing], signal), new Set([directory, ...paths]));
  const cancelled = new AbortController();
  const pending = ownedPaths(paths, cancelled.signal);
  cancelled.abort();
  await assert.rejects(pending);
});

test('history redaction covers short command-line arguments, quoted values and authorization headers', async t => {
  const { home, root, scope } = await fixture(t);
  const { file, header } = await codex(home, root);
  const values = [
    '--password toyvalueX', '--token toyvalueX', 'Authorization: Basic dG95OnRveQ==',
    'authorization: Bearer toyvalueX', 'curl --api-key="toy value X"', "--access-token 'toy value X'",
    '--client-secret toyvalueX', '{"Authorization":"Basic dG95OnRveQ=="}'
  ];
  await writeFile(file, jsonl(header, ...values.map(text => event('user_message', text))));
  const { entries: [entry] } = await discoverHistory('codex', scope, signal);
  const page = await readHistory(entry, scope, 0, signal);
  assert.equal(page?.messages.length, values.length);
  assert.doesNotMatch(JSON.stringify(page), /toy|dG95OnRveQ/i);
});

test('directory expansion reads only requested headers and caches completed pages', async t => {
  const { home, root, scope } = await fixture(t);
  const items = await Promise.all(Array.from({ length: 35 }, () => codex(home, root)));
  await Promise.all(items.map(({ file, header }) => writeFile(file, jsonl(header))));
  const directory = await discoverHistory('codex', scope, signal, 21);
  assert.equal(directory.entries.length, 21);
  assert.ok(directory.loadThrough);
  const first = directory.entries[0];
  const selected = items.find(item => item.id === first.source.nativeSessionId);
  assert.ok(selected);
  await appendFile(selected.file, jsonl(event('user_message', 'new text')));
  await directory.loadThrough(21, signal);
  assert.equal(directory.entries[0], first);
  assert.equal(await readHistory(first, scope, 0, signal), undefined);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(directory.loadThrough(41, cancelled.signal));
  assert.equal(directory.entries.length, 21);
  await directory.loadThrough(41, signal);
  assert.equal(directory.entries.length, 35);
  assert.equal(directory.entries[0], first);
  assert.equal(directory.loadThrough, undefined);
});
