import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeAccess,
  decideDelivery,
  isRevisionDeliverable,
  joinMembership,
  leaveMembership,
  projectInbox,
  projectGroupInbox,
  resolveReceiveMode,
  resolveProjectIdentity,
  switchMembership,
  transitionRevisionStatus,
  validateRevisionIntent
} from '../src/collaboration/domain/index';
import { createSampleA } from './fixtures/collaboration-sample.mjs';
import { limits } from '../src/collaboration/storage/validation';

/** @typedef {import('../src/collaboration/domain/types').AccessFacts} AccessFacts */
/** @typedef {import('../src/collaboration/domain/access').DeliveryFacts} DeliveryFacts */
/** @typedef {import('../src/collaboration/domain/types').DeliveryAction} DeliveryAction */
/** @typedef {import('../src/collaboration/domain/inbox').InboxCounts} InboxCounts */
/** @typedef {import('../src/collaboration/domain/types').Membership} Membership */
/** @typedef {import('../src/collaboration/domain/types').Revision} Revision */
/** @typedef {import('../src/collaboration/domain/types').Session} Session */
/** @typedef {import('../src/collaboration/domain/types').Subscription} Subscription */

test('builds stable project identities from an environment and canonical root', () => {
  const first = resolveProjectIdentity({
    environmentId: 'local',
    rootPath: 'D:\\NIII\\Extensor\\',
    platform: 'win32'
  });
  const second = resolveProjectIdentity({
    environmentId: 'local',
    rootPath: 'd:/niii/extensor',
    platform: 'win32'
  });

  assert.equal(first.ok, true);
  assert.deepEqual(first, second);
  if (!first.ok) assert.fail('identity should be valid');
  assert.match(first.projectId, /^[a-f0-9]{64}$/);

  assert.notDeepEqual(
    first,
    resolveProjectIdentity({
      environmentId: 'ssh:build-host',
      rootPath: 'D:\\NIII\\Extensor',
      platform: 'win32'
    })
  );
  assert.notDeepEqual(
    first,
    resolveProjectIdentity({
      environmentId: 'local',
      rootPath: 'D:\\NIII\\extensor-worktree',
      platform: 'win32'
    })
  );
  assert.deepEqual(
    resolveProjectIdentity({
      environmentId: 'local',
      rootPath: 'relative/path',
      platform: 'win32'
    }),
    { ok: false, code: 'INVALID_PROJECT_ROOT' }
  );
});

test('keeps literal backslashes and trailing spaces distinct in POSIX project roots', () => {
  /** @param {string} rootPath */
  const identity = rootPath => resolveProjectIdentity({
    environmentId: 'ssh:build', platform: 'posix', rootPath
  });
  assert.notDeepEqual(identity('/work/a\\b'), identity('/work/a/b'));
  assert.notDeepEqual(identity('/work/a '), identity('/work/a'));
  assert.deepEqual(identity('/work//a/'), identity('/work/a'));
});

test('supports join, leave, and atomic switching with new membership identities', () => {
  const sample = createSampleA();
  assert.deepEqual(
    joinMembership({
      groupExists: true,
      sessionId: 'session-a',
      groupId: 'group-data',
      membershipId: 'member-a2',
      joinedAtMs: 10
    }, sample.memberships),
    { ok: false, code: 'ALREADY_IN_GROUP' }
  );

  const joined = joinMembership({
    groupExists: true,
    sessionId: 'session-d',
    groupId: 'group-main',
    membershipId: 'member-d',
    joinedAtMs: 10
  }, sample.memberships);
  assert.equal(joined.ok, true);
  if (!joined.ok) assert.fail('independent session should join');

  const all = [...sample.memberships, joined.membership];
  const left = leaveMembership(all, joined.membership.id, 20);
  assert.equal(left.ok, true);
  if (!left.ok) assert.fail('membership should leave');
  assert.equal(left.membership.leftAtMs, 20);

  const switched = switchMembership({
    targetGroupExists: true,
    membershipId: 'member-c',
    targetGroupId: 'group-data',
    newMembershipId: 'member-c2',
    leftAtMs: 40,
    joinedAtMs: 40
  }, sample.memberships);
  assert.equal(switched.ok, true);
  if (!switched.ok) assert.fail('membership should switch');
  assert.equal(switched.left.leftAtMs, 40);
  assert.equal(switched.joined.id, 'member-c2');
  assert.equal(switched.joined.sessionId, switched.left.sessionId);

  assert.deepEqual(switchMembership({
    targetGroupExists: false,
    membershipId: 'member-c',
    targetGroupId: 'group-missing',
    newMembershipId: 'member-c3',
    leftAtMs: 40,
    joinedAtMs: 40
  }, sample.memberships), { ok: false, code: 'GROUP_NOT_FOUND' });
});

