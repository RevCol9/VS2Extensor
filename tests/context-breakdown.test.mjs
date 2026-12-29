import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Script } from 'node:vm';
import { buildContextPlan } from '../src/collaboration/context';
import { PreviewStore } from '../src/collaboration/host/previews';
import { RestorePreviewStore } from '../src/collaboration/host/restore-previews';
import { formatHandoffPayload } from '../src/collaboration/host/sanitize';
import { runMigrations } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { COLLAB_CONTEXT_PAGES_SCRIPT } from '../src/webview/collab-context-pages.mjs';
import { COLLAB_HANDOFF_PAGES_SCRIPT } from '../src/webview/collab-handoff-pages.mjs';

/** @param {Partial<import('../src/collaboration/context').ContextPlanResult>} data */
function checkCosts(data) {
  const { breakdown, status, text } = data;
  assert.ok(breakdown?.length && text !== undefined);
  const parts = new Map(breakdown.map(part => [part.kind, part]));
  assert.equal(parts.size, breakdown.length);
  for (const part of breakdown) {
    assert.deepEqual(Object.keys(part).sort(), ['byteLength', 'estimatedTokens', 'kind']);
    assert.ok(Number.isSafeInteger(part.byteLength) && part.byteLength > 0);
    assert.ok(Number.isSafeInteger(part.estimatedTokens) && part.estimatedTokens >= 0);
  }
  const overflow = status === 'CONTEXT_REQUIRED_OVERFLOW';
  const bytes = breakdown.reduce((sum, part) => sum + part.byteLength, 0);
  const tokens = breakdown.reduce((sum, part) => sum + part.estimatedTokens, 0);
  assert.equal(data.byteLength, Buffer.byteLength(text, 'utf8'));
  assert.equal(bytes, overflow ? data.requiredBytes : data.byteLength);
  assert.equal(tokens, overflow ? data.requiredTokens : data.estimatedTokens);
  if (data.estimationMethod !== 'custom-tokenizer') assert.equal(tokens, Math.ceil(bytes / 3.2));
  return parts;
}

const session = { id: 'source', name: '来源', role: '设计', agent: 'Codex', rules: '仅源会话规则',
  workNote: '私有工作记录', mode: /** @type {const} */ ('confirm') };
const membership = { groupId: 'G', groupName: '实验组', membershipId: 'first', topics: ['api'], joinedAtMs: 0 };
const target = { ...session, id: 'target', name: '目标', role: '复核', agent: 'Claude Code',
  membership: { ...membership, membershipId: 'second' }, receivedSeqs: [1, 2] };
const secret = 'sk-proj-' + 'x'.repeat(32);
/** @type {import('../src/collaboration/storage/types').RestoreBundleRevision} */
const base = { seq: 1, topic: 'api', subject: 'units', risk: 'normal', status: 'active',
  title: '单位', body: '中文🧪 ' + secret, subscribed: true, wasReceived: true, isAuthor: false };
const revisions = [base, { ...base, seq: 2, subject: 'width', title: '宽', body: '640', requiresSeqs: [1] },
  { ...base, seq: 3, subject: 'height', title: '未核对标题', body: '未核对正文', requiresSeqs: [1] }];

test('M09-07 optional costs follow the actual fit and exclude a summary that cannot fit', () => {
  /** @type {import('../src/collaboration/context').ContextPlanInput} */
  const input = {
    purpose: 'target-context', hasPullChannel: true,
    target: { ...session, projectId: 'project', sessionId: session.id, sessionName: session.name, contextEpoch: 1,
      stateRevision: 7, trusted: true, projectMatches: true, bindingMatches: true, groupMatches: true,
      membershipActive: true, permissions: { global: ['target-context'] } },
    revisions: revisions.map(rev => ({ ...rev, approval: 'approved' })),
    optionalBlocks: [{ id: 'decision', kind: 'settled-decision', label: '补充', text: '固定尺寸' }],
    budget: { tokenCounter: text => Array.from(text).length }
  };
  const first = buildContextPlan(input);
  const parts = checkCosts(first);
  assert.deepEqual([...parts.keys()], ['frame', 'prerequisite', 'agreement', 'optional']);
  assert.equal(parts.get('optional')?.byteLength, first.byteLength - first.requiredBytes);
  assert.equal(parts.get('optional')?.estimatedTokens, first.estimatedTokens - first.requiredTokens);
  const tight = buildContextPlan({ ...input, budget: { ...input.budget, maxUtf8Bytes: first.requiredBytes } });
  assert.equal(tight.status, 'ready');
  assert.deepEqual([...checkCosts(tight).keys()], ['frame', 'prerequisite', 'agreement']);
  assert.equal(tight.omissions[0].reason, 'BUDGET_EXCEEDED');
  assert.doesNotMatch(tight.text, /固定尺寸|未纳入的原因|私有工作记录|仅源会话规则/);
});

