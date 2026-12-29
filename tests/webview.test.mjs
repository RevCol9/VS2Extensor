import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Script } from 'node:vm';
import { dispatchCollabCommand } from '../src/collaboration/host/handlers';
import { PreviewStore } from '../src/collaboration/host/previews';
import { decodeCollabRequest } from '../src/collaboration/host/protocol';
import { ClipboardRequests } from '../src/collaboration/host/requests';
import { RestorePreviewStore } from '../src/collaboration/host/restore-previews';
import { openCollaborationStore } from '../src/collaboration/storage/store';
import { getWebviewHtml } from '../src/webview.mjs';
import { COLLAB_CONTEXT_PAGES_SCRIPT } from '../src/webview/collab-context-pages.mjs';
import { COLLAB_CORE_SCRIPT } from '../src/webview/collab-core-script.mjs';
import { setImmediate } from 'node:timers/promises';
import { COLLAB_HANDOFF_PAGES_SCRIPT } from '../src/webview/collab-handoff-pages.mjs';
import { COLLAB_SESSION_PAGES_SCRIPT } from '../src/webview/collab-session-pages.mjs';

// Exercise the actual Webview callbacks with deliberately delayed Host responses.
function sessionUi() {
  const nodes = new Map();
  const notices = /** @type {string[]} */ ([]);
  const hints = /** @type {string[]} */ ([]);
  /** @type {Array<{type: string, payload: any, options: any, resolve: (response: any) => void}>} */
  const requests = [];
  /** @param {string} tag @param {string} [style] @param {string} [text] */
  function element(tag, style, text) {
    if (style === 'field-hint' && text) hints.push(text);
    return {
      id: '', value: '', checked: true, firstChild: { append() {} }, append() {}, setAttribute() {},
      isConnected: true, replaceWith() {},
      addEventListener(/** @type {string} */ event, /** @type {Function} */ callback) {
        nodes.set(this.id || tag + ':' + event, (/** @type {any} */ event) => {
          if (tag === 'select') this.value = event;
          if (tag === 'input' && event === undefined) this.checked = !this.checked;
          return callback.call(this, event);
        });
      }
    };
  }
  const members = ['A', 'B'].map(id => ({
    groupId: 'G', membershipId: id, sessionId: id, counts: { approval: 1, ready: 0 }
  }));
  const state = { groups: [], draftDirty: false, activeGroup: { group: { id: 'G' }, members },
    stack: /** @type {any[]} */ ([]), stateRevision: 0, compacting: new Set() };
  const script = new Script(COLLAB_SESSION_PAGES_SCRIPT + COLLAB_HANDOFF_PAGES_SCRIPT +
    '\n({ renderSyncChecklistPage, renderSessionDetailPage, openSessionDetail, renderRevisionDetailPage, openRevisionDetail })');
  const ui = script.runInNewContext({
    state, element, section: element, pageHeader: element, collabMain: element('main'),
    document: { getElementById() {} },
    TOPICS: [], ...new Script(COLLAB_CORE_SCRIPT + '\n({ mergePage, isAntigravity })').runInNewContext(),
    shortId: String, topicLabel: String, modeLabel: String, inboxStateLabel: String, nextRequestId: () => 'req',
    revisionStatusLabel: String, formatTime: String,
    setNotice(/** @type {string} */ _kind, /** @type {string} */ title) { notices.push(title); },
    renderSessionContextCard() {}, refreshCollaboration() {},
    hasDraft: () => state.draftDirty,
    pushPage(/** @type {object} */ page) { state.stack.push({ page }); renderWorkspace(); },
    renderWorkspace,
    sendCollab(/** @type {string} */ type, /** @type {unknown} */ payload, /** @type {unknown} */ options) {
      return new Promise(resolve => requests.push({ type, payload, options, resolve }));
    }
  });
  function renderWorkspace() {
    nodes.clear();
    const page = state.stack.at(-1).page;
    if (page.kind === 'sessionDetail') ui.renderSessionDetailPage(page);
    else if (page.kind === 'revisionDetail') ui.renderRevisionDetailPage(page);
    else ui.renderSyncChecklistPage(page);
  }
  return { state, nodes, requests, renderWorkspace, ui, notices, hints };
}

test('F08 stop remains available during launch and a late reply cannot overwrite the stop notice', async () => {
  const { nodes, requests, renderWorkspace, ui, notices } = sessionUi();
  const opening = ui.openSessionDetail('A');
  const data = inboxResponse('A').data;
  Object.assign(data.detail.session, { agent: 'Codex' });
  requests[0].resolve({ ok: true, stateRevision: 7, data: { ...data, bindingSuffix: 'abcd', pullAvailable: true } });
  await opening;
  const pending = nodes.get('btn-open-pull')();
  renderWorkspace();
  void nodes.get('btn-open-pull')();
  assert.equal(requests.length, 2);
  const stopping = nodes.get('btn-stop-pull')();
  assert.equal(requests[2].type, 'collab.stopPull');
  renderWorkspace();
  void nodes.get('btn-open-pull')();
  void nodes.get('btn-stop-pull')();
  assert.equal(requests.length, 3);
  requests[2].resolve({ ok: true });
  await stopping;
  requests[1].resolve({ ok: false, error: { message: 'late' } });
  await pending;
  assert.equal(notices.at(-1), '已处理停止请求');
  const retry = nodes.get('btn-open-pull')();
  assert.equal(requests[3].type, 'collab.openPull');
  requests[3].resolve({ ok: true });
  await retry;
  assert.equal(notices.at(-1), '已处理启动请求');
});

test('M06-07 only an available bound Codex terminal offers pull, independent of receipt status', async () => {
  for (const pullAvailable of [true, false]) {
    const { nodes, requests, ui } = sessionUi();
    const open = ui.openSessionDetail('A');
    const data = inboxResponse('A').data;
    Object.assign(data.detail.session, { agent: 'Codex' });
    requests[0].resolve({ ok: true, stateRevision: 7, data: { ...data, bindingSuffix: 'abcd', pullAvailable } });
    await open;
    assert.equal(nodes.has('btn-open-pull'), pullAvailable);
    assert.ok(nodes.has('session-inbox-rev-1'));
    assert.equal(requests.length, 1);
  }
});

test('M08-02 an existing channel can be stopped even when new launches are unavailable', async () => {
  for (const mode of ['paused', 'confirm']) {
    const { nodes, requests, ui } = sessionUi();
    const opening = ui.openSessionDetail('A');
    const data = inboxResponse('A').data;
    Object.assign(data.detail.session, { agent: 'Codex', mode });
    requests[0].resolve({ ok: true, stateRevision: 7, data: { ...data, bindingSuffix: 'abcd',
      pullAvailable: mode === 'paused', pullStatus: 'connected', pullVersion: 1 } });
    await opening;
    assert.equal(nodes.has('btn-open-pull'), false);
    assert.equal(nodes.has('btn-stop-pull'), true);
    const stop = nodes.get('btn-stop-pull')();
    assert.equal(requests[1].type, 'collab.stopPull');
    requests[1].resolve({ ok: true, stateRevision: 7 });
    await stop;
  }
});

test('M06-03 sidebar sends only a profile reference and keeps drafts during approval', async () => {
  const { state, nodes, requests, ui } = sessionUi();
  const opening = ui.openSessionDetail('A');
  const detail = { session: { id: 'A', agent: 'Codex', mode: 'confirm' } };
  requests[0].resolve({ ok: true, stateRevision: 7, data: { detail } });
  await opening;
  state.draftDirty = true;
  await nodes.get('btn-pair-session')();
  assert.equal(requests.length, 1);
  state.draftDirty = false;
  const pair = nodes.get('btn-pair-session')();
  assert.equal(requests[1].type, 'collab.pairSession');
  assert.deepEqual({ ...requests[1].payload }, { sessionId: 'A' });
  assert.equal(requests[1].options.expectedStateRevision, 7);
  requests[1].resolve({ ok: true, stateRevision: 8 });
  await setImmediate();
  requests[2].resolve({ ok: true, stateRevision: 8, data: { detail, bindingSuffix: '12345678' } });
  await pair;
  const unpair = nodes.get('btn-unpair-session')();
  assert.equal(requests[3].type, 'collab.unpairSession');
  assert.equal(requests[3].options.expectedStateRevision, 8);
  state.draftDirty = true;
  requests[3].resolve({ ok: true, stateRevision: 9 });
  await setImmediate();
  requests[4].resolve({ ok: true, stateRevision: 9, data: { detail } });
  await unpair;
  assert.equal(state.stack.at(-1).page.revision, 8);
  assert.ok(state.draftDirty);
});

test('M04-R1 unrelated snapshots cannot advance the version of an open profile', async () => {
  const { state, nodes, requests, ui } = sessionUi();
  const opening = ui.openSessionDetail('A');
  const session = { id: 'A', mode: 'auto', workNote: 'old' };
  requests[0].resolve({ ok: true, stateRevision: 7, data: { detail: { session } } });
  await opening;
  state.stateRevision = 9;
  const saving = nodes.get('form:submit')({ preventDefault() {} });
  assert.equal(requests[1].type, 'collab.saveProfile');
  assert.equal(requests[1].options.expectedStateRevision, 7);
  requests[1].resolve({ ok: false, error: { code: 'CONFLICT' } });
  await saving;
  assert.equal(state.stack.at(-1).page.revision, 7);
});

/** @param {string} id */
function inboxResponse(id) {
  return { ok: true, stateRevision: 7, data: {
    detail: { membership: { groupId: 'G', membershipId: id }, session: { id, mode: 'confirm' } },
    inbox: { membershipId: id, counts: { total: 1, received: 0, approval: 1, ready: 0 },
      items: [{ seq: 1, state: 'approval', risk: 'normal' }] }
  } };
}

test('M06-06 sidebar distinguishes evidence and leaves uncertain deliveries out of bulk selection', async () => {
  const label = new Script(COLLAB_CORE_SCRIPT + '\ninboxStateLabel').runInNewContext();
  assert.match(label({ state: 'received', evidence: 'agent' }), /Agent/);
  assert.match(label({ state: 'received', evidence: 'manual' }), /手工/);
  assert.match(label({ state: 'ready', evidence: 'unknown' }), /待核实/);
  assert.match(label({ state: 'approval', evidence: 'handedOff' }), /通道/);
  assert.match(label({ state: 'ready', evidence: 'failed' }), /失败/);
  assert.equal(label({ state: 'blocked' }), '前置失效');
  assert.match(label({ state: 'blocked', evidence: 'unknown' }), /前置失效.*待核实/);
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  state.stack.push({ page: { groupId: 'G' } });
  renderWorkspace();
  const res = inboxResponse('A');
  res.data.inbox.items.push({ ...res.data.inbox.items[0], seq: 2, ...{ evidence: 'unknown' } });
  res.data.inbox.items.push({ ...res.data.inbox.items[0], seq: 3, ...{ state: 'blocked' } });
  res.data.inbox.counts.total += 2;
  requests[0].resolve(res);
  await setImmediate();
  nodes.get('btn-select-normal')();
  assert.deepEqual([...state.stack[0].page.receiver.selectedSeqs], [1]);
  const receiver = state.stack[0].page.receiver;
  receiver.selectedSeqs.add(2);
  receiver.preview = { targetAgent: 'Codex', seqs: [1, 2], approval: { bindingSuffix: '12345678', criticalSeqs: [] } };
  renderWorkspace();
  assert.equal(nodes.has('btn-approve-context'), false);
  assert.equal(nodes.has('btn-confirm-receipt'), true);
});

test('M04-R1 receiver switch clears actions and rejects late inbox, preview and receipt callbacks', async () => {
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  const page = { groupId: 'G' };
  state.stack.push({ page });
  renderWorkspace();
  requests[0].resolve(inboxResponse('A'));
  await setImmediate();
  nodes.get('input:change')();
  const oldConfirm = nodes.get('btn-quick-confirm');
  const preview = nodes.get('btn-gen-preview')();
  nodes.get('select:change')('B');
  assert.equal(nodes.has('btn-quick-confirm'), false);
  await oldConfirm();
  assert.deepEqual(requests.map(r => r.type), ['collab.getSession', 'collab.preview', 'collab.getSession']);
  nodes.get('select:change')('A');
  requests[3].resolve(inboxResponse('A'));
  await setImmediate();
  requests[2].resolve(inboxResponse('B'));
  requests[1].resolve({ ok: true, stateRevision: 7, data: { groupId: 'G', membershipId: 'A' } });
  await preview;
  assert.equal(nodes.has('btn-confirm-receipt'), false);
  assert.equal(state.stack[0].page.receiver.inbox.membershipId, 'A');
  assert.equal(state.stack[0].page.receiver.selectedSeqs.size, 0);
  nodes.get('input:change')();
  state.stateRevision = 12;
  const confirm = nodes.get('btn-quick-confirm')();
  assert.equal(requests[4].payload.membershipId, 'A');
  assert.deepEqual([...requests[4].payload.seqs], [1]);
  assert.equal(requests[4].options.expectedStateRevision, 7);
  requests[4].resolve({ ok: false, error: { code: 'CONFLICT' } });
  await confirm;
});

test('M06-04 critical approval is opt-in per revision and only sends preview references', async () => {
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  const preview = { groupId: 'G', membershipId: 'A', targetAgent: 'Codex', previewId: 'preview-1', seqs: [1, 2],
    approval: { bindingSuffix: '12345678', criticalSeqs: [1, 2] } };
  const inbox = inboxResponse('A').data.inbox;
  state.stack.push({ page: { groupId: 'G', receiver: { membershipId: 'A', sessionId: 'A', inbox, selectedSeqs: new Set([1, 2]), preview } } });
  renderWorkspace();
  const grant = nodes.get('btn-approve-context');
  await grant();
  nodes.get('approve-critical-1')();
  await grant();
  assert.equal(requests.length, 0);
  nodes.get('approve-critical-2')();
  const approved = grant();
  assert.equal(requests[0].type, 'collab.approveContext');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].payload)), { previewId: 'preview-1', criticalSeqs: [1, 2] });
  requests[0].resolve({ ok: true, stateRevision: 8, data: { approvalExpiresAtMs: Date.now() + 60000 } });
  await setImmediate();
  requests[1].resolve(inboxResponse('A'));
  await approved;
  assert.equal(nodes.has('btn-approve-context'), false);
});

test('M06-04 revocation preserves an open profile draft and advances only its own save baseline', async () => {
  const { state, nodes, requests, ui } = sessionUi();
  const open = ui.openSessionDetail('A');
  const response = inboxResponse('A');
  Object.assign(response.data.inbox.items[0], { approvalExpiresAtMs: Date.now() + 120000 });
  requests[0].resolve(response);
  await open;
  state.draftDirty = true;
  const revoke = nodes.get('revoke-approval-1')();
  assert.equal(requests[1].type, 'collab.revokeApproval');
  assert.equal(requests[1].options.expectedStateRevision, 7);
  requests[1].resolve({ ok: true, stateRevision: 8 });
  await revoke;
  assert.equal(state.draftDirty, true);
  const save = nodes.get('form:submit')({ preventDefault() {} });
  assert.equal(requests[2].options.expectedStateRevision, 8);
  requests[2].resolve({ ok: false, error: { code: 'CONFLICT' } });
  await save;
});

test('M04-R1 preview confirmation uses the reviewed member and version, even after a refresh', async () => {
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  state.stack.push({ page: { groupId: 'G' } });
  renderWorkspace();
  requests[0].resolve(inboxResponse('B'));
  await setImmediate();
  assert.equal(nodes.has('btn-quick-confirm'), false);
  nodes.get('select:change')('B');
  requests[1].resolve(inboxResponse('B'));
  await setImmediate();
  nodes.get('input:change')();
  const preview = nodes.get('btn-gen-preview')();
  assert.equal(requests[2].payload.membershipId, 'B');
  requests[2].resolve({ ok: true, stateRevision: 8, data: {
    membershipId: 'B', groupId: 'G', seqs: [1], stateRevision: 8
  } });
  await preview;
  state.stateRevision = 12;
  const confirm = nodes.get('btn-confirm-receipt')();
  assert.equal(requests[3].type, 'collab.confirmReceipt');
  assert.equal(requests[3].payload.membershipId, 'B');
  assert.equal(requests[3].options.expectedStateRevision, 8);
  nodes.get('select:change')('A');
  requests[3].resolve({ ok: true, stateRevision: 9 });
  await confirm;
  assert.equal(state.stateRevision, 12);
  assert.equal(state.stack[0].page.receiver.membershipId, 'A');
  assert.equal(requests.length, 5);
});

test('M04-R3 delivery navigation commits only successful pages and reloads when receipts change', async () => {
  const { state, nodes, requests, ui } = sessionUi();
  Object.assign(state, { activeGroupId: 'G', stateRevision: 3 });
  const cursor = { name: 'Dev', id: 'A' };
  /** @param {string} id @param {number} stateRevision */
  const reply = (id, stateRevision) => ({
    ok: true, stateRevision, data: { revision: {
      groupId: 'G', seq: 1, status: 'active', deliveries: [{ membershipId: id, sessionId: id, state: 'received' }],
      deliveryCounts: { total: 2, received: 2 }, nextDeliveryCursor: id === 'A' ? cursor : undefined
    } }
  });
  const opening = ui.openRevisionDetail('G', 1);
  assert.equal(requests[0].options.expectedStateRevision, 3);
  requests[0].resolve(reply('A', 3));
  await opening;
  const page = state.stack[0].page;
  const failed = nodes.get('btn-next-deliveries')();
  requests[1].resolve({ ok: false });
  await failed;
  assert.equal(page.cursors.length, 0);
  const next = nodes.get('btn-next-deliveries')();
  assert.equal(requests[2].options.expectedStateRevision, 3);
  assert.equal(requests[2].payload.after, cursor);
  requests[2].resolve(reply('B', 3));
  await next;
  assert.equal(page.revision.deliveries[0].membershipId, 'B');
  const back = nodes.get('btn-prev-deliveries')();
  assert.equal(requests[3].payload.after, undefined);
  requests[3].resolve(reply('A', 3));
  await back;
  const drift = nodes.get('btn-next-deliveries')();
  requests[4].resolve(reply('B', 4));
  await setImmediate();
  assert.equal(requests[5].payload.after, undefined);
  assert.equal(requests[5].options.expectedStateRevision, 4);
  requests[5].resolve(reply('A', 4));
  await drift;
  assert.equal(page.version, 4);
  assert.equal(page.cursors.length, 0);
  assert.equal(page.revision.deliveries[0].membershipId, 'A');
});

test('M04-R3 confirming from a revision reloads its delivery totals without overwriting the checklist', async () => {
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  const parent = { kind: 'revisionDetail', version: 7, revision: { groupId: 'G', seq: 1 } };
  state.stack.push({ page: parent }, { page: { groupId: 'G', initialMemberId: 'A' } });
  renderWorkspace();
  requests[0].resolve(inboxResponse('A'));
  await setImmediate();
  nodes.get('input:change')();
  const receipt = nodes.get('btn-quick-confirm')();
  requests[1].resolve({ ok: true, stateRevision: 8 });
  await receipt;
  assert.equal(requests[2].payload.pendingOnly, true);
  assert.equal(requests[3].type, 'collab.getRevision');
  assert.equal(requests[3].options.expectedStateRevision, 8);
  assert.equal(requests[3].payload.seq, 1);
  const revision = { groupId: 'G', seq: 1, deliveryCounts: { received: 1, total: 1 } };
  requests[3].resolve({ ok: true, stateRevision: 8, data: { revision } });
  const pending = inboxResponse('A');
  pending.data.inbox.counts.received = 1;
  pending.data.inbox.items = [];
  requests[2].resolve({ ...pending, stateRevision: 8 });
  await setImmediate();
  assert.equal(parent.version, 8);
  assert.equal(parent.revision, revision);
  assert.equal(state.stack[1].page.receiver.inbox.items.length, 0);
});

