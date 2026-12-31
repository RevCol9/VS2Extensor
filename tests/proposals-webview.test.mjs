import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { open } from './fixtures/sidebar.mjs';

const scope = { sessionId: 's', membershipId: 'm' };
const proposal = {
  id: 'candidate', decision: 'confirmed', topic: 'model', subject: 'model.box', title: 'Box format',
  baseSeq: 4, requiresSeqs: [1, 3], createdAtMs: 123, before: 'xywh', after: 'xyxy', risk: 'critical',
  evidence: '<b>30 × 40</b>', stale: false
};

/** @param {{ language?: 'zh-CN' | 'en', agent?: string, mode?: string, topics?: string[], detail?: object }} [options] */
async function openMember({ language = 'zh-CN', agent = 'Claude Code', mode = 'confirm', topics = ['model'], detail } = {}) {
  const ui = open({ language });
  const context = { status: 'ready', selectedRootId: 'root', projectLabel: 'Detector', roots: [{ id: 'root', label: 'Detector' }] };
  const group = { id: 'g', name: 'Vision' };
  const counts = { approval: 0, ready: 0, blocked: 0, paused: 0, received: 1, total: 1 };
  const member = { ...scope, name: 'Decoder', role: 'Review', agent, counts };
  const activeGroup = { group, counts, members: [member], memberCount: 1, activeRevisionCount: 1, recentRevisions: [] };
  const snapshot = { context, groups: [group], independentSessions: [], activeGroup };
  const envelope = { protocol: 1, viewId: 'view' };
  const receive = (/** @type {object} */ data) => ui.receive({ ...envelope, ...data });
  const last = () => ui.messages.at(-1);
  const click = (/** @type {string} */ id) => {
    const node = ui.get(id);
    assert.ok(node, 'Missing ' + id);
    return node.handlers.get('click')();
  };
  const reply = async (/** @type {unknown} */ data, stateRevision = 4, request = last()) => {
    receive({ type: 'collab.response', requestId: request?.requestId, data, stateRevision, ok: data !== undefined });
    await setImmediate();
  };
  receive({ type: 'collab.init', context });
  await reply(snapshot);
  click('member-row-m');
  await reply({
    detail: {
      session: { agent, mode, name: member.name, id: scope.sessionId, role: member.role, rules: '', workNote: '' },
      membership: { groupId: group.id, groupName: group.name, membershipId: scope.membershipId, topics }
    },
    inbox: { membershipId: scope.membershipId, items: [], counts },
    bindingSuffix: 'abcd', pullStatus: 'bound', pullVersion: 1, claudeAvailable: true, pullAvailable: true, ...detail
  });
  return { ...ui, click, last, reply, receive, snapshot, text: () => ui.get('collab-main')?.text ?? '' };
}

test('M12 only bound, subscribed and active roots can launch with separate proposal consent', async () => {
  for (const options of [{ agent: 'Antigravity' }, { agent: 'Codex', topics: [] }, { topics: [] },
    { mode: 'paused' }, { detail: { bindingSuffix: undefined } }]) {
    const ui = await openMember(options);
    assert.equal(ui.get('btn-open-proposal-pull'), undefined);
    assert.equal(ui.get('btn-view-proposals'), undefined);
  }
  const offline = await openMember({ detail: { claudeAvailable: false, pullAvailable: false } });
  assert.equal(offline.get('btn-open-proposal-pull'), undefined);
  assert.ok(offline.get('btn-view-proposals'));
  const ui = await openMember();
  assert.match(ui.text(), /提案默认关闭.*15 分钟.*停止拉取即关闭/);
  assert.equal(ui.last()?.type, 'collab.getSession');
  assert.ok(ui.get('btn-open-pull'));
  ui.click('btn-open-proposal-pull');
  assert.equal(ui.last()?.type, 'collab.openProposalPull');
  assert.deepEqual(ui.last()?.payload, scope);
  assert.equal(ui.last()?.expectedStateRevision, 4);
  assert.equal(ui.get('btn-open-pull')?.disabled, true);
  assert.equal(ui.get('btn-stop-pull')?.disabled, false);
  const status = { type: 'collab.pullStatus', sessionId: 's', pullStatus: 'connected',
    proposalExpiresAtMs: Date.now() + 30000, pullVersion: 2 };
  ui.receive(status);
  await ui.reply(null);
  assert.match(ui.text(), /本窗口提案授权截止时间/);
  assert.match(ui.get('notice-slot')?.text ?? '', /propose_update/);
  ui.click('btn-stop-pull');
  assert.equal(ui.last()?.type, 'collab.stopPull');
  assert.deepEqual(ui.last()?.payload, { sessionId: 's' });
  ui.receive({ ...status, pullStatus: 'bound', pullVersion: 3 });
  ui.receive(status);
  await ui.reply(null);
  assert.doesNotMatch(ui.text(), /本窗口提案授权截止时间/);
});

