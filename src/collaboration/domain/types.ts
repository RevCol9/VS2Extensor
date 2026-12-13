export type Risk = 'normal' | 'critical';
export type ReceiveMode = 'confirm' | 'auto' | 'paused';
export type RevisionStatus = 'active' | 'review' | 'replaced' | 'withdrawn';

export interface Session {
  id: string;
  agent: string;
  name: string;
  role: string;
  mode: ReceiveMode;
}

export interface Membership {
  id: string;
  groupId: string;
  sessionId: string;
  joinedAtMs: number;
  leftAtMs?: number;
}

export interface Subscription {
  groupId: string;
  membershipId: string;
  topic: string;
}

export interface Revision {
  groupId: string;
  seq: number;
  subject: string;
  baseSeq?: number;
  authorMembershipId?: string;
  topic: string;
  title: string;
  body: string;
  risk: Risk;
  status: RevisionStatus;
  publishedAtMs: number;
}

export interface Receipt {
  groupId: string;
  membershipId: string;
  seq: number;
  receivedAtMs: number;
}

export type AccessPurpose =
  | 'manage-preview'
  | 'target-context'
  | 'restore'
  | 'summary';

export type AccessDeniedCode =
  | 'UNTRUSTED'
  | 'PROJECT_MISMATCH'
  | 'NOT_ACCESSIBLE'
  | 'NOT_RECEIVED';

export interface AccessFacts {
  trusted: boolean;
  projectMatches: boolean;
  groupMatches: boolean;
  actor: 'manager' | 'member';
  purpose: AccessPurpose;
  membershipActive: boolean;
  subscribed: boolean;
  revisionStatus: RevisionStatus;
  wasReceived: boolean;
}

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; code: AccessDeniedCode };

export type DeliveryAction = 'auto' | 'manual' | 'confirm' | 'paused';