test('M04-R3 a receipt refreshes the parent history separately from the pending list', async () => {
  const { state, nodes, requests, ui, renderWorkspace } = sessionUi();
  const opening = ui.openSessionDetail('A');
  requests[0].resolve(inboxResponse('A'));
  await opening;
  const parent = state.stack[0].page;
  state.stack.push({ page: { groupId: 'G', initialMemberId: 'A' } });
  renderWorkspace();
  requests[1].resolve(inboxResponse('A'));
  await setImmediate();
  nodes.get('input:change')();
  const receipt = nodes.get('btn-quick-confirm')();
  requests[2].resolve({ ok: true, stateRevision: 8 });
  await receipt;
  assert.equal(requests[3].payload.pendingOnly, true);
  assert.equal(requests[4].payload.pendingOnly, undefined);
  const history = inboxResponse('A');
  history.stateRevision = 8;
  history.data.inbox.counts.received = 1;
  history.data.inbox.counts.approval = 0;
  history.data.inbox.items[0].state = 'received';
  requests[4].resolve(history);
  requests[3].resolve({ ...history, data: { ...history.data, inbox: { ...history.data.inbox, items: [] } } });
  await setImmediate();
  assert.equal(parent.revision, 8);
  assert.equal(parent.inbox.items[0].state, 'received');
  assert.equal(state.stack[1].page.receiver.inbox.items.length, 0);
});

test('M04-R3 bulk selection respects the 100 receipt limit and excludes critical items', async () => {
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  state.stack.push({ page: { groupId: 'G' } });
  renderWorkspace();
  const response = inboxResponse('A');
  response.data.inbox.counts.total = 102;
  response.data.inbox.items = Array.from({ length: 102 }, (_, i) => ({
    seq: 102 - i, state: 'approval', risk: i === 0 ? 'critical' : 'normal'
  }));
  requests[0].resolve(response);
  await setImmediate();
  nodes.get('btn-select-normal')();
  const selected = state.stack[0].page.receiver.selectedSeqs;
  assert.equal(selected.size, 100);
  assert.equal(selected.has(102), false);
  nodes.get('input:change')();
  assert.equal(state.stack[0].page.receiver.selectedSeqs.size, 100);
  assert.equal(state.stack[0].page.receiver.selectedSeqs.has(1), false);
});

test('F05 manual checklist can explicitly include a received prerequisite without bulk-selecting it', async () => {
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  const page = /** @type {any} */ ({ groupId: 'G' });
  state.stack.push({ page });
  renderWorkspace();
  const response = inboxResponse('A');
  const inbox = response.data.inbox;
  Object.assign(inbox.counts, { total: 2, received: 1 });
  Object.assign(inbox.items[0], { seq: 2, requiresSeqs: [1] });
  requests[0].resolve(response);
  await setImmediate();
  const loading = nodes.get('btn-toggle-received')();
  assert.equal(requests[1].payload.pendingOnly, undefined);
  inbox.items.push({ seq: 1, state: 'received', risk: 'normal' });
  requests[1].resolve(response);
  await loading;
  nodes.get('btn-select-normal')();
  assert.deepEqual([...page.receiver.selectedSeqs], [2]);
  nodes.get('input:change')();
  const pending = nodes.get('btn-gen-preview')();
  assert.deepEqual([...requests[2].payload.seqs], [1, 2]);
  requests[2].resolve({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
  await pending;
});

test('F05 the checklist explains known versions and links oversized history to revision details', async () => {
  const { state, nodes, requests, renderWorkspace, hints } = sessionUi();
  Object.assign(state, { activeGroupId: 'G' });
  state.stack.push({ page: { groupId: 'G' } });
  renderWorkspace();
  const response = inboxResponse('A');
  const inbox = response.data.inbox;
  Object.assign(inbox.counts, { total: 3, received: 1 });
  Object.assign(inbox.items[0], { seq: 103, requiresSeqs: [102], prerequisiteCheck: 'overflow' });
  inbox.items.push(Object.assign({ ...inbox.items[0], seq: 3 }, {
    requiresSeqs: [2], prerequisiteCheck: { knownSeqs: [2], selectSeqs: [1] }
  }));
  requests[0].resolve(response);
  await setImmediate();
  assert.match(hints.join('\n'), /v2.*已知前置.*无需勾选/);
  assert.match(hints.join('\n'), /需同时勾选前置修订 v1/);
  assert.match(hints.join('\n'), /超过 100 项.*替代为新版本/);
  assert.ok(nodes.has('btn-toggle-received'));
  nodes.get('btn-select-normal')();
  assert.deepEqual([...state.stack[0].page.receiver.selectedSeqs], [3]);
  const opening = nodes.get('btn-review-prerequisites-103')();
  assert.equal(requests[1].type, 'collab.getRevision');
  assert.equal(requests[1].options.expectedStateRevision, 7);
  assert.equal(requests[1].payload.seq, 103);
  requests[1].resolve({ ok: true, stateRevision: 7, data: { revision: {
    seq: 103, groupId: 'G', status: 'active', handoffOverflow: true
  } } });
  await opening;
  assert.equal(state.stack.at(-1).page.kind, 'revisionDetail');
});

test('M04-R3 pending pages retain selections and discard them on revision drift', async () => {
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  state.stack.push({ page: { groupId: 'G' } });
  renderWorkspace();
  assert.equal(requests[0].payload.pendingOnly, true);
  /** @param {number} seq */
  function reply(seq) {
    const response = inboxResponse('A');
    const inbox = response.data.inbox;
    inbox.counts.total = 3;
    inbox.items[0].seq = seq;
    if (seq > 1) Object.assign(inbox, { nextCursor: seq });
    return response;
  }
  requests[0].resolve(reply(3));
  await setImmediate();
  nodes.get('input:change')();
  const load = nodes.get('btn-more-pending')();
  assert.equal(requests[1].payload.beforeSeq, 3);
  assert.equal(requests[1].payload.pendingOnly, true);
  requests[1].resolve(reply(2));
  await load;
  nodes.get('input:change')();
  const page = state.stack[0].page;
  assert.deepEqual([...page.receiver.selectedSeqs], [3, 2]);
  const stale = nodes.get('btn-more-pending')();
  requests[2].resolve({ ...reply(1), stateRevision: 8 });
  await setImmediate();
  assert.equal(requests[3].payload.beforeSeq, undefined);
  assert.equal(page.receiver.selectedSeqs.size, 0);
  requests[3].resolve({ ...reply(3), stateRevision: 8 });
  await stale;
  assert.equal(page.receiver.inbox.items.length, 1);
  assert.equal(page.receiver.revision, 8);
});

test('R03 a submitted receipt survives new checkbox state but never confirms the new selection', async () => {
  for (const review of [false, true]) {
    const { state, nodes, requests, renderWorkspace, notices } = sessionUi();
    state.stack.push({ page: { groupId: 'G', kind: 'syncChecklist' } });
    renderWorkspace();
    const initial = inboxResponse('A');
    initial.data.inbox.items.unshift({ seq: 2, risk: 'normal', state: 'approval' });
    initial.data.inbox.counts.total = 2;
    requests[0].resolve(initial);
    await setImmediate();
    nodes.get('input:change')();
    if (review) {
      const preview = nodes.get('btn-gen-preview')();
      requests.at(-1)?.resolve({ ok: true, data: { groupId: 'G', membershipId: 'A', seqs: [1], stateRevision: 7 } });
      await preview;
    }
    const confirming = nodes.get(review ? 'btn-confirm-receipt' : 'btn-quick-confirm')();
    const receipt = requests[requests.length - 1];
    nodes.get('btn-select-normal')();
    assert.deepEqual([...state.stack[0].page.receiver.selectedSeqs], [1, 2]);
    assert.equal(nodes.has('btn-confirm-receipt'), false);
    assert.equal(receipt.type, 'collab.confirmReceipt');
    assert.deepEqual([...receipt.payload.seqs], [1]);
    receipt.resolve({ ok: true, stateRevision: 8 });
    await confirming;
    const refresh = requests[requests.length - 1];
    assert.equal(refresh.type, 'collab.getSession');
    assert.equal(refresh.payload.pendingOnly, true);
    const fresh = inboxResponse('A');
    fresh.data.inbox.items[0].seq = 2;
    refresh.resolve({ ...fresh, stateRevision: 8 });
    await setImmediate();
    const receiver = state.stack[0].page.receiver;
    assert.equal(receiver.revision, 8);
    assert.equal(receiver.selectedSeqs.size, 0);
    assert.equal(receiver.inbox.items[0].seq, 2);
    assert.match(notices.at(-1) ?? '', /已记录手工接收回执/);
  }
});

test('M04-R3 delayed pending page cannot transfer selections to another receiver', async () => {
  const { state, nodes, requests, renderWorkspace } = sessionUi();
  state.stack.push({ page: { groupId: 'G' } });
  renderWorkspace();
  const first = inboxResponse('A');
  Object.assign(first.data.inbox, { nextCursor: 2 });
  requests[0].resolve(first);
  await setImmediate();
  nodes.get('input:change')();
  const loading = nodes.get('btn-more-pending')();
  nodes.get('select:change')('B');
  requests[2].resolve(inboxResponse('B'));
  requests[1].resolve(inboxResponse('A'));
  await loading;
  const receiver = state.stack[0].page.receiver;
  assert.equal(receiver.inbox.membershipId, 'B');
  assert.equal(receiver.selectedSeqs.size, 0);
});

test('M04-R3 history pagination updates only the inbox and rejects mismatched versions', async () => {
  const { state, nodes, requests, ui } = sessionUi();
  const opening = ui.openSessionDetail('A');
  const response = inboxResponse('A');
  Object.assign(response.data.inbox, { nextCursor: 2, items: [{ seq: 2, state: 'received' }] });
  requests[0].resolve(response);
  await opening;
  const original = nodes.get('form:submit');
  const loading = nodes.get('btn-more-inbox')();
  assert.equal(requests[1].payload.beforeSeq, 2);
  assert.equal(requests[1].payload.pendingOnly, undefined);
  requests[1].resolve({ ...inboxResponse('A'), stateRevision: 8 });
  await loading;
  assert.equal(state.stack[0].page.inbox.items.length, 1);
  const retry = nodes.get('btn-more-inbox')();
  requests[2].resolve(inboxResponse('A'));
  await retry;
  assert.deepEqual(Array.from(state.stack[0].page.inbox.items, (/** @type {any} */ i) => i.seq), [2, 1]);
  assert.equal(nodes.get('form:submit'), original);
});

test('concurrent Webview retries keep the original waiter and reject changed payloads', async () => {
  const sent = [];
  const { sendCollab, pendingRequests } = new Script(COLLAB_CORE_SCRIPT +
    "\ncurrentViewId = 'v1'; ({ sendCollab, pendingRequests })").runInNewContext({
    vscode: { postMessage: (/** @type {unknown} */ message) => sent.push(message) }
  });
  const options = { requestId: 'same' };
  const first = sendCollab('collab.createGroup', { name: 'A' }, options);
  const second = sendCollab('collab.createGroup', { name: 'A' }, options);
  assert.equal(first, second);
  const conflict = await sendCollab('collab.createGroup', { name: 'B' }, options);
  assert.equal(conflict.error.code, 'IDEMPOTENCY_MISMATCH');
  assert.equal(sent.length, 1);
  pendingRequests.get('same').resolve({ ok: true });
  assert.ok((await first).ok);
});

test('M07-03 session card distinguishes a missing checkpoint and unconfirmed handoff', () => {
  /** @type {string[]} */
  const labels = [];
  function element(/** @type {string} */ tag, /** @type {string} */ style, /** @type {string} */ label) {
    if (label) labels.push(label);
    return { append() {}, addEventListener() {}, setAttribute() {} };
  }
  const render = new Script(COLLAB_CONTEXT_PAGES_SCRIPT + '\nrenderSessionContextCard').runInNewContext({
    element, section: element, collabMain: { append() {} }
  });
  const contextState = { epoch: 2, needsRestore: true, missingCheckpoint: true, latestRestore: { epoch: 2, status: 'handed_off' } };
  render({ contextState }, {}, undefined);
  assert.match(labels.join(' '), /当前仅支持手动恢复.*已交接待确认.*最近本地保存时间 未知/);
  labels.length = 0;
  render({ contextState: { ...contextState, missingCheckpoint: false } }, {}, undefined);
  assert.doesNotMatch(labels.join(' '), /未记录本次/);
});

/** @param {'conflict' | 'unrecorded' | 'replacement'} scenario */
function restorePage(scenario) {
  /** @type {Map<string, () => Promise<void>>} */
  const clicks = new Map();
  const element = () => ({
    id: '', append() {}, setAttribute() {},
    addEventListener(/** @type {string} */ event, /** @type {() => Promise<void>} */ fn) {
      if (event === 'click') clicks.set(this.id, fn);
    }
  });
  const page = { sessionId: 's1', preview: {
    warnings: scenario === 'replacement' ? [{ kind: 'subject_pending_update', message: '新版未纳入' }] : [],
    previewId: 'p1', sessionId: 's1', digest: 'd'.repeat(64), epoch: 2,
    stateRevision: 7, includedSeqs: [], omissions: [], text: 'restore', byteLength: 7
  }};
  const contextState = { epoch: 2, needsRestore: true };
  const parent = { kind: 'sessionDetail', detail: { session: { id: 's1' } }, contextState };
  const state = { stateRevision: 7, stack: [{ page: parent }, { page }] };
  const seen = { confirmations: 0, title: '', refreshes: 0 };
  const render = new Script(COLLAB_CONTEXT_PAGES_SCRIPT + '\nrenderRestorePreviewPage')
    .runInNewContext({
      state, element, section: element, pageHeader: element, collabMain: element(),
      nextRequestId: () => 'req', popPage: () => state.stack.pop(),
      setNotice(/** @type {string} */ kind, /** @type {string} */ title) { seen.title = title; },
      renderWorkspace() { clicks.clear(); render(page); },
      sendCollab(/** @type {string} */ type, /** @type {unknown} */ payload,
        /** @type {{expectedStateRevision: number}} */ options) {
        if (type === 'collab.restorePreview') {
          assert.equal(JSON.stringify(payload), '{"sessionId":"s1"}');
          seen.refreshes++;
          return { ok: true, stateRevision: 9, data: { digest: 'e'.repeat(64), includedSeqs: [2], warnings: [] } };
        }
        if (type === 'collab.copyRestore') {
          if (scenario === 'unrecorded') return { ok: false, error: { clipboardWritten: true, outcome: 'unknown' } };
          return { ok: true, stateRevision: 8 };
        }
        assert.equal(type, 'collab.confirmRestore');
        assert.equal(options.expectedStateRevision, 8);
        seen.confirmations++;
        return scenario === 'conflict' ? { ok: false, error: { code: 'CONFLICT' } } : { ok: true, stateRevision: 9 };
      }
    });
  render(page);
  return { state, contextState, clicks, seen };
}

test('F02 handoff review starts unchecked, binds to the preview and ignores late responses after a target switch', async () => {
  const controls = new Map();
  function element() {
    return {
      id: '', append() {}, setAttribute() {}, querySelector() {},
      addEventListener(/** @type {string} */ event, /** @type {Function} */ callback) {
        if (this.id) controls.set(this.id, { node: this, invoke: callback });
      }
    };
  }
  const preview = {
    previewId: 'old', stateRevision: 7, digest: 'd'.repeat(64), status: 'ready',
    reviewableRevisions: [{ seq: 1, topic: 'api', risk: 'critical' }, { seq: 2, topic: 'api', risk: 'normal' }]
  };
  const page = { sourceSession: { id: 'A' }, targetMode: 'existing', targetSessionId: 'B', preview };
  const state = { stack: [{ page }], stateRevision: 9, independentSessions: [],
    activeGroup: { members: [{ sessionId: 'B' }, { sessionId: 'C' }] } };
  /** @type {any[]} */
  const requests = [];
  const render = new Script(COLLAB_CONTEXT_PAGES_SCRIPT + '\nrenderHandoffToolPage').runInNewContext({
    state, element, section: element, pageHeader: element, collabMain: element(),
    shortId: String, topicLabel: String, nextRequestId: () => 'exec',
    renderWorkspace() { controls.clear(); render(page); },
    sendCollab(/** @type {string} */ type, /** @type {object} */ payload, /** @type {object} */ options) {
      return new Promise(resolve => requests.push({ type, payload, options, resolve }));
    }
  });
  render(page);
  const review = controls.get('btn-review-handoff');
  const first = controls.get('handoff-review-1');
  assert.equal(review.node.disabled, true);
  assert.equal(first.node.checked, false);
  assert.equal(controls.get('handoff-review-2').node.checked, false);
  first.node.checked = true;
  first.invoke();
  assert.equal(review.node.disabled, false);
  const copy = controls.get('btn-exec-handoff');
  assert.equal(copy.node.disabled, true);
  await copy.invoke();
  const pending = review.invoke();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].type, 'collab.reviewHandoff');
  assert.equal(requests[0].options.expectedStateRevision, 7);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].payload)), { previewId: 'old', seqs: [1] });
  const target = controls.get('select-handoff-existing');
  target.node.value = 'C';
  target.invoke();
  requests[0].resolve({ ok: true, stateRevision: 7, data: { ...preview, previewId: 'checked' } });
  await pending;
  assert.equal(page.preview, null);
  assert.equal(controls.has('btn-exec-handoff'), false);
  await review.invoke();
  assert.equal(requests.length, 1);
});

test('replacement warning offers a fresh preview without approving the update or confirming restore', async () => {
  const { clicks, seen, state } = restorePage('replacement');
  await clicks.get('btn-refresh-restore')?.();
  assert.equal(seen.refreshes, 1);
  assert.equal(seen.confirmations, 0);
  assert.equal(state.stateRevision, 9);
  assert.equal(clicks.has('btn-refresh-restore'), false);
});

test('an unrelated snapshot refresh cannot authorize an older restore preview', async () => {
  const { state, clicks, seen } = restorePage('conflict');
  await clicks.get('btn-copy-restore')?.();
  state.stateRevision = 10;
  await clicks.get('btn-confirm-restore')?.();
  assert.equal(seen.confirmations, 1);
  assert.equal(state.stateRevision, 10);
  assert.equal(clicks.has('btn-confirm-restore'), false);
});

test('an uncertain record write warns that the clipboard already changed', async () => {
  const { state, clicks, seen } = restorePage('unrecorded');
  await clicks.get('btn-copy-restore')?.();
  assert.match(seen.title, /已复制.*结果未知/);
  assert.equal(state.stateRevision, 7);
  assert.equal(clicks.has('btn-confirm-restore'), false);
});

