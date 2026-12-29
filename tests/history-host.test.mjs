import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCollabRequest } from '../src/collaboration/host/protocol';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CollaborationHostController } from '../src/collaboration/host/controller';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';

test('history requests name a source or an opaque reference, never a path or a native identity', () => {
  /** @param {string} type @param {unknown} payload @param {number} [expectedStateRevision] */
  const accepts = (type, payload, expectedStateRevision) => decodeCollabRequest({
    protocol: 1, type: 'collab.' + type, requestId: 'request', viewId: 'view', expectedStateRevision, payload
  }).ok;
  const join = { ref: 'item', newGroupName: 'Orders', name: 'Test', role: 'QA', topics: ['test'], mode: 'confirm' };
  assert.ok(accepts('listHistory', { agent: 'codex' }));
  assert.ok(accepts('listHistory', { agent: 'claude-code', refresh: true }));
  assert.ok(accepts('previewHistory', { ref: 'item', cursor: 'page' }));
  assert.ok(accepts('previewHistory', { ref: 'item', crossProject: true }));
  assert.ok(accepts('openHistoryProject', { ref: 'item' }));
  assert.equal(accepts('openHistoryProject', { ref: 'item', path: '/forged' }), false);
  assert.equal(accepts('previewHistory', { ref: 'item', crossProject: 'true' }), false);
  assert.equal(accepts('previewHistory', { ref: 'item', root: '/forged' }), false);
  assert.ok(accepts('joinHistory', join, 0));
  assert.ok(accepts('joinHistory', { ref: 'item', groupId: 'group', reuseSessionId: 's', switchFrom: 'm', topics: ['api'] }, 2));
  assert.ok(accepts('closeHistory', {}));
  assert.ok(accepts('getHistoryBase', { ref: 'item', sessionId: 's', groupId: 'g', membershipId: 'm', subject: 'test' }));
  assert.equal(accepts('getHistoryBase', { sessionId: 's', groupId: 'g', membershipId: 'm', subject: 'test' }), false);
  assert.equal(accepts('getHistoryBase', { sessionId: 's', groupId: 'g', subject: 'test' }), false);
  assert.ok(accepts('unlinkHistory', { sessionId: 's' }, 1));
  assert.equal(accepts('listHistory', { agent: 'codex', path: '/some/file' }), false);
  assert.equal(accepts('listHistory', { agent: 'other' }), false);
  assert.equal(accepts('previewHistory', { ref: '../file' }), false);
  assert.equal(accepts('previewHistory', { ref: 'item', cursor: -1 }), false);
  assert.equal(accepts('joinHistory', join), false);
  assert.equal(accepts('joinHistory', { ...join, source: {} }, 1), false);
  assert.equal(accepts('joinHistory', { ...join, reuseSessionId: 's' }, 1), false);
  assert.equal(accepts('joinHistory', { ...join, groupId: 'g' }, 1), false);
  assert.equal(accepts('joinHistory', { ...join, switchFrom: 'm' }, 1), false);
  assert.equal(accepts('joinHistory', { ...join, topics: ['bad'] }, 1), false);
  assert.equal(accepts('unlinkHistory', { sessionId: 's' }), false);
});

