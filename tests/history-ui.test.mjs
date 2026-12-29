import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { open } from './fixtures/sidebar.mjs';

const context = { status: 'ready', selectedRootId: 'root', roots: [], projectLabel: 'Library' };
const item = {
  agent: 'codex', ref: 'ephemeral-id', title: '<Demo>', identityLabel: 'thread-old',
  updatedAt: 1767225600000, rootId: 'root', projectLabel: 'C:/source/Library'
};

/** @param {'zh-CN' | 'en'} [language] @param {object} [data] */
async function history(language = 'en', data = { context, groups: [], independentSessions: [] }) {
  const ui = open({ language, usageEnabled: false });
  /** @param {string} id */
  function node(id) {
    const el = ui.get(id);
    assert.ok(el, 'missing ' + id);
    return el;
  }
  /** @param {string} id @param {string} [event] */
  function fire(id, event = 'click') {
    const el = node(id);
    const run = el.handlers.get(event);
    assert.ok(run, id + ' has no ' + event + ' handler');
    void run({ target: el, preventDefault() {} });
  }
  /** @param {string} id @param {string} value @param {string} [event] */
  function fill(id, value, event = 'input') {
    node(id).value = value;
    fire(id, event);
  }
  /** @param {string} type @param {object | null} data @param {number} [rev] @param {string} [code] */
  async function reply(type, data, rev = 12, code) {
    const request = ui.messages.at(-1);
    assert.equal(request?.type, 'collab.' + type);
    ui.receive({ type: 'collab.response', protocol: 1, viewId: 'view', requestId: request?.requestId,
      ok: !code, stateRevision: rev, data, error: code && { code, message: code } });
    await setImmediate();
  }
  ui.receive({ type: 'collab.init', protocol: 1, viewId: 'view', context });
  await reply('snapshot', data);
  fire('btn-open-history');
  assert.equal(ui.messages.at(-1)?.type, 'collab.snapshot');
  return { ...ui, node, fire, fill, reply, content: () => node('collab-main').text };
}

test('History is opt-in without groups or usage, renders text only, pages and drops revoked previews', async () => {
  const ui = await history();
  assert.match(ui.content(), /Session history/);
  ui.fire('history-agent-codex');
  assert.deepEqual(ui.messages.at(-1)?.payload, { agent: 'codex' });
  await ui.reply('listHistory', { items: [item,
    { ...item, ref: 'conflict', title: 'Conflict', unavailableReason: 'conflict' },
    { ...item, ref: 'other', title: 'Elsewhere', unavailableReason: 'other-project', rootId: undefined }
  ], nextCursor: 'next' });
  assert.match(ui.content(), /Library/);
  assert.match(ui.content(), /<Demo>/);
  assert.match(ui.content(), /Preview unavailable/);
  assert.match(ui.content(), /Conflicting session IDs or projects.*refresh the list/);
  assert.equal(ui.messages.filter(m => m.type === 'collab.previewHistory').length, 0);
  ui.fire('history-item-0');
  assert.deepEqual(ui.messages.at(-1)?.payload, { ref: item.ref });
  await ui.reply('previewHistory', { messages: [{ role: 'user', text: '<img src=x onerror=bad()>' }], nextCursor: 'messages' });
  assert.match(ui.content(), /<img src=x onerror=bad\(\)>/);
  ui.fire('btn-next-history-messages');
  assert.doesNotMatch(ui.content(), /<img/);
  assert.deepEqual(ui.messages.at(-1)?.payload, { ref: item.ref, cursor: 'messages' });
  const stale = ui.messages.at(-1);
  ui.fire('btn-page-back');
  assert.equal(ui.document.activeElement.id, 'history-item-0');
  ui.receive({ protocol: 1, type: 'collab.response', viewId: 'view', requestId: stale?.requestId, ok: true,
    stateRevision: 12, data: { messages: [{ role: 'assistant', text: 'late text' }] } });
  await setImmediate();
  assert.doesNotMatch(ui.content(), /late text/);
  ui.fire('btn-next-history');
  assert.deepEqual(ui.messages.at(-1)?.payload, { agent: 'codex', cursor: 'next' });
  await ui.reply('listHistory', { items: [], notice: 'incomplete' });
  ui.fire('btn-page-back');
  assert.equal(ui.messages.at(-1)?.type, 'collab.closeHistory');
  assert.doesNotMatch(JSON.stringify(ui.saved), /<img|late text|thread-old|ephemeral-id/);
});