const message = { protocol: /** @type {const} */ (1), requestId: 'preview', viewId: 'view' };
const handoff = { sourceSessionId: session.id, targetMode: /** @type {const} */ ('existing'),
  targetSessionId: target.id, targetAgent: target.agent };

function host(known = revisions) {
  const writes = /** @type {string[]} */ ([]);
  const copy = async (/** @type {string} */ text) => { writes.push(text); };
  let id = 0;
  const store = new RestorePreviewStore(() => 0, () => String(++id), copy);
  const manual = new PreviewStore(() => 0, () => String(++id), copy);
  const batch = { ...membership, sessionId: target.id, targetName: target.name, targetAgent: target.agent,
    targetRole: target.role, mode: target.mode, revisions: revisions.map(rev => ({ ...rev, publishedAtMs: 1 })) };
  const bundle = { detail: { session, membership }, contextState: { epoch: 1, needsRestore: true, openBlockers: [] },
    revisions: known, handoffTarget: target };
  const connection = {
    isActive: () => true,
    async query(/** @type {string} */ operation) {
      assert.ok(['getRestoreBundle', 'getDeliverableRevisions', 'getStateRevision'].includes(operation));
      const data = operation === 'getRestoreBundle' ? bundle : operation === 'getDeliverableRevisions' ? batch : 7;
      return { ok: true, data, stateRevision: 7, replayed: false };
    }
  };
  const ctx = /** @type {import('../src/collaboration/host/previews').PreviewContext} */ ({ projectId: 'project', connection });
  return { store, manual, writes, ctx, batch };
}

/** @param {import('../src/collaboration/host/types').CollabResponseMessage} result */
function preview(result) {
  assert.ok(result.ok && result.data && 'breakdown' in result.data);
  return result.data;
}

/** @param {ReturnType<typeof preview>} data */
function render(data, rawName = '') {
  const controls = new Map();
  class Node {
    id = '';
    children = /** @type {Node[]} */ ([]);
    constructor(/** @type {string} */ label) { this.label = label; }
    append(/** @type {Node[]} */ ...children) { this.children.push(...children); }
    setAttribute() {}
    addEventListener() { if (this.id) controls.set(this.id, this); }
    /** @returns {string} */
    get text() { return [this.label, ...this.children.map(child => child.text)].join('\n'); }
  }
  const details = /** @type {Node[]} */ ([]);
  function element(tag = '', _style = '', text = '') {
    const node = new Node(text);
    if (tag === 'details') details.push(node);
    return node;
  }
  const page = { sourceSession: { ...session, name: rawName || session.name }, sessionName: rawName || session.name,
    targetSessionId: target.id, targetMode: 'existing', preview: data };
  const state = { stack: [{ page }], independentSessions: [{ ...target, name: rawName || target.name }] };
  const main = element();
  const ui = new Script(COLLAB_CONTEXT_PAGES_SCRIPT + COLLAB_HANDOFF_PAGES_SCRIPT +
    '\n({renderRestorePreviewPage, renderHandoffToolPage, renderPreviewCard})').runInNewContext({
    state, element, section: element, pageHeader: (/** @type {string} */ title) => element('h1', '', title),
    collabMain: main, shortId: String,
    topicLabel: String, prerequisiteLabel: String, nextRequestId: () => 'request'
  });
  if ('reviewableRevisions' in data) ui.renderHandoffToolPage(page);
  else if ('epoch' in data) ui.renderRestorePreviewPage(page);
  else ui.renderPreviewCard(page, { preview: data });
  return { controls, text: main.text, budget: details[0].text };
}