/** @param {import('node:test').TestContext} t @param {import('../src/collaboration/host/history').HistoryDialogs} [historyDialogs] */
async function historyFixture(t, historyDialogs) {
  const scratch = resolve('.vscode-test');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(await realpath(scratch), 'history-host-'));
  const data = join(dir, 'data');
  const root = join(dir, 'project');
  const home = join(dir, 'codex');
  const folder = join(home, 'sessions', '2026', '12', '20');
  await Promise.all([mkdir(root), mkdir(data), mkdir(folder, { recursive: true })]);
  const id = randomUUID();
  const file = join(folder, 'rollout-2026-12-20T00-10-20-' + id + '.jsonl');
  const line = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'private question' } }) + '\n';
  await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { cwd: root, source: 'vscode', id } }) + '\n' + line);
  const workspace = { trusted: true, environmentId: 'local:' + process.platform,
    roots: [{ id: 'root', fsPath: root, label: 'project', scheme: 'file' }] };
  let now = Date.now();
  let directory = home;
  let serial = 0;
  const controller = new CollaborationHostController({
    getWorkspaceState: () => workspace,
    getDataRoot: () => data,
    workerClient: new CollaborationWorkerClient(resolve('dist/collaboration-worker.cjs')),
    writeClipboard: async () => { throw new Error('Unexpected clipboard write'); },
    getHistoryHome: () => directory,
    historyDialogs,
    now: () => now
  });
  t.after(async () => {
    await controller.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  controller.bindView('view');
  /** @param {string} type @param {object} payload @param {number} [expectedStateRevision] @param {string} [requestId] */
  const send = async (type, payload, expectedStateRevision, requestId = 'history-' + (++serial)) => {
    const response = await controller.handleRawMessage({
      protocol: 1, viewId: controller.viewId, requestId, type: 'collab.' + type, payload, expectedStateRevision
    });
    assert.ok(response);
    return response;
  };
  const list = async () => {
    const result = await send('listHistory', { agent: 'codex' });
    assert.ok(result.ok && result.data && 'items' in result.data, JSON.stringify(result));
    assert.equal(result.data.items.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /private question|\.jsonl|installationId|nativeSessionId|rollout-/);
    const item = result.data.items[0];
    assert.equal(item.rootId, 'root');
    return { ...item, version: result.stateRevision };
  };
  return { list, send, file, home, workspace, controller, line, dir, root, expire() { now += 610_000; }, changeHome() { directory = data; } };
}

/** @param {import('node:test').TestContext} t */
async function otherProjectFixture(t) {
  /** @type {import('../src/collaboration/host/history').HistoryConfirmation[]} */
  const prompts = [];
  /** @type {string[]} */
  const opened = [];
  const responses = { allow: false, during: async () => {} };
  const f = await historyFixture(t, {
    async confirm(request) { prompts.push(request); await responses.during(); return responses.allow; },
    async openFolder(path) { opened.push(path); }
  });
  const source = join(f.dir, 'original');
  await mkdir(source);
  const meta = JSON.parse((await readFile(f.file, 'utf8')).split('\n')[0]);
  meta.payload.cwd = source;
  await writeFile(f.file, JSON.stringify(meta) + '\n' + f.line);
  const select = async () => {
    const result = await f.send('listHistory', { agent: 'codex' });
    assert.ok(result.ok && result.data && 'items' in result.data);
    const item = result.data.items[0];
    assert.equal(item.unavailableReason, 'other-project');
    assert.doesNotMatch(JSON.stringify(result.data), /private question|rollout-/);
    return { ...item, version: result.stateRevision };
  };
  return { ...f, prompts, opened, responses, select, source };
}

test('external history preview and membership require separate, project-specific consent', async t => {
  const f = await otherProjectFixture(t);
  const created = await f.send('createGroup', { name: 'Research' });
  assert.ok(created.ok && created.data && 'groupId' in created.data);
  const groupId = created.data.groupId;
  const item = await f.select();
  const ref = item.ref;
  const join = { ref, groupId, name: 'Imported', role: 'QA', topics: ['api'] };
  assert.equal((await f.send('previewHistory', { ref })).ok, false);
  assert.equal((await f.send('joinHistory', join, item.version)).ok, false);
  assert.equal(f.prompts.length, 0);
  const preview = () => f.send('previewHistory', { ref, crossProject: true });
  const declined = await preview();
  assert.ok(!declined.ok && declined.error.code === 'CANCELLED');
  assert.equal((await f.send('joinHistory', join, item.version)).ok, false);
  f.responses.allow = true;
  const read = await preview();
  assert.ok(read.ok && read.data && 'messages' in read.data);
  assert.equal(read.data.messages[0].text, 'private question');
  assert.equal((await preview()).ok, true);
  assert.deepEqual(f.prompts.map(p => p.action), ['preview', 'preview']);
  f.responses.allow = false;
  const cancelled = await f.send('joinHistory', join, item.version);
  assert.ok(!cancelled.ok && cancelled.error.code === 'CANCELLED');
  const prompt = f.prompts.at(-1);
  assert.ok(prompt?.action === 'join');
  assert.equal(prompt.group, 'Research');
  assert.equal(prompt.tool, 'codex');
  assert.equal(prompt.identityLabel, item.identityLabel);
  assert.equal(prompt.target, f.root);
  assert.equal(prompt.source, f.source);
  assert.equal((await f.select()).linked, undefined);
  f.responses.allow = true;
  const result = await f.send('joinHistory', join, item.version);
  assert.ok(result.ok && result.data && 'membershipId' in result.data && 'sessionId' in result.data, JSON.stringify(result));
  const { sessionId, membershipId } = result.data;
  const linked = await f.select();
  assert.equal(linked.linked?.groupName, 'Research');
  const details = await f.send('getSession', { sessionId });
  assert.ok(details.ok && details.data && 'detail' in details.data);
  assert.equal(details.data.bindingSuffix, undefined);
  assert.doesNotMatch(JSON.stringify(details), /private question/);
  assert.ok((await f.send('getHistoryBase', { ref, groupId, membershipId, sessionId, subject: 'api.order' })).ok);
  f.responses.allow = false;
  const move = await f.send('joinHistory', {
    ref, newGroupName: 'Other', reuseSessionId: sessionId, switchFrom: membershipId, topics: ['api']
  }, linked.version);
  assert.ok(!move.ok && move.error.code === 'CANCELLED');
  const movePrompt = f.prompts.at(-1);
  assert.ok(movePrompt?.action === 'join');
  assert.equal(movePrompt.previousGroup, 'Research');
  assert.equal(movePrompt.group, 'Other');
  assert.equal((await f.select()).linked?.groupName, 'Research');
  assert.deepEqual(f.opened, []);
  await f.send('closeHistory', {});
  const next = await f.select();
  assert.notEqual(next.ref, ref);
  f.responses.allow = false;
  const again = await f.send('previewHistory', { ref: next.ref, crossProject: true });
  assert.ok(!again.ok && again.error.code === 'CANCELLED');
});

test('opening an original project requires a live reference and leaves the selected project unchanged', async t => {
  const f = await otherProjectFixture(t);
  const { ref } = await f.select();
  const open = () => f.send('openHistoryProject', { ref });
  const denied = await open();
  assert.ok(!denied.ok && denied.error.code === 'CANCELLED');
  assert.deepEqual(f.opened, []);
  f.responses.allow = true;
  assert.ok((await open()).ok);
  assert.deepEqual(f.opened, [f.source]);
  f.responses.during = async () => { f.expire(); };
  assert.equal((await open()).ok, false);
  assert.deepEqual(f.opened, [f.source]);
  assert.equal(f.workspace.roots[0].fsPath, f.root);
});

test('a changed source or closed view invalidates an external history confirmation before writing', async t => {
  const f = await otherProjectFixture(t);
  f.responses.allow = true;
  const { ref, version } = await f.select();
  assert.ok((await f.send('previewHistory', { ref, crossProject: true })).ok);
  f.responses.during = async () => { await appendFile(f.file, f.line); };
  const result = await f.send('joinHistory', {
    ref, newGroupName: 'Target', name: 'Demo', role: 'QA', topics: ['api']
  }, version);
  assert.equal(result.ok, false);
  const snapshot = await f.send('snapshot', {});
  assert.ok(snapshot.ok && snapshot.data && 'groups' in snapshot.data);
  assert.deepEqual(snapshot.data.groups, []);
  f.responses.during = async () => { f.controller.bindView('rotated'); };
  assert.equal((await f.send('openHistoryProject', { ref })).ok, false);
  assert.deepEqual(f.opened, []);
});

test('equally titled sessions with the same ID suffix stay distinguishable without sending their full IDs', async t => {
  const f = await historyFixture(t);
  const [line] = (await readFile(f.file, 'utf8')).split('\n');
  const header = JSON.parse(line);
  const original = header.payload.id;
  const suffix = original.slice(-12);
  const other = randomUUID().slice(0, -12) + suffix;
  const second = f.file.replace(original, other);
  const index = join(f.home, 'session_index.jsonl');
  await Promise.all([
    writeFile(second, JSON.stringify({ ...header, payload: { ...header.payload, id: other } }) + '\n' + f.line),
    writeFile(index, [original, other].map(id => JSON.stringify({ id, thread_name: 'Same name' })).join('\n') + '\n')
  ]);
  const result = await f.send('listHistory', { agent: 'codex' });
  assert.ok(result.ok && result.data && 'items' in result.data);
  const { items } = result.data;
  assert.deepEqual(items.map(item => item.title), ['Same name', 'Same name']);
  assert.notEqual(items[0].identityLabel, items[1].identityLabel);
  assert.ok(items.every(item => item.identityLabel.includes(suffix)));
  assert.ok([original, other].every(id => !JSON.stringify(result).includes(id)));
});

test('a verified session with no visible messages is distinct from a partial or unavailable history', async t => {
  const f = await historyFixture(t);
  const [header] = (await readFile(f.file, 'utf8')).split('\n');
  const hidden = JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'private input' } });
  await writeFile(f.file, header + '\n' + hidden + '\n');
  const item = await f.list();
  const result = await f.send('previewHistory', { ref: item.ref });
  assert.ok(result.ok && result.data && 'messages' in result.data);
  assert.deepEqual(result.data.messages, []);
  assert.equal(result.data.notice, 'metadata');
  assert.doesNotMatch(JSON.stringify(result), /private input/);
  const other = await f.send('listHistory', { agent: 'claude-code' });
  assert.ok(other.ok && other.data && 'items' in other.data);
  assert.equal(other.data.notice, 'unavailable');
  assert.equal((await f.send('previewHistory', { ref: item.ref })).ok, false);
});