/** @param {object} [api] @param {Parameters<typeof getWebviewHtml>[1]} [options] */
function scopeUi(api = {}, options) {
  const events = new Map();
  const elements = new Map();
  const labels = new Map();
  const listeners = new Map();
  const node = () => ({
    handlers: new Map(),
    id: '', value: '', childNodes: /** @type {Array<{id?: string}>} */ ([]), focus() {},
    classList: { add() {}, remove() {}, toggle() {} }, querySelector() { return null; },
    setAttribute(/** @type {string} */ key, /** @type {string} */ value) {
      if (key === 'aria-label') labels.set(value, this);
    },
    get isConnected() { return !this.id || elements.get(this.id) === this; },
    get firstChild() { return this.childNodes[0]; },
    append(/** @type {Array<{id?: string}>} */ ...children) {
      this.childNodes.push(...children);
      for (const child of children) if (child.id) elements.set(child.id, child);
    },
    replaceChildren() { this.childNodes.length = 0; },
    replaceWith(/** @type {object} */ replacement) { elements.set(this.id, replacement); },
    addEventListener(/** @type {string} */ event, /** @type {Function} */ callback) {
      this.handlers.set(event, callback);
      if (event === 'click') events.set(this.id, callback);
      if (event === 'change' && this.id) events.set(this.id, { node: this, change: callback });
      if (event === 'input') {
        events.set(this.id, this);
        events.set('input', callback);
      }
      if (event === 'submit') events.set('submit', callback);
    }
  });
  const renders = { count: 0 };
  /** @type {object | undefined} */
  let persisted;
  const client = getWebviewHtml('nonce', options).match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(client);
  const ui = new Script(client + `
    currentViewId = 'view';
    renderWorkspace = () => {
      renders.count++;
      const page = state.stack.at(-1)?.page;
      if (!page || ['manageGroup', 'createSession', 'sessionDetail', 'handoffTool', 'restorePreview', 'publish', 'revisionDetail',
          'revisionTimeline', 'pending', 'syncChecklist'].includes(page.kind)) {
        events.clear();
        elements.clear();
        labels.clear();
        collabMain.replaceChildren();
        renderContextBar();
        renderNotice();
        if (page) renderSubPage(page);
        else if (state.tab === 'sessions' && state.activeGroup?.counts) renderSessionsHome();
        else if (state.tab === 'memory' && state.context.status === 'ready') renderMemoryHome();
      }
    };
    renderCollabStats = () => {};
    updateTabCounts = () => {};
    ({ state, applySnapshotData, loadRevisions, refreshCollaboration, initCollaboration, pendingRequests,
       switchTab, pushPage, popPage, persistUiState, renderContextBar, openSessionDetail, openRevisionDetail, collabMain })
  `).runInNewContext({
    events, elements, labels, renders, setTimeout, clearTimeout, crypto,
    window: { scrollTo() {}, addEventListener: listeners.set.bind(listeners) },
    document: { createElement: node, getElementById: (/** @type {string} */ id) => elements.get(id) || node(),
      querySelector: () => null, querySelectorAll: () => [] },
    acquireVsCodeApi: () => ({ postMessage() {}, getState() {}, setState(/** @type {object} */ value) { persisted = value; }, ...api })
  });
  const context = { selectedRootId: 'root', status: 'ready', roots: [] };
  function snapshot(/** @type {string} */ id) {
    const group = { id, name: id };
    return { context, groups: [group], activeGroup: { group }, independentSessions: [] };
  }
  ui.applySnapshotData(snapshot('A'));
  function takeRequest(type = '') {
    if (!type) assert.equal(ui.pendingRequests.size, 1);
    for (const [key, request] of ui.pendingRequests) {
      const message = JSON.parse(request.signature);
      if (type && message.type !== type) continue;
      ui.pendingRequests.delete(key);
      return { message, resolve: request.resolve };
    }
    assert.fail('Missing request ' + type);
  }
  const receive = (/** @type {object} */ data) => listeners.get('message')({ data });
  return { ...ui, events, elements, labels, receive, renders, snapshot, takeRequest, getSaved: () => persisted };
}

const publishedAtMs = new Date(2025, 4, 16, 12, 34, 56).getTime();
const timelineItems = [
  { seq: 8, title: '重发', status: 'active', publishedAtMs, receiptCount: 2,
    source: { name: '来源甲', agent: 'Codex', sessionId: 'session-abc123' } },
  { seq: 4, title: '新格式', status: 'withdrawn', publishedAtMs, baseSeq: 1, receiptCount: 1 }
];
const receipt = { membershipId: 'member-b', name: '同名', agent: 'Codex', sessionId: 'session-123456',
  source: 'manual', receivedAtMs: publishedAtMs };

/** @typedef {{textContent?: string, childNodes: TestElement[]}} TestElement */
/** @param {TestElement} node @returns {string} */
function visibleText(node) {
  return [node.textContent, ...node.childNodes.map(visibleText)].join(' ');
}

const memoryRevision = { groupId: 'A', seq: 3, subject: 'api.result', title: '响应格式', topic: 'api',
  risk: 'normal', status: 'active', publishedAtMs };
const memoryHit = { ...memoryRevision, snippet: '…回滚 <b>A+B*</b> 命中片段…' };
const memoryCursor = { rank: 4, seq: 9 };

async function memoryUi() {
  const posted = new Map();
  /** @type {string[]} */
  const writes = [];
  const ui = scopeUi({
    postMessage(/** @type {{requestId?: string}} */ message) {
      if (message.requestId) posted.set(message.requestId, structuredClone(message));
    },
    setState(/** @type {object} */ value) { writes.push(JSON.stringify(value)); }
  });
  function request(/** @type {string} */ type, /** @type {object} */ payload, version = 7) {
    const { message, resolve } = ui.takeRequest();
    assert.deepEqual(posted.get(message.requestId), message);
    assert.equal(message.type, 'collab.' + type);
    if (type === 'getRevision') assert.equal(message.expectedStateRevision, version);
    if (type === 'searchRevisions') {
      assert.equal(message.expectedStateRevision, version);
      const { limit, ...query } = message.payload;
      if (limit !== undefined) assert.ok(Number.isInteger(limit) && limit >= 1 && limit <= 100);
      assert.deepEqual(query, payload);
    } else {
      assert.deepEqual(message.payload, payload);
    }
    return (/** @type {object} */ response) => { resolve(response); return setImmediate(); };
  }
  const refresh = ui.refreshCollaboration();
  await request('snapshot', { groupId: 'A' })({ ok: true, stateRevision: 7, data: ui.snapshot('A') });
  await refresh;
  ui.switchTab('memory');
  await request('listRevisions', { groupId: 'A' })({ ok: true, stateRevision: 7, data: {
    revisions: [{ ...memoryRevision, seq: 42, title: '普通列表记录', subject: 'api.other' }], nextCursor: 42
  } });
  const input = () => ui.elements.get('memory-search-input');
  function enter(/** @type {string} */ query) {
    const field = input();
    assert.ok(field && !field.disabled);
    field.value = query;
    field.handlers.get('input')({ target: field });
    field.handlers.get('keydown')({ key: 'Enter', target: field, preventDefault() {} });
  }
  // Follow the current DOM even when only the results container was replaced.
  function click(/** @type {string | RegExp} */ target) {
    const nodes = [ui.collabMain];
    for (const node of nodes) {
      if (node.handlers.has('click') && (typeof target === 'string' ? node.id === target : target.test(visibleText(node)))) {
        assert.ok(!node.disabled, String(target));
        return node.handlers.get('click')();
      }
      nodes.push(...node.childNodes);
    }
    assert.fail('Missing button ' + target);
  }
  function search(/** @type {string} */ query, filters = {}, version = 7) {
    return request('searchRevisions', { groupId: 'A', query, status: 'active', ...filters }, version);
  }
  return { ...ui, input, enter, click, search, request, writes, text: () => visibleText(ui.collabMain) };
}

/** @param {object} item @param {typeof memoryCursor} [nextCursor] */
function searchPage(item, nextCursor) {
  return { ok: true, stateRevision: 7, data: { search: { items: [item], nextCursor } } };
}

test('M09-01 Enter searches beyond the loaded list and pages by rank and sequence before opening the exact revision', async () => {
  const ui = await memoryUi();
  assert.match(ui.text(), /普通列表记录/);
  const query = '回滚 A+B*';
  ui.enter(query);
  await ui.search(query)(searchPage({ ...memoryHit, seq: 9, title: '首条命中', subject: 'api.first' }, memoryCursor));
  assert.match(ui.text(), /首条命中/);
  assert.doesNotMatch(ui.text(), /普通列表记录/);
  ui.click(/更多|下一页/);
  await ui.search(query, { after: memoryCursor })(searchPage(memoryHit));
  assert.match(ui.text(), /v3.*响应格式/);
  assert.ok(ui.text().includes(memoryHit.snippet));
  ui.persistUiState();
  ui.click('mem-rev-3');
  assert.equal(ui.state.stack.length, 0);
  await ui.request('getRevision', { groupId: 'A', seq: 3 })({ ok: true, stateRevision: 7,
    data: { revision: { ...memoryRevision, body: '复核后的完整正文' } } });
  assert.match(ui.text(), /v3.*响应格式.*复核后的完整正文/);
  ui.persistUiState();
  assert.ok(ui.writes.length);
  assert.doesNotMatch(ui.writes.join(''), /回滚|命中片段|完整正文/);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M09-01 history and topic filters reach the host and a visible withdrawn version can be inspected', async () => {
  const ui = await memoryUi();
  for (const [label, value] of [['按状态筛选', 'all'], ['按主题筛选', 'api']]) {
    const filter = ui.labels.get(label);
    filter.value = value;
    filter.handlers.get('change')();
  }
  ui.enter('v3');
  const withdrawn = { ...memoryRevision, status: 'withdrawn' };
  await ui.search('v3', { status: 'all', topic: 'api' })(searchPage(withdrawn));
  assert.match(ui.text(), /已撤回/);
  ui.click('mem-rev-3');
  await ui.request('getRevision', { groupId: 'A', seq: 3 })({ ok: true, stateRevision: 7,
    data: { revision: { ...withdrawn, body: '可见的历史正文' } } });
  assert.match(ui.text(), /可见的历史正文/);
});

test('M09-01 new input supersedes late results and clearing drops both pending searches and detail reads', async () => {
  const ui = await memoryUi();
  ui.enter('旧检索');
  const old = ui.search('旧检索');
  ui.enter('回滚');
  await ui.search('回滚')(searchPage(memoryHit));
  await old(searchPage({ ...memoryHit, seq: 9, snippet: '旧检索的过期片段' }, memoryCursor));
  assert.match(ui.text(), /命中片段/);
  assert.doesNotMatch(ui.text(), /过期片段/);
  ui.click('mem-rev-3');
  const detail = ui.request('getRevision', { groupId: 'A', seq: 3 });
  ui.click(/清空/);
  assert.equal(ui.input().value, '');
  assert.doesNotMatch(ui.text(), /命中片段/);
  await detail({ ok: true, stateRevision: 7, data: { revision: { ...memoryRevision, body: '迟到正文' } } });
  assert.equal(ui.state.stack.length, 0);
  ui.enter('回滚');
  const late = ui.search('回滚');
  ui.click(/清空/);
  await late(searchPage(memoryHit));
  assert.doesNotMatch(ui.text() + JSON.stringify(ui.state), /命中片段|迟到正文/);
  assert.equal(ui.input().value, '');
});

test('M09-01 a changed revision, wrong target or cleared body cannot be opened from a hit', async () => {
  for (const change of [{ stateRevision: 8 }, { groupId: 'B' }, { seq: 4 }, { body: '' }]) {
    const ui = await memoryUi();
    ui.enter('回滚');
    await ui.search('回滚')(searchPage(memoryHit));
    ui.click('mem-rev-3');
    const { stateRevision = 7, ...fields } = change;
    await ui.request('getRevision', { groupId: 'A', seq: 3 })({ ok: true, stateRevision,
      data: { revision: { ...memoryRevision, body: '不可见正文', ...fields } } });
    assert.equal(ui.state.stack.length, 0, JSON.stringify(change));
    assert.doesNotMatch(ui.text() + JSON.stringify(ui.state), /命中片段|不可见正文/);
  }
});

test('M09-01 a conflict or a version change while paging evicts the old snippet', async () => {
  for (const conflict of [true, false]) {
    const ui = await memoryUi();
    ui.enter('回滚');
    await ui.search('回滚')(searchPage({ ...memoryHit, seq: 9 }, memoryCursor));
    assert.match(ui.text(), /命中片段/);
    ui.click(/更多|下一页/);
    const late = ui.search('回滚', { after: memoryCursor });
    if (conflict) {
      await late({ ok: false, error: { code: 'CONFLICT' } });
    } else {
      ui.receive({ type: 'collab.refresh', protocol: 1, viewId: 'view' });
      await ui.request('snapshot', { groupId: 'A' })({ ok: true, stateRevision: 8, data: ui.snapshot('A') });
      assert.equal(ui.state.stateRevision, 8);
      assert.doesNotMatch(ui.text(), /命中片段/);
      await late(searchPage({ ...memoryHit, snippet: '过期分页' }));
    }
    assert.doesNotMatch(ui.text() + JSON.stringify(ui.state), /命中片段|过期分页/);
    assert.equal(ui.state.stack.length, 0);
  }
});

test('M09-01 a project switch discards the query, visible snippet and late page even with matching group and version', async () => {
  const ui = await memoryUi();
  ui.enter('回滚');
  await ui.search('回滚')(searchPage({ ...memoryHit, seq: 9 }, memoryCursor));
  ui.click(/更多|下一页/);
  const late = ui.search('回滚', { after: memoryCursor });
  const data = ui.snapshot('A');
  data.context = { ...data.context, selectedRootId: 'other' };
  ui.receive({ type: 'collab.init', protocol: 1, viewId: 'new', context: data.context });
  assert.doesNotMatch(ui.text() + JSON.stringify(ui.state), /回滚|命中片段/);
  await ui.request('snapshot', {})({ ok: true, stateRevision: 7, data });
  await ui.request('listRevisions', { groupId: 'A' })({ ok: true, stateRevision: 7,
    data: { revisions: [{ ...memoryRevision, title: '新项目记录' }] } });
  await late(searchPage(memoryHit));
  assert.equal(ui.input().value, '');
  assert.match(ui.text(), /新项目记录/);
  assert.doesNotMatch(ui.text() + JSON.stringify(ui.state), /回滚|命中片段/);
});

const pendingMember = { membershipId: 'member-b', sessionId: 'session-222222', name: '后处理', agent: 'Codex' };
const pendingPeer = { ...pendingMember, membershipId: 'member-a', sessionId: 'session-111111' };
const blockedNms = { ...pendingMember, seq: 2, title: 'NMS 阈值', kind: 'blocked', reason: 'unavailable', received: true };
const approval = { ...pendingMember, seq: 3, title: '检测约定', kind: 'approval' };
const pendingList = { counts: { approval: 1, verify: 0, blocked: 1 }, items: [approval, blockedNms] };

function pendingSession(pendingCounts = pendingList.counts, membershipId = pendingMember.membershipId) {
  const { sessionId, name, agent } = pendingMember;
  return { ok: true, stateRevision: 7, data: {
    detail: { session: { id: sessionId, name, agent, mode: 'confirm' },
      membership: { groupId: 'A', membershipId, topics: ['model'] } },
    inbox: { membershipId, pendingCounts, counts: { total: 2, received: 1, approval: 1, ready: 0, paused: 0 },
      items: [{ seq: 3, title: approval.title, topic: 'model', state: 'approval', risk: 'normal' },
        { seq: 2, title: blockedNms.title, topic: 'model', state: 'received', evidence: 'manual' }] }
  } };
}

async function pendingUi(members = [pendingPeer, pendingMember]) {
  const ui = scopeUi();
  const counts = pendingSession().data.inbox.counts;
  const data = ui.snapshot('A');
  data.groups.unshift(...ui.snapshot('B').groups);
  Object.assign(data.activeGroup, { counts, recentRevisions: [], memberCount: 2,
    nextMemberCursor: members.length === 1 ? { name: pendingPeer.name, id: pendingPeer.membershipId } : undefined,
    members: members.map(member => ({ ...member, counts, groupId: 'A' })) });
  const refresh = ui.refreshCollaboration();
  ui.takeRequest().resolve({ ok: true, stateRevision: 7, data });
  await refresh;
  const click = (/** @type {string} */ id) => {
    assert.ok(ui.events.has(id) && !ui.elements.get(id)?.disabled, id);
    return ui.events.get(id)();
  };
  function request(/** @type {string} */ type, /** @type {object} */ payload, revision = 7) {
    const { message, resolve } = ui.takeRequest();
    assert.equal(message.type, 'collab.' + type);
    assert.deepEqual(message.payload, payload);
    if (['getPendingPage', 'getRevision', 'confirmReceipt'].includes(type)) assert.equal(message.expectedStateRevision, revision);
    return resolve;
  }
  function page(/** @type {object} */ pending = pendingList, query = {}, revision = 7) {
    request('getPendingPage', { groupId: 'A', ...query }, revision)({ ok: true, stateRevision: revision, data: { pending } });
    return setImmediate();
  }
  function checkCounts(/** @type {typeof pendingList.counts} */ expected) {
    const all = expected.approval + expected.verify + expected.blocked;
    for (const [kind, count] of Object.entries({ all, ...expected })) {
      assert.match(visibleText(ui.elements.get('pending-kind-' + kind)), new RegExp('\\b' + count + '\\b'), kind);
    }
  }
  return { ...ui, click, request, page, checkCounts, text: () => visibleText(ui.collabMain) };
}

test('M08-04 the current group opens on demand and distinguishes approval, send evidence and blocked receipts', async () => {
  const ui = await pendingUi();
  assert.equal(ui.pendingRequests.size, 0);
  const open = ui.events.get('btn-open-pending');
  ui.click('btn-open-pending');
  open();
  const verify = ['handedOff', 'unknown', 'failed', 'authorized'].map((reason, i) =>
    ({ ...pendingMember, seq: 8 - i, title: '验证项 ' + (8 - i), kind: 'verify', reason }));
  await ui.page({ counts: { approval: 1, verify: 4, blocked: 2 }, items: [...verify,
    { ...pendingPeer, seq: 4, title: '多级依赖', kind: 'blocked', reason: 'overflow' }, approval, blockedNms] });
  assert.equal(ui.state.stack.at(-1).page.kind, 'pending');
  const text = ui.text();
  ui.checkCounts({ approval: 1, verify: 4, blocked: 2 });
  assert.match(text, /待批准.*待核实.*前置失效/);
  assert.match(text, /已交给通道.*结果未知.*发送失败.*已授权 · 未发送/);
  assert.match(text, /超限|超过上限/);
  assert.match(text, /v2.*NMS 阈值.*前置不可用.*已接收/);
  assert.equal(ui.events.has('pending-handoff-member-b-2'), false);
  assert.doesNotMatch(text, /v1\b|undefined/);
  assert.equal(ui.pendingRequests.size, 0);
  ui.persistUiState();
  assert.doesNotMatch(JSON.stringify(ui.getSaved()), /NMS 阈值|后处理|member-b/);
});