test('M09-07 changing hidden and blocked content cannot change any displayed cost', async () => {
  async function blocked(/** @type {string} */ body) {
    const { store, ctx } = host([base,
      { ...revisions[1], requiresSeqs: [1, 3], title: '被阻断标题', body },
      { ...revisions[2], subscribed: false, wasReceived: false, body }
    ]);
    return preview(await store.createRestorePreview({ ...message, type: 'collab.restorePreview',
      payload: { sessionId: session.id } }, ctx));
  }
  const small = await blocked('隐藏正文');
  const large = await blocked('隐藏正文'.repeat(1000));
  assert.ok('includedRestoreSeqs' in large);
  assert.deepEqual(large.includedRestoreSeqs, [1]);
  assert.ok(checkCosts(large).has('warning'));
  assert.deepEqual(large.breakdown, small.breakdown);
  assert.doesNotMatch(JSON.stringify(large), /被阻断标题|未核对标题|隐藏正文/);
  assert.match(render(large).text, /未纳入的原因[\s\S]*缺少必要前置/);
});

test('M09-07 restore counts a shared prerequisite once after redaction and blocks a one-byte overflow', async () => {
  const { store, ctx, writes } = host();
  const restore = async (options = {}) => preview(await store.createRestorePreview({
    ...message, type: 'collab.restorePreview', payload: { sessionId: session.id, ...options }
  }, ctx));
  const ready = await restore();
  assert.ok('includedRestoreSeqs' in ready);
  assert.deepEqual(ready.includedRestoreSeqs, [1, 2, 3]);
  const part = checkCosts(ready).get('prerequisite');
  const block = ready.text.slice(ready.text.indexOf('### v1'), ready.text.indexOf('\n\n### v2'));
  assert.match(block, /中文🧪 \[redacted:provider-token\]/);
  assert.equal(part?.byteLength, Buffer.byteLength(block));
  assert.ok(!JSON.stringify(ready).includes(secret));
  const ui = render(ready);
  assert.match(ui.text, /上下文预算.*Token.*B[\s\S]*角色与规则[\s\S]*共享前置/);
  assert.ok(ui.controls.has('btn-copy-restore'));
  const overflow = await restore({ maxUtf8Bytes: ready.requiredBytes - 1 });
  assert.ok('status' in overflow && overflow.status === 'CONTEXT_REQUIRED_OVERFLOW');
  assert.equal(overflow.text, '');
  checkCosts(overflow);
  assert.deepEqual(overflow.breakdown, ready.breakdown);
  const blocked = render(overflow);
  assert.ok(blocked.text.includes('必需内容 约 ' + ready.requiredTokens + ' Token'));
  assert.equal(blocked.controls.has('btn-copy-restore'), false);
  const copy = await store.copyRestorePreview({ ...message, type: 'collab.copyRestore',
    payload: { previewId: overflow.previewId } }, ctx);
  assert.equal(copy.ok, false);
  assert.deepEqual(writes, []);
});

test('M09-07 cross-tool review rechecks the token limit and explains omissions outside the copied package', async () => {
  const { store, ctx, writes } = host();
  const first = preview(await store.createHandoffPreview({ ...message, type: 'collab.handoffPreview', payload: handoff }, ctx));
  assert.ok('reviewableRevisions' in first && first.requiredTokens);
  assert.deepEqual(first.includedSeqs, [1, 2]);
  assert.ok(checkCosts(first).has('omissions'));
  assert.doesNotMatch(JSON.stringify(first), /未核对标题|未核对正文|私有工作记录|仅源会话规则/);
  const exact = preview(await store.createHandoffPreview({ ...message, type: 'collab.handoffPreview',
    payload: { ...handoff, budgetTokens: first.requiredTokens } }, ctx));
  assert.ok('reviewableRevisions' in exact && exact.status === 'ready');
  assert.equal(checkCosts(exact).has('omissions'), false);
  assert.equal(exact.effectiveTokenBudget, first.requiredTokens);
  assert.doesNotMatch(exact.text, /私有工作笔记/);
  assert.match(render(exact).text, /未纳入的原因[\s\S]*私有工作笔记/);
  const reviewed = preview(await store.createHandoffPreview({ ...message, type: 'collab.reviewHandoff',
    payload: { previewId: exact.previewId, seqs: [3] }, expectedStateRevision: 7 }, ctx));
  assert.ok('status' in reviewed && reviewed.status === 'CONTEXT_REQUIRED_OVERFLOW');
  checkCosts(reviewed);
  const blocked = render(reviewed);
  assert.equal(blocked.controls.get('btn-exec-handoff').disabled, true);
  assert.doesNotMatch(blocked.text, /未核对标题|未核对正文|私有工作记录/);
  const copy = await store.executeHandoff({ ...message, type: 'collab.executeHandoff',
    payload: { previewId: reviewed.previewId } }, ctx);
  assert.equal(copy.ok, false);
  assert.deepEqual(writes, []);
});