test('a history reference expires on close, rotation, timeout, file change or replacement of a configured source', async t => {
  const f = await historyFixture(t);
  const first = await f.list();
  const page = await f.send('previewHistory', { ref: first.ref });
  assert.ok(page.ok && page.data && 'messages' in page.data);
  assert.deepEqual(page.data.messages, [{ role: 'user', text: 'private question' }]);
  await f.send('closeHistory', {});
  assert.equal((await f.send('previewHistory', { ref: first.ref })).ok, false);
  const next = await f.list();
  f.controller.bindView('rotated');
  assert.equal((await f.send('previewHistory', { ref: next.ref })).ok, false);
  const current = await f.list();
  f.expire();
  assert.equal((await f.send('previewHistory', { ref: current.ref })).ok, false);
  const valid = await f.list();
  await appendFile(f.file, f.line);
  const old = await f.send('joinHistory', { ref: valid.ref, newGroupName: 'Group', topics: ['api'],
    name: 'Codex', role: 'QA' }, valid.version);
  assert.ok(!old.ok && old.error.code === 'INVALID_STATE');
  const updated = await f.send('listHistory', { agent: 'codex', refresh: true });
  assert.ok(updated.ok && updated.data && 'items' in updated.data);
  const ref = updated.data.items[0].ref;
  f.changeHome();
  assert.equal((await f.send('previewHistory', { ref })).ok, false);
  const snapshot = await f.send('snapshot', {});
  assert.ok(snapshot.ok && snapshot.data && 'groups' in snapshot.data);
  assert.deepEqual(snapshot.data.groups, []);
  assert.equal((await readFile(f.file, 'utf8')).split('private question').length - 1, 2);
});

