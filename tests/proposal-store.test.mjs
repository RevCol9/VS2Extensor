import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, readUserVersion, runMigrations } from '../src/collaboration/storage/migrations';
import { CollaborationStore } from '../src/collaboration/storage/store';
import { CollaborationWorkerClient } from '../src/collaboration/storage/worker-client';
import { commandHash } from '../src/collaboration/storage/command';
import { draftReference, proposalLifetimeMs } from '../src/collaboration/domain/proposal';
import { recognizeDecision } from '../src/collaboration/domain/decision';

const projectId = 'b'.repeat(64);
const source = {
  adapterId: 'claude-code', environmentId: 'local:' + process.platform, installationId: 'synthetic',
  nativeSessionId: 'local-root', nativeAgentId: null
};
const scope = { sessionId: 's', membershipId: 'm' };
const group = { groupId: 'g', membershipId: 'm' };
const connect = /** @type {const} */ ({ action: 'connect', adapterId: 'claude-code' });
/** @param {number} expectedStateRevision */
function grant(expectedStateRevision) {
  return { membershipId: 'm', expectedStateRevision, expiresAtMs: Date.now() + 60_000 };
}
const proposal = /** @type {const} */ ({
  decision: 'confirmed', topic: 'model', subject: 'model.box', title: 'Switch box coordinates',
  before: 'xywh', after: 'xyxy', evidence: 'Confirmed at turn 5, 30 x 40', risk: 'critical'
});
const original = /** @type {const} */ ({
  groupId: 'g', subject: proposal.subject, topic: 'model', title: 'Box', body: 'Use xywh',
  status: 'active', risk: 'normal', publishedAtMs: 1
});

/** @template T @param {import('../src/collaboration/storage/worker-protocol').WorkerQueryResult<T>} result */
function ok(result) {
  if (!result.ok) assert.fail(result.message);
  return result;
}

/** @param {import('node:test').TestContext} t */
function setup(t, codex = false, empty = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.ok(runMigrations(db, projectId).ok);
  const store = new CollaborationStore(db, projectId, ':memory:');
  const revision = () => ok(store.getStateRevision()).data;
  ok(store.createGroup({ requestId: 'group', id: 'g', name: 'Vision' }));
  ok(store.createSession({ requestId: 'session', id: 's', name: 'Tester', agent: codex ? 'Codex' : 'Claude Code', role: 'Test' }));
  ok(store.joinGroup({ requestId: 'join', ...group, sessionId: 's', topics: ['model', 'api'], joinedAtMs: 1 }));
  ok(store.bindSession({ requestId: 'bind', sessionId: 's',
    source: codex ? { ...source, adapterId: 'codex' } : source, expectedStateRevision: revision() }));
  const binding = ok(store.getBinding('s')).data;
  assert.ok(binding);
  const channel = { owner: 'verified-owner', bindingId: binding.id };
  const approve = () => ok(store.pull({ ...(codex ? { action: 'connect' } : connect), ...channel,
    proposalGrant: grant(revision()) })).data;
  assert.equal(approve(), true);
  if (!empty) {
    ok(store.publishRevision({ ...original, requestId: 'v1', topic: 'api', subject: 'api.shape', body: 'Shape' }));
    ok(store.publishRevision({ ...original, requestId: 'v2', subject: 'model.pre', requiresSeqs: [1] }));
    ok(store.publishRevision({ ...original, requestId: 'v3', requiresSeqs: [2] }));
  }
  const event = { ...channel, membershipId: 'm', eventId: 'toolu_first', expiresAtMs: Date.now() + 60_000, proposal };
  const list = () => ok(store.listProposals('s', 'm')).data;
  return { db, store, channel, event, list, revision, approve };
}

/** @param {import('node:test').TestContext} t */
function codexRoot(t, empty = false) {
  const fixture = setup(t, true, empty);
  const { channel, store, revision } = fixture;
  const auto = () => ok(store.pull({ action: 'connect', ...channel,
    proposalGrant: { ...grant(revision()), autoDetect: true } })).data;
  const detected = { ...channel, membershipId: 'm', expiresAtMs: Date.now() + 60_000,
    eventId: 'decision.' + 'a'.repeat(64), decision: { subject: 'model.box', before: 'xywh', after: 'xyxy' } };
  return { ...fixture, detected, auto };
}

test('a first local rule has no invented base and can be corrected and cancelled without publishing', t => {
  const { store, db, auto, detected, list } = codexRoot(t, true);
  assert.equal(auto(), true);
  assert.equal(ok(store.submitDecision(detected)).data, false);
  const decision = recognizeDecision('确认新增 model.box = xywh');
  assert.ok(decision);
  assert.equal(ok(store.submitDecision({ ...detected, decision })).data, true);
  const [item] = list();
  assert.deepEqual([item.operation, item.after, item.baseSeq, item.before, item.requiresSeqs, item.stale],
    ['create', 'xywh', null, undefined, [], false]);
  const id = 'decision.' + 'b'.repeat(64);
  assert.equal(ok(store.submitDecision({ ...detected, eventId: id,
    decision: { subject: decision.subject, previousEvent: detected.eventId, after: 'cxcywh' } })).data, 'corrected');
  assert.deepEqual(list().map(p => [p.baseSeq, p.after]), [[null, 'cxcywh']]);
  assert.equal(ok(store.submitDecision({ ...detected, eventId: 'decision.' + 'c'.repeat(64),
    decision: { subject: decision.subject, previousEvent: id, withdraw: true } })).data, 'withdrawn');
  assert.equal(ok(store.submitDecision({ ...detected, decision })).data, false);
  assert.deepEqual(list(), []);
  assert.equal(db.prepare('SELECT 1 FROM revisions').get(), undefined);
});

test('a tool can revise and retract its own pending creation without publishing or reviving it', t => {
  const { store, list, event, revision, db } = codexRoot(t, true);
  const state = revision();
  const draft = /** @type {const} */ ({ decision: 'confirmed', subject: 'api.page_size', topic: 'api', title: 'Page size',
    risk: 'normal', evidence: 'Confirmed in this session' });
  /** @param {string} eventId @param {object} change */
  const submit = (eventId, change) => store.submitProposal({ ...event, eventId, proposal: { ...draft, ...change } });
  const create = { operation: 'create', after: '20' };
  assert.equal(ok(submit('first', create)).data, true);
  const [first] = list();
  const edit = { operation: 'revise', draftRef: draftReference(event.owner, 'first'), after: '50' };
  assert.equal(ok(submit('edit', edit)).data, true);
  const [next] = list();
  assert.deepEqual(list().map(x => [x.operation, x.before, x.after, x.baseSeq]), [['create', undefined, '50', null]]);
  assert.notEqual(next.id, first.id);
  assert.equal(ok(store.dismissProposal({ ...scope, id: first.id, expectedStateRevision: state })).data, false);
  assert.equal(ok(submit('stale', { ...edit, after: '100' })).data, false);
  const cancel = { operation: 'retract', draftRef: draftReference(event.owner, 'edit') };
  assert.equal(ok(submit('cancel', cancel)).data, true);
  for (const [id, args] of /** @type {const} */ ([['first', create], ['edit', edit], ['cancel', cancel], ['again', create]])) {
    assert.equal(ok(submit(id, args)).data, false);
  }
  assert.deepEqual(list(), []);
  assert.equal(revision(), state);
  assert.equal(db.prepare('SELECT 1 FROM revisions').get(), undefined);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT payload FROM private_proposals').all()), /page_size|20|50/);
});