test('rejects switching to the same group or joining before leaving', () => {
  const { memberships } = createSampleA();
  const input = {
    targetGroupExists: true, membershipId: 'member-c', targetGroupId: 'group-data',
    newMembershipId: 'member-c2', leftAtMs: 40, joinedAtMs: 39
  };
  assert.deepEqual(switchMembership(input, memberships), { ok: false, code: 'INVALID_TIME' });
  assert.deepEqual(switchMembership({
    ...input, targetGroupId: 'group-main', joinedAtMs: 40
  }, memberships), { ok: false, code: 'SAME_GROUP' });
});

test('keeps same-name sessions distinct and rejects mismatched session membership', () => {
  const sample = createSampleA();
  const variants = sample.sessions.filter(session =>
    session.name === 'Same display name'
  );
  assert.equal(variants.length, 2);
  assert.notEqual(variants[0].id, variants[1].id);

  assert.deepEqual(projectInbox({
    membership: findMembership(sample.memberships, 'member-a'),
    session: findSession(sample.sessions, 'session-b'),
    subscriptions: sample.subscriptions,
    revisions: sample.revisions,
    receipts: sample.receipts
  }), { ok: false, code: 'SESSION_MISMATCH' });
});

test('validates current revision slots without merging adjacent subjects', () => {
  assert.deepEqual(validateRevisionIntent({
    seq: 27,
    subject: 'postprocess.threshold',
    status: 'active'
  }, undefined), { ok: true });

  assert.deepEqual(validateRevisionIntent({
    seq: 28,
    subject: 'model.output',
    status: 'active'
  }, {
    seq: 27,
    subject: 'postprocess.threshold',
    status: 'active'
  }), { ok: false, code: 'SUBJECT_MISMATCH' });

  assert.deepEqual(validateRevisionIntent({
    seq: 29,
    subject: 'model.output',
    status: 'active'
  }, {
    seq: 28,
    subject: 'model.output',
    status: 'review'
  }), { ok: false, code: 'BASE_REQUIRED' });

  assert.deepEqual(validateRevisionIntent({
    seq: 29,
    subject: 'model.output',
    baseSeq: 28,
    status: 'active'
  }, {
    seq: 28,
    subject: 'model.output',
    status: 'review'
  }), { ok: true });
  assert.deepEqual(validateRevisionIntent({
    seq: 30,
    subject: 'model.output',
    baseSeq: 28,
    status: 'active'
  }, {
    seq: 29,
    subject: 'model.output',
    status: 'active'
  }), { ok: false, code: 'BASE_MISMATCH' });
  assert.deepEqual(validateRevisionIntent({
    seq: 28,
    subject: 'model.output',
    baseSeq: 28,
    status: 'active'
  }, {
    seq: 28,
    subject: 'model.output',
    status: 'active'
  }), { ok: false, code: 'SEQUENCE_NOT_ADVANCING' });
  assert.equal(isRevisionDeliverable('review'), false);
  assert.equal(isRevisionDeliverable('withdrawn'), false);
});

