import { createHash } from 'node:crypto';
import type { Risk } from './types';
import { defuseHostTriggers, privateText } from './redaction';
import { revisionFields, revisionTopics } from './revision-fields';

export const proposalLifetimeMs = 15 * 60_000;

// A receipt identifies an authenticated submission attempt, not whether a row exists.
// The terminal owner is a fresh host-issued nonce. Never return the storage ID.
export function draftReference(owner: string, eventId: string): string {
  return createHash('sha256').update(JSON.stringify(['draft-v1', owner, eventId])).digest('hex').slice(0, 32);
}

// Even a "confirmed" decision still needs human review.
export interface RuleProposal {
  decision: 'confirmed';
  operation?: 'create' | 'update' | 'extend' | 'withdraw';
  condition?: string;
  sourcePlan?: string;
  subject: string;
  topic: string;
  title: string;
  before?: string;
  after?: string;
  evidence: string;
  risk: Risk;
}

export type DraftAction = Omit<RuleProposal, 'operation' | 'before' | 'sourcePlan'> & {
  operation: 'revise' | 'retract';
  draftRef: string;
  before?: never;
  sourcePlan?: never;
};

export type ProposalInput = RuleProposal | DraftAction;

export interface PrivateProposal extends RuleProposal {
  id: string;
  baseSeq: number | null;
  planMatched?: true;
  similarTitle?: true;
  compareWithOthers?: true;
  sameTurn?: true;
  createdAtMs: number;
  requiresSeqs: number[];
  stale: boolean;
  /** Derived from a local Codex user turn, never supplied by a tool. */
  detected?: true;
}

const allowed = (values: readonly string[]) => ({ type: 'string', enum: values });
const line = (maxLength: number, description: string) => ({ type: 'string', minLength: 1, maxLength, description });
const properties = {
  decision: allowed(['confirmed']),
  subject: line(revisionFields.subject, 'Agreement key, e.g. model.box. Suggest a key for create'),
  topic: allowed(revisionTopics),
  title: line(revisionFields.title, 'Short description of the change'),
  before: line(240, 'Exact active value. Omit for create, revise and retract'),
  after: line(240, 'New value or addition. Omit for withdraw and retract'),
  evidence: line(160, 'Short reference to the explicit decision in this session. Never include chat logs or secrets.'),
  risk: allowed(['normal', 'critical']),
  operation: allowed(['create', 'update', 'extend', 'withdraw', 'revise', 'retract']),
  draftRef: { ...line(32, 'For revise/retract only. Use the latest draftRef for this exact draft on this connection'),
    pattern: '^[a-f0-9]{32}$' },
  condition: line(128, 'Applicability, e.g. v2 only. Never drop a restriction'),
  sourcePlan: line(36, 'planId from this connection’s get_context covering this key, if available. Omit for create, revise and retract')
} satisfies Record<keyof ProposalInput | 'draftRef', object>;

export const proposalSchema = {
  type: 'object', properties, required: ['decision', 'subject', 'topic', 'title', 'risk', 'evidence'], additionalProperties: false
};

export function isProposalInput(input: unknown): input is ProposalInput {
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype) return false;
  if (Reflect.ownKeys(input).some(key => !Object.hasOwn(properties, key))) return false;
  for (const [key, spec] of Object.entries(properties)) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field && !proposalSchema.required.includes(key)) continue;
    if (!field?.enumerable || typeof field.value !== 'string') return false;
    const value: string = field.value;
    if (key === 'draftRef') {
      if (!/^[a-f0-9]{32}$/.test(value)) return false;
    } else if ('enum' in spec) {
      if (!spec.enum.includes(value)) return false;
    } else if (!value || value.length > spec.maxLength || value !== value.trim().normalize('NFC') ||
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029\uD800-\uDFFF]/u.test(value) ||
        /(?:\b[a-z][a-z0-9+.-]*:\/\/|[A-Za-z]:[\\/]|\\\\|(?:^|\s)\/(?:home|Users|root)\/|-----BEGIN\b|<\s*\/?\s*extensor-context\b)/i.test(value) ||
        defuseHostTriggers(value) !== value || privateText(value) !== value) return false;
  }
  const item = input as ProposalInput;
  if (item.operation === 'revise' || item.operation === 'retract') {
    return Object.hasOwn(item, 'draftRef') && !item.before && !item.sourcePlan &&
      (item.operation === 'retract' ? !item.after : !!item.after);
  }
  if (Object.hasOwn(item, 'draftRef')) return false;
  if (item.operation === 'create') return !item.before && !!item.after && !item.sourcePlan;
  if (!item.before || (item.sourcePlan &&
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(item.sourcePlan))) return false;
  if (item.operation === 'withdraw') return !item.after;
  return !!item.after && item.before !== item.after;
}
