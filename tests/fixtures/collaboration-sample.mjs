/** @typedef {import('../../src/collaboration/domain/types').Membership} Membership */
/** @typedef {import('../../src/collaboration/domain/types').Receipt} Receipt */
/** @typedef {import('../../src/collaboration/domain/types').Revision} Revision */
/** @typedef {import('../../src/collaboration/domain/types').Session} Session */
/** @typedef {import('../../src/collaboration/domain/types').Subscription} Subscription */

export function createSampleA() {
  /** @type {Session[]} */
  const sessions = [
    { id: 'session-a', agent: 'antigravity', name: 'Algorithm', role: 'Research', mode: 'auto' },
    { id: 'session-b', agent: 'codex', name: 'Backend', role: 'Engineering', mode: 'auto' },
    { id: 'session-c', agent: 'claude-code', name: 'Review', role: 'Testing', mode: 'auto' },
    { id: 'session-d', agent: 'antigravity', name: 'Independent', role: 'Architecture', mode: 'auto' },
    { id: 'session-e', agent: 'gemini-cli', name: 'Data', role: 'Data', mode: 'auto' },
    { id: 'session-dup-1', agent: 'antigravity', name: 'Same display name', role: 'Research', mode: 'auto' },
    { id: 'session-dup-2', agent: 'antigravity', name: 'Same display name', role: 'Engineering', mode: 'auto' }
  ];

  /** @type {Membership[]} */
  const memberships = [
    { id: 'member-a', groupId: 'group-main', sessionId: 'session-a', joinedAtMs: 1 },
    { id: 'member-b', groupId: 'group-main', sessionId: 'session-b', joinedAtMs: 1 },
    { id: 'member-c', groupId: 'group-main', sessionId: 'session-c', joinedAtMs: 1 },
    { id: 'member-e', groupId: 'group-data', sessionId: 'session-e', joinedAtMs: 1 }
  ];

  /** @type {Subscription[]} */
  const subscriptions = [
    ...['model', 'api', 'test'].map(topic => ({ groupId: 'group-main', membershipId: 'member-a', topic })),
    ...['model', 'api', 'implementation'].map(topic => ({ groupId: 'group-main', membershipId: 'member-b', topic })),
    ...['model', 'api', 'implementation', 'test'].map(topic => ({ groupId: 'group-main', membershipId: 'member-c', topic })),
    { groupId: 'group-data', membershipId: 'member-e', topic: 'data' }
  ];

  /** @type {Revision[]} */
  const revisions = [
    {
      groupId: 'group-main',
      seq: 25,
      subject: 'model.input',
      authorMembershipId: 'member-a',
      topic: 'model',
      title: 'Unified input size',
      body: 'Use a 640 by 640 input.',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 25
    },
    {
      groupId: 'group-main',
      seq: 26,
      subject: 'api.response',
      authorMembershipId: 'member-b',
      topic: 'api',
      title: 'Fixed response fields',
      body: 'Keep request_id, labels, and scores.',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 26
    },
    {
      groupId: 'group-main',
      seq: 27,
      subject: 'postprocess.threshold',
      authorMembershipId: 'member-b',
      topic: 'implementation',
      title: 'Configurable thresholds',
      body: 'Read each class threshold from configuration.',
      risk: 'normal',
      status: 'active',
      publishedAtMs: 27
    },
    {
      groupId: 'group-main',
      seq: 28,
      subject: 'model.output',
      authorMembershipId: 'member-a',
      topic: 'model',
      title: 'Multi-label output',
      body: 'Change output shape from [B, 1] to [B, 8].',
      risk: 'critical',
      status: 'active',
      publishedAtMs: 28
    }
  ];

  /** @type {Receipt[]} */
  const receipts = [
    { groupId: 'group-main', membershipId: 'member-b', seq: 25, receivedAtMs: 30 },
    { groupId: 'group-main', membershipId: 'member-c', seq: 25, receivedAtMs: 30 },
    { groupId: 'group-main', membershipId: 'member-a', seq: 26, receivedAtMs: 31 },
    { groupId: 'group-main', membershipId: 'member-c', seq: 26, receivedAtMs: 31 }
  ];

  return {
    groups: ['group-main', 'group-data'],
    sessions,
    memberships,
    subscriptions,
    revisions,
    receipts
  };
}