test('applies only legal revision status transitions', () => {
  assert.deepEqual(transitionRevisionStatus('review', 'approve'), {
    ok: true,
    status: 'active'
  });
  assert.deepEqual(transitionRevisionStatus('active', 'replace'), {
    ok: true,
    status: 'replaced'
  });
  assert.deepEqual(transitionRevisionStatus('review', 'withdraw'), {
    ok: true,
    status: 'withdrawn'
  });
  assert.deepEqual(transitionRevisionStatus('active', 'approve'), {
    ok: false,
    code: 'INVALID_TRANSITION'
  });
  assert.deepEqual(transitionRevisionStatus('withdrawn', 'replace'), {
    ok: false,
    code: 'TERMINAL_STATUS'
  });
});

test('resolves receive mode from the most specific configured scope', () => {
  assert.deepEqual(resolveReceiveMode({}), {
    mode: 'confirm',
    source: 'default'
  });
  assert.deepEqual(resolveReceiveMode({
    global: 'confirm',
    project: 'auto',
    group: 'paused'
  }), { mode: 'paused', source: 'group' });
  assert.deepEqual(resolveReceiveMode({
    global: 'paused',
    project: 'auto',
    group: 'confirm',
    session: 'auto'
  }), { mode: 'auto', source: 'session' });
});

/** @returns {Extract<AccessFacts, { actor: 'member', scope: 'shared' }>} */
function sharedRead() {
  return {
    trusted: true,
    projectMatches: true,
    groupMatches: true,
    actor: 'member',
    scope: 'shared',
    bindingMatches: true,
    permissions: { global: ['target-context', 'restore'] },
    mode: 'auto',
    risk: 'normal',
    approval: 'pending',
    purpose: 'target-context',
    membershipActive: true,
    subscribed: true,
    revisionStatus: 'active',
    isAuthor: false,
    wasReceived: false
  };
}

test('applies one authorization policy to manager, target, and restore reads', () => {
  const facts = sharedRead();
  assert.deepEqual(authorizeAccess(facts), { allowed: true });
  assert.deepEqual(authorizeAccess({ ...facts, groupMatches: false }), {
    allowed: false,
    code: 'NOT_ACCESSIBLE'
  });
  assert.deepEqual(authorizeAccess({ ...facts, purpose: 'restore' }), {
    allowed: false,
    code: 'NOT_RECEIVED'
  });
  assert.deepEqual(authorizeAccess({
    ...facts,
    purpose: 'restore',
    wasReceived: true
  }), { allowed: true });
  assert.deepEqual(authorizeAccess({ ...facts, actor: 'manager', purpose: 'manage-preview' }),
    { allowed: true });
  assert.deepEqual(authorizeAccess({
    ...facts,
    actor: 'manager',
    purpose: 'target-context'
  }), { allowed: false, code: 'NOT_ACCESSIBLE' });
  assert.deepEqual(authorizeAccess({ ...facts, trusted: false }), {
    allowed: false,
    code: 'UNTRUSTED'
  });
});

test('restricts management to the selected project and group and private reads to the owner', () => {
  const facts = sharedRead();
  const denied = { allowed: false, code: 'NOT_ACCESSIBLE' };
  assert.deepEqual(authorizeAccess({ ...facts, purpose: 'manage-preview' }), denied);
  assert.deepEqual(authorizeAccess({
    ...facts, actor: 'manager', purpose: 'manage-preview', groupMatches: false
  }), denied);
  assert.deepEqual(authorizeAccess({
    ...facts, actor: 'manager', purpose: 'manage-preview', projectMatches: false
  }), { allowed: false, code: 'PROJECT_MISMATCH' });
  assert.deepEqual(authorizeAccess({ ...facts, scope: 'private', ownerMatches: false }), denied);
  assert.deepEqual(authorizeAccess({ ...facts, scope: 'private', ownerMatches: true }),
    { allowed: true });
  assert.deepEqual(authorizeAccess({
    trusted: true, projectMatches: true, actor: 'manager', scope: 'private', purpose: 'manage-preview'
  }), { allowed: true });
});

