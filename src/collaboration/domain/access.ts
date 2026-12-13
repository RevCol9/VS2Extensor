import type {
  AccessDecision,
  AccessFacts,
  DeliveryAction,
  ReceiveMode,
  Risk
} from './types';

export function authorizeAccess(facts: AccessFacts): AccessDecision {
  if (!facts.trusted) return { allowed: false, code: 'UNTRUSTED' };
  if (!facts.projectMatches) {
    return { allowed: false, code: 'PROJECT_MISMATCH' };
  }

  if (facts.actor === 'manager') {
    return facts.purpose === 'manage-preview'
      ? { allowed: true }
      : { allowed: false, code: 'NOT_ACCESSIBLE' };
  }

  if (
    !facts.groupMatches ||
    !facts.membershipActive ||
    !facts.subscribed ||
    facts.revisionStatus !== 'active'
  ) {
    return { allowed: false, code: 'NOT_ACCESSIBLE' };
  }
  if (facts.purpose === 'restore' && !facts.wasReceived) {
    return { allowed: false, code: 'NOT_RECEIVED' };
  }
  return { allowed: true };
}

export interface DeliveryFacts {
  mode: ReceiveMode;
  risk: Risk;
  hasAutoChannel: boolean;
  approval: 'pending' | 'approved';
}

export function decideDelivery(facts: DeliveryFacts): DeliveryAction {
  if (facts.mode === 'paused') return 'paused';
  if (
    facts.approval === 'pending' &&
    (facts.risk === 'critical' || facts.mode === 'confirm')
  ) {
    return 'confirm';
  }
  if (!facts.hasAutoChannel) return 'manual';
  return 'auto';
}