test('History distinguishes unavailable, empty, metadata-only and unsupported sources when switching tools', async () => {
  const ui = await history('zh-CN');
  ui.fire('history-agent-codex');
  const old = ui.messages.at(-1);
  ui.fire('history-agent-claude-code');
  await ui.reply('listHistory', { items: [], notice: 'unavailable' });
  ui.receive({ protocol: 1, type: 'collab.response', viewId: 'view', requestId: old?.requestId,
    ok: true, stateRevision: 12, data: { items: [item] } });
  await setImmediate();
  assert.match(ui.content(), /无法读取此来源/);
  assert.doesNotMatch(ui.content(), /没有找到|<Demo>/);
  ui.fire('history-agent-agy');
  await ui.reply('listHistory', { items: [], notice: 'metadata' });
  assert.match(ui.content(), /仅.*会话信息.*消息正文/);
  assert.doesNotMatch(ui.content(), /没有找到|无法读取此来源/);
  ui.fire('history-agent-antigravity-app');
  await ui.reply('listHistory', { items: [] });
  assert.match(ui.content(), /没有找到本机会话/);
  ui.fire('history-agent-codex');
  await ui.reply('listHistory', { items: [item,
    { ...item, ref: 'unreadable', unavailableReason: 'unsupported' },
    { ...item, ref: 'ambiguous', unavailableReason: 'conflict' }
  ] });
  assert.match(ui.content(), /格式.*无法预览/);
  assert.match(ui.content(), /身份.*冲突/);
  assert.equal(ui.get('history-item-1'), undefined);
  assert.equal(ui.get('history-item-2'), undefined);
  ui.fire('history-item-0');
  await ui.reply('previewHistory', { messages: [], notice: 'metadata' });
  assert.match(ui.content(), /会话信息.*消息正文/);
  assert.equal(ui.get('history-excerpt-0'), undefined);
  assert.ok(ui.get('history-add'));
});

test('The history list puts usable projects first and explains every non-interactive row', async () => {
  const ui = await history('zh-CN');
  const source = 'history-agent-codex';
  assert.equal(ui.node(source).parent?.attrs.get('aria-label'), '会话来源');
  assert.equal(ui.node(source).attrs.get('aria-pressed'), 'false');
  ui.fire(source);
  await ui.reply('listHistory', { items: [
    { ...item, ref: 'missing', title: '缺失记录', projectLabel: '', unavailableReason: 'unverified' },
    { ...item, ref: 'unsupported', title: '旧记录', unavailableReason: 'unsupported' },
    { ...item, ref: 'ambiguous', title: '重名记录', unavailableReason: 'conflict' },
    item
  ] });
  assert.equal(ui.node(source).attrs.get('aria-pressed'), 'true');
  assert.equal(ui.node('history-agent-claude-code').attrs.get('aria-pressed'), 'false');
  assert.match(ui.content(), /Library.*<Demo>.*暂时无法预览.*缺失记录.*无法核实项目归属.*原工具/);
  assert.match(ui.content(), /旧记录.*不支持此记录格式.*手工创建档案/);
  assert.match(ui.content(), /重名记录.*冲突.*刷新目录/);
  assert.doesNotMatch(ui.content(), /待核对/);
  for (const index of [0, 1, 2]) assert.equal(ui.get('history-item-' + index), undefined);
  assert.match(ui.node('history-item-3').text, /预览.*thread-old/);
  ui.fire('history-item-3');
  assert.deepEqual(ui.messages.at(-1)?.payload, { ref: item.ref });
  await ui.reply('previewHistory', { messages: [{ role: 'assistant', text: '<response>' }] });
  assert.equal(ui.node('history-message-0').attrs.get('aria-label'), '助手 · 1');
  assert.equal(ui.node('history-message-0').value, '<response>');
  ui.fire('btn-page-back');
  assert.equal(ui.document.activeElement.id, 'history-item-3');
});