test('M08-04 filters reset the composite cursor and each page replaces rows and recounts even at the same revision', async () => {
  const ui = await pendingUi();
  const first = { ...pendingPeer, seq: 6, title: '同一版本', kind: 'verify', reason: 'authorized' };
  const second = { ...first, ...pendingMember, reason: 'unknown' };
  const after = { seq: 6, membershipId: first.membershipId };
  const counts = { approval: 1, verify: 2, blocked: 1 };
  const next = { approval: 2, verify: 1, blocked: 1 };
  ui.click('btn-open-pending');
  await ui.page({ counts, items: [first], nextCursor: after });
  ui.click('btn-next-pending');
  await ui.page({ counts, items: [second, approval, blockedNms] }, { after });
  ui.click('pending-kind-approval');
  const late = ui.request('getPendingPage', { groupId: 'A', kind: 'approval' });
  ui.click('pending-kind-verify');
  await ui.page({ counts, items: [first], nextCursor: after }, { kind: 'verify' });
  late({ ok: true, stateRevision: 7, data: { pending: { counts, items: [approval] } } });
  await setImmediate();
  assert.doesNotMatch(ui.text(), /检测约定/);
  ui.checkCounts(counts);
  ui.click('btn-next-pending');
  await ui.page({ counts: next, items: [second] }, { kind: 'verify', after });
  ui.checkCounts(next);
  assert.match(ui.text(), /后处理 #222222/);
  assert.doesNotMatch(ui.text(), /111111|已授权/);
  ui.click('btn-prev-pending');
  await ui.page({ counts: next, items: [second] }, { kind: 'verify' });
  const expired = { ...approval, ...pendingPeer, seq: first.seq, title: first.title };
  ui.click('pending-kind-approval');
  await ui.page({ counts: next, items: [expired, approval] }, { kind: 'approval' });
  assert.doesNotMatch(ui.text(), /结果未知|已授权/);
  ui.click('pending-kind-blocked');
  await ui.page({ counts: next, items: [blockedNms] }, { kind: 'blocked' });
  assert.match(ui.text(), /NMS 阈值/);
  ui.click('pending-kind-all');
  await ui.page({ counts: next, items: [expired, second, approval, blockedNms] });
  assert.match(ui.text(), /检测约定.*NMS 阈值/);
});

test('M08-04 member pending keeps the inbox totals separate, guards a draft and updates the parent on return', async () => {
  const ui = await pendingUi();
  const { sessionId, membershipId } = pendingMember;
  const counts = { approval: 0, verify: 1, blocked: 1 };
  const session = pendingSession(counts);
  session.data.detail.session.mode = 'auto';
  Object.assign(session.data.inbox.counts, { approval: 0, ready: 1 });
  Object.assign(session.data.inbox.items[0], { state: 'ready', approvalExpiresAtMs: Date.now() + 60_000 });
  ui.click('member-row-member-b');
  ui.request('getSession', { sessionId })(session);
  await setImmediate();
  assert.match(ui.text(), /1\/2 已接收/);
  assert.match(ui.elements.get('btn-session-pending').textContent, /\b2\b/);
  assert.match(ui.text(), /待批准 0.*待核实 1.*前置失效 1/);
  const draft = ui.events.get('input-new-blocker');
  draft.value = '暂存的私有问题';
  ui.events.get('input')();
  ui.click('btn-session-pending');
  ui.click('btn-keep-draft');
  assert.equal(ui.pendingRequests.size, 0);
  assert.equal(ui.events.get('input-new-blocker').value, draft.value);
  ui.click('btn-session-pending');
  ui.click('btn-discard-draft');
  const authorized = { ...approval, kind: 'verify', reason: 'authorized' };
  await ui.page({ counts, items: [authorized, blockedNms] }, { membershipId });
  ui.checkCounts(counts);
  assert.doesNotMatch(ui.text(), /暂存的私有问题/);
  ui.click('pending-kind-verify');
  await ui.page({ counts, items: [authorized] }, { membershipId, kind: 'verify' });
  ui.click('btn-refresh-pending');
  const expired = { approval: 0, verify: 0, blocked: 1 };
  await ui.page({ counts: expired, items: [] }, { membershipId, kind: 'verify' });
  ui.checkCounts(expired);
  assert.doesNotMatch(ui.text(), /检测约定/);
  ui.click('btn-page-back');
  const fresh = structuredClone(session);
  fresh.data.inbox.pendingCounts = expired;
  Object.assign(fresh.data.inbox.items[0], { approvalExpiresAtMs: Date.now() - 1 });
  ui.request('getSession', { sessionId })(fresh);
  await setImmediate();
  assert.match(ui.elements.get('btn-session-pending').textContent, /\b1\b/);
  assert.match(ui.text(), /待批准 0.*待核实 0.*前置失效 1/);
  assert.match(ui.text(), /1\/2 已接收/);
  assert.equal(ui.events.get('input-new-blocker').value, '');
});

test('M08-04 same-name members sharing a version open the exact revision and session, then reload pending', async () => {
  const ui = await pendingUi();
  const list = { counts: { approval: 1, verify: 0, blocked: 2 },
    items: [approval, { ...blockedNms, ...pendingPeer }, blockedNms] };
  ui.click('btn-open-pending');
  await ui.page(list);
  assert.match(ui.text(), /后处理 #111111.*后处理 #222222/);
  ui.click('pending-session-member-b-2');
  const lateSession = ui.request('getSession', { sessionId: pendingMember.sessionId });
  ui.click('pending-revision-member-b-2');
  lateSession(pendingSession());
  await setImmediate();
  ui.request('getRevision', { groupId: 'A', seq: 2 })({ ok: true, stateRevision: 7, data: { revision: {
    groupId: 'A', seq: 2, title: blockedNms.title, status: 'active', body: '准确的下游正文'
  } } });
  await setImmediate();
  assert.match(ui.text(), /准确的下游正文/);
  ui.click('btn-page-back');
  await ui.page(list);
  ui.click('pending-session-member-b-2');
  ui.request('getSession', { sessionId: pendingMember.sessionId })(pendingSession());
  await setImmediate();
  assert.match(ui.text(), /后处理 #222222/);
  assert.match(ui.text(), /待批准 1.*待核实 0.*前置失效 1/);
  ui.click('btn-page-back');
  await ui.page({ counts: { approval: 0, verify: 1, blocked: 2 },
    items: [{ ...approval, kind: 'verify', reason: 'handedOff' }, ...list.items.slice(1)] });
  ui.checkCounts({ approval: 0, verify: 1, blocked: 2 });
  assert.doesNotMatch(ui.text(), /准确的下游正文/);
});

test('M08-04 a handoff outside the loaded members starts unchecked and a receipt refreshes the group at its new revision', async () => {
  const ui = await pendingUi([pendingPeer]);
  const { sessionId, membershipId } = pendingMember;
  const { detail, inbox } = pendingSession().data;
  ui.click('btn-open-pending');
  await ui.page();
  ui.click('pending-handoff-member-b-3');
  ui.request('getSession', { sessionId, pendingOnly: true, beforeSeq: 4, limit: 1 })({
    ok: true, stateRevision: 7, data: { detail, inbox: { membershipId, counts: inbox.counts, items: [inbox.items[0]] } }
  });
  await setImmediate();
  assert.match(ui.text(), /后处理 #222222.*人工确认.*v3 · 检测约定/);
  assert.doesNotMatch(ui.text(), /111111/);
  assert.equal(ui.elements.get('btn-quick-confirm').disabled, true);
  assert.equal(ui.elements.get('btn-gen-preview').disabled, true);
  ui.click('btn-select-normal');
  const confirming = ui.click('btn-quick-confirm');
  ui.request('confirmReceipt', { groupId: 'A', membershipId, seqs: [3] })({ ok: true, stateRevision: 8 });
  await setImmediate();
  ui.takeRequest('collab.snapshot').resolve({ ok: true, stateRevision: 8, data: ui.snapshot('A') });
  ui.request('getSession', { sessionId, pendingOnly: true })({ ok: true, stateRevision: 8, data: {
    detail, inbox: { membershipId, items: [], counts: { ...inbox.counts, approval: 0, received: 2 } }
  } });
  await confirming;
  ui.click('btn-page-back');
  const counts = { approval: 0, verify: 0, blocked: 1 };
  await ui.page({ counts, items: [blockedNms] }, {}, 8);
  ui.checkCounts(counts);
  assert.doesNotMatch(ui.text(), /检测约定/);
  assert.match(ui.text(), /NMS 阈值.*已接收/);
});

test('M08-04 pending rejects another membership of the same session and a mismatched revision', async () => {
  for (const target of ['session', 'revision']) {
    const ui = await pendingUi();
    ui.click('btn-open-pending');
    await ui.page();
    ui.click('pending-' + target + '-member-b-2');
    if (target === 'session') {
      ui.request('getSession', { sessionId: pendingMember.sessionId })(pendingSession(pendingList.counts, 'rejoined'));
    } else {
      ui.request('getRevision', { groupId: 'A', seq: 2 })({ ok: true, stateRevision: 7, data: { revision: {
        groupId: 'A', seq: 4, status: 'active', body: '其他版本的正文'
      } } });
    }
    await setImmediate();
    assert.equal(ui.events.has('submit'), false);
    assert.doesNotMatch(ui.text(), /其他版本的正文|NMS 阈值/);
  }
});

test('M08-04 conflict, missing scope and revision drift invalidate the old page and its cursor', async () => {
  for (const code of ['CONFLICT', 'NOT_FOUND', 'drift']) {
    const ui = await pendingUi();
    const after = { seq: 3, membershipId: approval.membershipId };
    ui.click('btn-open-pending');
    await ui.page({ ...pendingList, items: [approval], nextCursor: after });
    ui.click('btn-next-pending');
    ui.request('getPendingPage', { groupId: 'A', after })(code === 'drift'
      ? { ok: true, stateRevision: 8, data: { pending: pendingList } }
      : { ok: false, error: { code } });
    await setImmediate();
    assert.doesNotMatch(ui.text(), /检测约定|NMS 阈值/);
    assert.equal(ui.events.has('btn-next-pending'), false);
    assert.equal(ui.events.has('pending-revision-member-b-3'), false);
    if (code === 'NOT_FOUND') {
      assert.equal(ui.pendingRequests.size, 0);
    } else {
      ui.request('snapshot', { groupId: 'A' })({ ok: true, stateRevision: 8, data: ui.snapshot('A') });
      await setImmediate();
      await ui.page({ counts: { approval: 0, verify: 0, blocked: 0 }, items: [] }, {}, 8);
      assert.doesNotMatch(ui.text(), /检测约定|NMS 阈值/);
    }
  }
});

test('M08-04 late pending replies cannot replace a reopened page or cross a project switch', async () => {
  const ui = await pendingUi();
  ui.click('btn-open-pending');
  await ui.page();
  ui.click('btn-refresh-pending');
  const late = ui.request('getPendingPage', { groupId: 'A' });
  ui.click('btn-page-back');
  ui.click('btn-open-pending');
  await ui.page({ counts: { approval: 0, verify: 0, blocked: 1 }, items: [blockedNms] });
  late({ ok: true, stateRevision: 7, data: { pending: pendingList } });
  await setImmediate();
  assert.match(ui.text(), /NMS 阈值/);
  assert.doesNotMatch(ui.text(), /检测约定/);
  ui.click('pending-session-member-b-2');
  const detail = ui.request('getSession', { sessionId: pendingMember.sessionId });
  ui.initCollaboration({ viewId: 'new', context: ui.snapshot('A').context });
  ui.takeRequest().resolve({ ok: true, stateRevision: 3, data: ui.snapshot('A') });
  await setImmediate();
  detail(pendingSession());
  await setImmediate();
  assert.equal(ui.state.stateRevision, 3);
  assert.equal(ui.state.stack.length, 0);
  assert.doesNotMatch(ui.text(), /后处理|NMS 阈值/);
});

async function timelineUi(body = '旧正文') {
  const ui = scopeUi();
  ui.state.stateRevision = 7;
  const revision = { groupId: 'A', ...timelineItems[1], body };
  const opening = ui.openRevisionDetail('A', 4);
  ui.takeRequest().resolve({ ok: true, stateRevision: 7, data: { revision } });
  await opening;
  const click = (/** @type {string} */ id) => ui.events.get(id)();
  function request(/** @type {string} */ type, seq = 4, cursor = {}, version = 7) {
    const { message, resolve } = ui.takeRequest();
    assert.equal(message.type, 'collab.' + type);
    assert.deepEqual(message.payload, { groupId: 'A', seq, ...cursor });
    assert.equal(message.expectedStateRevision, version);
    return resolve;
  }
  function showTimeline() {
    click('btn-revision-timeline');
    request('getRevisionTimeline')({ ok: true, stateRevision: 7, data: { timeline: { items: timelineItems, nextBeforeSeq: 4 } } });
    return setImmediate();
  }
  return { ...ui, revision, click, request, showTimeline, text: () => visibleText(ui.collabMain) };
}

test('M08-03 timeline is opt-in, follows explicit bases only and pages versions without retaining earlier rows', async () => {
  const cleared = await timelineUi('');
  assert.equal(cleared.events.has('btn-revision-timeline'), false);
  const ui = await timelineUi();
  assert.equal(ui.pendingRequests.size, 0);
  const open = ui.events.get('btn-revision-timeline');
  await ui.showTimeline();
  open();
  assert.equal(ui.pendingRequests.size, 0);
  const text = ui.text();
  assert.match(text, /v8 · 重发.*发布 · 2025.*12:34.*来源会话 · 来源甲 #abc123 · Codex.*v4 · 新格式.*替代 v1.*撤回 · 未记录/);
  assert.doesNotMatch(text, /替代 v4|旧正文/);
  const more = ui.click('btn-next-timeline');
  ui.request('getRevisionTimeline', 4, { beforeSeq: 4 })({ ok: true, stateRevision: 7, data: { timeline: {
    items: [{ seq: 1, status: 'replaced', title: '旧格式', publishedAtMs, receiptCount: 0 }]
  } } });
  await more;
  assert.match(ui.text(), /v1 · 旧格式.*已替代/);
  assert.doesNotMatch(ui.text(), /重发|新格式|来源甲/);
  assert.equal(ui.elements.get('timeline-receipts-1').disabled, true);
  const back = ui.click('btn-prev-timeline');
  ui.request('getRevisionTimeline')({ ok: true, stateRevision: 7, data: { timeline: { items: timelineItems } } });
  await back;
  assert.doesNotMatch(ui.text(), /旧格式/);
  ui.persistUiState();
  assert.doesNotMatch(JSON.stringify(ui.getSaved()), /旧正文|新格式|来源甲/);
});

test('M08-03 only the expanded version owns the receipt cursor, and late replies cannot replace it', async () => {
  const ui = await timelineUi();
  await ui.showTimeline();
  const late = ui.click('timeline-receipts-4');
  const resolveLate = ui.request('getRevisionReceipts');
  const first = ui.click('timeline-receipts-8');
  ui.click('timeline-receipts-8');
  const after = { receivedAtMs: publishedAtMs, membershipId: receipt.membershipId };
  ui.request('getRevisionReceipts', 8)({ ok: true, stateRevision: 7, data: { receipts: { items: [receipt], nextCursor: after } } });
  await first;
  resolveLate({ ok: true, stateRevision: 7, data: { receipts: { items: [{ ...receipt, name: '过期成员' }] } } });
  await late;
  assert.match(ui.text(), /同名 #123456.*手工核实 · 2025.*12:34/);
  assert.doesNotMatch(ui.text(), /过期成员|已完成/);
  const next = ui.click('btn-next-timeline-receipts');
  ui.request('getRevisionReceipts', 8, { after })({ ok: true, stateRevision: 7, data: { receipts: {
    items: [{ ...receipt, source: 'agent', sessionId: 'session-654321', membershipId: 'member-c' }]
  } } });
  await next;
  assert.match(ui.text(), /同名 #654321.*Agent 回执/);
  assert.doesNotMatch(ui.text(), /手工核实|123456/);
  const back = ui.click('btn-prev-timeline-receipts');
  ui.request('getRevisionReceipts', 8)({ ok: true, stateRevision: 7, data: { receipts: { items: [receipt], nextCursor: after } } });
  await back;
  assert.match(ui.text(), /手工核实/);
  ui.click('timeline-receipts-8');
  assert.doesNotMatch(ui.text(), /同名/);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-03 opening a revision returns to the same timeline and drops any earlier confirmation', async () => {
  const ui = await timelineUi();
  ui.click('btn-delete-revision');
  assert.match(ui.text(), /确认清除/);
  const confirm = ui.events.get('btn-confirm-revision-action');
  await ui.showTimeline();
  const open = ui.click('timeline-revision-8');
  ui.click('timeline-revision-8');
  ui.request('getRevision', 8)({ ok: true, stateRevision: 7, data: { revision: {
    ...ui.revision, ...timelineItems[0], body: '新正文'
  } } });
  await open;
  assert.match(ui.text(), /新正文/);
  ui.click('btn-revision-timeline');
  assert.match(ui.text(), /v8 · 重发/);
  ui.popPage();
  assert.match(ui.text(), /旧正文/);
  assert.doesNotMatch(ui.text(), /确认清除/);
  await confirm();
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-03 a denied background receipt clears cached history without closing a newer draft', async () => {
  const ui = await timelineUi();
  await ui.showTimeline();
  const pending = ui.click('timeline-receipts-8');
  const reply = ui.request('getRevisionReceipts', 8);
  ui.state.overviewRevision = 7;
  ui.click('btn-manage-group-top');
  const draft = ui.state.stack.at(-1).page;
  draft.draftName = '未提交组名';
  ui.state.draftDirty = true;
  ui.popPage();
  reply({ ok: false, error: { code: 'NOT_FOUND' } });
  await pending;
  assert.equal(ui.state.stack.at(-1).page, draft);
  assert.equal(ui.state.draftDirty, true);
  assert.equal(ui.pendingRequests.size, 0);
  assert.doesNotMatch(JSON.stringify(ui.state.stack), /旧正文|来源甲/);
  ui.click('btn-keep-draft');
  assert.equal(draft.draftName, '未提交组名');
});

test('M08-03 a conflict, denied read or inconsistent detail evicts the timeline and its cached anchor', async () => {
  for (const type of ['getRevisionTimeline', 'getRevisionReceipts', 'getRevision']) {
    const ui = await timelineUi();
    await ui.showTimeline();
    ui.state.revisions = ui.state.activeGroup.recentRevisions = [ui.revision];
    const action = ui.click(type === 'getRevisionTimeline' ? 'btn-next-timeline' :
      type === 'getRevisionReceipts' ? 'timeline-receipts-4' : 'timeline-revision-4');
    ui.request(type, 4, type === 'getRevisionTimeline' ? { beforeSeq: 4 } : {})(type === 'getRevision'
      ? { ok: true, stateRevision: 8, data: { revision: ui.revision } }
      : { ok: false, error: { code: type === 'getRevisionTimeline' ? 'CONFLICT' : 'NOT_FOUND' } });
    await action;
    assert.equal(ui.state.stack.length, 0);
    assert.doesNotMatch(JSON.stringify(ui.state) + ui.text(), /新格式|旧正文|来源甲/);
    assert.match(ui.state.notice.title, /失效/);
    const refresh = ui.takeRequest();
    assert.equal(refresh.message.type, 'collab.snapshot');
    refresh.resolve({ ok: true, stateRevision: 8, data: ui.snapshot('A') });
    await setImmediate();
    assert.equal(ui.state.stateRevision, 8);
  }
});

test('M08-03 a failed refresh cannot leave a cleared revision on screen or in back navigation', async () => {
  const ui = await timelineUi();
  await ui.showTimeline();
  const open = ui.click('timeline-revision-4');
  ui.request('getRevision')({ ok: true, stateRevision: 7, data: { revision: ui.revision } });
  await open;
  const refresh = ui.refreshCollaboration();
  ui.takeRequest().resolve({ ok: false, error: { code: 'CONFLICT' } });
  await refresh;
  assert.equal(ui.state.stack.length, 0);
  assert.doesNotMatch(ui.text(), /旧正文|新格式/);
});

test('M08-03 refresh rechecks visibility before returning to a changed anchor and ignores late project replies', async () => {
  const ui = await timelineUi();
  await ui.showTimeline();
  const loading = ui.click('timeline-receipts-4');
  const late = ui.request('getRevisionReceipts');
  const refresh = ui.refreshCollaboration();
  ui.takeRequest().resolve({ ok: true, stateRevision: 8, data: ui.snapshot('A') });
  await refresh;
  assert.doesNotMatch(ui.text() + JSON.stringify(ui.state.stack), /新格式|旧正文|来源甲/);
  const previous = ui.request('getRevisionTimeline', 4, {}, 8);
  ui.initCollaboration({ viewId: 'new', context: ui.snapshot('A').context });
  ui.takeRequest().resolve({ ok: true, stateRevision: 7, data: ui.snapshot('A') });
  await setImmediate();
  previous({ ok: true, stateRevision: 8, data: { timeline: { items: timelineItems } } });
  late({ ok: true, stateRevision: 7, data: { receipts: { items: [receipt] } } });
  await loading;
  assert.equal(ui.state.stack.length, 0);
  assert.equal(ui.state.stateRevision, 7);
  assert.doesNotMatch(ui.text(), /新格式|旧正文|同名/);
});

test('F05 publish reserves one handoff slot and explains the transitive limit on rejection', async () => {
  const { state, events, pushPage, takeRequest, pendingRequests } = scopeUi();
  state.activeGroup.members = [];
  state.activeGroup.subscribersByTopic = {};
  pushPage({ kind: 'publish', groupId: 'A' });
  const field = events.get('input-requires-seqs');
  const seqs = Array.from({ length: 100 }, (_, i) => i + 1);
  field.value = seqs.join(',');
  await events.get('submit')({ preventDefault() {} });
  assert.equal(pendingRequests.size, 0);
  assert.match(state.notice.message, /99.*间接前置.*100/);
  field.value = seqs.slice(0, 99).join(',');
  const pending = events.get('submit')({ preventDefault() {} });
  const request = takeRequest();
  assert.equal(request.message.payload.requiresSeqs.length, 99);
  request.resolve({ ok: false, error: { code: 'INVALID_INPUT' } });
  await pending;
  assert.match(state.notice.message, /间接前置.*100.*精简/);
});

test('F05 publish picker keeps prerequisites separate from the replacement and supports explicit removal', async () => {
  const { state, events, pushPage, takeRequest, pendingRequests } = scopeUi();
  state.activeGroup.members = [];
  state.activeGroup.subscribersByTopic = {};
  state.activeGroup.recentRevisions = [
    { seq: 3, subject: 'three', title: 'third', topic: 'api', status: 'active', requiresSeqs: [1] },
    { seq: 2, title: 'second', status: 'active' }
  ];
  pushPage({ kind: 'publish', groupId: 'A' });
  const replace = events.get('select-replace-target');
  replace.node.value = '3';
  replace.change();
  const field = events.get('input-requires-seqs');
  assert.equal(field.value, 'v1');
  const picker = events.get('select-add-prerequisite');
  picker.node.value = '2';
  picker.change();
  assert.equal(field.value, 'v1, v2');
  const submit = () => events.get('submit')({ preventDefault() {} });
  for (const invalid of ['v3', 'v2,2', '0', '1.5', '-1', 'v1,']) {
    field.value = invalid;
    await submit();
    assert.equal(pendingRequests.size, 0);
  }
  for (const raw of ['v1，2', '']) {
    field.value = raw;
    const pending = submit();
    const request = takeRequest();
    assert.equal(request.message.type, 'collab.publish');
    assert.equal(request.message.payload.baseSeq, 3);
    assert.deepEqual(request.message.payload.requiresSeqs, raw ? [1, 2] : []);
    request.resolve({ ok: false, error: { code: 'INVALID_INPUT' } });
    await pending;
  }
});

function restoredSession(revision = 9, workNote = 'old') {
  return {
    ok: true, stateRevision: revision, data: {
      detail: { session: { id: 's1', agent: 'Codex', mode: 'auto', name: 'S', role: 'dev', rules: '', workNote } },
      contextState: { epoch: 2, needsRestore: revision < 9, openBlockers: [],
        latestRestore: revision < 8 ? undefined : { status: revision === 8 ? 'handed_off' : 'confirmed', epoch: 2 } }
    }
  };
}

test('blocker expiry stays visible in both languages with or without open items', async () => {
  for (const language of /** @type {const} */ (['zh-CN', 'en'])) {
    for (const populated of [false, true]) {
      const ui = scopeUi({}, { language });
      const detail = restoredSession();
      if (populated) Object.assign(detail.data.contextState, {
        openBlockers: [{ id: 'item', text: 'Check the units', status: 'open', createdEpoch: 1, lastTouchedEpoch: 1 }]
      });
      const pending = ui.openSessionDetail('s1');
      ui.takeRequest().resolve(detail);
      await pending;
      const text = visibleText(ui.collabMain);
      if (populated) assert.match(text, /Check the units/);
      assert.match(text, language === 'en' ? /3 generations without an update/ : /连续 3 代未更新.*移出清单/);
      assert.doesNotMatch(text, /keep-until-closed|until (?:you )?close|直至关闭/i);
    }
  }
});

function pullDetail(pullStatus = 'bound', pullVersion = 0, revision = 7) {
  const result = restoredSession(revision);
  const { detail, inbox } = inboxResponse('s1').data;
  return { ...result, data: { ...result.data, inbox, bindingSuffix: '12345678', pullAvailable: true,
    pullStatus, pullVersion, detail: { ...result.data.detail, membership: { ...detail.membership, topics: [] } }
  } };
}

/** @param {Parameters<typeof getWebviewHtml>[1]} [options] */
function pullUi(options) {
  const ui = scopeUi({}, options);
  const push = (/** @type {string} */ pullStatus, /** @type {unknown} */ pullVersion, extra = {}) =>
    ui.receive({ type: 'collab.pullStatus', protocol: 1, viewId: 'view', sessionId: 's1', pullStatus, pullVersion, ...extra });
  const open = (response = pullDetail()) => {
    const pending = ui.openSessionDetail('s1');
    ui.takeRequest().resolve(response);
    return pending;
  };
  async function save(/** @type {ReturnType<typeof pullDetail>} */ detail, duringRead = () => {}) {
    const saving = ui.events.get('submit')({ preventDefault() {} });
    ui.takeRequest().resolve({ ok: true, stateRevision: detail.stateRevision });
    await setImmediate();
    const request = ui.takeRequest();
    duringRead();
    request.resolve(detail);
    await setImmediate();
    ui.takeRequest().resolve({ ok: true, stateRevision: detail.stateRevision, data: ui.snapshot('A') });
    await saving;
  }
  const label = () => ui.elements.get('session-pull-status')?.textContent;
  return { ...ui, push, open, save, label };
}

function claudeDetail(extra = {}, revision = 7) {
  const result = pullDetail('bound', 1, revision);
  result.data.detail.session.agent = 'Claude Code';
  Object.assign(result.data, { claudeAvailable: true, compactAvailable: true }, extra);
  return result;
}

test('M08-06 Claude Code selects a local root file and sends only the profile reference for all four actions', async () => {
  const ui = pullUi();
  const request = (/** @type {string} */ type, revision = 8) => {
    const { message, resolve } = ui.takeRequest();
    assert.deepEqual(message, { protocol: 1, viewId: 'view', requestId: message.requestId,
      type: 'collab.' + type, payload: { sessionId: 's1' }, expectedStateRevision: revision });
    return resolve;
  };
  await ui.open(claudeDetail({ bindingSuffix: undefined, pullAvailable: undefined }));
  const banner = () => visibleText(ui.elements.get('session-binding'));
  assert.match(banner(), /Claude Code.*未绑定.*本机.*根会话 JSONL.*绑定不授予读取权限.*选择文件并绑定/);
  assert.doesNotMatch(banner(), /Codex|查找|拉取|解除绑定/);
  const pair = ui.events.get('btn-pair-session')();
  assert.equal(ui.elements.get('btn-pair-session').disabled, true);
  request('pairSession', 7)({ ok: true, stateRevision: 8 });
  await setImmediate();
  ui.takeRequest().resolve(claudeDetail({}, 8));
  await pair;
  assert.match(banner(), /Claude Code.*12345678.*选择文件并更换.*解除绑定.*启动 Claude Code 拉取/);
  assert.doesNotMatch(banner(), /Codex|查找|压缩|当前手工/);
  assert.equal(ui.events.has('btn-compact-codex'), false);
  const start = ui.events.get('btn-open-pull')();
  const launch = request('openPull');
  assert.equal(ui.state.notice.title, '等待 Claude Code 连接');
  assert.equal(ui.elements.get('btn-open-pull').disabled, true);
  assert.equal(ui.elements.get('btn-unpair-session').disabled, true);
  assert.equal(ui.elements.get('btn-stop-pull').disabled, false);
  ui.push('connected', 2);
  launch({ ok: true });
  await start;
  assert.match(ui.state.notice.message, /Claude Code 根会话.*get_context.*acknowledge/);
  const stop = ui.events.get('btn-stop-pull')();
  assert.equal(ui.elements.get('btn-stop-pull').disabled, true);
  ui.push('bound', 3);
  ui.push('connected', 2);
  request('stopPull')({ ok: true });
  await stop;
  assert.equal(ui.label(), '本窗口拉取 · 已绑定');
  assert.equal(ui.elements.get('btn-unpair-session').disabled, false);
  const unpair = ui.events.get('btn-unpair-session')();
  request('unpairSession')({ ok: true, stateRevision: 9 });
  await setImmediate();
  ui.takeRequest().resolve(claudeDetail({ bindingSuffix: undefined }, 9));
  await unpair;
  ui.push('connected', 4);
  assert.match(banner(), /未绑定.*选择文件并绑定/);
  assert.equal(ui.label(), undefined);
  assert.equal(ui.elements.has('btn-stop-pull'), false);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-06 unsupported Claude Code keeps manual handoff, stop and unpair without offering a new binding', async () => {
  for (const claudeAvailable of [undefined, false]) {
    const ui = pullUi();
    ui.applySnapshotData(ui.snapshot('G'));
    await ui.open(claudeDetail({ claudeAvailable, bindingSuffix: undefined }));
    assert.match(visibleText(ui.collabMain), /Claude Code 版本.*手工交接.*核实与交接/);
    assert.equal(ui.elements.has('btn-pair-session'), false);
    ui.popPage();
    const bound = claudeDetail({ claudeAvailable, pullAvailable: false });
    bound.data.detail.session.mode = 'paused';
    await ui.open(bound);
    for (const id of ['btn-pair-session', 'btn-open-pull', 'btn-compact-codex']) assert.equal(ui.elements.has(id), false);
    ui.push('connected', 2);
    assert.equal(ui.label(), '本窗口拉取 · 已连接');
    const stop = ui.events.get('btn-stop-pull')();
    const stopping = ui.takeRequest();
    assert.equal(stopping.message.type, 'collab.stopPull');
    stopping.resolve({ ok: true });
    await stop;
    assert.equal(ui.elements.get('btn-unpair-session').disabled, false);
    assert.match(visibleText(ui.elements.get('session-binding')), /手工交接.*解除绑定.*停止拉取/);
  }
});

test('M08-06 only an eligible Claude Code member can launch and other agents stay manual despite stray flags', async () => {
  for (const reason of ['paused', 'independent', 'unavailable', 'Antigravity', 'agy CLI', 'Gemini CLI', '其他']) {
    const ui = pullUi();
    const detail = claudeDetail({ pullStatus: 'connected' });
    if (reason === 'paused') detail.data.detail.session.mode = 'paused';
    else if (reason === 'independent') Reflect.deleteProperty(detail.data.detail, 'membership');
    else if (reason === 'unavailable') Object.assign(detail.data, { pullAvailable: false, pullStatus: 'bound' });
    else detail.data.detail.session.agent = reason;
    await ui.open(detail);
    const claude = detail.data.detail.session.agent === 'Claude Code';
    for (const id of ['btn-pair-session', 'btn-unpair-session', 'btn-stop-pull']) assert.equal(ui.elements.has(id), claude);
    assert.equal(ui.elements.has('btn-open-pull'), false);
    assert.equal(ui.elements.has('btn-compact-codex'), false);
    const text = visibleText(ui.elements.get('session-binding'));
    if (!claude || reason === 'unavailable') assert.match(text, /手工交接/);
    if (!claude) assert.doesNotMatch(text, /Claude Code|Codex|绑定尾号|本窗口拉取/);
  }
});

test('M08-06 switching tabs or sessions drops old Claude Code actions and connection notices', async () => {
  const ui = pullUi();
  const opening = ui.openSessionDetail('s1');
  ui.switchTab('stats');
  ui.takeRequest().resolve(claudeDetail());
  await opening;
  assert.equal(ui.state.stack.length, 0);
  ui.switchTab('sessions');
  await ui.open(claudeDetail());
  const start = ui.events.get('btn-open-pull')();
  const launch = ui.takeRequest();
  ui.popPage();
  await ui.open(pullDetail());
  launch.resolve({ ok: false, error: { message: '过期的 Claude Code 请求' } });
  await start;
  assert.equal(ui.state.notice, null);
  assert.equal(ui.elements.get('btn-open-pull').textContent, '启动 Codex 拉取');
  assert.equal(ui.elements.get('btn-open-pull').disabled, false);
});

test('M08-06 a native picker cannot overwrite a new draft or revive detached Claude Code actions', async () => {
  const ui = pullUi();
  await ui.open(claudeDetail());
  const stale = ui.events.get('btn-open-pull');
  ui.events.get('btn-manage-group-top')();
  ui.popPage();
  await stale();
  const pair = ui.events.get('btn-pair-session')();
  const picker = ui.takeRequest();
  ui.events.get('btn-manage-group-top')();
  ui.popPage();
  assert.equal(ui.elements.get('btn-open-pull').disabled, true);
  assert.equal(ui.elements.get('btn-pair-session').disabled, true);
  const draft = ui.events.get('input-new-blocker');
  draft.value = '未保存的 Claude Code 草稿';
  ui.events.get('input')();
  ui.push('connected', 2);
  picker.resolve({ ok: true, stateRevision: 8 });
  await setImmediate();
  ui.takeRequest().resolve(claudeDetail({}, 8));
  await pair;
  assert.equal(ui.events.get('input-new-blocker'), draft);
  assert.equal(ui.state.stack[0].page.blockerDraft, draft.value);
  assert.equal(ui.state.stack[0].page.revision, 7);
  assert.match(visibleText(ui.elements.get('session-binding')), /状态未知/);
  assert.match(ui.state.notice.message, /保留草稿/);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-06 handoff identifies the bound Claude Code root and keeps manual copy and receipt for every agent', async () => {
  for (const targetAgent of ['Claude Code', 'Gemini CLI']) {
    const { state, nodes, requests, renderWorkspace, hints } = sessionUi();
    const preview = { previewId: 'p1', targetName: '测试', targetRole: '核验', targetAgent, seqs: [1],
      approval: { bindingSuffix: '12345678', criticalSeqs: [] } };
    state.stack.push({ page: { groupId: 'G', receiver: { membershipId: 'A', sessionId: 'A', inbox: inboxResponse('A').data.inbox,
      selectedSeqs: new Set([1]), preview } } });
    renderWorkspace();
    assert.equal(nodes.has('btn-approve-context'), targetAgent === 'Claude Code');
    assert.ok(nodes.has('btn-confirm-receipt'));
    assert.ok(hints.some(hint => hint.includes(targetAgent)));
    assert.doesNotMatch(hints.join(' '), /Codex/);
    if (targetAgent === 'Claude Code') assert.match(hints.join(' '), /Claude Code 根会话.*12345678.*15 分钟.*读取不代表确认收到/);
    const copy = nodes.get('btn-copy-handoff')();
    assert.equal(requests[0].type, 'collab.copy');
    assert.deepEqual({ ...requests[0].payload }, { previewId: 'p1' });
    requests[0].resolve({ ok: true });
    await copy;
    assert.equal(requests.length, 1);
  }
});

test('R05 a committed session survives two busy joins and is the only profile after retry', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'extensor-webview-'));
  const projectId = 'a'.repeat(64);
  const opened = await openCollaborationStore({ dataRoot, projectId, busyTimeoutMs: 0 });
  assert.ok(opened.ok);
  const { store } = opened;
  const lock = new DatabaseSync(store.databasePath);
  t.after(async () => {
    lock.close();
    store.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  assert.ok(store.createGroup({ requestId: 'new-group', id: 'A', name: 'A' }).ok);

  // Exercise the Host dispatcher and real SQLite transactions without a Worker build.
  const connection = {
    projectId, databasePath: store.databasePath, invalidated: new AbortController().signal, isActive: () => true,
    /** @param {import('../src/collaboration/storage/worker-protocol').MutationArgs} args */
    async mutate(...args) {
      const [operation, payload, requestId] = args;
      assert.ok(requestId);
      if (operation === 'createSession') return store.createSession({ ...payload, requestId });
      assert.equal(operation, 'joinGroup');
      return store.joinGroup({ ...payload, requestId });
    },
    /** @param {import('../src/collaboration/storage/worker-protocol').QueryArgs} args */
    async query(...args) {
      const [operation, payload] = args;
      assert.equal(operation, 'getOverviewPage');
      return store.getOverviewPage(payload ?? {});
    }
  };
  const unused = () => assert.fail('Unexpected preview, clipboard or channel access');
  const runtime = {
    memoryScope: { sameProject: async () => true, isCurrent: () => true },
    active: { projectId, dataRoot, rootId: 'root', rootLabel: 'A', rootFsPath: dataRoot,
      connection: /** @type {import('../src/collaboration/storage/worker-client').ProjectConnection} */ (connection) },
    roots: [], previews: new PreviewStore(Date.now, unused, unused),
    restorePreviews: new RestorePreviewStore(Date.now, unused, unused),
    clipboard: new ClipboardRequests(Date.now), pulls: { snapshot: unused }
  };
  const ui = scopeUi();
  ui.pushPage({ kind: 'createSession', groupId: 'A' });
  const form = ui.collabMain.childNodes.at(-1).firstChild;
  const [agent, name, role] = form.childNodes;
  agent.childNodes[1].value = 'agy CLI';
  name.childNodes[1].value = '同一份档案';
  role.childNodes[1].value = '接口核验';
  const submit = () => ui.events.get('submit')({ preventDefault() {} });
  async function respond(/** @type {string} */ type) {
    const { message, resolve } = ui.takeRequest();
    const decoded = decodeCollabRequest(message, 'view');
    assert.ok(decoded.ok);
    const { request } = decoded;
    assert.ok(request.type === 'collab.createSession' || request.type === 'collab.join' || request.type === 'collab.snapshot');
    assert.equal(request.type, type);
    const response = await dispatchCollabCommand(request, runtime);
    resolve(response);
    await setImmediate();
    return response;
  }
  const first = submit();
  const created = await respond('collab.createSession');
  assert.ok(created.ok && created.data && 'sessionId' in created.data);
  lock.exec('BEGIN IMMEDIATE');
  for (const attempt of [1, 2, 3]) {
    if (attempt === 3) lock.exec('COMMIT');
    const result = attempt === 1 ? first : submit();
    const joined = await respond('collab.join');
    if (attempt < 3) {
      assert.ok(!joined.ok);
      assert.equal(joined.error.code, 'STORAGE_BUSY');
      assert.equal(name.childNodes[1].disabled, true);
      assert.equal(form.childNodes.at(-1).textContent, '重试加入协作组');
      assert.equal(form.childNodes.at(-1).disabled, false);
    } else assert.ok(joined.ok);
    assert.ok((await respond('collab.snapshot')).ok);
    await result;
    assert.equal(lock.prepare('SELECT count(*) AS n FROM sessions').get()?.n, 1);
  }
  assert.equal(ui.state.stack.length, 0);
  assert.equal(ui.state.activeGroup.memberCount, 1);
  assert.equal(ui.state.activeGroup.members[0].sessionId, created.data.sessionId);
  assert.equal(ui.state.independentSessions.length, 0);
  assert.equal(ui.pendingRequests.size, 0);
});

test('Cross-tool handoff suggests a complete localized name within the 36 UTF-16 unit limit', async () => {
  for (const language of /** @type {const} */ (['zh-CN', 'en'])) {
    const suffix = language === 'en' ? ' (continuation)' : ' (接续)';
    const exact = '📦' + 'A'.repeat(34 - suffix.length);
    for (const name of [exact, exact + '文', '📦'.repeat(18)]) {
      const ui = pullUi({ language });
      const response = pullDetail();
      response.data.detail.session.name = name;
      await ui.open(response);
      ui.events.get('btn-open-handoff')();
      assert.equal(ui.elements.get('input-handoff-name').value, name === exact ? name + suffix : name);
    }
  }
});

test('M08-07 creation and cross-tool handoff keep distinct desktop and CLI profile names', async () => {
  const ui = pullUi();
  await ui.open();
  ui.events.get('btn-open-handoff')();
  const targets = ui.elements.get('select-handoff-agent').childNodes;
  ui.popPage();
  ui.popPage();
  ui.pushPage({ kind: 'createSession' });
  const tools = ui.events.get('select-session-agent');
  const mode = ui.elements.get('select-session-mode');
  for (const options of [tools.node.childNodes, targets]) {
    for (const agent of ['Antigravity', 'agy CLI', 'Codex', 'Claude Code']) {
      assert.equal(options.filter((/** @type {{value: string, textContent: string}} */ option) =>
        option.value === agent && option.textContent === agent).length, 1);
    }
  }
  assert.equal(mode.value, 'confirm');
  assert.doesNotMatch(visibleText(mode), /自动/);
  mode.value = 'auto';
  for (const agent of ['Codex', 'Antigravity', 'Claude Code', 'agy CLI']) {
    tools.node.value = agent;
    tools.change();
    assert.equal(visibleText(mode).includes('下轮自动'), ['Codex', 'Claude Code'].includes(agent));
    assert.equal(mode.value, 'auto');
  }
  const [, name, role] = ui.collabMain.childNodes.at(-1).firstChild.childNodes;
  name.childNodes[1].value = '接口';
  role.childNodes[1].value = '测试';
  const submit = ui.events.get('submit')({ preventDefault() {} });
  const created = ui.takeRequest();
  assert.equal(created.message.type, 'collab.createSession');
  assert.deepEqual(created.message.payload, { agent: 'agy CLI', name: '接口', role: '测试', mode: 'auto' });
  created.resolve({ ok: true, stateRevision: 8, data: { sessionId: 'cli' } });
  await setImmediate();
  ui.takeRequest().resolve({ ok: true, stateRevision: 8, data: ui.snapshot('A') });
  await submit;
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-07 saved desktop and CLI sessions guide manual copy and explicit receipt despite legacy grants', async () => {
  for (const agent of ['Antigravity', 'agy CLI']) {
    const { sessionId, membershipId } = pendingMember;
    const ui = await pendingUi([pendingPeer, { ...pendingMember, agent }]);
    const response = pendingSession({ approval: 0, verify: 1, blocked: 0 });
    const { detail, inbox } = response.data;
    Object.assign(detail.session, { agent, mode: 'auto' });
    Object.assign(inbox.items[0], { state: 'ready', approvalExpiresAtMs: Date.now() + 60_000 });
    Object.assign(inbox.counts, { approval: 0, ready: 1 });
    Object.assign(response.data, { bindingSuffix: '12345678', pullStatus: 'connected', pullVersion: 1,
      pullAvailable: true, claudeAvailable: true, compactAvailable: true });
    ui.click('btn-open-pending');
    await ui.page({ counts: inbox.pendingCounts, items: [{ ...approval, agent, kind: 'verify', reason: 'authorized' }] });
    assert.match(ui.text(), /旧许可记录/);
    assert.doesNotMatch(ui.text(), /已授权/);
    ui.popPage();
    ui.click('member-row-' + membershipId);
    ui.request('getSession', { sessionId })(response);
    await setImmediate();
    ui.receive({ type: 'collab.pullStatus', protocol: 1, viewId: 'view', sessionId, pullStatus: 'connected', pullVersion: 2 });
    const banner = visibleText(ui.elements.get('session-binding'));
    assert.match(banner, agent === 'Antigravity' ? /Antigravity 桌面端/ : /agy CLI/);
    assert.equal(banner.match(/手工交接/g)?.length, 1);
    assert.match(banner, /身份.*尚未核验.*接收记录.*核实与交接.*复制预览.*粘贴.*收到后再确认/);
    assert.match(ui.text(), /普通项手工领取.*旧许可记录/);
    assert.doesNotMatch(ui.text(), /下轮自动|未绑定|绑定尾号|12345678|本窗口拉取|已连接|已授权|读取许可至/);
    assert.equal(ui.elements.get('select-session-mode').value, 'auto');
    for (const id of ['btn-pair-session', 'btn-unpair-session', 'btn-open-pull', 'btn-stop-pull',
      'btn-compact-codex', 'session-pull-status', 'revoke-approval-3']) assert.equal(ui.elements.has(id), false, id);
    ui.click('btn-session-handoff');
    ui.request('getSession', { sessionId, pendingOnly: true })({
      ...response, data: { detail, inbox: { ...inbox, items: [inbox.items[0]] } }
    });
    await setImmediate();
    assert.equal(ui.elements.get('btn-gen-preview').disabled, true);
    assert.doesNotMatch(ui.text(), /已授权|读取许可至/);
    ui.click('btn-select-normal');
    const target = { groupId: 'A', membershipId, seqs: [3] };
    const preview = { ...target, targetAgent: agent, previewId: 'p1', stateRevision: 7,
      approval: { bindingSuffix: '12345678', criticalSeqs: [3] } };
    const wrong = ui.click('btn-gen-preview');
    ui.request('preview', target)({ ok: true, data: { ...preview, targetAgent: 'Codex' } });
    await wrong;
    assert.equal(ui.elements.has('btn-copy-handoff'), false);
    const generate = ui.click('btn-gen-preview');
    ui.request('preview', target)({ ok: true, data: preview });
    await generate;
    assert.equal(ui.elements.has('btn-approve-context'), false);
    assert.doesNotMatch(ui.text(), /允许该目标读取|按需拉取|12345678/);
    const copy = ui.click('btn-copy-handoff');
    ui.request('copy', { previewId: 'p1' })({ ok: true });
    await copy;
    assert.equal(ui.pendingRequests.size, 0);
    assert.match(ui.text(), /等待用户独立核实接收/);
    const confirm = ui.click('btn-confirm-receipt');
    ui.request('confirmReceipt', target)({ ok: true, stateRevision: 8 });
    await setImmediate();
    const done = { ...inbox, counts: { ...inbox.counts, received: 2, ready: 0 },
      pendingCounts: { approval: 0, verify: 0, blocked: 0 },
      items: inbox.items.map(item => ({ ...item, state: 'received', evidence: 'manual' })) };
    const latest = { ok: true, stateRevision: 8, data: { detail, inbox: done } };
    for (const pendingOnly of [true, false]) {
      const read = ui.takeRequest('collab.getSession');
      assert.equal(Boolean(read.message.payload.pendingOnly), pendingOnly);
      read.resolve(pendingOnly ? { ...latest, data: { detail, inbox: { ...done, items: [] } } } : latest);
    }
    ui.takeRequest().resolve({ ok: true, stateRevision: 8, data: { ...ui.snapshot('A'), activeGroup: ui.state.activeGroup } });
    await confirm;
    ui.popPage();
    ui.request('getSession', { sessionId })(latest);
    await setImmediate();
    assert.match(ui.text(), /暂无待收修订.*已接收 · 手工核实/);
    assert.doesNotMatch(ui.text(), /核实与交接/);
    assert.equal(ui.pendingRequests.size, 0);
  }
});

test('R03 refreshing agy CLI rechecks receipts, cleared bodies and same-revision delivery evidence', async () => {
  const member = { ...pendingMember, agent: 'agy CLI' };
  const { sessionId, membershipId, agent } = member;
  for (const change of ['received', 'cleared', 'evidence', 'unchanged']) {
    const ui = await pendingUi([pendingPeer, member]);
    const { detail, inbox } = pendingSession().data;
    detail.session.agent = agent;
    const query = { sessionId, pendingOnly: true };
    const item = inbox.items[0];
    ui.pushPage({ kind: 'syncChecklist', groupId: 'A', initialMemberId: membershipId });
    ui.request('getSession', query)({ ok: true, stateRevision: 7, data: { detail, inbox: { ...inbox, items: [item] } } });
    await setImmediate();
    ui.click('btn-select-normal');
    const target = { groupId: 'A', membershipId, seqs: [3] };
    const generating = ui.click('btn-gen-preview');
    ui.request('preview', target)({ ok: true, stateRevision: 7, data: { ...target, stateRevision: 7, targetAgent: agent,
      text: '仅在有效预览中显示的正文', previewId: 'p', expiresAtMs: Date.now() + 60000 } });
    await generating;
    assert.match(ui.text(), /仅在有效预览中显示的正文/);
    const copy = ui.events.get('btn-copy-handoff');
    const removed = change === 'received' || change === 'cleared';
    const stateRevision = removed ? 8 : 7;
    const counts = removed ? { ...inbox.counts, approval: 0, received: change === 'received' ? 2 : 1,
      total: change === 'received' ? 2 : 1 } : inbox.counts;
    const data = ui.snapshot('A');
    Object.assign(data.activeGroup, { members: [{ ...member, counts }], counts });
    const refresh = ui.refreshCollaboration();
    ui.takeRequest('collab.snapshot').resolve({ ok: true, stateRevision, data });
    await refresh;
    assert.doesNotMatch(ui.text(), /仅在有效预览中显示的正文/);
    const items = removed ? [] : [change === 'evidence' ? { ...item, evidence: 'handedOff' } : item];
    ui.request('getSession', query)({ ok: true, stateRevision, data: { detail, inbox: { membershipId, counts, items } } });
    await setImmediate();
    const receiver = ui.state.stack.at(-1).page.receiver;
    assert.equal(receiver.revision, stateRevision);
    assert.equal(receiver.selectedSeqs.size, change === 'unchanged' ? 1 : 0);
    assert.equal(ui.elements.has('btn-copy-handoff'), change === 'unchanged');
    if (change !== 'unchanged') assert.doesNotMatch(ui.text(), /仅在有效预览中显示的正文/);
    if (removed) {
      assert.match(ui.text(), /0 项未接收/);
      assert.doesNotMatch(ui.text(), /1 项未接收|检测约定/);
    }
    if (change === 'evidence') assert.match(ui.text(), /传输过的更新/);
    await copy();
    assert.equal(ui.pendingRequests.size, 0);
  }
});

test('R03 a cross-window grant can be paged and revoked without rebasing a stale profile', async () => {
  const ui = await pendingUi();
  const { sessionId, membershipId } = pendingMember;
  const initial = pendingSession();
  Object.assign(initial.data, { bindingSuffix: '12345678' });
  ui.click('member-row-' + membershipId);
  ui.request('getSession', { sessionId })(initial);
  await setImmediate();
  const form = ui.collabMain.childNodes[2].firstChild;
  const note = form.childNodes[4].childNodes[1];
  note.value = '私有草稿';
  note.handlers.get('input')();
  const refresh = ui.refreshCollaboration();
  ui.takeRequest().resolve({ ok: true, stateRevision: 8, data: { ...ui.snapshot('A'), activeGroup: ui.state.activeGroup } });
  await refresh;
  const updated = pendingSession();
  Object.assign(updated.data.detail.session, { workNote: '另一个窗口的笔记' });
  const older = updated.data.inbox.items.pop();
  Object.assign(updated.data.inbox, { nextCursor: 3 });
  Object.assign(updated.data.inbox.items[0], { approvalExpiresAtMs: Date.now() + 60_000 });
  ui.request('getSession', { sessionId })({ ...updated, stateRevision: 8 });
  await setImmediate();
  const page = ui.state.stack.at(-1).page;
  assert.equal(page.revision, 7);
  assert.equal(page.inboxRevision, 8);
  const more = ui.click('btn-more-inbox');
  ui.request('getSession', { sessionId, beforeSeq: 3 })({ ok: true, stateRevision: 8,
    data: { detail: updated.data.detail, inbox: { ...updated.data.inbox, items: [older], nextCursor: undefined } } });
  await more;
  assert.equal(page.inbox.items.length, 2);
  const revoking = ui.click('revoke-approval-3');
  const revoke = ui.takeRequest();
  assert.equal(revoke.message.type, 'collab.revokeApproval');
  assert.deepEqual(revoke.message.payload, { groupId: 'A', membershipId, seq: 3 });
  assert.equal(revoke.message.expectedStateRevision, 8);
  revoke.resolve({ ok: true, stateRevision: 9, data: null });
  await setImmediate();
  ui.request('getSession', { sessionId })({ ...pendingSession(), stateRevision: 9 });
  await revoking;
  assert.doesNotMatch(visibleText(ui.elements.get('session-inbox')), /撤销|读取许可至/);
  assert.equal(page.inboxRevision, 9);
  assert.equal(page.revision, 7);
  assert.equal(ui.collabMain.childNodes[2].firstChild, form);
  assert.equal(ui.state.draftDirty, true);
  const saving = ui.events.get('submit')({ preventDefault() {} });
  const save = ui.takeRequest();
  assert.equal(save.message.expectedStateRevision, 7);
  assert.equal(save.message.payload.workNote, '私有草稿');
  save.resolve({ ok: false, error: { code: 'CONFLICT' } });
  await saving;
  assert.equal(note.value, '私有草稿');
  assert.match(ui.state.notice.message, /重新打开会话/);
});

test('M08-07 a paused inbox refresh updates the manual guide without replacing the profile draft', async () => {
  const member = { ...pendingMember, agent: 'agy CLI' };
  const ui = await pendingUi([pendingPeer, member]);
  const session = pendingSession();
  session.data.detail.session.agent = member.agent;
  ui.click('member-row-' + member.membershipId);
  ui.request('getSession', { sessionId: member.sessionId })(session);
  await setImmediate();
  assert.match(visibleText(ui.elements.get('session-binding')), /核实与交接/);
  const mode = ui.elements.get('select-session-mode');
  assert.equal(mode.value, 'confirm');
  mode.value = 'auto';
  ui.events.get('select-session-mode').change();
  const refresh = ui.refreshCollaboration({ preserveEditing: true });
  ui.takeRequest().resolve({ ok: true, stateRevision: 8, data: { ...ui.snapshot('A'), activeGroup: ui.state.activeGroup } });
  await refresh;
  const paused = pendingSession({ approval: 0, verify: 0, blocked: 0 });
  Object.assign(paused.data.detail.session, { agent: member.agent, mode: 'paused' });
  Object.assign(paused.data.inbox.counts, { approval: 0, paused: 1 });
  paused.data.inbox.items[0].state = 'paused';
  ui.request('getSession', { sessionId: member.sessionId })({ ...paused, stateRevision: 8 });
  await setImmediate();
  assert.match(visibleText(ui.elements.get('session-binding')), /已暂停接收.*保留草稿/);
  assert.doesNotMatch(visibleText(ui.elements.get('session-inbox')), /核实与交接/);
  assert.equal(ui.elements.get('select-session-mode'), mode);
  assert.equal(mode.value, 'auto');
  assert.equal(ui.state.stack.at(-1).page.revision, 7);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-07 manual hints only point to available actions for the saved member', async () => {
  for (const agent of ['Antigravity', 'agy CLI']) {
    for (const scenario of ['no groups', 'independent', 'paused', 'other group', 'stale inbox']) {
      const ui = pullUi();
      const result = pullDetail();
      const { session, membership } = result.data.detail;
      session.agent = agent;
      membership.groupId = 'A';
      if (scenario === 'no groups') ui.applySnapshotData({ context: ui.snapshot('A').context, groups: [], independentSessions: [] });
      if (scenario === 'independent' || scenario === 'no groups') Reflect.deleteProperty(result.data.detail, 'membership');
      if (scenario === 'paused') session.mode = 'paused';
      if (scenario === 'other group') membership.groupId = 'B';
      if (scenario === 'stale inbox') result.data.inbox.membershipId = 'new';
      await ui.open(result);
      const banner = visibleText(ui.elements.get('session-binding'));
      if (scenario === 'no groups') assert.match(banner, /未入组.*新建协作组/);
      else if (scenario === 'independent') assert.match(banner, /未入组.*协作组归属/);
      else if (scenario === 'paused') assert.match(banner, /暂停接收.*接收模式.*保存/);
      else assert.match(banner, /重新打开会话/);
      assert.doesNotMatch(visibleText(ui.collabMain), /核实与交接|下轮自动/);
      assert.equal(ui.elements.has('btn-session-handoff'), false);
      assert.equal(ui.pendingRequests.size, 0);
    }
  }
});

function compactDetail(revision = 7) {
  const { data } = pullDetail('bound', 0, revision);
  return { ok: true, stateRevision: revision, data: { ...data, compactAvailable: true,
    contextState: { ...data.contextState, epoch: revision === 7 ? 1 : 2, needsRestore: revision > 7, latestRestore: undefined }
  } };
}

test('M08-05 compact accepts only the session reference and a required revision', () => {
  const request = { protocol: 1, viewId: 'view', requestId: 'req', type: 'collab.compactCodex',
    expectedStateRevision: 0, payload: { sessionId: 's1' } };
  assert.deepEqual(decodeCollabRequest(request), { ok: true, request });
  for (const expectedStateRevision of [undefined, -1, 1.5, '7']) {
    assert.equal(decodeCollabRequest({ ...request, expectedStateRevision }).ok, false);
  }
  for (const key of ['event', 'eventId', 'eventKey', 'correlationKey', 'outcome', 'path', 'bindingId', 'nativeSessionId']) {
    assert.equal(decodeCollabRequest({ ...request, [key]: 'fake' }).ok, false);
    assert.equal(decodeCollabRequest({ ...request, payload: { ...request.payload, [key]: 'fake' } }).ok, false);
  }
  for (const payload of [{}, { sessionId: '../synthetic' }, { sessionId: 's1', expectedStateRevision: 0 }]) {
    assert.equal(decodeCollabRequest({ ...request, payload }).ok, false);
  }
});

test('M08-05 only an eligible bound Codex session offers compaction, independent of group and launcher', async () => {
  const ui = pullUi();
  for (const extra of [{ compactAvailable: false }, { compactAvailable: undefined }, { bindingSuffix: undefined },
    { mode: 'paused' }, { agent: 'other' }]) {
    const detail = compactDetail();
    Object.assign('mode' in extra || 'agent' in extra ? detail.data.detail.session : detail.data, extra);
    await ui.open(detail);
    assert.equal(ui.events.has('btn-compact-codex'), false);
    assert.ok(ui.events.has('btn-open-restore'));
    ui.popPage();
  }
  const independent = compactDetail();
  Object.assign(independent.data, { pullAvailable: false, inbox: undefined });
  Reflect.deleteProperty(independent.data.detail, 'membership');
  await ui.open(independent);
  assert.equal(ui.elements.get('btn-compact-codex').textContent, '在 Codex 中压缩…');
  assert.equal(ui.elements.get('btn-compact-codex').hidden, false);
  assert.equal(ui.elements.get('btn-compact-codex').disabled, false);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-05 a connected paged detail offers compaction only after a newer idle status', async () => {
  const ui = pullUi();
  const detail = compactDetail();
  Object.assign(detail.data, { pullStatus: 'connected', pullVersion: 2 });
  Object.assign(detail.data.inbox, { nextCursor: 2, items: [{ seq: 2, state: 'received' }] });
  await ui.open(detail);
  const button = ui.elements.get('btn-compact-codex');
  assert.ok(button.hidden && button.disabled);
  const loading = ui.events.get('btn-more-inbox')();
  const history = ui.takeRequest();
  const stopping = ui.events.get('btn-stop-pull')();
  ui.takeRequest().resolve({ ok: true, data: null, stateRevision: 7 });
  await stopping;
  assert.ok(button.hidden && button.disabled);
  ui.push('bound', 3);
  history.resolve(inboxResponse('s1'));
  await loading;
  assert.equal(ui.elements.get('btn-compact-codex'), button);
  assert.equal(button.hidden || button.disabled, false);
  ui.push('unknown', 4);
  ui.push('bound', 3);
  assert.ok(button.hidden && button.disabled);
  await ui.events.get('btn-compact-codex')();
  ui.push('interrupted', 5);
  assert.equal(button.hidden || button.disabled, false);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-05 an unversioned pull status cannot enable compaction until verified', async () => {
  const ui = pullUi();
  const detail = compactDetail();
  Reflect.deleteProperty(detail.data, 'pullVersion');
  await ui.open(detail);
  const button = ui.elements.get('btn-compact-codex');
  assert.ok(button.hidden && button.disabled);
  ui.push('bound', 1);
  assert.equal(button.hidden || button.disabled, false);
});

test('M08-05 compact follows live pull and pairing locks without disturbing a draft', async () => {
  const ui = pullUi();
  await ui.open(compactDetail());
  const compact = ui.events.get('btn-compact-codex');
  const start = ui.events.get('btn-open-pull')();
  const launch = ui.takeRequest();
  await compact();
  ui.push('connected', 1);
  launch.resolve({ ok: true });
  await start;
  await compact();
  assert.equal(ui.elements.get('btn-compact-codex').hidden, true);
  ui.push('bound', 2);
  const pair = ui.events.get('btn-pair-session')();
  const pairing = ui.takeRequest();
  await compact();
  pairing.resolve({ ok: false, error: { message: '取消' } });
  await pair;
  ui.state.draftDirty = true;
  await compact();
  assert.equal(ui.state.notice.title, '请先保存草稿');
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-05 one manual request waits through the detail read and exposes only the reported restore state', async () => {
  const ui = pullUi();
  await ui.open(compactDetail());
  ui.state.stateRevision = 8;
  const compact = ui.events.get('btn-compact-codex');
  const pending = compact();
  const request = ui.takeRequest();
  assert.deepEqual(request.message, { protocol: 1, requestId: request.message.requestId, viewId: 'view',
    type: 'collab.compactCodex', payload: { sessionId: 's1' }, expectedStateRevision: 7 });
  await compact();
  await ui.events.get('btn-open-pull')();
  await ui.events.get('btn-unpair-session')();
  request.resolve({ ok: true, data: null, stateRevision: 9 });
  await setImmediate();
  const reload = ui.takeRequest();
  assert.equal(reload.message.type, 'collab.getSession');
  assert.deepEqual(reload.message.payload, { sessionId: 's1' });
  await compact();
  assert.doesNotMatch(visibleText(ui.collabMain), /待恢复/);
  reload.resolve(compactDetail(9));
  await pending;
  assert.equal(ui.state.stack[0].page.revision, 9);
  assert.match(visibleText(ui.collabMain), /代次 #2 · 待恢复.*手动恢复预览/);
  assert.equal(ui.state.notice.kind, 'ok');
  assert.equal(ui.elements.get('btn-compact-codex').disabled, false);
  assert.equal(ui.pendingRequests.size, 0);
  ui.events.get('btn-open-restore')();
  const preview = ui.takeRequest();
  assert.equal(preview.message.type, 'collab.restorePreview');
  preview.resolve({ ok: false, error: { code: 'INVALID_STATE' } });
  await setImmediate();
});

test('R05 compaction rechecks the epoch after adding or closing a blocker and retains newer drafts', async () => {
  for (const action of ['add', 'close', 'add then edit']) {
    const ui = pullUi();
    const initial = compactDetail();
    const blocker = { id: 'b1', text: '待确认', status: 'open', createdEpoch: 1, lastTouchedEpoch: 1 };
    if (action === 'close') Object.assign(initial.data.contextState, { openBlockers: [blocker] });
    await ui.open(initial);
    const pending = ui.events.get('btn-compact-codex')();
    const compact = ui.takeRequest();
    assert.equal(compact.message.expectedStateRevision, 7);
    const typeBlocker = (/** @type {string} */ value) => {
      const field = ui.elements.get('input-new-blocker');
      field.value = value;
      field.handlers.get('input')();
      return field;
    };
    if (action !== 'close') typeBlocker(blocker.text);
    const saving = action === 'close' ? ui.labels.get('关闭阻塞项：待确认').handlers.get('click')()
      : ui.events.get('btn-add-blocker')();
    const save = ui.takeRequest();
    assert.equal(save.message.type, 'collab.saveBlockers');
    assert.equal(save.message.expectedStateRevision, 7);
    const { blockers } = save.message.payload;
    assert.equal(blockers[0].status, action === 'close' ? 'closed' : 'open');
    save.resolve({ ok: true, stateRevision: 8 });
    await saving;
    assert.equal(ui.state.stack.at(-1).page.revision, 8);
    const draft = action === 'add then edit' && typeBlocker('新草稿');
    compact.resolve({ ok: true, data: null, stateRevision: 9 });
    await setImmediate();
    const read = ui.takeRequest();
    assert.equal(read.message.type, 'collab.getSession');
    assert.deepEqual(read.message.payload, { sessionId: 's1' });
    const latest = compactDetail(9);
    latest.data.contextState.openBlockers = action === 'close' ? [] : blockers;
    read.resolve(latest);
    await pending;
    assert.match(ui.state.notice.title, /待恢复/);
    assert.equal(ui.elements.get('btn-compact-codex').disabled, false);
    if (draft) {
      assert.equal(ui.elements.get('input-new-blocker'), draft);
      assert.equal(draft.value, '新草稿');
      assert.equal(ui.state.stack.at(-1).page.revision, 8);
      assert.match(ui.state.notice.message, /保留草稿.*重新打开/);
    } else {
      assert.equal(ui.state.stack.at(-1).page.revision, 9);
      assert.match(visibleText(ui.collabMain), /代次 #2 · 待恢复/);
      assert.equal(ui.labels.has('关闭阻塞项：待确认'), action === 'add');
    }
    assert.equal(ui.pendingRequests.size, 0);
  }
});

test('M08-05 cancellation, unknown outcome and invalid acknowledgements leave manual recovery available', async () => {
  const ui = pullUi();
  await ui.open(compactDetail());
  for (const reply of [
    ...['已取消。', '压缩失败。', '绑定失效。', '结果未知。'].map(message => ({ ok: false, error: { code: 'INVALID_STATE', message } })),
    { ok: true, data: null, stateRevision: 7 }, { ok: true, data: {}, stateRevision: 8 }
  ]) {
    const pending = ui.events.get('btn-compact-codex')();
    ui.takeRequest().resolve(reply);
    await pending;
    assert.equal(ui.state.notice.kind, 'warn');
    if ('error' in reply) assert.ok(ui.state.notice.message.includes(reply.error.message));
    assert.doesNotMatch(visibleText(ui.collabMain), /待恢复/);
    assert.ok(ui.events.has('btn-open-restore'));
    assert.equal(ui.pendingRequests.size, 0);
  }
});

test('M08-05 a stale read, lost binding or missing restore flag cannot report a successful compaction', async () => {
  for (const reply of [{ ok: false }, compactDetail(7), restoredSession(9), pullDetail('bound', 1, 9)]) {
    const ui = pullUi();
    await ui.open(compactDetail());
    const pending = ui.events.get('btn-compact-codex')();
    ui.takeRequest().resolve({ ok: true, data: null, stateRevision: 8 });
    await setImmediate();
    ui.takeRequest().resolve(reply);
    await pending;
    assert.equal(ui.state.notice.kind, 'warn');
    assert.ok(ui.events.has('btn-open-restore'));
    assert.doesNotMatch(visibleText(ui.collabMain), /待恢复/);
  }
});

test('M08-05 late responses preserve a new draft and cannot compact a reopened session twice', async () => {
  for (const reopen of [true, false]) {
    const ui = pullUi();
    await ui.open(compactDetail());
    const pending = ui.events.get('btn-compact-codex')();
    const first = ui.takeRequest();
    if (reopen) {
      ui.popPage();
      await ui.open(compactDetail());
      await ui.events.get('btn-compact-codex')();
    } else {
      first.resolve({ ok: true, data: null, stateRevision: 8 });
      await setImmediate();
    }
    const draft = ui.events.get('input-new-blocker');
    draft.value = '新草稿';
    ui.events.get('input')();
    if (reopen) first.resolve({ ok: true, data: null, stateRevision: 8 });
    else ui.takeRequest().resolve(compactDetail(8));
    await pending;
    assert.equal(ui.events.get('input-new-blocker'), draft);
    assert.equal(ui.state.stack[0].page.blockerDraft, '新草稿');
    assert.equal(ui.state.stack[0].page.revision, 7);
    assert.equal(ui.elements.get('btn-compact-codex').disabled, false);
    assert.equal(ui.pendingRequests.size, 0);
    if (reopen) assert.equal(ui.state.notice, null);
  }
});

test('M08-02 only newer window and session events update the badge, preserving drafts, actions and receipts', async () => {
  const ui = pullUi();
  await ui.open();
  const { events, elements, push, state, label } = ui;
  assert.equal(label(), '本窗口拉取 · 已绑定');
  const banner = elements.get('session-binding');
  assert.match(banner.childNodes.map((/** @type {{textContent: string}} */ n) => n.textContent).join(''),
    /与回执无关.*其他窗口.*重新打开详情/);
  const draft = events.get('input-new-blocker');
  draft.value = '未提交的草稿';
  events.get('input')();
  const button = elements.get('btn-open-pull');
  const submit = events.get('submit');
  const renders = ui.renders.count;
  push('connected', 1);
  assert.equal(label(), '本窗口拉取 · 已连接');
  push('interrupted', 2);
  for (const version of [0, 1, 2, -1, 2.5, '3', undefined, NaN, Number.MAX_SAFE_INTEGER + 1]) push('connected', version);
  for (const extra of [{ protocol: 2 }, { viewId: 'other' }, { sessionId: 's2' }]) push('connected', 99, extra);
  push('toString', 100);
  assert.equal(label(), '本窗口拉取 · 连接中断');
  push('unknown', 3);
  assert.equal(label(), '本窗口拉取 · 状态未知');
  assert.equal(ui.renders.count, renders);
  assert.equal(elements.get('btn-open-pull'), button);
  assert.equal(events.get('submit'), submit);
  assert.equal(events.get('input-new-blocker'), draft);
  assert.equal(state.stack[0].page.blockerDraft, draft.value);
  assert.equal(state.stack[0].page.inbox.counts.received, 0);
  assert.equal(state.stack[0].page.revision, 7);
  assert.equal(state.stateRevision, 7);
  assert.equal(ui.pendingRequests.size, 0);
  ui.persistUiState();
  assert.doesNotMatch(JSON.stringify(ui.getSaved()), /pullStatus|pullVersion|未提交的草稿/);
});

test('M08-02 an in-flight detail cannot revive an interrupted connection or leak across views', async () => {
  const ui = pullUi();
  const first = ui.openSessionDetail('s1');
  const old = ui.takeRequest();
  const opening = ui.openSessionDetail('s1');
  const detail = ui.takeRequest();
  ui.push('interrupted', 5);
  ui.push('connected', 4);
  ui.push('connected', 6, { sessionId: 's2' });
  old.resolve(pullDetail('connected', 4));
  await first;
  assert.equal(ui.state.stack.length, 0);
  detail.resolve(pullDetail('connected', 4));
  await opening;
  assert.equal(ui.label(), '本窗口拉取 · 连接中断');
  ui.popPage();
  const pending = ui.openSessionDetail('s1');
  const request = ui.takeRequest();
  ui.push('connected', 7);
  ui.receive({ type: 'collab.init', protocol: 1, viewId: 'new', context: ui.snapshot('A').context });
  ui.takeRequest().resolve({ ok: true, stateRevision: 7, data: ui.snapshot('A') });
  request.resolve(pullDetail('connected', 7));
  await pending;
  assert.equal(ui.state.stack.length, 0);
  await ui.open();
  ui.push('connected', 8);
  assert.equal(ui.label(), '本窗口拉取 · 已绑定');
  ui.push('connected', 1, { viewId: 'new' });
  assert.equal(ui.label(), '本窗口拉取 · 已连接');
});

test('M08-02 missing versions and unbound profiles cannot claim a connection', async () => {
  const ui = pullUi();
  const legacy = pullDetail('connected');
  Reflect.deleteProperty(legacy.data, 'pullVersion');
  await ui.open(legacy);
  assert.equal(ui.label(), '本窗口拉取 · 状态未知');
  assert.ok(ui.events.has('btn-open-pull'));
  ui.popPage();
  const unbound = pullDetail('connected', 3);
  Reflect.deleteProperty(unbound.data, 'bindingSuffix');
  await ui.open(unbound);
  ui.push('connected', 4);
  assert.equal(ui.label(), undefined);
  assert.match(ui.elements.get('session-binding').firstChild.firstChild.textContent, /未绑定/);
  assert.equal(ui.events.has('btn-open-pull'), false);
});

test('M08-02 start and stop acknowledgements never override live state or claim a receipt', async () => {
  const ui = pullUi();
  await ui.open();
  const start = ui.events.get('btn-open-pull')();
  const opening = ui.takeRequest();
  ui.push('connected', 1);
  ui.push('interrupted', 2);
  assert.equal(ui.elements.get('btn-open-pull').disabled, true);
  assert.equal(ui.elements.get('btn-stop-pull').disabled, false);
  opening.resolve({ ok: true });
  await start;
  assert.equal(ui.label(), '本窗口拉取 · 连接中断');
  assert.doesNotMatch(JSON.stringify(ui.state.notice), /已连接|已收到|已接收/);
  const stop = ui.events.get('btn-stop-pull')();
  const stopping = ui.takeRequest();
  ui.push('bound', 3);
  ui.push('connected', 4);
  stopping.resolve({ ok: true });
  await stop;
  assert.equal(ui.label(), '本窗口拉取 · 已连接');
  ui.push('interrupted', 5);
  assert.equal(ui.label(), '本窗口拉取 · 连接中断');
  assert.doesNotMatch(JSON.stringify(ui.state.notice), /已停止|已连接|已收到|已接收/);
  assert.equal(ui.pendingRequests.size, 0);
});

test('M08-02 a replacement with the same suffix invalidates the old connection before verification', async () => {
  const ui = pullUi();
  await ui.open(pullDetail('connected', 5));
  const pair = ui.events.get('btn-pair-session')();
  ui.push('unknown', 7);
  ui.takeRequest().resolve({ ok: true, stateRevision: 8 });
  await setImmediate();
  assert.match(ui.elements.get('session-binding').firstChild.textContent, /状态未知/);
  ui.takeRequest().resolve(pullDetail('connected', 6, 8));
  await pair;
  ui.push('connected', 5);
  assert.equal(ui.label(), '本窗口拉取 · 状态未知');
  ui.push('connected', 8);
  assert.equal(ui.label(), '本窗口拉取 · 已连接');
  const unpair = ui.events.get('btn-unpair-session')();
  ui.takeRequest().resolve({ ok: true, stateRevision: 9 });
  await setImmediate();
  ui.takeRequest().resolve(restoredSession(9));
  await unpair;
  ui.push('connected', 9);
  assert.equal(ui.label(), undefined);
  assert.equal(ui.elements.has('btn-open-pull'), false);
});

test('R03 profile edits during the write or readback keep the live note and only the committed baseline', async () => {
  for (const phase of ['write', 'read', 'newer read']) {
    const ui = pullUi();
    await ui.open();
    const form = ui.collabMain.childNodes[2].firstChild;
    const note = form.childNodes[4].childNodes[1];
    const edit = (/** @type {string} */ value) => {
      note.value = value;
      note.handlers.get('input')();
    };
    edit('A');
    const submit = () => ui.events.get('submit')({ preventDefault() {} });
    const saving = submit();
    const write = ui.takeRequest();
    assert.equal(write.message.type, 'collab.saveProfile');
    assert.equal(write.message.payload.workNote, 'A');
    assert.equal(write.message.expectedStateRevision, 7);
    if (phase === 'write') edit('AB');
    write.resolve({ ok: true, stateRevision: 8 });
    await setImmediate();
    const read = ui.takeRequest();
    assert.equal(read.message.type, 'collab.getSession');
    if (phase !== 'write') edit('AB');
    const revision = phase === 'newer read' ? 9 : 8;
    const loaded = pullDetail('bound', 0, revision);
    loaded.data.detail.session.workNote = revision === 8 ? 'A' : 'other window';
    read.resolve(loaded);
    await setImmediate();
    ui.takeRequest().resolve({ ok: true, stateRevision: revision, data: ui.snapshot('A') });
    await saving;
    assert.equal(ui.collabMain.childNodes[2].firstChild, form);
    assert.equal(note.value, 'AB');
    assert.equal(ui.state.draftDirty, true);
    assert.match(ui.state.notice.title, /未保存/);
    assert.equal(form.childNodes.at(-1).disabled, false);
    const again = submit();
    const next = ui.takeRequest();
    assert.equal(next.message.payload.workNote, 'AB');
    assert.equal(next.message.expectedStateRevision, 8);
    assert.notEqual(next.message.requestId, write.message.requestId);
    next.resolve({ ok: false, error: { code: 'CONFLICT' } });
    await again;
    assert.equal(note.value, 'AB');
    assert.equal(ui.state.draftDirty, true);
  }
});

test('M08-02 returning to a parent and saving a profile retain newer channel events', async () => {
  const ui = pullUi();
  await ui.open(pullDetail('connected', 1));
  ui.events.get('btn-open-restore')();
  const preview = ui.takeRequest();
  ui.push('interrupted', 2);
  ui.events.get('btn-page-back')();
  preview.resolve({ ok: false, error: { code: 'CONFLICT' } });
  assert.equal(ui.label(), '本窗口拉取 · 连接中断');
  await ui.save(pullDetail('interrupted', 2, 8), () => ui.push('connected', 3));
  assert.equal(ui.label(), '本窗口拉取 · 已连接');
  assert.equal(ui.state.stack[0].page.revision, 8);
});

test('M08-02 fresh details win ties when ownership changes in another window, equal pushes do not', async () => {
  const ui = pullUi();
  await ui.open(pullDetail('bound', 4));
  ui.push('unknown', 4);
  assert.equal(ui.label(), '本窗口拉取 · 已绑定');
  await ui.save(pullDetail('unknown', 4, 8));
  ui.push('bound', 4);
  assert.equal(ui.label(), '本窗口拉取 · 状态未知');
  await ui.save(pullDetail('bound', 4, 9));
  assert.equal(ui.label(), '本窗口拉取 · 已绑定');
  const changed = pullDetail('bound', 4, 10);
  changed.data.bindingSuffix = '87654321';
  await ui.save(changed, () => ui.push('connected', 5));
  ui.push('connected', 5);
  assert.equal(ui.label(), '本窗口拉取 · 状态未知');
  assert.match(ui.elements.get('session-binding').firstChild.firstChild.textContent, /87654321/);
});

async function openRestore() {
  const ui = scopeUi();
  const opening = ui.openSessionDetail('s1');
  const initial = restoredSession(7);
  Object.assign(initial.data, { bindingSuffix: 'abcd', pullAvailable: true });
  ui.takeRequest().resolve(initial);
  await opening;
  ui.events.get('btn-open-restore')();
  ui.takeRequest().resolve({ ok: true, stateRevision: 7, data: {
    previewId: 'p1', sessionId: 's1', epoch: 2, stateRevision: 7, digest: 'd'.repeat(64),
    includedSeqs: [], warnings: [], omissions: [], text: 'restore', byteLength: 7
  } });
  await setImmediate();
  async function write(/** @type {'copy' | 'confirm'} */ action, revision = 8) {
    const pending = ui.events.get('btn-' + action + '-restore')();
    const req = ui.takeRequest();
    assert.equal(req.message.type, action === 'copy' ? 'collab.copyRestore' : 'collab.confirmRestore');
    if (action === 'confirm') assert.equal(req.message.expectedStateRevision, revision - 1);
    req.resolve({ ok: true, stateRevision: revision });
    await pending;
  }
  return { ...ui, write };
}

test('F04 restore buttons use the recorded version and reload the full profile before saving', async () => {
  const { state, events, takeRequest, write, pendingRequests, snapshot } = await openRestore();
  await write('copy');
  assert.equal(state.stateRevision, 8);
  assert.equal(state.stack[0].page.contextState.needsRestore, true);
  assert.equal(pendingRequests.size, 0);
  await write('confirm', 9);
  const reload = takeRequest();
  assert.equal(reload.message.type, 'collab.getSession');
  assert.deepEqual(reload.message.payload, { sessionId: 's1' });
  assert.equal(events.has('submit'), false);
  reload.resolve(restoredSession());
  await setImmediate();
  assert.equal(state.stack.length, 1);
  assert.equal(state.stack[0].page.revision, 9);
  assert.equal(state.stack[0].page.contextState.needsRestore, false);
  assert.equal(state.stack[0].page.bindingSuffix, undefined);
  assert.equal(state.stack[0].page.pullAvailable, undefined);
  const saving = events.get('submit')({ preventDefault() {} });
  const save = takeRequest();
  assert.equal(save.message.type, 'collab.saveProfile');
  assert.equal(save.message.expectedStateRevision, 9);
  save.resolve({ ok: true, stateRevision: 10 });
  await setImmediate();
  takeRequest().resolve(restoredSession(10));
  await setImmediate();
  takeRequest().resolve({ ok: true, stateRevision: 10, data: snapshot('A') });
  await saving;
  assert.equal(state.stack[0].page.revision, 10);
});

test('F04 returning after copy alone reloads handed-off status and current blockers', async () => {
  const { events, state, takeRequest, write } = await openRestore();
  await write('copy');
  events.get('btn-page-back')();
  const reload = takeRequest();
  assert.equal(reload.message.type, 'collab.getSession');
  const result = restoredSession(8);
  const blocker = { id: 'external', text: 'existing', status: 'open', createdEpoch: 2, lastTouchedEpoch: 2 };
  Object.assign(result.data.contextState, { openBlockers: [blocker] });
  reload.resolve(result);
  await setImmediate();
  assert.equal(state.stack[0].page.contextState.latestRestore.status, 'handed_off');
  assert.equal(state.stack[0].page.contextState.needsRestore, true);
  events.get('input-new-blocker').value = 'new';
  const adding = events.get('btn-add-blocker')();
  const save = takeRequest();
  assert.equal(save.message.type, 'collab.saveBlockers');
  assert.equal(save.message.expectedStateRevision, 8);
  assert.deepEqual(save.message.payload.blockers[0], blocker);
  save.resolve({ ok: true, stateRevision: 9 });
  await adding;
});

test('F04 concurrent edits reload with their own revision and later snapshots cannot rebase that form', async () => {
  const { events, state, takeRequest, write } = await openRestore();
  await write('confirm');
  takeRequest().resolve(restoredSession(10, 'other writer'));
  await setImmediate();
  assert.equal(state.stateRevision, 10);
  state.stateRevision = 11;
  const saving = events.get('submit')({ preventDefault() {} });
  const save = takeRequest();
  assert.equal(save.message.payload.workNote, 'other writer');
  assert.equal(save.message.expectedStateRevision, 10);
  save.resolve({ ok: false, error: { code: 'CONFLICT' } });
  await saving;
  assert.equal(state.stack[0].page.revision, 10);
});

test('F04 returning during copy waits for the record and rejects a detail response older than a background refresh', async () => {
  const { events, state, takeRequest, pendingRequests } = await openRestore();
  const copying = events.get('btn-copy-restore')();
  const copy = takeRequest();
  events.get('btn-page-back')();
  assert.equal(state.stack.length, 2);
  assert.equal(pendingRequests.size, 0);
  copy.resolve({ ok: true, stateRevision: 8 });
  await copying;
  events.get('btn-page-back')();
  const reload = takeRequest();
  state.stateRevision = 10;
  reload.resolve(restoredSession(8));
  await setImmediate();
  assert.equal(state.stateRevision, 10);
  assert.equal(events.has('submit'), false);
  events.get('btn-retry-session-detail')();
  takeRequest().resolve(restoredSession(10, 'fresh'));
  await setImmediate();
  assert.equal(state.stack[0].page.detail.session.workNote, 'fresh');
  assert.equal(state.stack[0].page.revision, 10);
  assert.equal(events.has('submit'), true);
});

test('F04 failed detail refresh allows retry and a late response cannot replace a different page', async () => {
  const { events, state, takeRequest, write, popPage } = await openRestore();
  await write('confirm');
  takeRequest().resolve({ ok: false, error: { code: 'STORAGE_BUSY' } });
  await setImmediate();
  assert.equal(events.has('submit'), false);
  events.get('btn-retry-session-detail')();
  const retry = takeRequest();
  popPage();
  retry.resolve(restoredSession(11));
  await setImmediate();
  assert.equal(state.stack.length, 0);
  assert.equal(state.stateRevision, 8);
});

async function groupManager() {
  const ui = scopeUi();
  const { takeRequest } = ui;
  async function refresh(/** @type {number} */ revision, name = 'old', options = {}) {
    const data = ui.snapshot('A');
    data.activeGroup.group.name = name;
    const pending = ui.refreshCollaboration(options);
    takeRequest().resolve({ ok: true, stateRevision: revision, data });
    await pending;
  }
  await refresh(7);
  ui.renderContextBar();
  ui.events.get('btn-manage-group-top')();
  return { ...ui, refresh, takeRequest };
}

test('F01 a new revision invalidates deletion even when the group name is unchanged', async () => {
  const ui = await groupManager();
  ui.events.get('btn-delete-group')();
  await ui.refresh(7);
  const oldConfirm = ui.events.get('btn-confirm-delete-group');
  assert.equal(typeof oldConfirm, 'function');
  await ui.refresh(8);
  assert.equal(ui.events.has('btn-confirm-delete-group'), false);
  ui.events.get('btn-review-group')();
  assert.equal(ui.events.has('btn-confirm-delete-group'), false);
  ui.events.get('btn-delete-group')();
  void oldConfirm();
  assert.equal(ui.pendingRequests.size, 0);
  ui.state.stateRevision = 9;
  void ui.events.get('btn-confirm-delete-group')();
  const { message } = ui.takeRequest();
  assert.equal(message.type, 'collab.deleteGroup');
  assert.equal(message.payload.groupId, 'A');
  assert.equal(message.expectedStateRevision, 8);
});

test('F01 a paged refresh cancels deferred deletion and preserves the rename draft for review', async () => {
  const ui = await groupManager();
  ui.events.get('btn-delete-group')();
  ui.events.get('input-rename-group').value = 'my draft';
  ui.events.get('input')();
  ui.events.get('btn-confirm-delete-group')();
  const deferred = ui.state.pendingSwitch;
  const discard = ui.events.get('btn-discard-draft');
  assert.equal(typeof deferred, 'function');
  await ui.refresh(8, 'renamed', { appendGroups: true });
  assert.equal(ui.state.pendingSwitch, null);
  discard();
  void deferred();
  assert.equal(ui.pendingRequests.size, 0);
  assert.equal(ui.events.has('btn-confirm-delete-group'), false);
  ui.events.get('btn-review-group')();
  assert.equal(ui.state.stack.at(-1).page.group.name, 'renamed');
  assert.equal(ui.events.get('input-rename-group').value, 'my draft');
  assert.equal(ui.state.draftDirty, true);
  ui.state.stateRevision = 10;
  void ui.events.get('submit')({ preventDefault() {} });
  const { message } = ui.takeRequest();
  assert.equal(message.type, 'collab.renameGroup');
  assert.equal(message.payload.name, 'my draft');
  assert.equal(message.expectedStateRevision, 8);
});

test('F01 rename conflict keeps the draft and an outdated review cannot accept a newer snapshot', async () => {
  const ui = await groupManager();
  ui.events.get('input-rename-group').value = 'draft';
  ui.events.get('input')();
  const submit = ui.events.get('submit');
  const pending = submit({ preventDefault() {} });
  ui.takeRequest().resolve({ ok: false, error: { code: 'CONFLICT' } });
  await pending;
  const refresh = ui.events.get('btn-review-group')();
  const request = ui.takeRequest();
  assert.equal(request.message.type, 'collab.snapshot');
  request.resolve({ ok: true, stateRevision: 8, data: ui.snapshot('A') });
  await refresh;
  const review = ui.events.get('btn-review-group');
  await ui.refresh(9, 'latest');
  review();
  assert.equal(ui.events.has('submit'), false);
  ui.events.get('btn-review-group')();
  assert.equal(ui.events.get('input-rename-group').value, 'draft');
  assert.equal(ui.state.stack.at(-1).page.group.name, 'latest');
  void submit({ preventDefault() {} });
  assert.equal(ui.pendingRequests.size, 0);
});

test('F01 a delete conflict before refresh revokes the confirmation', async () => {
  const ui = await groupManager();
  ui.events.get('btn-delete-group')();
  const confirm = ui.events.get('btn-confirm-delete-group');
  const pending = confirm();
  const request = ui.takeRequest();
  assert.equal(request.message.expectedStateRevision, 7);
  request.resolve({ ok: false, error: { code: 'CONFLICT' } });
  await pending;
  assert.equal(ui.events.has('btn-confirm-delete-group'), false);
  void confirm();
  assert.equal(ui.pendingRequests.size, 0);
});

test('F07 paging uses the overview revision even after another action advanced the UI version', async () => {
  for (const [flag, cursor] of [['appendMembers', 'memberAfter'], ['appendGroups', 'groupAfter'],
    ['appendIndependent', 'independentAfter']]) {
    const ui = scopeUi();
    const data = ui.snapshot('A');
    const after = { name: 'Before', id: 'old' };
    ui.applySnapshotData({ ...data, groups: [...data.groups, after], nextGroupCursor: after,
      activeGroup: { ...data.activeGroup, members: [{ membershipId: 'old' }], nextMemberCursor: after },
      independentSessions: [{ id: 'C' }], nextIndependentCursor: after }, undefined, 7);
    ui.state.stateRevision = 8;
    const pending = ui.refreshCollaboration({ [flag]: true, [cursor]: after });
    const request = ui.takeRequest();
    assert.equal(request.message.expectedStateRevision, 7);
    assert.deepEqual(request.message.payload[cursor], after);
    request.resolve({ ok: true, stateRevision: 8, data: { ...data, activeGroup: {
      ...data.activeGroup, members: [{ membershipId: 'new', sessionId: 'C' }]
    } } });
    await pending;
    assert.equal(ui.state.groups.length, 1);
    assert.equal(ui.state.independentSessions.length, 0);
    assert.equal(ui.state.activeGroup.members.length, 1);
    assert.equal(ui.state.activeGroup.members[0].sessionId, 'C');
    assert.equal(ui.state.nextGroupCursor, undefined);
    assert.equal(ui.state.nextIndependentCursor, undefined);
    assert.equal(ui.state.activeGroup.nextMemberCursor, undefined);
  }
});

test('F07 a receipt reloads a later receiver without carrying over members from another revision', async () => {
  for (const changedAgain of [false, true]) {
    const ui = scopeUi();
    const data = ui.snapshot('A');
    const cursor = { name: 'New', id: 'new' };
    const snapshot = (/** @type {string[]} */ ids, more = false) => ({
      ...data, activeGroup: { ...data.activeGroup, members: ids.map(membershipId => ({ membershipId })),
        ...(more && { nextMemberCursor: cursor }) }
    });
    ui.applySnapshotData(snapshot(['old', 'target']), undefined, 7);
    const pending = ui.refreshCollaboration({ groupId: 'A', keepReceiver: 'target' });
    const first = ui.takeRequest();
    assert.equal(first.message.payload.memberAfter, undefined);
    first.resolve({ ok: true, stateRevision: 8, data: snapshot(['new'], true) });
    await setImmediate();
    const next = ui.takeRequest();
    assert.equal(next.message.expectedStateRevision, 8);
    assert.deepEqual(next.message.payload.memberAfter, cursor);
    next.resolve(changedAgain ? { ok: true, stateRevision: 9, data: snapshot(['latest']) } :
      { ok: true, stateRevision: 8, data: snapshot(['target']) });
    await pending;
    assert.deepEqual(ui.state.activeGroup.members.map((/** @type {any} */ m) => m.membershipId),
      changedAgain ? ['latest'] : ['new', 'target']);
    assert.equal(ui.state.overviewRevision, changedAgain ? 9 : 8);
    assert.equal(ui.state.activeGroup.nextMemberCursor, undefined);
  }
});

test('M04-R3 a pinned group never duplicates and each list keeps its own cursor', () => {
  const ui = scopeUi();
  const data = ui.snapshot('Z');
  const first = ui.snapshot('A').groups;
  ui.applySnapshotData({ ...data, groups: first, nextGroupCursor: first[0],
    activeGroup: { ...data.activeGroup, members: [{ membershipId: 'm1' }] },
    independentSessions: [{ id: 's1' }], nextIndependentCursor: { id: 's1' } });
  assert.equal(ui.state.groups[1].id, 'Z');
  ui.applySnapshotData({ ...data, activeGroup: { ...data.activeGroup, members: [{ membershipId: 'm2' }] } },
    { appendMembers: true });
  assert.equal(ui.state.nextGroupCursor.id, 'A');
  ui.applySnapshotData(data, { appendGroups: true });
  assert.equal(ui.state.activeGroup.members.length, 2);
  assert.equal(ui.state.nextIndependentCursor.id, 's1');
  assert.equal(ui.state.groups.length, 2);
  assert.equal(ui.state.nextGroupCursor, undefined);
  assert.equal(ui.state.activeGroupId, 'Z');
});

test('M04-R2 snapshot-driven group changes evict cached revisions and discard late A responses after A-B-A', async () => {
  const ui = scopeUi();
  ui.state.revisions = [{ groupId: 'A', seq: 2 }];
  ui.state.revisionsCursor = 2;
  ui.state.stack = [{ page: { preview: 'old' } }];
  const loading = ui.loadRevisions(true);
  const late = ui.pendingRequests.values().next().value;
  ui.applySnapshotData(ui.snapshot('B'));
  assert.equal(ui.state.stack.length, 0);
  assert.equal(ui.state.revisions.length, 0);
  assert.equal(ui.state.revisionsCursor, undefined);
  ui.applySnapshotData(ui.snapshot('A'));
  late.resolve({ ok: true, data: { revisions: [{ groupId: 'A', seq: 1 }] } });
  await loading;
  assert.equal(ui.state.revisions.length, 0);
  ui.switchTab('memory');
  assert.equal(ui.pendingRequests.size, 1);
});

test('M04-R2 refresh retains the form and tab, back and preview navigation require explicit discard', async () => {
  const ui = scopeUi();
  const page = { kind: 'sessionDetail', revision: 2, draft: 'private note' };
  ui.state.stack = [{ page }];
  ui.state.draftDirty = true;
  for (const reply of [
    { ok: true, stateRevision: 3, data: ui.snapshot('A') },
    { ok: false },
    { ok: true, stateRevision: 0, data: { context: { status: 'unavailable', selectedRootId: 'root' } } }
  ]) {
    const refresh = ui.refreshCollaboration();
    const [key, request] = ui.pendingRequests.entries().next().value;
    ui.pendingRequests.delete(key);
    request.resolve(reply);
    await refresh;
    assert.equal(ui.renders.count, 0);
    assert.equal(ui.state.stack[0].page, page);
  }
  ui.persistUiState();
  assert.ok(!JSON.stringify(ui.getSaved()).includes('private note'));
  for (const leave of [() => ui.switchTab('stats'), () => ui.pushPage({ kind: 'restorePreview' }), ui.popPage]) {
    leave();
    ui.events.get('btn-keep-draft')();
    assert.equal(ui.state.tab, 'sessions');
    assert.equal(ui.state.stack.at(-1).page, page);
    assert.equal(ui.state.draftDirty, true);
    assert.equal(ui.renders.count, 0);
  }
  ui.switchTab('memory');
  ui.events.get('btn-discard-draft')();
  assert.equal(ui.state.tab, 'memory');
  assert.equal(ui.state.stack.length, 0);
  assert.equal(ui.state.draftDirty, false);
});

test('M04-R2 manual refresh cannot supersede a pending group selection', async () => {
  const ui = scopeUi();
  const changing = ui.refreshCollaboration({ groupId: 'B' });
  await ui.refreshCollaboration();
  assert.equal(ui.pendingRequests.size, 1);
  const pending = ui.pendingRequests.values().next().value;
  pending.resolve({ ok: true, stateRevision: 9, data: ui.snapshot('B') });
  await changing;
  assert.equal(ui.state.activeGroupId, 'B');
  assert.equal(ui.state.switching, false);
});

test('01 reordering roots keeps the editor and pending requests, a project switch adopts the new view', async () => {
  const ui = scopeUi();
  const page = { kind: 'publish', draft: 'unsaved' };
  ui.state.stack = [{ page }];
  ui.state.draftDirty = true;
  const pending = ui.refreshCollaboration();
  const roots = [{ id: 'other', label: 'B' }, { id: 'root', label: 'A' }];
  const context = { ...ui.snapshot('A').context, roots };
  ui.initCollaboration({ viewId: 'view', context });
  assert.equal(ui.state.context.roots, roots);
  assert.equal(ui.state.stack[0].page, page);
  assert.equal(ui.state.draftDirty, true);
  assert.equal(ui.renders.count, 0);
  ui.takeRequest().resolve({ ok: true, stateRevision: 0, data: ui.snapshot('A') });
  await pending;
  assert.equal(ui.state.context.roots, roots);
  assert.equal(ui.state.stack[0].page, page);
  ui.state.draftDirty = false;
  const switching = ui.refreshCollaboration({ rootId: 'other' });
  ui.initCollaboration({ viewId: 'view', context: { ...context, roots: [...roots].reverse() } });
  const selection = ui.takeRequest();
  assert.equal(selection.message.viewId, 'view');
  selection.resolve({ ok: true, nextViewId: 'fresh', stateRevision: 0,
    data: { ...ui.snapshot('B'), context: { ...context, selectedRootId: 'other' } } });
  await switching;
  assert.equal(ui.state.stack.length, 0);
  assert.equal(ui.state.context.roots[0].id, 'root');
  assert.equal(ui.state.context.selectedRootId, 'other');
  const refresh = ui.refreshCollaboration();
  const next = ui.takeRequest();
  assert.equal(next.message.viewId, 'fresh');
  next.resolve({ ok: false });
  await refresh;
});

test('M04-R2 a new view or untrusted context cannot reuse a draft even with an identical root ID', () => {
  const ui = scopeUi();
  for (const status of ['ready', 'untrusted']) {
    ui.state.stack = [{ page: { kind: 'publish', draft: 'private' } }];
    ui.state.draftDirty = true;
    ui.state.revisions = [{ groupId: 'A' }];
    ui.initCollaboration({ viewId: 'new-view', context: { ...ui.snapshot('A').context, status } });
    assert.equal(ui.state.stack.length, 0);
    assert.equal(ui.state.revisions.length, 0);
    assert.equal(ui.state.draftDirty, false);
    assert.equal(ui.state.activeGroup, undefined);
  }
});

test('generates a webview with a syntactically valid inline client', () => {
  const html = getWebviewHtml('testNonce');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];

  assert.equal(scripts.length, 1);
  for (const [, source] of scripts) {
    assert.doesNotThrow(
      () => new Script(source, { filename: 'generated-webview.js' })
    );
  }
});

test('keeps the webview content security policy restrictive', () => {
  const html = getWebviewHtml('testNonce');

  assert.match(html, /default-src 'none'/);
  assert.match(html, /style-src 'unsafe-inline'/);
  assert.match(html, /script-src 'nonce-testNonce'/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /\binnerHTML\b/);
});

test('renders untrusted values through text content and exposes retry', () => {
  const html = getWebviewHtml('testNonce');

  assert.match(html, /node\.textContent = text/);
  assert.match(html, /function renderUnavailable/);
  assert.match(html, /重试扫描/);
  assert.match(html, /vscode\.postMessage\(\{ type: 'ready' \}\)/);
});

test('exposes M04 three-tab sidebar without prototype demo controls or modal dialogs', () => {
  const html = getWebviewHtml('testNonce');

  assert.match(html, /data-tab="sessions"/);
  assert.match(html, /data-tab="memory"/);
  assert.match(html, /data-tab="stats"/);
  assert.match(html, /aria-live="polite"/);
  assert.doesNotMatch(html, /模拟下一轮|重置示例|选择侧栏宽度/);
  assert.doesNotMatch(html, /\bwindow\.(?:confirm|alert|prompt)\b/);
});