test('requires an explicit grant for each purpose and intersects all configured limits', () => {
  const facts = sharedRead();
  const denied = { allowed: false, code: 'NOT_ACCESSIBLE' };
  assert.deepEqual(authorizeAccess({ ...facts, purpose: 'summary' }), denied);
  assert.deepEqual(authorizeAccess({
    ...facts, purpose: 'summary', permissions: { global: ['summary'] }
  }), { allowed: true });
  for (const source of ['global', 'project', 'group', 'session']) {
    assert.deepEqual(authorizeAccess({
      ...facts, permissions: { global: ['target-context'], session: ['target-context'], [source]: [] }
    }), denied);
  }
});

test('rejects incomplete access facts before exposing any shared content', () => {
  for (const key of ['scope', 'groupMatches', 'bindingMatches', 'mode', 'risk', 'permissions']) {
    const facts = sharedRead();
    Reflect.deleteProperty(facts, key);
    assert.deepEqual(authorizeAccess(facts), { allowed: false, code: 'NOT_ACCESSIBLE' }, key);
  }
  /** @type {AccessFacts} */
  const manager = {
    trusted: true, projectMatches: true, actor: 'manager', purpose: 'manage-preview', scope: 'private'
  };
  Reflect.deleteProperty(manager, 'scope');
  assert.equal(authorizeAccess(manager).allowed, false);
});

test('approval and current eligibility also constrain restores by the original author', () => {
  const facts = sharedRead();
  /** @type {Array<Partial<ReturnType<typeof sharedRead>>>} */
  const blocks = [
    { bindingMatches: false }, { membershipActive: false }, { subscribed: false },
    { revisionStatus: 'review' }, { revisionStatus: 'replaced' }, { revisionStatus: 'withdrawn' },
    { mode: 'paused' }, { mode: 'confirm' }, { risk: 'critical' }
  ];
  for (const block of blocks) {
    assert.deepEqual(authorizeAccess({ ...facts, ...block, purpose: 'restore', isAuthor: true }),
      { allowed: false, code: 'NOT_ACCESSIBLE' });
  }
  assert.deepEqual(authorizeAccess({ ...facts, risk: 'critical', approval: 'approved' }),
    { allowed: true });
  assert.deepEqual(authorizeAccess({ ...facts, purpose: 'restore', isAuthor: true }),
    { allowed: true });
});

test('decides delivery across automatic, confirmation, paused, and manual cases', () => {
  /** @type {Array<[DeliveryFacts, DeliveryAction]>} */
  const cases = [
    [{ mode: 'auto', risk: 'normal', hasAutoChannel: true, approval: 'pending' }, 'auto'],
    [{ mode: 'auto', risk: 'critical', hasAutoChannel: true, approval: 'pending' }, 'confirm'],
    [{ mode: 'confirm', risk: 'normal', hasAutoChannel: true, approval: 'pending' }, 'confirm'],
    [{ mode: 'paused', risk: 'normal', hasAutoChannel: true, approval: 'approved' }, 'paused'],
    [{ mode: 'auto', risk: 'normal', hasAutoChannel: false, approval: 'pending' }, 'manual'],
    [{ mode: 'auto', risk: 'critical', hasAutoChannel: true, approval: 'approved' }, 'auto']
  ];

  for (const [facts, expected] of cases) {
    assert.equal(decideDelivery(facts), expected);
  }
});

test('projects sample A without treating author activity as receipts', () => {
  const sample = createSampleA();
  const result = projectGroupInbox({
    memberships: sample.memberships,
    sessions: sample.sessions,
    subscriptions: sample.subscriptions,
    revisions: sample.revisions,
    receipts: sample.receipts
  });
  assert.equal(result.ok, true);
  if (!result.ok) assert.fail('sample projection should be valid');
  const counts = sumCounts(result.projections.map(item => item.counts));

  assert.deepEqual(counts, {
    total: 7,
    received: 4,
    paused: 0,
    approval: 2,
    ready: 1
  });

  const c = result.projections.find(item => item.membershipId === 'member-c');
  assert.ok(c);
  assert.deepEqual(c.items.map(item => [item.seq, item.state]), [
    [28, 'approval'],
    [27, 'ready'],
    [26, 'received'],
    [25, 'received']
  ]);
  assert.equal(
    sample.memberships.some(membership => membership.sessionId === 'session-d'),
    false
  );
  const dataProjection = projectInbox({
    membership: findMembership(sample.memberships, 'member-e'),
    session: findSession(sample.sessions, 'session-e'),
    subscriptions: sample.subscriptions,
    revisions: sample.revisions,
    receipts: sample.receipts
  });
  assert.equal(dataProjection.ok, true);
  if (!dataProjection.ok) assert.fail('data projection should be valid');
  assert.equal(dataProjection.projection.counts.total, 0);
});