test('An expired preview clears the old selection and lets the user refresh the same source', async () => {
  const ui = await history();
  ui.fire('history-agent-codex');
  await ui.reply('listHistory', { items: [item] });
  ui.fire('history-item-0');
  await ui.reply('previewHistory', { messages: [{ role: 'assistant', text: 'Old message' }], nextCursor: 'next' });
  ui.fire('btn-next-history-messages');
  await ui.reply('previewHistory', {}, 0, 'INVALID_STATE');
  assert.match(ui.content(), /Refresh the list/);
  assert.doesNotMatch(ui.content(), /Old message|INVALID_STATE/);
  assert.equal(ui.get('history-add'), undefined);
  ui.fire('history-refresh');
  assert.deepEqual(ui.messages.at(-1)?.payload, { agent: 'codex', refresh: true });
  await ui.reply('listHistory', { items: [], notice: 'metadata' });
  assert.match(ui.content(), /Only session information is available/);
  assert.doesNotMatch(ui.content(), /Old message|<Demo>|No local sessions found/);
});

const group = { id: 'group', name: 'API' };
const linked = {
  name: 'Engineer', role: 'Implement API', sessionId: 'session', membershipId: 'member',
  mode: 'confirm', topics: ['api'], groupId: group.id, groupName: group.name, historyLinked: true
};
const counts = { approval: 0, ready: 0, total: 0, received: 0, blocked: 0, paused: 0 };
const snapshot = {
  context, groups: [group], independentSessions: [], activeGroup: {
    group, recentRevisions: [], activeRevisionCount: 0, memberCount: 1, counts, subscribersByTopic: { api: 1 },
    members: [{ ...linked, agent: 'Codex', counts }]
  }
};

const other = { ...item, agent: 'antigravity-app', ref: 'other', rootId: undefined,
  projectLabel: 'Service · D:/work', unavailableReason: 'other-project' };

test('Cross-project preview and joining the current group are separate, retryable decisions', async () => {
  const ui = await history('zh-CN', snapshot);
  ui.fire('history-agent-antigravity-app');
  await ui.reply('listHistory', { items: [other] });
  assert.equal(ui.node('history-item-0').tagName, 'button');
  assert.match(ui.node('history-item-0').text, /跨项目预览/);
  ui.fire('history-item-0');
  assert.deepEqual(ui.messages.at(-1)?.payload, { ref: other.ref, crossProject: true });
  await ui.reply('previewHistory', {}, 0, 'CANCELLED');
  assert.equal(ui.node('history-item-0').disabled, false);
  assert.doesNotMatch(ui.content(), /CANCELLED|历史消息/);
  assert.ok(!ui.get('history-add'));
  ui.fire('history-item-0');
  await ui.reply('previewHistory', { messages: [{ role: 'user', text: 'secret sentence' }], nextCursor: 'p2' });
  assert.match(ui.content(), /Service.*跨项目.*Library/);
  ui.fire('btn-next-history-messages');
  assert.deepEqual(ui.messages.at(-1)?.payload, { ref: other.ref, crossProject: true, cursor: 'p2' });
  await ui.reply('previewHistory', { messages: [] });
  ui.fire('history-add');
  assert.match(ui.content(), /Library.*单独确认/);
  assert.equal(ui.node('history-group').value, group.id);
  ui.fill('history-role', '文档');
  ui.fire('history-join-form', 'submit');
  const request = ui.messages.at(-1);
  assert.deepEqual(request?.payload, {
    ref: other.ref, groupId: group.id, name: other.title, role: '文档', mode: 'confirm', topics: ['model', 'api']
  });
  await ui.reply('joinHistory', {}, 0, 'CANCELLED');
  assert.match(ui.document.body.text, /已取消/);
  assert.equal(ui.node('history-role').value, '文档');
  assert.equal(ui.node('history-join').disabled, false);
  ui.fire('history-join-form', 'submit');
  assert.deepEqual(ui.messages.at(-1)?.payload, request?.payload);
  assert.notEqual(ui.messages.at(-1)?.requestId, request?.requestId);
  assert.doesNotMatch(JSON.stringify([ui.messages, ui.saved]), /secret sentence|D:\/work|collab\.publish|collab\.selectRoot/);
});

test('Cross-project preview retains the local profile and group actions for a linked session', async () => {
  const ui = await history('en', snapshot);
  ui.fire('history-agent-antigravity-app');
  await ui.reply('listHistory', { items: [{ ...other, linked }] });
  assert.ok(ui.node('history-item-0').text.includes(group.name));
  assert.match(ui.node('history-item-0').text, /Linked · API/);
  ui.fire('history-item-0');
  await ui.reply('previewHistory', { messages: [{ role: 'user', text: 'Private message' }] });
  assert.equal(ui.node('history-add').text, 'Change group');
  assert.ok(ui.get('history-profile'));
  assert.ok(ui.get('history-excerpt-0'));
  assert.doesNotMatch(JSON.stringify([ui.messages, ui.saved]), /Private message/);
});