test('an old conversation joins once, keeps receipt gaps and must recompare before replacing shared memory', async t => {
  const f = await historyFixture(t);
  const created = await f.send('createGroup', { name: 'Orders' });
  assert.ok(created.ok && created.data && 'groupId' in created.data);
  const groupId = created.data.groupId;
  /** @param {string} subject @param {string} body @param {number} [baseSeq] */
  const decision = (subject, body, baseSeq) => ({
    groupId, subject, title: subject, topic: 'api', risk: 'normal', body, ...(baseSeq && { baseSeq })
  });
  const unrelated = { ...decision('admin', 'separate topic'), topic: 'model' };
  for (const request of [unrelated, decision('page', 'older'), decision('error', 'first'), decision('page', 'current', 2)]) {
    const published = await f.send('publish', request);
    assert.ok(published.ok, JSON.stringify(published));
  }
  const item = await f.list();
  const join = { ref: item.ref, groupId, name: 'Test', role: 'QA', topics: ['api'] };
  const joined = await f.send('joinHistory', join, item.version, 'join');
  assert.ok(joined.ok && joined.data && 'sessionId' in joined.data && 'membershipId' in joined.data);
  const { sessionId, membershipId } = joined.data;
  const again = await f.send('joinHistory', join, item.version, 'join');
  assert.deepEqual(again, joined);
  const linked = await f.list();
  assert.equal(linked.linked?.membershipId, membershipId);
  assert.equal(linked.linked?.historyLinked, true);
  assert.equal(linked.linked?.mode, 'confirm');
  const inbox = async () => {
    const res = await f.send('getSession', { sessionId, pendingOnly: true });
    assert.ok(res.ok && res.data && 'detail' in res.data && res.data.inbox);
    assert.equal(res.data.bindingSuffix, undefined);
    return res.data.inbox.items.map(item => item.seq).sort((a, b) => a - b);
  };
  assert.deepEqual(await inbox(), [3, 4]);
  const receipt = await f.send('confirmReceipt', { groupId, membershipId, seqs: [4] });
  assert.ok(receipt.ok);
  f.controller.bindView('reopened');
  assert.deepEqual(await inbox(), [3]);
  const lookup = { ref: (await f.list()).ref, sessionId, membershipId, groupId, subject: 'error' };
  const revoked = await f.send('getHistoryBase', { ...lookup, ref: linked.ref });
  assert.ok(!revoked.ok && revoked.error.code === 'INVALID_STATE');
  const compare = await f.send('getHistoryBase', lookup);
  assert.ok(compare.ok && compare.data && 'head' in compare.data && compare.data.head);
  assert.equal(compare.data.head.seq, 3);
  assert.equal(compare.stateRevision, receipt.stateRevision);
  const v5 = await f.send('publish', decision('error', 'concurrent', 3), compare.stateRevision);
  assert.ok(v5.ok);
  const excerpt = { ...decision('error', 'reviewed excerpt', 3), sourceMemberId: membershipId, historyRef: lookup.ref };
  const stale = await f.send('publish', excerpt, compare.stateRevision);
  assert.ok(!stale.ok && ['CONFLICT', 'REVISION_CONFLICT'].includes(stale.error.code));
  const latest = await f.send('getHistoryBase', lookup);
  assert.ok(latest.ok && latest.data && 'head' in latest.data && latest.data.head);
  assert.equal(latest.data.head.seq, 5);
  assert.equal(latest.data.head.body, 'concurrent');
  assert.deepEqual(await inbox(), [5]);
  f.expire();
  const expired = await f.send('publish', { ...excerpt, baseSeq: 5 }, latest.stateRevision);
  assert.ok(!expired.ok && expired.error.code === 'INVALID_STATE');
  const historyRef = (await f.list()).ref;
  const rechecked = await f.send('getHistoryBase', { ...lookup, ref: historyRef });
  assert.equal(rechecked.stateRevision, latest.stateRevision);
  const approved = { ...excerpt, historyRef, baseSeq: 5 };
  const v6 = await f.send('publish', approved, latest.stateRevision, 'explicit');
  assert.ok(v6.ok && v6.data && 'seq' in v6.data && v6.data.seq === 6);
  assert.deepEqual(await f.send('publish', approved, latest.stateRevision, 'explicit'), v6);
  await appendFile(f.file, f.line);
  const updated = await f.send('listHistory', { agent: 'codex', refresh: true });
  assert.equal(updated.stateRevision, v6.stateRevision);
  assert.deepEqual(await inbox(), []);
  const unlink = await f.send('unlinkHistory', { sessionId }, updated.stateRevision);
  assert.ok(unlink.ok);
  const denied = await f.send('getHistoryBase', { ...lookup, ref: (await f.list()).ref });
  assert.ok(!denied.ok && denied.error.code === 'NOT_AUTHORIZED');
  assert.equal((await f.list()).linked, undefined);
  const kept = await f.send('getRevision', { groupId, seq: 6 });
  assert.ok(kept.ok && kept.data && 'revision' in kept.data);
  assert.equal(kept.data.revision.body, 'reviewed excerpt');
});