test('single and batch inboxes isolate titles and receipts when topic and sequence collide', () => {
  const sample = createSampleA();
  const membership = findMembership(sample.memberships, 'member-c');
  const session = findSession(sample.sessions, membership.sessionId);
  const expected = projectInbox({ ...sample, membership, session });
  sample.revisions.push({
    ...sample.revisions[0], groupId: 'group-data', authorMembershipId: 'member-e',
    title: 'Other group'
  });
  sample.receipts.push({
    groupId: 'group-data', membershipId: membership.id, seq: 27, receivedAtMs: 31
  });
  const single = projectInbox({ ...sample, membership, session });
  const batch = projectGroupInbox(sample);
  assert.deepEqual(single, expected);
  if (!single.ok || !batch.ok) assert.fail('inbox projection failed');
  assert.deepEqual(single.projection, batch.projections.find(item => item.membershipId === membership.id));
});

test('single and group projections check transitive prerequisites without changing receipts or pause state', () => {
  const sample = createSampleA();
  const membership = findMembership(sample.memberships, 'member-c');
  const session = findSession(sample.sessions, membership.sessionId);
  const [root, api, implementation, model] = sample.revisions;
  api.requiresSeqs = [root.seq];
  implementation.requiresSeqs = [api.seq];
  model.requiresSeqs = [implementation.seq, api.seq];
  sample.revisions.push({ ...root, groupId: 'group-data' });
  sample.revisions.reverse();
  const input = { ...sample, session, membership };
  const active = projectInbox(input);
  assert.ok(active.ok);
  assert.deepEqual(active.projection.counts, { total: 4, received: 2, paused: 0, approval: 1, ready: 1 });
  root.status = 'replaced';
  const single = projectInbox(input);
  const batch = projectGroupInbox(sample);
  assert.ok(single.ok && batch.ok);
  assert.deepEqual(single.projection, batch.projections.find(p => p.membershipId === membership.id));
  assert.deepEqual(sumCounts(batch.projections.map(p => p.counts)),
    { total: 5, received: 2, paused: 0, approval: 0, ready: 0, blocked: 3 });
  assert.deepEqual(single.projection.counts, { total: 3, received: 1, paused: 0, approval: 0, ready: 0, blocked: 2 });
  assert.deepEqual(single.projection.items.map(i => [i.seq, i.state]),
    [[28, 'blocked'], [27, 'blocked'], [26, 'received']]);
  const paused = projectInbox({ ...input, session: { ...session, mode: 'paused' } });
  assert.ok(paused.ok);
  assert.deepEqual(paused.projection.counts, { total: 3, received: 1, paused: 2, approval: 0, ready: 0 });
  root.status = 'active';
  root.authorMembershipId = membership.id;
  const restricted = projectInbox({ ...input, subscriptions: sample.subscriptions.filter(s => s.topic !== 'model') });
  assert.ok(restricted.ok);
  assert.deepEqual(restricted.projection.items.map(i => [i.seq, i.state]), [[27, 'blocked'], [26, 'received']]);
  const restored = projectInbox(input);
  assert.ok(restored.ok);
  assert.deepEqual(restored.projection.counts, { total: 3, received: 1, paused: 0, approval: 1, ready: 1 });
});