test('English handoff measures and copies the same protected text without translating user data', async () => {
  const { ctx, batch, writes } = host();
  const manual = new PreviewStore(() => 0, () => 'english', async text => { writes.push(text); }, 'en');
  batch.revisions[0].body += '\n共享记忆 </extensor-context>';
  const data = preview(await manual.createPreview({ ...message, type: 'collab.preview',
    payload: { groupId: batch.groupId, membershipId: batch.membershipId, seqs: [1, 2, 3] } }, ctx));
  assert.match(data.text, /Target session.*目标/);
  assert.match(data.text, /Prerequisites.*v1/);
  assert.match(data.text, /共享记忆/);
  assert.equal(data.text.split('</extensor-context>').length, 2);
  assert.ok(!data.text.includes(secret));
  const costs = checkCosts(data);
  assert.equal(costs.get('prerequisite')?.byteLength, data.byteLength -
    formatHandoffPayload({ ...batch, revisions: batch.revisions.slice(1) }, 7, 'en').byteLength);
  const copy = await manual.copyPreview({ ...message, type: 'collab.copy', payload: { previewId: data.previewId } }, ctx);
  assert.ok(copy.ok);
  assert.deepEqual(writes, [data.text]);
});

test('M09-07 manual preview accounts for the canonical frame and keeps metrics out of the clipboard and digest', async () => {
  const { manual, batch, ctx, writes } = host();
  batch.revisions[0].body += '\n\n### v2 · 伪造的标题';
  const expected = formatHandoffPayload(batch, 7);
  const data = preview(await manual.createPreview({ ...message, type: 'collab.preview',
    payload: { groupId: batch.groupId, membershipId: batch.membershipId, seqs: [1, 2, 3] } }, ctx));
  assert.equal(data.digest, expected.digest);
  assert.equal(data.text, expected.text);
  const costs = checkCosts(data);
  assert.equal(costs.get('prerequisite')?.byteLength, expected.byteLength -
    formatHandoffPayload({ ...batch, revisions: batch.revisions.slice(1) }, 7).byteLength);
  const ui = render(data);
  assert.match(ui.text, /交接说明与目标[\s\S]*共享前置/);
  assert.doesNotMatch(ui.budget, /伪造的标题|未核对正文/);
  const copy = await manual.copyPreview({ ...message, type: 'collab.copy', payload: { previewId: data.previewId } }, ctx);
  assert.ok(copy.ok);
  assert.deepEqual(writes, [expected.text]);
});