test('An outside project has one separate open button, while an existing workspace root can be selected', async () => {
  const roots = [{ id: 'root', label: 'Library' }, { id: 'api', label: 'API' }];
  const ui = await history('en', { ...snapshot, context: { ...context, roots } });
  ui.fire('history-agent-antigravity-app');
  await ui.reply('listHistory', { items: [
    other, { ...other, ref: 'second' }, { ...other, ref: 'third', rootId: 'api', projectLabel: 'API' },
    { ...other, ref: 'unknown', unavailableReason: 'unverified' }
  ] });
  const button = ui.node('history-open-0');
  assert.match(button.attrs.get('aria-label'), /Open original project.*Service/);
  assert.equal(ui.node('history-item-0').contains(button), false);
  assert.equal(ui.node('history-item-1').tagName, 'button');
  assert.equal(ui.get('history-open-1'), undefined);
  assert.equal(ui.get('history-open-2'), undefined);
  assert.equal(ui.get('history-open-3'), undefined);
  assert.equal(ui.get('history-item-3'), undefined);
  ui.fire('history-open-0');
  ui.fire('history-open-0');
  assert.deepEqual(ui.messages.at(-1)?.payload, { ref: other.ref });
  assert.equal(ui.messages.filter(m => m.type === 'collab.openHistoryProject').length, 1);
  await ui.reply('openHistoryProject', null, 0, 'CANCELLED');
  assert.doesNotMatch(ui.document.body.text, /CANCELLED|Could not open/);
  assert.equal(button.disabled, false);
  ui.fire('history-open-0');
  await ui.reply('openHistoryProject', null, 0, 'INVALID_STATE');
  assert.match(ui.document.body.text, /Refresh the list/);
  ui.fire('history-open-0');
  await ui.reply('openHistoryProject', null);
  assert.doesNotMatch(ui.document.body.text, /Refresh the list/);
  assert.equal(ui.messages.some(m => m.type === 'collab.previewHistory'), false);
  ui.fire('history-switch-2');
  assert.equal(ui.messages.at(-1)?.type, 'collab.selectRoot');
  assert.deepEqual(ui.messages.at(-1)?.payload, { rootId: 'api' });
});

test('Creating a group with an old chat sends one scoped mutation, never a receipt or the original chat', async () => {
  const ui = await history('zh-CN');
  ui.fire('history-agent-claude-code');
  await ui.reply('listHistory', { items: [{ ...item, agent: 'claude-code' }] });
  ui.fire('history-item-0');
  await ui.reply('previewHistory', { messages: [{ role: 'assistant', text: 'private message' }] });
  assert.equal(ui.get('history-excerpt-0'), undefined);
  ui.fire('history-add');
  ui.fill('history-new-group', group.name);
  ui.fill('history-name', linked.name);
  ui.fill('history-role', linked.role);
  ui.fire('history-join-form', 'submit');
  ui.fire('history-join-form', 'submit');
  assert.equal(ui.messages.filter(m => m.type === 'collab.joinHistory').length, 1);
  assert.deepEqual(ui.messages.at(-1)?.payload, {
    ref: item.ref, newGroupName: group.name, name: linked.name, role: linked.role, mode: 'confirm', topics: ['model', 'api']
  });
  assert.equal(ui.messages.at(-1)?.expectedStateRevision, 12);
  await ui.reply('joinHistory', { groupId: group.id, sessionId: 'session', membershipId: 'member' }, 13);
  await ui.reply('snapshot', snapshot, 13);
  assert.match(ui.content(), /查看待接收约定/);
  assert.doesNotMatch(JSON.stringify(ui.messages), /private message|collab\.publish|collab\.recordReceipt/);
  ui.fire('history-later');
  assert.equal(ui.node('member-row-member').text.includes(linked.name), true);
});