test('Codex detection requires a host grant and only updates the matching private review', async () => {
  const ui = await openMember({ agent: 'Codex' });
  assert.match(ui.text(), /仅本地识别.*新回合.*不额外调用模型/);
  ui.click('btn-open-proposal-pull');
  assert.equal(ui.last()?.type, 'collab.openProposalPull');
  assert.deepEqual(ui.last()?.payload, scope);
  const status = { type: 'collab.pullStatus', sessionId: 's', pullStatus: 'connected', autoDetect: true,
    proposalExpiresAtMs: Date.now() + 30000, pullVersion: 2 };
  ui.receive(status);
  await ui.reply(null);
  assert.match(ui.text(), /已开启提案和自动识别/);
  assert.match(ui.get('notice-slot')?.text ?? '', /model.box/);
  ui.receive({ ...status, sessionId: 'other', pullVersion: 3, proposalSaved: true });
  assert.doesNotMatch(ui.get('notice-slot')?.text ?? '', /有私有候选/);
  ui.receive({ ...status, pullVersion: 3, proposalSaved: true });
  assert.match(ui.get('notice-slot')?.text ?? '', /有私有候选/);
  ui.click('btn-view-proposals');
  await ui.reply({ proposals: [{ ...proposal, detected: true }, { ...proposal, id: 'other' }] });
  assert.match(ui.text(), /Codex.*自动识别.*根会话提案/);
  assert.doesNotMatch(ui.text(), /Claude Code/);
  ui.click('btn-dismiss-proposal-candidate');
  ui.receive({ ...status, pullVersion: 4, proposalSaved: true });
  assert.ok(ui.get('btn-confirm-dismiss-candidate'));
  assert.match(ui.get('notice-slot')?.text ?? '', /刷新候选/);
  ui.click('btn-refresh-proposals');
  assert.doesNotMatch(ui.get('notice-slot')?.text ?? '', /刷新候选/);
  await ui.reply({ proposals: [{ ...proposal, detected: true }] });
  ui.click('btn-page-back');
  ui.receive({ ...status, pullVersion: 5, autoDetect: undefined });
  ui.receive(status);
  assert.doesNotMatch(ui.text(), /已开启提案和自动识别/);
  assert.match(ui.text(), /本窗口提案授权截止时间/);
  assert.doesNotMatch(JSON.stringify([ui.messages, ui.saved]), /xyxy|autoDetect/);
});

test('local detection refreshes a corrected or withdrawn private review and clears stale actions', async () => {
  const ui = await openMember({ agent: 'Codex' });
  const status = { type: 'collab.pullStatus', sessionId: 's', pullStatus: 'connected', autoDetect: 'local',
    proposalExpiresAtMs: Date.now() + 30000, pullVersion: 2 };
  ui.receive(status);
  assert.match(ui.text(), /仅本地识别 · 不额外调用模型/);
  ui.click('btn-view-proposals');
  await ui.reply({ proposals: [{ ...proposal, detected: true }] });
  ui.click('btn-dismiss-proposal-candidate');
  ui.receive({ ...status, pullVersion: 3, proposalSaved: 'corrected' });
  assert.equal(ui.last()?.type, 'collab.listProposals');
  assert.doesNotMatch(ui.text(), /xyxy/);
  await ui.reply({ proposals: [{ ...proposal, id: 'new', after: 'cxcywh', detected: true }] });
  assert.match(ui.text(), /cxcywh/);
  ui.receive({ ...status, pullVersion: 4, proposalSaved: 'withdrawn' });
  await ui.reply({ proposals: [] });
  assert.doesNotMatch(ui.text(), /cxcywh/);
  assert.match(ui.get('notice-slot')?.text ?? '', /已撤回私有候选/);
});