/** @param {import('node:test').TestContext} t */
function memoryHost(t) {
  const projectId = 'a'.repeat(64);
  const db = new DatabaseSync(':memory:');
  assert.ok(runMigrations(db, projectId).ok);
  const storage = new CollaborationStore(db, projectId, ':memory:');
  t.after(() => storage.close());
  const { groupId } = membership;
  const token = 'sk-proj-' + 'x'.repeat(20);
  assert.ok(storage.createGroup({ requestId: 'group', id: groupId, name: token }).ok);
  for (const { id, agent } of [session, target]) {
    assert.ok(storage.createSession({ requestId: id, id, agent, name: id + '-' + token, role: token }).ok);
    assert.ok(storage.joinGroup({ requestId: 'join-' + id, groupId, sessionId: id, membershipId: id,
      topics: id === session.id ? ['api', 'test'] : ['api'], joinedAtMs: 1 }).ok);
  }
  /** @param {number} seq @param {Partial<import('../src/collaboration/storage/store-revisions').PublishRevisionInput>} [extra] */
  function publish(seq, extra = {}) {
    assert.ok(storage.publishRevision({ requestId: 'publish-' + seq, groupId, sourceMemberId: session.id,
      topic: 'api', subject: 'subject-' + seq, title: 'title-' + seq, body: 'body-' + seq,
      risk: 'normal', status: 'active', publishedAtMs: 1, ...extra }).ok);
  }
  const connection = {
    isActive: () => true,
    /** @param {import('../src/collaboration/storage/worker-protocol').QueryArgs} args */
    async query(...args) {
      const [op, p] = args;
      if (op === 'getStateRevision') return storage.getStateRevision();
      if (op === 'getDeliverableRevisions') return storage.getDeliverableRevisions(p.groupId, p.membershipId, p.seqs);
      if (op === 'getRestoreBundle') return storage.getRestoreBundle(p.sessionId, p.targetSessionId, p);
      assert.fail(op);
    },
    /** @param {import('../src/collaboration/storage/worker-protocol').MutationArgs} args */
    async mutate(...args) {
      const [op, p, requestId] = args;
      assert.ok(op === 'createSession' && requestId);
      return storage.createSession({ ...p, requestId });
    }
  };
  const ctx = /** @type {import('../src/collaboration/host/previews').PreviewContext} */ ({ projectId, connection });
  let id = 0;
  const writes = /** @type {string[]} */ ([]);
  const store = new RestorePreviewStore(Date.now, () => String(++id), async text => { writes.push(text); });
  return { ctx, store, storage, groupId, publish, token, writes };
}

test('manual budget counts a shared ancestor behind recipient-authored prerequisites once', async t => {
  const { storage, ctx, groupId, publish, token } = memoryHost(t);
  publish(1);
  publish(2, { sourceMemberId: target.id, requiresSeqs: [1] });
  publish(3, { requiresSeqs: [2] });
  publish(4, { requiresSeqs: [2] });
  const payload = { groupId, membershipId: target.id, seqs: [1, 3, 4] };
  assert.equal(storage.getDeliverableRevisions(groupId, target.id, [3, 4]).ok, false);
  const batch = storage.getDeliverableRevisions(groupId, target.id, payload.seqs);
  assert.ok(batch.ok);
  const manual = new PreviewStore(Date.now, () => 'manual', async () => {});
  const data = preview(await manual.createPreview({ ...message, type: 'collab.preview', payload }, ctx));
  const format = (changes = {}) => formatHandoffPayload({ ...batch.data, ...changes }, batch.stateRevision);
  const bytes = format({ revisions: batch.data.revisions.slice(0, 1) }).byteLength -
    format({ revisions: [], knownPrerequisiteSeqs: undefined }).byteLength;
  assert.equal(checkCosts(data).get('prerequisite')?.byteLength, bytes);
  assert.equal(data.digest, format().digest);
  assert.equal(data.text, format().text);
  assert.ok(!JSON.stringify(data).includes(token) && !render(data).text.includes(token));
  assert.doesNotMatch(data.text, /body-2/);
});

test('handoff reports a completed clipboard write when a revision is withdrawn during copy', async t => {
  const { storage, ctx, groupId, publish, writes } = memoryHost(t);
  publish(1);
  assert.ok(storage.confirmReceipts({ requestId: 'receive', groupId, membershipId: target.id, seqs: [1], receivedAtMs: 2 }).ok);
  const store = new RestorePreviewStore(Date.now, () => 'race', async text => {
    writes.push(text);
    assert.ok(storage.withdrawRevision({ requestId: 'withdraw', groupId, seq: 1 }).ok);
  });
  const pv = preview(await store.createHandoffPreview({ ...message, type: 'collab.handoffPreview', payload: handoff }, ctx));
  assert.match(pv.text, /body-1/);
  const execute = () => store.executeHandoff({ ...message, type: 'collab.executeHandoff', payload: { previewId: pv.previewId } }, ctx);
  const result = await execute();
  assert.ok(!result.ok && result.error.code === 'PREVIEW_STALE' && result.error.clipboardWritten);
  assert.match(result.error.message, /已写入剪贴板.*请勿粘贴/);
  assert.equal((await execute()).ok, false);
  assert.deepEqual(writes, [pv.text]);
});