test('Existing profiles require explicit move approval and preserve their stored role and receiving mode', async () => {
  const ui = await history();
  ui.fire('history-agent-codex');
  await ui.reply('listHistory', { items: [{ ...item, linked }] });
  ui.fire('history-item-0');
  await ui.reply('previewHistory', { messages: [] });
  ui.fire('history-add');
  ui.fill('history-new-group', 'Another group');
  ui.fire('history-join-form', 'submit');
  assert.equal(ui.messages.at(-1)?.type, 'collab.previewHistory');
  ui.node('history-confirm-move').checked = true;
  ui.fire('history-confirm-move', 'change');
  ui.fill('history-new-group', 'Changed group');
  assert.equal(ui.node('history-confirm-move').checked, false);
  ui.fill('history-new-group', 'Another group');
  ui.node('history-confirm-move').checked = true;
  ui.fire('history-confirm-move', 'change');
  ui.fire('history-join-form', 'submit');
  assert.deepEqual(ui.messages.at(-1)?.payload, {
    ref: item.ref, reuseSessionId: linked.sessionId, switchFrom: linked.membershipId, newGroupName: 'Another group', topics: ['api']
  });
  await ui.reply('joinHistory', {}, 13, 'CONFLICT');
  assert.equal(ui.get('history-confirm-move')?.checked, false);
  assert.equal(ui.node('history-join').disabled, true);
});

async function excerpt() {
  const ui = await history('en', snapshot);
  ui.fire('history-agent-codex');
  await ui.reply('listHistory', { items: [{ ...item, linked }] });
  ui.fire('history-item-0');
  await ui.reply('previewHistory', { messages: [{ role: 'assistant', text: 'Private. Share this. Not this.' }] });
  ui.fire('history-excerpt-0');
  assert.equal(ui.get('history-draft'), undefined);
  const message = ui.node('history-message-0');
  message.selectionStart = 9;
  message.selectionEnd = 20;
  ui.fire('history-excerpt-0');
  assert.equal(ui.node('history-draft-body').value, 'Share this.');
  ui.fill('history-draft-title', 'Timeouts');
  ui.fill('history-draft-subject', 'api.timeout');
  ui.fire('history-draft', 'submit');
  assert.deepEqual(ui.messages.at(-1)?.payload, { ref: item.ref, sessionId: linked.sessionId,
    membershipId: linked.membershipId, groupId: group.id, subject: 'api.timeout' });
  assert.equal(ui.messages.some(m => m.type === 'collab.publish'), false);
  return ui;
}

const head = { seq: 3, subject: 'api.timeout', title: 'Timeouts', body: 'Old rule', topic: 'api', risk: 'normal' };

test('Private excerpts compare with the current key before publishing and recheck concurrent replacements', async () => {
  const ui = await excerpt();
  await ui.reply('getHistoryBase', { head });
  assert.match(ui.content(), /Old rule/);
  assert.match(ui.content(), /Share this\./);
  ui.fire('history-publish');
  ui.fire('history-publish');
  assert.equal(ui.messages.filter(m => m.type === 'collab.publish').length, 1);
  assert.deepEqual(ui.messages.at(-1)?.payload, {
    groupId: group.id, historyRef: item.ref, sourceMemberId: linked.membershipId, subject: head.subject, title: head.title,
    body: 'Share this.', topic: head.topic, risk: head.risk, baseSeq: 3, requiresSeqs: []
  });
  await ui.reply('publish', {}, 13, 'REVISION_CONFLICT');
  assert.doesNotMatch(ui.content(), /Old rule/);
  assert.equal(ui.node('history-draft-body').value, 'Share this.');
  ui.fire('history-draft', 'submit');
  await ui.reply('getHistoryBase', { head: { ...head, seq: 5, body: 'Updated rule' } }, 13);
  assert.match(ui.content(), /Updated rule/);
  assert.match(ui.content(), /Share this\./);
  ui.fire('history-publish');
  assert.equal(ui.messages.at(-1)?.expectedStateRevision, 13);
  assert.equal(Reflect.get(ui.messages.at(-1)?.payload ?? {}, 'baseSeq'), 5);
  await ui.reply('publish', { seq: 6 }, 14);
  await ui.reply('snapshot', snapshot, 14);
  assert.doesNotMatch(JSON.stringify(ui.messages), /Private\.|Not this\./);
  assert.doesNotMatch(JSON.stringify(ui.saved), /Share this\./);
});

test('Identical text can be skipped. Losing trust drops the whole draft and all private messages', async () => {
  const ui = await excerpt();
  await ui.reply('getHistoryBase', { head: { ...head, body: 'Share this.' } });
  assert.equal(ui.get('history-publish'), undefined);
  assert.ok(ui.get('history-skip'));
  ui.receive({ protocol: 1, type: 'collab.init', viewId: 'untrusted', context: { status: 'untrusted', roots: [] } });
  assert.doesNotMatch(ui.content(), /Share this\.|Private\.|Not this\.|Timeouts/);
  assert.equal(ui.messages.filter(m => m.type === 'collab.publish').length, 0);
});