test('late local evidence from the very same Codex turn cannot revive a retracted tool proposal', t => {
  const { store, list, auto, detected, event } = codexRoot(t);
  assert.ok(auto());
  assert.ok(ok(store.submitProposal({ ...event, turnRef: detected.eventId.slice(9) })).data);
  const { before, after, ...fields } = proposal;
  const cancel = /** @type {const} */ ({ ...fields, operation: 'retract', draftRef: draftReference(event.owner, event.eventId) });
  assert.ok(ok(store.submitProposal({ ...event, eventId: 'cancel', proposal: cancel })).data);
  assert.equal(ok(store.submitDecision(detected)).data, false);
  assert.deepEqual(list(), []);
  assert.ok(ok(store.submitDecision({ ...detected, eventId: 'decision.' + 'b'.repeat(64) })).data);
  assert.equal(list()[0].detected, true);
});

test('a missing or mismatched target cannot cancel either of two pending keys', t => {
  const { store, event, list } = setup(t, false, true);
  const { before, after, ...fields } = proposal;
  for (const subject of ['model.box', 'model.labels']) {
    assert.ok(ok(store.submitProposal({ ...event, eventId: subject, proposal: { ...fields, subject, operation: 'create', after } })).data);
  }
  const initial = list();
  assert.equal(initial.length, 2);
  const cancel = /** @type {const} */ ({ ...fields, operation: 'retract' });
  // @ts-expect-error A caller cannot retract a proposal by key alone.
  const missing = store.submitProposal({ ...event, proposal: cancel });
  assert.ok(!missing.ok && missing.code === 'INVALID_INPUT');
  assert.equal(ok(store.submitProposal({ ...event, proposal: { ...cancel,
    draftRef: draftReference(event.owner, 'model.labels') } })).data, false);
  assert.deepEqual(list(), initial);
});

test('a tool cannot replace independent local evidence or resolve conflicting candidates on its own', t => {
  for (const same of [true, false]) {
    const { store, list, auto, detected, event } = codexRoot(t);
    assert.ok(auto());
    assert.ok(ok(store.submitProposal({ ...event, turnRef: detected.eventId.slice(9) })).data);
    assert.ok(ok(store.submitDecision({ ...detected, decision: { ...detected.decision, after: same ? 'xyxy' : 'ltrb' } })).data);
    const items = list();
    assert.equal(items.length, same ? 1 : 2);
    const { before, after, ...fields } = proposal;
    const cancel = /** @type {const} */ ({ ...fields, operation: 'retract', draftRef: draftReference(event.owner, event.eventId) });
    assert.equal(ok(store.submitProposal({ ...event, eventId: 'cancel', proposal: cancel })).data, false);
    assert.equal(ok(store.submitProposal({ ...event, eventId: 'edit',
      proposal: { ...cancel, operation: 'revise', after: 'third' } })).data, false);
    assert.deepEqual(list(), items);
  }
});

test('edits bind to one condition and one grant, even across an ABA value change and a failed write', t => {
  const { store, db, list, channel, event, revision } = setup(t);
  const conditional = /** @type {const} */ ({ ...proposal, operation: 'extend', condition: 'v2 only' });
  assert.ok(ok(store.submitProposal({ ...event, proposal: conditional })).data);
  assert.ok(ok(store.submitProposal({ ...event, eventId: 'other', proposal: { ...conditional, condition: 'v3 only' } })).data);
  const initial = list();
  const { before, ...fields } = conditional;
  const edit = /** @type {const} */ ({ ...fields, operation: 'revise', draftRef: draftReference(event.owner, event.eventId),
    after: 'polygon', risk: 'normal', evidence: 'Corrected in this session' });
  const request = { ...event, eventId: 'edit', proposal: edit };
  const { condition, ...withoutCondition } = edit;
  for (const invalid of [{ ...request, owner: 'other' }, { ...request, membershipId: 'wrong' },
    { ...request, expiresAtMs: Date.now() - 1 }, { ...request, proposal: withoutCondition },
    { ...request, proposal: { ...edit, condition: 'v3 only' } }, { ...request, proposal: { ...edit, topic: 'api' } },
    { ...request, proposal: { ...edit, subject: 'model.pre' } }]) {
    assert.equal(ok(store.submitProposal(invalid)).data, false);
  }
  db.exec("CREATE TEMP TRIGGER fail_event BEFORE INSERT ON proposal_events BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  assert.equal(store.submitProposal(request).ok, false);
  assert.deepEqual(list(), initial);
  db.exec('DROP TRIGGER fail_event');
  assert.ok(ok(store.submitProposal(request)).data);
  const [other, updated] = list();
  assert.deepEqual(other, initial[1]);
  assert.deepEqual(updated, { ...initial[0], after: edit.after, evidence: edit.evidence,
    id: updated.id, createdAtMs: updated.createdAtMs });
  const back = { ...edit, draftRef: draftReference(event.owner, 'edit'), after: proposal.after };
  assert.ok(ok(store.submitProposal({ ...event, eventId: 'back', proposal: back })).data);
  const restored = list();
  assert.notEqual(restored[1].id, initial[0].id);
  assert.equal(ok(store.submitProposal({ ...request, eventId: 'stale' })).data, false);
  const owner = 'next-owner';
  assert.ok(ok(store.pull({ ...connect, ...channel, owner, proposalGrant: grant(revision()) })).data);
  assert.equal(ok(store.submitProposal({ ...event, owner, eventId: 'reconnect',
    proposal: { ...edit, draftRef: draftReference(event.owner, 'back') } })).data, false);
  assert.deepEqual(list(), restored);
});

test('retracting an update or a retirement leaves the published graph, approvals and receipts intact', t => {
  const { store, db, list, revision, event } = setup(t);
  ok(store.confirmReceipts({ ...group, requestId: 'receipt', seqs: [1], receivedAtMs: 3 }));
  db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?)')
    .run('g', 'm', 3, event.bindingId, 'a'.repeat(64), Date.now() + 60_000);
  const shared = () => ['meta', 'commands', 'receipts', 'approvals', 'revision_dependencies', 'revisions']
    .map(table => db.prepare('SELECT * FROM ' + table).all());
  const initial = shared();
  const state = revision();
  const { before, after, ...fields } = proposal;
  for (const retire of [false, true]) {
    const eventId = retire ? 'retirement' : 'update';
    const input = retire ? /** @type {const} */ ({ ...fields, before, operation: 'withdraw' }) : proposal;
    assert.ok(ok(store.submitProposal({ ...event, eventId, proposal: input })).data);
    const cancel = /** @type {const} */ ({ ...fields, operation: 'retract', draftRef: draftReference(event.owner, eventId) });
    assert.equal(list()[0].baseSeq, 3);
    if (retire) assert.equal(ok(store.submitProposal({ ...event, eventId: 'invalid',
      proposal: { ...cancel, operation: 'revise', after: 'replacement' } })).data, false);
    assert.ok(ok(store.submitProposal({ ...event, eventId: 'cancel-' + eventId, proposal: cancel })).data);
    assert.deepEqual(list(), []);
    assert.equal(revision(), state);
    assert.deepEqual(shared(), initial);
  }
});

