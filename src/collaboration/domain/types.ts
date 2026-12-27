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
  requiresSeqs?: readonly number[];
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

export type SettingSource = 'global' | 'project' | 'group' | 'session';
type MemberPurpose = Exclude<AccessPurpose, 'manage-preview'>;

// A host grant applies to one verified binding. More specific scopes can only narrow it.
export type AccessPermissions = {
  global: readonly MemberPurpose[];
} & Partial<Record<Exclude<SettingSource, 'global'>, readonly MemberPurpose[]>>;

interface AccessRequest {
  trusted: boolean;
  projectMatches: boolean;
  purpose: AccessPurpose;
}

interface MemberRead extends AccessRequest {
  actor: 'member';
  bindingMatches: boolean;
  permissions: AccessPermissions;
  mode: ReceiveMode;
}

interface SharedRead extends MemberRead {
  scope: 'shared';
  groupMatches: boolean;
  membershipActive: boolean;
  subscribed: boolean;
  revisionStatus: RevisionStatus;
  risk: Risk;
  approval: 'pending' | 'approved';
  isAuthor: boolean;
  wasReceived: boolean;
}

export type AccessFacts =
  | (AccessRequest & { actor: 'manager' } & (
    | { scope: 'private' }
    | { scope: 'shared'; groupMatches: boolean }
  ))
  | (MemberRead & { scope: 'private'; ownerMatches: boolean })
  | SharedRead;

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; code: AccessDeniedCode };

export type DeliveryAction = 'auto' | 'manual' | 'confirm' | 'paused';