test('A newer directory refreshes project membership first, and an old preview cannot restore stale access', async () => {
  const ui = await history('en', snapshot);
  ui.fire('history-agent-codex');
  await ui.reply('listHistory', { items: [{ ...item, linked }] }, 13);
  await ui.reply('snapshot', snapshot, 13);
  ui.fire('history-item-0');
  const preview = ui.messages.at(-1);
  ui.receive({ protocol: 1, type: 'collab.refresh', viewId: 'view' });
  await ui.reply('snapshot', snapshot, 14);
  ui.receive({ protocol: 1, type: 'collab.response', viewId: 'view', requestId: preview?.requestId,
    ok: true, stateRevision: 14, data: { messages: [{ role: 'user', text: 'Stale link' }] } });
  await setImmediate();
  assert.doesNotMatch(ui.content(), /Stale link/);
  assert.ok(!ui.get('history-excerpt-0'));
  assert.ok(!ui.get('history-add'));
  ui.fire('btn-page-back');
  ui.fire('history-refresh');
  assert.deepEqual(ui.messages.at(-1)?.payload, { agent: 'codex', refresh: true });
  await ui.reply('listHistory', { items: [item] }, 14);
  assert.ok(ui.get('history-item-0'));
});

test('Expired and relinked sources cannot approve an excerpt using a previous selection', async () => {
  const ui = await excerpt();
  await ui.reply('getHistoryBase', {}, 0, 'INVALID_STATE');
  assert.equal(ui.node('btn-submit-publish').disabled, true);
  assert.match(ui.content(), /Refresh the list/);
  ui.fire('history-draft', 'submit');
  assert.equal(ui.messages.at(-1)?.type, 'collab.getHistoryBase');
  ui.fire('btn-page-back');
  ui.fire('btn-discard-draft');
  assert.ok(ui.get('history-refresh'));
  assert.doesNotMatch(ui.content(), /Share this|Private note/);
  assert.equal(ui.messages.filter(m => m.type === 'collab.publish').length, 0);
});

test('A same-project history reset explains lost access and clears drafts without showing old details', async () => {
  const ui = await excerpt();
  const old = ui.messages.at(-1);
  ui.receive({ protocol: 1, type: 'collab.init', viewId: 'rotated', context });
  const pending = ui.messages.at(-1);
  assert.equal(pending?.type, 'collab.snapshot');
  ui.receive({ protocol: 1, type: 'collab.response', viewId: 'rotated', requestId: pending?.requestId,
    ok: true, stateRevision: 12, data: snapshot });
  ui.receive({ protocol: 1, type: 'collab.response', viewId: 'view', requestId: old?.requestId,
    ok: true, stateRevision: 12, data: { head } });
  await setImmediate();
  assert.match(ui.document.body.text, /Select the history source again/);
  assert.doesNotMatch(ui.document.body.text, /Share this|Private\.|Old rule|Timeouts|thread-old/);
  assert.equal(ui.get('history-draft-body'), undefined);
  assert.equal(ui.get('history-publish'), undefined);
  assert.ok(ui.get('btn-open-history'));
  ui.receive({ protocol: 1, type: 'collab.init', viewId: 'new-view', context });
  assert.doesNotMatch(ui.document.body.text, /Select the history source again/);
  const switched = await history();
  switched.fire('history-agent-codex');
  await switched.reply('listHistory', { items: [item] });
  switched.receive({ protocol: 1, type: 'collab.init', viewId: 'other-project', context: { ...context, selectedRootId: 'next' } });
  assert.doesNotMatch(switched.document.body.text, /Select the history source again|thread-old/);
});

test('Publication must still reference the conversation after a successful comparison', async () => {
  const ui = await excerpt();
  await ui.reply('getHistoryBase', {});
  ui.fire('history-publish');
  assert.equal(Reflect.get(ui.messages.at(-1)?.payload ?? {}, 'historyRef'), item.ref);
  await ui.reply('publish', {}, 0, 'INVALID_STATE');
  assert.ok(!ui.get('history-publish'));
  assert.equal(ui.node('btn-submit-publish').disabled, true);
  assert.match(ui.content(), /Refresh the list/);
  assert.equal(ui.node('history-draft-body').value, 'Share this.');
});
