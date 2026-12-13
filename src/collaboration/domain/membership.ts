import type { Membership } from './types';

export interface JoinMembershipInput {
  groupExists: boolean;
  sessionId: string;
  groupId: string;
  membershipId: string;
  joinedAtMs: number;
}

export type MembershipError =
  | 'GROUP_NOT_FOUND'
  | 'ALREADY_IN_GROUP'
  | 'MEMBERSHIP_ID_CONFLICT'
  | 'MEMBERSHIP_NOT_FOUND'
  | 'MEMBERSHIP_ALREADY_LEFT'
  | 'INVALID_TIME'
  | 'SAME_GROUP';

export type JoinMembershipResult =
  | { ok: true; membership: Membership }
  | { ok: false; code: MembershipError };

export type LeaveMembershipResult =
  | { ok: true; membership: Membership }
  | { ok: false; code: MembershipError };

export interface SwitchMembershipInput {
  targetGroupExists: boolean;
  membershipId: string;
  targetGroupId: string;
  newMembershipId: string;
  leftAtMs: number;
  joinedAtMs: number;
}

export type SwitchMembershipResult =
  | { ok: true; left: Membership; joined: Membership }
  | { ok: false; code: MembershipError };

export function joinMembership(
  input: JoinMembershipInput,
  existing: readonly Membership[]
): JoinMembershipResult {
  if (!input.groupExists) return { ok: false, code: 'GROUP_NOT_FOUND' };
  if (!isTimestamp(input.joinedAtMs)) return { ok: false, code: 'INVALID_TIME' };
  if (existing.some(membership => membership.id === input.membershipId)) {
    return { ok: false, code: 'MEMBERSHIP_ID_CONFLICT' };
  }
  if (existing.some(membership =>
    membership.sessionId === input.sessionId && membership.leftAtMs === undefined
  )) {
    return { ok: false, code: 'ALREADY_IN_GROUP' };
  }

  return {
    ok: true,
    membership: {
      id: input.membershipId,
      groupId: input.groupId,
      sessionId: input.sessionId,
      joinedAtMs: input.joinedAtMs
    }
  };
}

export function leaveMembership(
  existing: readonly Membership[],
  membershipId: string,
  leftAtMs: number
): LeaveMembershipResult {
  const membership = existing.find(item => item.id === membershipId);
  if (!membership) return { ok: false, code: 'MEMBERSHIP_NOT_FOUND' };
  if (membership.leftAtMs !== undefined) {
    return { ok: false, code: 'MEMBERSHIP_ALREADY_LEFT' };
  }
  if (!isTimestamp(leftAtMs) || leftAtMs < membership.joinedAtMs) {
    return { ok: false, code: 'INVALID_TIME' };
  }
  return { ok: true, membership: { ...membership, leftAtMs } };
}

export function validateGroupSwitch(
  current: Pick<Membership, 'groupId' | 'joinedAtMs'>,
  input: Pick<SwitchMembershipInput, 'targetGroupId' | 'leftAtMs' | 'joinedAtMs'>
): 'SAME_GROUP' | 'INVALID_TIME' | undefined {
  if (current.groupId === input.targetGroupId) return 'SAME_GROUP';
  if (
    !isTimestamp(input.leftAtMs) ||
    !isTimestamp(input.joinedAtMs) ||
    input.leftAtMs < current.joinedAtMs ||
    input.joinedAtMs < input.leftAtMs
  ) return 'INVALID_TIME';
}

export function switchMembership(
  input: SwitchMembershipInput,
  existing: readonly Membership[]
): SwitchMembershipResult {
  if (!input.targetGroupExists) return { ok: false, code: 'GROUP_NOT_FOUND' };

  const current = existing.find(item => item.id === input.membershipId);
  if (!current) return { ok: false, code: 'MEMBERSHIP_NOT_FOUND' };
  if (current.leftAtMs !== undefined) {
    return { ok: false, code: 'MEMBERSHIP_ALREADY_LEFT' };
  }
  const error = validateGroupSwitch(current, input);
  if (error) return { ok: false, code: error };
  if (existing.some(item => item.id === input.newMembershipId)) {
    return { ok: false, code: 'MEMBERSHIP_ID_CONFLICT' };
  }

  return {
    ok: true,
    left: { ...current, leftAtMs: input.leftAtMs },
    joined: {
      id: input.newMembershipId,
      groupId: input.targetGroupId,
      sessionId: current.sessionId,
      joinedAtMs: input.joinedAtMs
    }
  };
}

function isTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