test('only the current trusted local view can obtain the result of an in-flight history lookup', async t => {
  const f = await historyFixture(t);
  const listing = f.send('listHistory', { agent: 'codex' });
  await f.send('closeHistory', {});
  assert.equal((await listing).ok, false);
  f.workspace.environmentId = 'remote:ssh';
  f.controller.invalidateEnvironment();
  const denied = await f.send('listHistory', { agent: 'codex' });
  assert.ok(!denied.ok && denied.error.code === 'NOT_AUTHORIZED');
  f.workspace.trusted = false;
  f.controller.invalidateEnvironment();
  const untrusted = await f.send('listHistory', { agent: 'codex' });
  assert.ok(!untrusted.ok && untrusted.error.code === 'UNTRUSTED');
});

test('a warm directory is paged without rescanning and refresh revokes the old selections', async t => {
  const f = await historyFixture(t);
  const first = await f.list();
  const original = JSON.parse((await readFile(f.file, 'utf8')).split('\n')[0]);
  await Promise.all(Array.from({ length: 21 }, async () => {
    const id = randomUUID();
    await writeFile(f.file.replace(original.payload.id, id),
      JSON.stringify({ ...original, payload: { ...original.payload, id } }) + '\n' + f.line);
  }));
  f.controller.bindView('returned');
  const cached = await f.list();
  assert.notEqual(first.ref, cached.ref);
  const refreshed = await f.send('listHistory', { agent: 'codex', refresh: true });
  assert.ok(refreshed.ok && refreshed.data && 'items' in refreshed.data);
  assert.equal(refreshed.data.items.length, 20);
  assert.ok(Buffer.byteLength(JSON.stringify(refreshed)) < 65536);
  assert.ok(refreshed.data.nextCursor);
  const second = await f.send('listHistory', { agent: 'codex', cursor: refreshed.data.nextCursor });
  assert.ok(second.ok && second.data && 'items' in second.data);
  assert.equal(second.data.items.length, 2);
  assert.equal(second.data.nextCursor, undefined);
  assert.equal((await f.send('previewHistory', { ref: cached.ref })).ok, false);
  const view = f.controller.viewId;
  assert.equal(f.controller.invalidateHistory(), true);
  assert.notEqual(view, f.controller.viewId);
  assert.equal((await f.send('previewHistory', { ref: second.data.items[0].ref })).ok, false);
});