test('new proposals are scoped, deduplicated, dismissible and obsolete once their key is published', t => {
  const { db, store, list, revision, event, approve } = setup(t, false, true);
  const { before, ...fields } = proposal;
  const draft = /** @type {const} */ ({ ...fields, operation: 'create' });
  assert.equal(ok(store.submitProposal({ ...event, proposal: { ...draft, topic: 'test' } })).data, false);
  assert.equal(ok(store.submitProposal({ ...event, proposal: draft })).data, true);
  assert.equal(ok(store.submitProposal({ ...event, eventId: 'second',
    proposal: { ...draft, evidence: 'Another explicit decision' } })).data, true);
  assert.deepEqual(list().map(p => [p.baseSeq, p.after, p.stale]), [[null, 'xyxy', false]]);
  assert.equal(db.prepare('SELECT 1 FROM receipts').get(), undefined);
  ok(store.setSubscriptions({ ...group, requestId: 'hide', topics: ['api'] }));
  assert.deepEqual(list(), []);
  ok(store.setSubscriptions({ ...group, requestId: 'show', topics: ['model', 'api'] }));
  assert.equal(approve(), true);
  ok(store.publishRevision({ ...original, requestId: 'published' }));
  assert.equal(list()[0].stale, true);
  assert.equal(ok(store.submitProposal({ ...event, eventId: 'collision', proposal: draft })).data, false);
  assert.equal(ok(store.dismissProposal({ ...scope, id: list()[0].id, expectedStateRevision: revision() })).data, true);
  assert.deepEqual(list(), []);
});

test('only the current delivery for this owner can verify a proposal, even if the new base repeats the old value', t => {
  const { db, channel, store, list, event } = setup(t);
  const sourcePlan = '12345678-1234-4234-8234-123456789abc';
  const request = { ...event, proposal: { ...proposal, sourcePlan } };
  const submit = () => ok(store.submitProposal(request)).data;
  assert.equal(submit(), false);
  db.prepare(`INSERT INTO context_claims(group_id, member_id, seq, binding_id, plan_id, owner, digest, lease_until_ms, outcome)
    VALUES ('g', 'm', 3, ?, ?, 'different', ?, NULL, 'handedOff')`).run(channel.bindingId, sourcePlan, 'c'.repeat(64));
  assert.equal(submit(), false);
  db.prepare("UPDATE context_claims SET owner = ?, outcome = 'failed'").run(channel.owner);
  assert.equal(submit(), false);
  db.exec('UPDATE context_claims SET outcome = NULL, lease_until_ms = 1');
  assert.equal(submit(), false);
  db.exec("UPDATE context_claims SET outcome = 'handedOff', lease_until_ms = NULL");
  assert.equal(submit(), true);
  assert.equal(list()[0].planMatched, true);
  const { before, after, ...fields } = proposal;
  const edit = /** @type {const} */ ({ ...fields, operation: 'revise', draftRef: draftReference(event.owner, event.eventId), after: 'polygon' });
  assert.ok(ok(store.submitProposal({ ...event, eventId: 'edit', proposal: edit })).data);
  assert.deepEqual(list().map(p => [p.baseSeq, p.planMatched, p.before, p.after, p.requiresSeqs]), [[3, true, 'xywh', 'polygon', [2]]]);
  assert.equal(JSON.stringify(db.prepare('SELECT payload FROM private_proposals').all()).includes(sourcePlan), false);
  assert.equal(JSON.stringify(list()).includes(sourcePlan), false);
  ok(store.publishRevision({ ...original, requestId: 'same-value', baseSeq: 3 }));
  assert.equal(ok(store.submitProposal({ ...request, eventId: 'late' })).data, false);
  assert.equal(ok(store.submitProposal({ ...event, eventId: 'late-edit', proposal: { ...edit,
    draftRef: draftReference(event.owner, 'edit'), after: 'changed' } })).data, false);
  assert.deepEqual(list().map(p => [p.baseSeq, p.stale]), [[3, true]]);
});