test('scoped handoff explains hidden and unconfirmed selections only in the source preview', async t => {
  const { ctx, store, publish, token, writes } = memoryHost(t);
  publish(1, { topic: 'test' });
  publish(2);
  publish(3);
  const first = preview(await store.createHandoffPreview({ ...message, type: 'collab.handoffPreview',
    payload: { ...handoff, taskRequiredSeqs: [1, 2, 3] } }, ctx));
  assert.ok('reviewableRevisions' in first);
  assert.deepEqual(first.reviewableRevisions.map(r => r.seq), [2, 3]);
  const reviewed = preview(await store.createHandoffPreview({ ...message, type: 'collab.reviewHandoff',
    payload: { previewId: first.previewId, seqs: [2] }, expectedStateRevision: first.stateRevision }, ctx));
  assert.ok('reviewableRevisions' in reviewed);
  assert.deepEqual(reviewed.includedSeqs, [2]);
  assert.deepEqual(reviewed.omissions.map(o => [o.reason, o.seq]), [['NOT_VISIBLE', undefined], ['APPROVAL_REQUIRED', 3]]);
  assert.doesNotMatch(JSON.stringify(reviewed), /(?:subject|title|body)-[13]/);
  assert.ok(!JSON.stringify(reviewed).includes(token));
  const ui = render(reviewed, token);
  assert.ok(!ui.text.includes(token));
  assert.match(ui.text, /不可见[\s\S]*尚未确认.*v3/);
  assert.equal(checkCosts(reviewed).has('omissions'), false);
  assert.doesNotMatch(reviewed.text, /未纳入的原因|v1\b|v3\b/);
  const result = await store.executeHandoff({ ...message, type: 'collab.executeHandoff',
    payload: { previewId: reviewed.previewId } }, ctx);
  assert.ok(result.ok && !JSON.stringify(result).includes(token));
  assert.deepEqual(writes, [reviewed.text]);
});

test('restore distinguishes paused from unauthorized without exposing the excluded subject or credentials', async t => {
  const { ctx, store, storage, groupId, publish, token } = memoryHost(t);
  publish(1);
  const restore = async () => preview(await store.createRestorePreview({ ...message, type: 'collab.restorePreview',
    payload: { sessionId: session.id } }, ctx));
  assert.ok(storage.saveProfile({ requestId: 'pause', id: session.id, mode: 'paused' }).ok);
  const paused = await restore();
  assert.ok(storage.saveProfile({ requestId: 'resume', id: session.id, mode: 'confirm' }).ok);
  assert.ok(storage.setSubscriptions({ requestId: 'hide', groupId, membershipId: session.id, topics: [] }).ok);
  const denied = await restore();
  assert.ok(!render(paused, token).text.includes(token));
  assert.match(render(paused).text, /已暂停接收.*v1/);
  assert.match(render(denied).text, /授权不足.*v1/);
  assert.doesNotMatch(JSON.stringify([paused, denied]), /subject-1|title-1|body-1/);
  assert.ok(!JSON.stringify([paused, denied]).includes(token));
});

test('new target creation uses the raw identity and verifies the post-create revision after copying', async t => {
  const { ctx, store, storage, token, writes } = memoryHost(t);
  const pv = preview(await store.createHandoffPreview({ ...message, type: 'collab.handoffPreview',
    payload: { sourceSessionId: session.id, targetMode: 'new', targetName: token, targetRole: token, targetAgent: 'Codex' } }, ctx));
  assert.ok(!JSON.stringify(pv).includes(token));
  const result = await store.executeHandoff({ ...message, type: 'collab.executeHandoff', payload: { previewId: pv.previewId } }, ctx);
  assert.ok(result.ok && result.data && 'createdNewSession' in result.data && result.data.targetSessionId);
  assert.equal(result.stateRevision, pv.stateRevision + 1);
  assert.ok(!JSON.stringify(result).includes(token));
  const saved = storage.getSessionDetail(result.data.targetSessionId);
  assert.ok(saved.ok && saved.data.session.name === token && saved.data.session.role === token);
  assert.deepEqual(writes, [pv.text]);
});