test('a stale dismissal reloads the replacement without claiming it was dismissed', async () => {
  const ui = await openMember();
  ui.click('btn-view-proposals');
  await ui.reply({ proposals: [proposal] });
  ui.click('btn-dismiss-proposal-candidate');
  ui.click('btn-confirm-dismiss-candidate');
  await ui.reply({ dismissed: false });
  assert.equal(ui.last()?.type, 'collab.listProposals');
  await ui.reply({ proposals: [{ ...proposal, id: 'replacement', after: 'updated' }] });
  assert.match(ui.text(), /已变化/);
  assert.match(ui.text(), /updated/);
  assert.doesNotMatch(ui.text(), /xyxy|已拒绝并清除正文/);
  assert.ok(ui.get('btn-dismiss-proposal-replacement'));
});

test('Codex proposals-only mode shows the root tool without claiming detection', async () => {
  const ui = await openMember({ agent: 'Codex', language: 'en' });
  ui.click('btn-open-proposal-pull');
  ui.receive({ type: 'collab.pullStatus', sessionId: 's', pullStatus: 'connected',
    proposalExpiresAtMs: Date.now() + 30000, pullVersion: 2 });
  await ui.reply(null);
  assert.match(ui.get('notice-slot')?.text ?? '', /Codex root session.*propose_update/);
  assert.doesNotMatch(ui.text(), /Proposals and detection end at/);
});

test('the private review distinguishes a first rule, delivery checks, disagreements and retirement', async () => {
  const ui = await openMember();
  ui.click('btn-view-proposals');
  await ui.reply({ proposals: [
    { ...proposal, operation: 'create', similarTitle: true, before: undefined, baseSeq: null, requiresSeqs: [] },
    { ...proposal, id: 'add', operation: 'extend', condition: 'v2 only', planMatched: true, compareWithOthers: true, sameTurn: true },
    { ...proposal, id: 'retire', operation: 'withdraw', after: undefined }
  ] });
  assert.match(ui.text(), /新增约定.*业务键仅供参考.*同一主题已有同名约定.*补充约定.*同回合有分歧.*已核对本次交付记录.*适用条件.*v2 only/);
  assert.match(ui.text(), /建议废止.*未核实 Agent 读取的版本.*仅建议废止/);
  assert.doesNotMatch(ui.text(), /vnull|undefined/);
  assert.equal(ui.get('btn-proposal-base-candidate'), undefined);
  assert.ok(ui.get('btn-proposal-base-add'));
  ui.click('btn-dismiss-proposal-candidate');
  ui.click('btn-cancel-dismiss-candidate');
  assert.equal(ui.get('btn-proposal-base-candidate'), undefined);
  assert.doesNotMatch(JSON.stringify([ui.messages, ui.saved]), /v2 only|xyxy|collab.publish/);
});

test('M12 private comparisons stay unverified and unpublished, dismissal sends only references', async () => {
  const ui = await openMember({ language: 'en', detail: { pullStatus: 'connected', proposalExpiresAtMs: 1 } });
  assert.match(ui.text(), /Proposal access expired/);
  ui.click('btn-view-proposals');
  assert.equal(ui.last()?.type, 'collab.listProposals');
  assert.deepEqual(ui.last()?.payload, scope);
  assert.equal(ui.last()?.expectedStateRevision, 4);
  await ui.reply({ proposals: [{ ...proposal, stale: true }] });
  assert.match(ui.text(), /Vision.*Decoder.*Private and unpublished.*unverified.*Awaiting review · 1/);
  assert.match(ui.text(), /Critical change.*Outdated.*model.box.*Base v4.*Requires v1, v3.*xywh.*xyxy.*<b>30 × 40<\/b>/);
  ui.click('btn-dismiss-proposal-candidate');
  ui.click('btn-cancel-dismiss-candidate');
  assert.equal(ui.last()?.type, 'collab.listProposals');
  ui.click('btn-dismiss-proposal-candidate');
  ui.click('btn-confirm-dismiss-candidate');
  assert.equal(ui.last()?.type, 'collab.dismissProposal');
  assert.deepEqual(ui.last()?.payload, { ...scope, id: proposal.id });
  assert.equal(ui.last()?.expectedStateRevision, 4);
  assert.doesNotMatch(ui.text(), /xyxy/);
  await ui.reply({ dismissed: true });
  assert.equal(ui.last()?.type, 'collab.listProposals');
  await ui.reply({ proposals: [] });
  assert.match(ui.text(), /Dismissed and cleared.*No proposals/);
  assert.doesNotMatch(JSON.stringify([ui.messages, ui.saved]), /xyxy|30 × 40|collab.publish/);
});

