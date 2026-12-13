import type { RevisionStatus } from './types';

export interface RevisionSlot {
  seq: number;
  subject: string;
  status: RevisionStatus;
}

export interface RevisionIntent {
  seq: number;
  subject: string;
  baseSeq?: number;
  status: 'active' | 'review';
}

export type RevisionValidationResult =
  | { ok: true }
  | {
    ok: false;
    code:
      | 'INVALID_SEQUENCE'
      | 'BASE_REQUIRED'
      | 'BASE_MISSING'
      | 'BASE_MISMATCH'
      | 'SEQUENCE_NOT_ADVANCING'
      | 'SUBJECT_MISMATCH';
  };

export type RevisionTransition =
  | 'approve'
  | 'withdraw'
  | 'replace';

export type RevisionTransitionResult =
  | { ok: true; status: RevisionStatus }
  | { ok: false; code: 'TERMINAL_STATUS' | 'INVALID_TRANSITION' };

export function validateRevisionIntent(
  intent: RevisionIntent,
  current: RevisionSlot | undefined
): RevisionValidationResult {
  if (!Number.isSafeInteger(intent.seq) || intent.seq <= 0) {
    return { ok: false, code: 'INVALID_SEQUENCE' };
  }
  if (!current) {
    return intent.baseSeq === undefined
      ? { ok: true }
      : { ok: false, code: 'BASE_MISSING' };
  }
  if (current.subject !== intent.subject) {
    return { ok: false, code: 'SUBJECT_MISMATCH' };
  }
  if (intent.baseSeq === undefined) {
    return { ok: false, code: 'BASE_REQUIRED' };
  }
  if (intent.baseSeq !== current.seq) {
    return { ok: false, code: 'BASE_MISMATCH' };
  }
  if (intent.seq <= current.seq) {
    return { ok: false, code: 'SEQUENCE_NOT_ADVANCING' };
  }
  return { ok: true };
}

export function isRevisionDeliverable(status: RevisionStatus): boolean {
  return status === 'active';
}

export function transitionRevisionStatus(
  current: RevisionStatus,
  transition: RevisionTransition
): RevisionTransitionResult {
  if (current === 'replaced' || current === 'withdrawn') {
    return { ok: false, code: 'TERMINAL_STATUS' };
  }
  if (transition === 'withdraw') {
    return { ok: true, status: 'withdrawn' };
  }
  if (transition === 'replace') {
    return { ok: true, status: 'replaced' };
  }
  if (current === 'review') {
    return { ok: true, status: 'active' };
  }
  return { ok: false, code: 'INVALID_TRANSITION' };
}
