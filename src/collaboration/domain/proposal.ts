import type { Risk } from './types';
import { defuseHostTriggers, privateText } from './redaction';
import { revisionFields, revisionTopics } from './revision-fields';

export const proposalLifetimeMs = 15 * 60_000;

// All fields here are claims from the tool. No caller-supplied authority, provenance
// or revision numbers. Even a "confirmed" decision still needs a human to review it.
export interface ProposalInput {
  decision: 'confirmed';
  subject: string;
  topic: string;
  title: string;
  before: string;
  after: string;
  evidence: string;
  risk: Risk;
}

export interface PrivateProposal extends ProposalInput {
  id: string;
  baseSeq: number;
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
  subject: line(revisionFields.subject, 'Existing agreement key, e.g. model.box'),
  topic: allowed(revisionTopics),
  title: line(revisionFields.title, 'Short description of the change'),
  before: line(240, 'Previous value'),
  after: line(240, 'Decided replacement value'),
  evidence: line(160, 'Short reference to the explicit decision in this session. Never include chat logs or secrets.'),
  risk: allowed(['normal', 'critical'])
} satisfies Record<keyof ProposalInput, object>;

export const proposalSchema = {
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false
};

export function isProposalInput(input: unknown): input is ProposalInput {
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).length !== proposalSchema.required.length) return false;
  for (const [key, spec] of Object.entries(properties)) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field?.enumerable || typeof field.value !== 'string') return false;
    const value: string = field.value;
    if ('enum' in spec) {
      if (!spec.enum.includes(value)) return false;
    } else if (!value || value.length > spec.maxLength || value !== value.trim().normalize('NFC') ||
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029\uD800-\uDFFF]/u.test(value) ||
        /(?:\b[a-z][a-z0-9+.-]*:\/\/|[A-Za-z]:[\\/]|\\\\|(?:^|\s)\/(?:home|Users|root)\/|-----BEGIN\b|<\s*\/?\s*extensor-context\b)/i.test(value) ||
        defuseHostTriggers(value) !== value || privateText(value) !== value) return false;
  }
  const item = input as ProposalInput;
  return item.before !== item.after;
}