test('M12 refresh clears private text immediately, drops old actions and late responses after navigation', async () => {
  const ui = await openMember();
  ui.click('btn-view-proposals');
  await ui.reply({ proposals: [proposal] });
  assert.match(ui.text(), /待核对 1.*关键变更.*xywh.*xyxy.*证据引用/);
  ui.click('btn-dismiss-proposal-candidate');
  const obsolete = ui.get('btn-confirm-dismiss-candidate')?.handlers.get('click');
  ui.click('btn-refresh-proposals');
  assert.doesNotMatch(ui.text(), /xyxy/);
  obsolete();
  assert.equal(ui.last()?.type, 'collab.listProposals');
  await ui.reply(undefined);
  assert.match(ui.text(), /候选不可用/);
  ui.click('btn-refresh-proposals');
  const delayed = ui.last();
  ui.click('tab-stats');
  await ui.reply({ proposals: [proposal] }, 4, delayed);
  assert.doesNotMatch(ui.document.body.text, /xyxy/);
  assert.doesNotMatch(JSON.stringify(ui.saved), /xyxy|30 × 40/);
});

test('M12 the actual base opens by revision number with no proposal in its payload or persisted state', async () => {
  const ui = await openMember();
  ui.click('btn-view-proposals');
  await ui.reply({ proposals: [proposal] });
  ui.click('btn-proposal-base-candidate');
  assert.equal(ui.last()?.type, 'collab.getRevision');
  assert.equal(ui.last()?.expectedStateRevision, 4);
  assert.deepEqual(ui.last()?.payload, { groupId: 'g', seq: 4 });
  await ui.reply({ revision: { groupId: 'g', seq: 4, title: 'Shared agreement', body: 'Original text',
    status: 'active', topic: 'model', subject: 'model.box', risk: 'normal' } });
  assert.match(ui.text(), /Original text/);
  assert.doesNotMatch(ui.text(), /xyxy/);
  ui.click('btn-page-back');
  assert.equal(ui.last()?.type, 'collab.listProposals');
  await ui.reply({ proposals: [] });
  assert.doesNotMatch(ui.text(), /xyxy|Original text/);
  assert.doesNotMatch(JSON.stringify([ui.messages, ui.saved]), /xyxy/);
});

test('M12 unknown connection ownership or a changed view discards stale proposals', async () => {
  const ui = await openMember();
  ui.click('btn-view-proposals');
  await ui.reply({ proposals: [proposal] });
  ui.receive({ type: 'collab.pullStatus', sessionId: 's', pullStatus: 'unknown', pullVersion: 2 });
  assert.doesNotMatch(ui.text(), /xyxy/);
  const pending = ui.last();
  ui.receive({ type: 'collab.init', viewId: 'next', context: ui.snapshot.context });
  await ui.reply({ proposals: [proposal] }, 4, pending);
  assert.doesNotMatch(ui.text(), /xyxy/);
});

test('M12 a changed project revision cannot retain candidate text', async () => {
  const ui = await openMember();
  ui.click('btn-view-proposals');
  await ui.reply({ proposals: [proposal] });
  assert.match(ui.text(), /xyxy/);
  ui.receive({ type: 'collab.refresh' });
  assert.equal(ui.last()?.type, 'collab.snapshot');
  await ui.reply(ui.snapshot, 5);
  assert.doesNotMatch(ui.text(), /xyxy/);
  assert.equal(ui.get('btn-dismiss-proposal-candidate'), undefined);
  assert.equal(ui.last()?.type, 'collab.snapshot');
});
