import type {
  AccessDecision,
  AccessFacts,
  DeliveryAction,
  ReceiveMode,
  Risk
} from './types';
import { isRevisionDeliverable } from './revisions';

const denied = Object.freeze({ allowed: false, code: 'NOT_ACCESSIBLE' } as const);

export function authorizeAccess(facts: AccessFacts): AccessDecision {
  if (facts.trusted !== true) return { allowed: false, code: 'UNTRUSTED' };
  if (facts.projectMatches !== true) {
    return { allowed: false, code: 'PROJECT_MISMATCH' };
  }

  if (facts.scope !== 'private' && (facts.scope !== 'shared' || facts.groupMatches !== true)) {
    return denied;
  }
  if (facts.actor === 'manager') {
    return facts.purpose === 'manage-preview' ? { allowed: true } : denied;
  }

  const { purpose, permissions } = facts;
  if (
    facts.actor !== 'member' || facts.bindingMatches !== true ||
    (facts.mode !== 'auto' && facts.mode !== 'confirm') ||
    (purpose !== 'target-context' && purpose !== 'restore' && purpose !== 'summary') ||
    !Array.isArray(permissions?.global) || !permissions.global.includes(purpose)
  ) return denied;
  for (const limit of [permissions.project, permissions.group, permissions.session]) {
    if (limit !== undefined && (!Array.isArray(limit) || !limit.includes(purpose))) return denied;
  }

  if (facts.scope === 'private') {
    return facts.ownerMatches === true ? { allowed: true } : denied;
  }
  if (
    facts.membershipActive !== true || facts.subscribed !== true ||
    !isRevisionDeliverable(facts.revisionStatus) ||
    (facts.risk !== 'normal' && facts.risk !== 'critical') ||
    (requiresApproval(facts.mode, facts.risk) && facts.approval !== 'approved')
  ) return denied;

  if (purpose === 'restore' && facts.isAuthor !== true && facts.wasReceived !== true) {
    return { allowed: false, code: 'NOT_RECEIVED' };
  }
  return { allowed: true };
}

export function requiresApproval(mode: ReceiveMode, risk: Risk): boolean {
  return mode === 'confirm' || risk === 'critical';
}

export interface DeliveryFacts {
  mode: ReceiveMode;
  risk: Risk;
  hasAutoChannel: boolean;
  approval: 'pending' | 'approved';
}

export function decideDelivery(facts: DeliveryFacts): DeliveryAction {
  if (facts.mode === 'paused') return 'paused';
  if (facts.approval !== 'approved' && requiresApproval(facts.mode, facts.risk)) {
    return 'confirm';
  }
  if (!facts.hasAutoChannel) return 'manual';
  return 'auto';
}