test('an unverified old value must still match the live declaration and cannot be silently rebased', t => {
  const { store, event, list } = setup(t);
  ok(store.publishRevision({ ...original, requestId: 'newer', baseSeq: 3, body: 'Use cxcywh' }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(ok(store.submitProposal({ ...event, proposal: { ...proposal, before: 'Use cxcywh', after: 'cxcywh' } })).data, false);
  assert.deepEqual(list(), []);
  assert.equal(ok(store.submitProposal({ ...event, proposal: { ...proposal, before: 'Use cxcywh' } })).data, true);
  assert.deepEqual(list().map(p => [p.baseSeq, p.planMatched, p.stale]), [[4, undefined, false]]);
});

test('a new key with the same title warns only for visible rules in the same topic', t => {
  const { store, list, event, approve } = setup(t);
  const { before, ...fields } = proposal;
  const draft = /** @type {const} */ ({ ...fields, operation: 'create', subject: 'model.box2', title: 'box' });
  assert.equal(ok(store.submitProposal({ ...event, proposal: draft })).data, true);
  assert.equal(list()[0].similarTitle, true);
  assert.equal(list()[0].stale, false);
  ok(store.setSubscriptions({ ...group, requestId: 'hide-prerequisite', topics: ['model'] }));
  assert.equal(approve(), true);
  assert.equal(list()[0].similarTitle, undefined);
});

test('a v13 Claude dismissal cannot be revived by the new digest', t => {
  const { db, store, event, list, revision } = setup(t);
  assert.equal(ok(store.submitProposal(event)).data, true);
  const { id } = list()[0];
  const legacy = commandHash('proposal-v1', { bindingId: event.bindingId, membershipId: event.membershipId, proposal });
  db.prepare('UPDATE private_proposals SET digest = ? WHERE id = ?').run(legacy, id);
  assert.equal(ok(store.dismissProposal({ ...scope, id, expectedStateRevision: revision() })).data, true);
  assert.equal(ok(store.submitProposal({ ...event, eventId: 'retry' })).data, false);
  assert.deepEqual(list(), []);
});

test('only conflicting values in the same scope are flagged and a turn reference is never shown', t => {
  const { store, list, event, detected, auto } = codexRoot(t);
  assert.equal(auto(), true);
  const turnRef = detected.eventId.slice(9);
  assert.equal(ok(store.submitDecision(detected)).data, true);
  assert.equal(ok(store.submitProposal({ ...event, turnRef, proposal: { ...proposal, after: 'ltrb' } })).data, true);
  assert.equal(ok(store.submitProposal({ ...event, turnRef, eventId: 'v2',
    proposal: { ...proposal, operation: 'extend', condition: 'v2 only', after: 'polygon' } })).data, true);
  const items = list();
  assert.deepEqual(items.map(p => [p.after, p.compareWithOthers, p.sameTurn]),
    [['xyxy', true, true], ['ltrb', true, true], ['polygon', undefined, undefined]]);
  assert.equal(JSON.stringify(items).includes(turnRef), false);
  assert.equal(items[2].condition, 'v2 only');
});

test('a retirement is a critical suggestion and never cancels the published rule', t => {
  const { store, db, list, event } = setup(t);
  const { after, ...fields } = proposal;
  assert.equal(ok(store.submitProposal({ ...event,
    proposal: { ...fields, operation: 'withdraw', risk: 'normal' } })).data, true);
  assert.deepEqual(list().map(p => [p.operation, p.risk, p.after]), [['withdraw', 'critical', undefined]]);
  assert.equal(db.prepare('SELECT status FROM revisions WHERE seq = 3').get()?.status, 'active');
});

test('local detection cannot accept a tool proposal, even for the verified owner', t => {
  const { store, channel, revision, event, detected, list } = codexRoot(t);
  assert.equal(ok(store.pull({ action: 'connect', ...channel,
    proposalGrant: { ...grant(revision()), autoDetect: 'local' } })).data, true);
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(ok(store.submitDecision(detected)).data, true);
  assert.equal(list()[0].detected, true);
});

test('corrections use the original base and retire only this grant’s candidate without reviving replay', t => {
  const { store, db, auto, revision, list, detected, event } = codexRoot(t);
  assert.equal(auto(), true);
  const initial = revision();
  /** @param {string} key @param {import('../src/collaboration/domain/decision').Decision} decision */
  const send = (key, decision) => ok(store.submitDecision({ ...detected, decision, eventId: 'decision.' + key.repeat(64) })).data;
  const { subject } = detected.decision;
  assert.equal(send('a', detected.decision), true);
  const first = list()[0];
  const correction = { subject, previousEvent: detected.eventId, after: 'cxcywh' };
  assert.equal(send('b', { ...correction, previousEvent: 'decision.' + '0'.repeat(64) }), false);
  assert.equal(send('b', correction), 'corrected');
  assert.equal(send('c', { subject, previousEvent: detected.eventId, withdraw: true }), false);
  assert.equal(send('a', detected.decision), false);
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.deepEqual(list().map(p => [p.before, p.after, p.baseSeq]), [['xywh', 'cxcywh', 3]]);
  assert.equal(send('c', { subject, before: 'cxcywh', after: 'ltrb' }), 'corrected');
  assert.equal(send('d', { subject, after: 'xywh' }), 'withdrawn');
  assert.deepEqual(list(), []);
  assert.equal(send('e', detected.decision), true);
  assert.notEqual(list()[0].id, first.id);
  assert.equal(ok(store.dismissProposal({ ...scope, id: first.id, expectedStateRevision: initial })).data, false);
  assert.equal(send('d', { subject, withdraw: true }), false);
  assert.equal(send('f', { subject, withdraw: true }), 'withdrawn');
  assert.deepEqual(list(), []);
  assert.equal(revision(), initial);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT payload FROM private_proposals').all()), /xyxy|xywh|model.box/);
});

test('withdrawal ignores tool-only entries and prior connections, and failed writes keep the previous text', t => {
  const { store, db, auto, revision, list, detected, event, channel } = codexRoot(t);
  assert.equal(auto(), true);
  const cancel = { ...detected, eventId: 'decision.' + 'b'.repeat(64),
    decision: /** @type {const} */ ({ subject: 'model.box', withdraw: true }) };
  assert.equal(ok(store.submitProposal({ ...event, proposal: { ...proposal, after: 'extra' } })).data, true);
  assert.equal(ok(store.submitDecision(cancel)).data, false);
  assert.equal(ok(store.submitDecision(detected)).data, true);
  db.exec("CREATE TEMP TRIGGER fail_event BEFORE INSERT ON proposal_events BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  assert.equal(store.submitDecision(cancel).ok, false);
  db.exec('DROP TRIGGER fail_event');
  const owner = 'replacement';
  assert.equal(ok(store.pull({ action: 'connect', ...channel, owner,
    proposalGrant: { ...grant(revision()), autoDetect: 'local' } })).data, true);
  assert.equal(ok(store.submitDecision({ ...cancel, owner })).data, false);
  assert.deepEqual(list().map(p => p.after), ['extra', 'xyxy']);
});

test('Codex proposals and detection need separate live consent tied to the local root and its owner', t => {
  const { db, store, channel, event, detected, list, revision, approve, auto } = codexRoot(t);
  const input = { ...event, eventId: 'call_first' };
  const submit = () => ok(store.submitDecision(detected)).data;
  assert.equal(submit(), false);
  assert.equal(ok(store.submitProposal(input)).data, true);
  assert.equal(list()[0].detected, undefined);
  const fake = { ...input, eventId: 'call_next', proposal: { ...proposal, detected: true } };
  assert.equal(store.submitProposal(fake).ok, false);
  assert.equal(ok(store.pull({ ...connect, ...channel, proposalGrant: grant(revision()) })).data, null);
  assert.equal(auto(), true);
  for (const column of ['environment_id', 'native_agent_id', 'adapter_id']) {
    db.exec(`UPDATE bindings SET ${column} = 'foreign'`);
    assert.equal(submit(), false);
    assert.equal(ok(store.submitProposal(input)).data, false);
    assert.deepEqual(list(), []);
    db.prepare("UPDATE bindings SET environment_id = ?, native_agent_id = '', adapter_id = 'codex'").run(source.environmentId);
  }
  for (const invalid of [{ owner: 'other' }, { membershipId: 'other' }, { bindingId: 'other' }, { expiresAtMs: 0 }]) {
    assert.equal(ok(store.submitDecision({ ...detected, ...invalid })).data, false);
  }
  assert.equal(store.submitDecision({ ...detected, eventId: 'call_fake' }).ok, false);
  assert.equal(submit(), true);
  assert.equal(ok(store.submitProposal(input)).data, true);
  assert.equal(approve(), true);
  assert.equal(submit(), false);
  assert.equal(ok(store.submitProposal(input)).data, true);
  assert.equal(ok(store.pull({ ...channel, action: 'connect' })).data, true);
  assert.equal(ok(store.submitProposal(input)).data, false);
  assert.equal(list().length, 1);
  assert.equal(list()[0].detected, true);
  const claude = setup(t);
  const wrong = { ...connect, ...claude.channel, proposalGrant: { ...grant(claude.revision()), autoDetect: true } };
  assert.equal(claude.store.pull(wrong).ok, false);
  assert.equal(ok(claude.store.submitDecision({ ...detected, ...claude.channel })).data, false);
});

for (const first of ['turn', 'tool']) {
  test(`Codex merges the same change with ${first} first and keeps the verified user reference`, t => {
    const { db, store, auto, event, detected, list, revision } = codexRoot(t);
    assert.equal(auto(), true);
    const initial = revision();
    const turn = () => ok(store.submitDecision(detected)).data;
    // Even matching external IDs belong to separate event namespaces.
    const tool = () => ok(store.submitProposal({ ...event, eventId: detected.eventId,
      proposal: { ...proposal, risk: 'normal' } })).data;
    const [sendFirst, sendSecond] = first === 'turn' ? [turn, tool] : [tool, turn];
    assert.equal(sendFirst(), true);
    const [item] = list();
    assert.equal(sendSecond(), true);
    assert.equal(sendFirst(), true);
    assert.equal(ok(store.submitDecision({ ...detected, eventId: 'decision.' + 'b'.repeat(64) })).data, true);
    assert.equal(ok(store.submitProposal(event)).data, true);
    assert.deepEqual(list(), [{ ...item, detected: true, title: original.title,
      risk: 'critical', evidence: 'Codex · aaaaaaaaaaaa' }]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposal_events').get()?.n, 4);
    assert.equal(revision(), initial);
    const changed = { ...event, proposal: { ...proposal, after: 'cxcywh' } };
    assert.equal(ok(store.submitProposal(changed)).data, false);
    assert.equal(ok(store.submitProposal({ ...changed, eventId: 'call_changed' })).data, true);
    assert.deepEqual(list().map(entry => entry.after), ['xyxy', 'cxcywh']);
  });

  test(`Codex dismissal with ${first} first survives the other source and replay against a new base`, t => {
    const { db, store, auto, event, detected, list, revision } = codexRoot(t);
    assert.equal(auto(), true);
    const turn = () => ok(store.submitDecision(detected)).data;
    const tool = () => ok(store.submitProposal(event)).data;
    assert.equal(first === 'turn' ? turn() : tool(), true);
    assert.equal(ok(store.dismissProposal({ ...scope, id: list()[0].id, expectedStateRevision: revision() })).data, true);
    assert.equal(turn(), false);
    assert.equal(tool(), false);
    assert.deepEqual(list(), []);
    assert.equal(db.prepare('SELECT payload FROM private_proposals').get()?.payload, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposal_events').get()?.n, 2);
    ok(store.publishRevision({ ...original, requestId: 'new-base', baseSeq: 3 }));
    assert.equal(turn(), false);
    assert.equal(tool(), false);
    assert.deepEqual(list(), []);
    assert.equal(ok(store.submitProposal({ ...event, eventId: 'call_new' })).data, true);
    assert.equal(list()[0].baseSeq, 4);
  });
}

test('Codex and Claude merge equivalent declarations, keep the first evidence and never lower risk', t => {
  for (const codex of [true, false]) {
    const { store, event, list } = setup(t, codex);
    const normal = () => ok(store.submitProposal({ ...event, proposal: { ...proposal, risk: 'normal' } })).data;
    assert.equal(normal(), true);
    const [first] = list();
    assert.equal(first.risk, 'normal');
    assert.equal(ok(store.submitProposal({ ...event, eventId: 'raise',
      proposal: { ...proposal, before: 'Use xywh', evidence: 'Additional call' } })).data, true);
    assert.equal(normal(), true);
    assert.equal(ok(store.submitProposal({ ...event, eventId: 'lower',
      proposal: { ...proposal, risk: 'normal' } })).data, true);
    assert.deepEqual(list(), [{ ...first, risk: 'critical' }]);
  }
});

test('detection derives the base, requires a clear change and records only the first reference for each event', t => {
  const { store, detected, auto, list, revision, db } = codexRoot(t);
  assert.equal(auto(), true);
  const initial = revision();
  const valid = detected.decision;
  for (const decision of [
    { ...valid, before: 'xy' }, { ...valid, before: 'Use' },
    { subject: 'model.box', after: 'xywh' }, { ...valid, subject: 'unknown.key' }
  ]) assert.equal(ok(store.submitDecision({ ...detected, decision })).data, false);
  const forged = { ...detected, decision: { ...valid, risk: 'normal' } };
  assert.equal(store.submitDecision(forged).ok, false);
  assert.deepEqual(list(), []);
  assert.equal(ok(store.submitDecision(detected)).data, true);
  assert.equal(ok(store.submitDecision(detected)).data, true);
  const retry = { ...detected, eventId: 'decision.' + 'b'.repeat(64) };
  assert.equal(ok(store.submitDecision(retry)).data, true);
  assert.equal(ok(store.submitDecision({ ...retry, decision: { ...valid, after: 'cxcywh' } })).data, false);
  const [item] = list();
  assert.deepEqual(list(), [{ ...proposal, title: original.title, detected: true, evidence: 'Codex · aaaaaaaaaaaa',
    baseSeq: 3, createdAtMs: item.createdAtMs, requiresSeqs: [2], stale: false, id: item.id }]);
  assert.equal(revision(), initial);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposal_events').get()?.n, 2);
  ok(store.dismissProposal({ ...scope, id: item.id, expectedStateRevision: initial }));
  assert.equal(ok(store.submitDecision(retry)).data, false);
  assert.equal(ok(store.submitDecision({ ...detected, eventId: 'decision.' + 'c'.repeat(64) })).data, false);
  assert.deepEqual(list(), []);
  assert.equal(db.prepare('SELECT payload FROM private_proposals').get()?.payload, null);
  assert.equal(revision(), initial);
});

test('detection resolves only unique titles and never redirects a hidden key to a visible namesake', t => {
  const { store, auto, detected, list } = codexRoot(t);
  assert.equal(auto(), true);
  const title = '检测框格式';
  const change = { ...detected, decision: { subject: title, after: 'xyxy' } };
  ok(store.publishRevision({ ...original, baseSeq: 3, title, requestId: 'first', body: 'xywh' }));
  assert.equal(ok(store.submitDecision(change)).data, true);
  assert.equal(list()[0].subject, 'model.box');
  assert.equal(list()[0].title, title);
  assert.equal(list()[0].before, 'xywh');
  ok(store.publishRevision({ ...original, title, subject: 'api.second', requestId: 'other', body: 'xywh', topic: 'data' }));
  const retry = { ...change, eventId: 'decision.' + 'd'.repeat(64), decision: { ...change.decision, after: 'cxcywh' } };
  assert.equal(ok(store.submitDecision(retry)).data, false);
  ok(store.publishRevision({ ...original, title: 'api.second', subject: 'visible', requestId: 'visible', body: 'xywh' }));
  assert.equal(ok(store.submitDecision({ ...retry, decision: { subject: 'api.second', after: 'xyxy' } })).data, false);
  ok(store.publishRevision({ ...original, title, subject: title, requestId: 'exact', body: 'xywh' }));
  assert.equal(ok(store.submitDecision(retry)).data, false);
  assert.equal(list().length, 1);
});

test('a key cannot point to another agreement by title even after withdrawal', t => {
  const { store, auto, detected, list, revision } = codexRoot(t);
  assert.equal(auto(), true);
  ok(store.publishRevision({ ...original, subject: 'other.box', title: 'model.box', requestId: 'collision' }));
  assert.equal(ok(store.submitDecision(detected)).data, false);
  ok(store.withdrawRevision({ groupId: 'g', seq: 3, requestId: 'withdraw', expectedStateRevision: revision() }));
  assert.equal(auto(), true);
  assert.equal(ok(store.submitDecision(detected)).data, false);
  assert.deepEqual(list(), []);
  const decision = { subject: 'other.box', after: 'xyxy' };
  ok(store.publishRevision({ ...original, subject: 'other.box', title: 'other.box', baseSeq: 4,
    requestId: 'unique', body: 'xywh' }));
  assert.equal(ok(store.submitDecision({ ...detected, decision: { ...decision, after: 'xywh' } })).data, false);
  assert.equal(ok(store.submitDecision({ ...detected, decision })).data, true);
  assert.equal(list()[0].subject, 'other.box');
});

test('detection checks both stored fields even when the user only names a harmless alias', t => {
  const { store, auto, detected, list, db } = codexRoot(t);
  assert.equal(auto(), true);
  for (const [subject, title, alias] of [
    ['api.token', '访问设置', '访问设置'],
    ['service', '服务密码', 'service'],
    ['accessToken', '认证字段', '认证字段']
  ]) {
    ok(store.publishRevision({ ...original, subject, title, requestId: 'sensitive-' + subject, body: 'abc123' }));
    const decision = { subject: alias, after: 'demo321' };
    assert.equal(ok(store.submitDecision({ ...detected, decision })).data, false);
  }
  assert.deepEqual(list(), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposal_events').get()?.n, 0);
});

test('an explicit decision can omit the old value only for one exact current declaration', t => {
  const { store, auto, detected, list } = codexRoot(t);
  assert.equal(auto(), true);
  const decision = recognizeDecision('检测框格式最终确定为 xyxy。');
  assert.ok(decision && !('withdraw' in decision) && !decision.before);
  let seq = 3;
  const skipped = ['禁止使用xywh', '旧格式为 xywh', '检测框格式为 xywh 或 cxcywh', '检测框格式为xywh但已废弃',
    '检测框格式为 xywh\n其他说明', '检测框格式为 xyxy', 'model.boxis xywh', 'Use xywh if ready'];
  const accepted = ['检测框格式为 xywh', 'model.box = xywh', 'Use xywh.', '采用xywh。', 'model.box uses xywh'];
  for (const body of [...skipped, ...accepted]) {
    ok(store.publishRevision({ ...original, title: '检测框格式', body, requestId: 'value-' + seq, baseSeq: seq++ }));
    const eventId = 'decision.' + seq.toString(16).padStart(64, '0');
    assert.equal(ok(store.submitDecision({ ...detected, eventId, decision })).data, accepted.includes(body), body);
  }
  assert.equal(list().length, accepted.length);
  for (const item of list()) assert.deepEqual([item.before, item.after, item.subject], ['xywh', 'xyxy', 'model.box']);
});

test('automatic extraction refuses stale, ambiguous and negated base values and loses permission on scope changes', t => {
  const { store, auto, detected, list } = codexRoot(t);
  assert.equal(auto(), true);
  let seq = 3;
  for (const body of ['Do not use xywh', 'xywh and xyxy', 'xywh2', 'xywh\nold', '采用 xywh 或其他值', 'use xyxy']) {
    ok(store.publishRevision({ ...original, requestId: 'rewrite-' + seq, baseSeq: seq++, body }));
    assert.equal(ok(store.submitDecision(detected)).data, false);
  }
  for (const body of ['使用xywh', '禁止使用xywh']) {
    ok(store.publishRevision({ ...original, requestId: 'rewrite-' + seq, baseSeq: seq++, body }));
    const decision = { subject: 'model.box', after: 'xywh' };
    assert.equal(ok(store.submitDecision({ ...detected, decision })).data, false);
  }
  ok(store.publishRevision({ ...original, requestId: 'allowed', baseSeq: seq, body: '检测框格式为 xywh', title: '检测框格式' }));
  assert.equal(ok(store.submitDecision(detected)).data, true);
  ok(store.setSubscriptions({ ...group, requestId: 'hide-model', topics: ['api'] }));
  assert.deepEqual(list(), []);
  ok(store.setSubscriptions({ ...group, requestId: 'show-model', topics: ['api', 'model'] }));
  assert.equal(ok(store.submitDecision(detected)).data, false);
  assert.equal(list().length, 1);
  assert.equal(auto(), true);
  ok(store.saveProfile({ requestId: 'pause', id: 's', mode: 'paused' }));
  assert.deepEqual(list(), []);
  ok(store.saveProfile({ requestId: 'resume', id: 's', mode: 'confirm' }));
  assert.equal(ok(store.submitDecision(detected)).data, false);
});

test('v14 preserves proposals and replay markers, flags old value mismatches and rolls back failed upgrades', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  const old = MIGRATIONS.slice(0, 13);
  assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
  db.exec(`
    INSERT INTO groups(id, name) VALUES ('g', 'Team');
    INSERT INTO sessions(id, agent, name, role) VALUES ('s', 'Codex', 'Tester', 'Test');
    INSERT INTO bindings VALUES ('s', 'b', 'local:${process.platform}', 'codex', 'install', 'thread', '', NULL);
    INSERT INTO memberships(group_id, id, session_id, joined_ms) VALUES ('g', 'm', 's', 1);
    INSERT INTO subscriptions VALUES ('g', 'm', 'model');
    INSERT INTO revisions(group_id, seq, subject, topic, title, body, critical, status, published_ms)
      VALUES ('g', 1, 'model.box', 'model', 'Box', 'Use cxcywh', 0, 'active', 1);
  `);
  const insert = db.prepare("INSERT INTO private_proposals VALUES (?, 'b', 'g', 'm', 1, ?, ?, 1)");
  insert.run('p', 'a'.repeat(64), JSON.stringify(proposal));
  insert.run('dismissed', 'b'.repeat(64), null);
  db.prepare("INSERT INTO proposal_events VALUES ('b', ?, 'dismissed')").run('c'.repeat(64));
  const next = MIGRATIONS[13];
  const broken = { ...next, up(/** @type {DatabaseSync} */ database) {
    next.up(database, projectId);
    database.exec('DROP INDEX new_proposals_by_digest');
  } };
  const result = runMigrations(db, projectId, { migrations: [...old, broken] });
  assert.ok(!result.ok && result.migrationPhase === 'verify');
  assert.equal(readUserVersion(db), 13);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM private_proposals').get()?.n, 2);
  assert.ok(runMigrations(db, projectId).ok);
  assert.equal(readUserVersion(db), 14);
  const store = new CollaborationStore(db, projectId, ':memory:');
  assert.deepEqual(ok(store.listProposals('s', 'm')).data.map(p => [p.id, p.stale, p.topic]), [['p', true, 'model']]);
  assert.equal(db.prepare("SELECT payload FROM private_proposals WHERE id = 'dismissed'").get()?.payload, null);
  assert.equal(db.prepare('SELECT turn_key FROM proposal_events').get()?.turn_key, null);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.exec("DELETE FROM bindings WHERE id = 'b'");
  assert.equal(db.prepare('SELECT 1 FROM proposal_events').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM private_proposals').get(), undefined);
});

test('v13 adds empty private tables without changing v12 bindings or shared revisions and rolls back as one unit', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const old = MIGRATIONS.slice(0, 12);
  assert.ok(runMigrations(db, projectId, { migrations: old }).ok);
  db.exec(`
    INSERT INTO sessions(id, agent, name, role) VALUES ('s', 'Claude Code', 'Tester', 'Test');
    INSERT INTO bindings VALUES ('s', 'b', 'local', 'claude-code', 'install', 'thread', '', NULL);
    UPDATE meta SET state_rev = 18;
  `);
  const next = MIGRATIONS[12];
  const broken = { ...next, up(/** @type {DatabaseSync} */ database) {
    next.up(database, projectId);
    database.exec('DROP TABLE proposal_events');
  } };
  const failed = runMigrations(db, projectId, { migrations: [...old, broken] });
  assert.ok(!failed.ok && failed.migrationPhase === 'verify');
  assert.equal(readUserVersion(db), 12);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'private_proposals'").get(), undefined);
  assert.ok(runMigrations(db, projectId).ok);
  assert.equal(db.prepare('SELECT id FROM bindings').get()?.id, 'b');
  assert.equal(db.prepare('SELECT state_rev FROM meta').get()?.state_rev, 18);
  assert.equal(db.prepare('SELECT 1 FROM proposal_grants').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM private_proposals').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM proposal_events').get(), undefined);
});

test('private proposals never replace a head, revoke approvals or alter a receipt, even after dismissal or retry', t => {
  const { db, store, event, list, revision } = setup(t);
  ok(store.confirmReceipts({ ...group, requestId: 'receipt', seqs: [1], receivedAtMs: 3 }));
  db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?)')
    .run('g', 'm', 3, event.bindingId, 'a'.repeat(64), Date.now() + 60_000);
  const shared = () => ['meta', 'commands', 'receipts', 'approvals', 'revision_dependencies', 'revisions']
    .map(table => db.prepare('SELECT * FROM ' + table).all());
  const before = shared();
  const initial = revision();
  assert.equal(ok(store.submitProposal(event)).data, true);
  assert.equal(ok(store.submitProposal(event)).data, true);
  const retry = { ...event, eventId: 'toolu_again' };
  assert.equal(ok(store.submitProposal(retry)).data, true);
  const [item] = list();
  assert.deepEqual(list(), [{ ...proposal, baseSeq: 3, createdAtMs: item.createdAtMs,
    requiresSeqs: [2], stale: false, id: item.id }]);
  assert.doesNotMatch(JSON.stringify(ok(store.getSessionPage('s')).data), /xyxy|toolu_first/);
  assert.equal(ok(store.submitProposal({ ...retry, proposal: { ...proposal, after: 'changed' } })).data, false);
  assert.deepEqual(ok(store.listProposals('other', 'm')).data, []);
  assert.deepEqual(ok(store.listProposals('s', 'other')).data, []);
  const dismiss = { ...scope, id: item.id, expectedStateRevision: initial };
  const stale = store.dismissProposal({ ...dismiss, expectedStateRevision: initial - 1 });
  assert.ok(!stale.ok && stale.code === 'CONFLICT');
  assert.equal(ok(store.dismissProposal({ ...dismiss, membershipId: 'other' })).data, false);
  assert.equal(ok(store.dismissProposal({ ...dismiss, sessionId: 'other' })).data, false);
  assert.equal(ok(store.dismissProposal(dismiss)).data, true);
  assert.equal(ok(store.dismissProposal(dismiss)).data, true);
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(ok(store.submitProposal({ ...event, eventId: 'toolu_duplicate' })).data, false);
  const { before: _value, after, ...fields } = proposal;
  assert.equal(ok(store.submitProposal({ ...event, eventId: 'late', proposal: { ...fields, operation: 'revise',
    draftRef: draftReference(event.owner, event.eventId), after: 'late' } })).data, false);
  assert.deepEqual(list(), []);
  assert.equal(db.prepare('SELECT payload FROM private_proposals').get()?.payload, null);
  assert.equal(revision(), initial);
  assert.deepEqual(shared(), before);
});

test('only the live local Claude root can submit against a subscribed active base and all its prerequisites', t => {
  const { store, db, channel, event, list, approve } = setup(t);
  for (const change of [
    { membershipId: 'other' }, { bindingId: 'other' }, { owner: 'other' }, { expiresAtMs: Date.now() },
    { expiresAtMs: Date.now() + proposalLifetimeMs * 2 },
    { proposal: { ...proposal, topic: 'api' } }, { proposal: { ...proposal, subject: 'missing' } }
  ]) assert.equal(ok(store.submitProposal({ ...event, ...change })).data, false);
  for (const change of [{ decision: 'considering' }, { decision: 'rejected' }, { verified: true },
    { authorMember: 'other' }, { evidence: '' }, { baseSeq: 42 }]) {
    const invalid = { ...event, proposal: { ...proposal, ...change } };
    // @ts-expect-error exercise malformed input at the storage boundary
    assert.equal(store.submitProposal(invalid).ok, false);
  }
  for (const column of ['environment_id', 'native_agent_id', 'adapter_id']) {
    db.exec(`UPDATE bindings SET ${column} = 'foreign'`);
    assert.equal(ok(store.submitProposal(event)).data, false);
    db.prepare("UPDATE bindings SET environment_id = ?, native_agent_id = '', adapter_id = 'claude-code'").run(source.environmentId);
  }
  ok(store.saveProfile({ requestId: 'pause', id: 's', mode: 'paused' }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  ok(store.saveProfile({ requestId: 'resume', id: 's', mode: 'confirm' }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(ok(store.getPullOwners([channel.bindingId])).data[0].owner, '');
  assert.equal(approve(), true);
  ok(store.setSubscriptions({ ...group, requestId: 'skip', topics: ['model'] }));
  assert.equal(ok(store.getPullOwners([channel.bindingId])).data[0].owner, '');
  assert.equal(approve(), true);
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.deepEqual(list(), []);
  ok(store.setSubscriptions({ ...group, requestId: 'all', topics: ['api', 'model'] }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(approve(), true);
  assert.equal(ok(store.submitProposal(event)).data, true);
  ok(store.pull({ action: 'disconnect', ...channel }));
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(list().length, 1);
  ok(store.saveProfile({ requestId: 'pause2', id: 's', mode: 'paused' }));
  assert.deepEqual(list(), []);
  ok(store.saveProfile({ requestId: 'resume2', id: 's', mode: 'confirm' }));
  assert.equal(list().length, 1);
  ok(store.setSubscriptions({ ...group, requestId: 'remove', topics: ['model'] }));
  assert.deepEqual(list(), []);
});

test('plain pull, malformed grants and expired launches never confer proposal rights', t => {
  const { store, channel, revision, event, approve, db } = setup(t);
  const launch = { ...connect, ...channel };
  const current = grant(revision());
  assert.equal(ok(store.pull(launch)).data, true);
  assert.equal(ok(store.submitProposal(event)).data, false);
  for (const bad of [
    { membershipId: 'another' }, { expectedStateRevision: revision() - 1 },
    { expiresAtMs: Date.now() }, { expiresAtMs: Date.now() + proposalLifetimeMs * 2 }
  ]) {
    assert.equal(ok(store.pull({ ...launch, proposalGrant: { ...current, ...bad } })).data, null);
  }
  const extra = { ...launch, proposalGrant: { ...current, role: 'root' } };
  assert.equal(store.pull(extra).ok, false);
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(approve(), true);
  db.exec('UPDATE proposal_grants SET expires_ms = 1');
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(approve(), true);
  ok(store.pull({ ...channel, action: 'disconnect', owner: 'obsolete' }));
  assert.equal(ok(store.submitProposal(event)).data, true);
  ok(store.pull({ ...channel, action: 'disconnect' }));
  assert.equal(db.prepare('SELECT 1 FROM proposal_grants').get(), undefined);
});

test('replacing a base or transitive prerequisite marks the original stale and replay cannot silently rebase it', t => {
  for (const seq of [1, 3]) {
    const { store, event, list } = setup(t);
    ok(store.submitProposal(event));
    const [initial] = list();
    ok(store.publishRevision({ ...original, requestId: 'replace', baseSeq: seq,
      ...(seq === 1 && { topic: 'api', subject: 'api.shape' }), body: 'Changed' }));
    ok(store.submitProposal(event));
    const { before, after, ...fields } = proposal;
    assert.equal(ok(store.submitProposal({ ...event, eventId: 'late', proposal: { ...fields, operation: 'retract',
      draftRef: draftReference(event.owner, event.eventId) } })).data, false);
    assert.deepEqual(list(), [{ ...initial, stale: true }]);
  }
});

test('withdrawal, deletion and loss of membership or binding erase related private text', t => {
  for (const change of ['withdraw', 'delete', 'leave', 'unbind', 'rebind', 'group']) {
    const { store, db, event, list, revision } = setup(t);
    ok(store.submitProposal(event));
    assert.equal(list().length, 1);
    const command = { requestId: 'remove', groupId: 'g', expectedStateRevision: revision() };
    if (change === 'withdraw') ok(store.withdrawRevision({ ...command, seq: 1 }));
    if (change === 'delete') ok(store.deleteRevisionContent({ ...command, seq: 3 }));
    if (change === 'leave') ok(store.leaveGroup({ ...command, membershipId: 'm', leftAtMs: 2 }));
    if (change === 'unbind') ok(store.revokeBinding({ ...command, sessionId: 's', bindingId: event.bindingId }));
    if (change === 'rebind') ok(store.bindSession({ ...command, sessionId: 's', source }));
    if (change === 'group') ok(store.deleteGroup(command));
    assert.deepEqual(list(), [], change);
    assert.equal(ok(store.submitProposal(event)).data, false, change);
    assert.equal(db.prepare('SELECT 1 FROM private_proposals WHERE payload IS NOT NULL').get(), undefined, change);
    if (change !== 'delete' && change !== 'withdraw') {
      assert.equal(db.prepare('SELECT 1 FROM proposal_events').get(), undefined, change);
    }
  }
});

test('a failed event insert rolls back the draft and full queues reject without evicting or consuming the event', t => {
  const { store, db, event, list, revision } = setup(t);
  db.exec("CREATE TEMP TRIGGER fail_event BEFORE INSERT ON proposal_events BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  assert.equal(store.submitProposal(event).ok, false);
  assert.deepEqual(list(), []);
  db.exec('DROP TRIGGER fail_event');
  for (let i = 0; i < 20; i++) {
    const input = { ...event, eventId: 'toolu_' + i, proposal: { ...proposal, after: 'change-' + i } };
    assert.equal(ok(store.submitProposal(input)).data, true);
  }
  assert.equal(ok(store.submitProposal(event)).data, false);
  assert.equal(list().length, 20);
  ok(store.dismissProposal({ ...scope, id: list()[0].id, expectedStateRevision: revision() }));
  assert.equal(ok(store.submitProposal(event)).data, true);
  assert.equal(list().length, 20);
});

test('hidden items retain their place without consuming visible queue slots after a subscription change', t => {
  const { store, db, event, list, approve, revision } = setup(t);
  ok(store.publishRevision({ ...original, requestId: 'independent', subject: 'model.other' }));
  for (let i = 0; i < 20; i++) {
    const input = { ...event, eventId: 'toolu_' + i, proposal: { ...proposal, after: 'old-' + i } };
    assert.equal(ok(store.submitProposal(input)).data, true);
  }
  const originalIds = list().map(item => item.id);
  ok(store.setSubscriptions({ ...group, requestId: 'hide-api', topics: ['model'] }));
  assert.deepEqual(list(), []);
  assert.equal(approve(), true);
  const independent = { ...event, proposal: { ...proposal, subject: 'model.other' } };
  assert.equal(ok(store.submitProposal(independent)).data, true);
  const [visible] = list();
  assert.equal(visible.subject, 'model.other');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM private_proposals WHERE payload IS NOT NULL').get()?.n, 21);
  ok(store.setSubscriptions({ ...group, requestId: 'restore-api', topics: ['api', 'model'] }));
  assert.deepEqual(list().map(item => item.id), originalIds);
  ok(store.dismissProposal({ ...scope, id: originalIds[0], expectedStateRevision: revision() }));
  assert.deepEqual(list().map(item => item.id), [...originalIds.slice(1), visible.id]);
});

test('an agent cannot downgrade the risk of a critical base revision', t => {
  const { store, event, list } = setup(t);
  ok(store.publishRevision({ ...original, requestId: 'critical', baseSeq: 3, risk: 'critical' }));
  assert.equal(ok(store.submitProposal({ ...event, proposal: { ...proposal, risk: 'normal' } })).data, true);
  assert.equal(list()[0].risk, 'critical');
});

test('only the owning worker can submit and re-opening requires fresh consent without losing event markers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'extensor-private-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worker = join(process.cwd(), 'dist', 'collaboration-worker.cjs');
  const first = new CollaborationWorkerClient(worker);
  const second = new CollaborationWorkerClient(worker);
  try {
    const a = ok(await first.open(root, projectId)).data;
    const b = ok(await second.open(root, projectId)).data;
    const joined = ok(await a.mutate('joinHistory', { ...scope, source, groupId: 'g', newGroupName: 'Vision',
      name: 'Tester', role: 'Test', topics: ['model'], expectedStateRevision: 0 }));
    const bound = ok(await a.mutate('bindSession', { sessionId: 's', source, expectedStateRevision: joined.stateRevision }));
    const binding = ok(await a.query('getBinding', { sessionId: 's' })).data;
    assert.ok(binding);
    const channel = { bindingId: binding.id, owner: 'first' };
    ok(await a.mutate('pull', { ...connect, ...channel, proposalGrant: grant(bound.stateRevision) }));
    const head = ok(await a.mutate('publishRevision', { ...original, expectedStateRevision: bound.stateRevision }));
    const event = { ...channel, membershipId: 'm', eventId: 'toolu_event', expiresAtMs: Date.now() + 60_000, proposal };
    const extra = { ...event, actor: 'do-not-echo' };
    const denied = await a.mutate('submitProposal', extra);
    assert.ok(!denied.ok && denied.code === 'INVALID_INPUT' && !denied.message.includes(extra.actor));
    const [owner, other] = await Promise.all([a.mutate('submitProposal', event), b.mutate('submitProposal', event)]);
    assert.equal(ok(owner).data, true);
    assert.equal(ok(other).data, false);
    assert.equal(ok(owner).stateRevision, head.stateRevision);
    assert.equal(ok(other).stateRevision, head.stateRevision);
    await first.close();
    const next = ok(await first.open(root, projectId)).data;
    assert.equal(ok(await next.mutate('submitProposal', event)).data, false);
    const fresh = { ...event, eventId: 'toolu_fresh', proposal: { ...proposal, after: 'new text' } };
    assert.equal(ok(await next.mutate('submitProposal', fresh)).data, false);
    const successor = { ...channel, owner: 'next' };
    ok(await next.mutate('pull', { ...connect, ...successor, proposalGrant: grant(head.stateRevision) }));
    assert.equal(ok(await b.mutate('submitProposal', event)).data, false);
    const replay = { ...event, ...successor };
    assert.equal(ok(await next.mutate('submitProposal', replay)).data, true);
    const pending = ok(await next.query('listProposals', scope));
    assert.equal(pending.data.length, 1);
    assert.equal(pending.data[0].baseSeq, 1);
    const dismiss = { ...scope, id: pending.data[0].id, expectedStateRevision: pending.stateRevision };
    assert.equal(ok(await next.mutate('dismissProposal', dismiss)).data, true);
    await first.close();
    const restored = ok(await first.open(root, projectId)).data;
    ok(await restored.mutate('pull', { ...connect, ...successor, proposalGrant: grant(head.stateRevision) }));
    assert.equal(ok(await restored.mutate('submitProposal', replay)).data, false);
    assert.deepEqual(ok(await restored.query('listProposals', scope)).data, []);
  } finally {
    await Promise.all([first.dispose(), second.dispose()]);
  }
});