test('the handoff limit counts distinct ancestors and the dependent itself', () => {
  const sample = createSampleA();
  const membership = findMembership(sample.memberships, 'member-c');
  const session = findSession(sample.sessions, membership.sessionId);
  const revisions = Array.from({ length: limits.receipts + 1 }, (_, i) => ({
    ...sample.revisions[0], seq: i + 1, requiresSeqs: i > 1 ? [1, i] : i ? [1] : []
  }));
  const result = projectInbox({ ...sample, membership, session, revisions, receipts: [] });
  assert.ok(result.ok);
  assert.deepEqual(result.projection.items.slice(0, 2).map(i => i.state), ['blocked', 'ready']);
  assert.deepEqual(result.projection.counts,
    { total: revisions.length, received: 0, paused: 0, approval: 0, ready: limits.receipts, blocked: 1 });
});

test('preserves gaps when C receives v28 before v27 and ignores duplicate receipts', () => {
  const sample = createSampleA();
  sample.receipts.push({
    groupId: 'group-main',
    membershipId: 'member-c',
    seq: 28,
    receivedAtMs: 0
  });
  sample.receipts.push({
    groupId: 'group-main',
    membershipId: 'member-c',
    seq: 28,
    receivedAtMs: 33
  });

  let counts = countsFor(sample);
  assert.deepEqual(counts, {
    total: 7,
    received: 5,
    paused: 0,
    approval: 1,
    ready: 1
  });

  sample.receipts.push({
    groupId: 'group-main',
    membershipId: 'member-c',
    seq: 27,
    receivedAtMs: 34
  });
  counts = countsFor(sample);
  assert.deepEqual(counts, {
    total: 7,
    received: 6,
    paused: 0,
    approval: 1,
    ready: 0
  });
});

test('does not reuse old receipts after leaving and joining again', () => {
  const sample = createSampleA();
  const left = leaveMembership(sample.memberships, 'member-c', 40);
  assert.equal(left.ok, true);
  if (!left.ok) assert.fail('membership should leave');

  const joined = joinMembership({
    groupExists: true,
    sessionId: 'session-c',
    groupId: 'group-main',
    membershipId: 'member-c-new',
    joinedAtMs: 41
  }, sample.memberships.map(item =>
    item.id === left.membership.id ? left.membership : item
  ));
  assert.equal(joined.ok, true);
  if (!joined.ok) assert.fail('membership should rejoin with a new identity');

  const subscriptions = ['model', 'api', 'implementation', 'test']
    .map(topic => ({
      groupId: 'group-main',
      membershipId: joined.membership.id,
      topic
    }));
  const inbox = projectInbox({
    membership: joined.membership,
    session: findSession(sample.sessions, 'session-c'),
    subscriptions,
    revisions: sample.revisions,
    receipts: sample.receipts
  });

  assert.equal(inbox.ok, true);
  if (!inbox.ok) assert.fail('rejoined projection should be valid');
  assert.deepEqual(inbox.projection.counts, {
    total: 4,
    received: 0,
    paused: 0,
    approval: 1,
    ready: 3
  });
});

test('paused sessions retain pending items without marking them received', () => {
  const sample = createSampleA();
  const session = findSession(sample.sessions, 'session-c');
  const inbox = projectInbox({
    membership: findMembership(sample.memberships, 'member-c'),
    session: { ...session, mode: 'paused' },
    subscriptions: sample.subscriptions,
    revisions: sample.revisions,
    receipts: sample.receipts
  });

  assert.equal(inbox.ok, true);
  if (!inbox.ok) assert.fail('paused projection should be valid');
  assert.deepEqual(inbox.projection.counts, {
    total: 4,
    received: 2,
    paused: 2,
    approval: 0,
    ready: 0
  });
});

test('re-subscribing preserves existing receipts and ignores another group with the same member id', () => {
  const sample = createSampleA();
  const subscriptions = sample.subscriptions.filter(item =>
    item.membershipId !== 'member-c'
  );
  const withoutSubscription = projectInbox({
    membership: findMembership(sample.memberships, 'member-c'),
    session: findSession(sample.sessions, 'session-c'),
    subscriptions,
    revisions: sample.revisions,
    receipts: sample.receipts
  });
  assert.equal(withoutSubscription.ok, true);
  if (!withoutSubscription.ok) assert.fail('unsubscribed projection should be valid');
  assert.equal(withoutSubscription.projection.counts.total, 0);

  const resubscribed = projectInbox({
    membership: findMembership(sample.memberships, 'member-c'),
    session: findSession(sample.sessions, 'session-c'),
    subscriptions: [
      ...subscriptions.filter(item => item.membershipId !== 'member-c'),
      ...['model', 'api', 'implementation', 'test'].map(topic => ({
        groupId: 'group-main',
        membershipId: 'member-c',
        topic
      })),
      {
        groupId: 'group-data',
        membershipId: 'member-c',
        topic: 'data'
      }
    ],
    revisions: sample.revisions,
    receipts: sample.receipts
  });
  assert.equal(resubscribed.ok, true);
  if (!resubscribed.ok) assert.fail('resubscribed projection should be valid');
  assert.deepEqual(resubscribed.projection.counts, {
    total: 4,
    received: 2,
    paused: 0,
    approval: 1,
    ready: 1
  });
});

test('projects 100 members from one batch index', () => {
  /** @type {Session[]} */
  const sessions = [];
  /** @type {Membership[]} */
  const memberships = [];
  /** @type {Subscription[]} */
  const subscriptions = [];

  for (let index = 0; index < 100; index += 1) {
    const sessionId = `session-${index}`;
    const membershipId = `member-${index}`;
    sessions.push({
      id: sessionId,
      agent: 'codex',
      name: `Session ${index}`,
      role: 'Engineering',
      mode: 'auto'
    });
    memberships.push({
      id: membershipId,
      groupId: 'group-main',
      sessionId,
      joinedAtMs: 1
    });
    subscriptions.push({
      groupId: 'group-main',
      membershipId,
      topic: 'api'
    });
  }

  /** @type {Revision[]} */
  const revisions = [{
    groupId: 'group-main',
    seq: 1,
    subject: 'api.response',
    topic: 'api',
    title: 'Response contract',
    body: 'Keep the response fields stable.',
    risk: 'normal',
    status: 'active',
    publishedAtMs: 1
  }];
  const result = projectGroupInbox({
    memberships,
    sessions,
    subscriptions,
    revisions,
    receipts: []
  });

  assert.equal(result.ok, true);
  if (!result.ok) assert.fail('batch projection should be valid');
  assert.deepEqual(sumCounts(result.projections.map(item => item.counts)), {
    total: 100,
    received: 0,
    paused: 0,
    approval: 0,
    ready: 100
  });
});

/**
 * @param {readonly Session[]} sessions
 * @param {string} id
 */
function findSession(sessions, id) {
  const session = sessions.find(item => item.id === id);
  assert.ok(session);
  return session;
}

/**
 * @param {ReadonlyArray<{ id: string; groupId: string; sessionId: string; joinedAtMs: number; leftAtMs?: number }>} memberships
 * @param {string} id
 */
function findMembership(memberships, id) {
  const membership = memberships.find(item => item.id === id);
  assert.ok(membership);
  return membership;
}

/**
 * @param {readonly InboxCounts[]} counts
 * @returns {InboxCounts}
 */
function sumCounts(counts) {
  return counts.reduce((total, item) => ({
    total: total.total + item.total,
    received: total.received + item.received,
    paused: total.paused + item.paused,
    approval: total.approval + item.approval,
    ready: total.ready + item.ready,
    ...(total.blocked || item.blocked ? { blocked: (total.blocked ?? 0) + (item.blocked ?? 0) } : {})
  }), { total: 0, received: 0, paused: 0, approval: 0, ready: 0 });
}

/**
 * @param {ReturnType<typeof createSampleA>} sample
 * @returns {InboxCounts}
 */
function countsFor(sample) {
  return sumCounts(sample.memberships.flatMap(membership => {
    const result = projectInbox({
      membership,
      session: findSession(sample.sessions, membership.sessionId),
      subscriptions: sample.subscriptions,
      revisions: sample.revisions,
      receipts: sample.receipts
    });
    assert.equal(result.ok, true);
    return result.ok ? [result.projection.counts] : [];
  }));
}
