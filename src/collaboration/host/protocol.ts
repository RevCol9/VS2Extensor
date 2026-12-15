import {
  isNameCursor,
  isOpaqueId,
  isPageSize,
  isReceiveMode,
  isRisk,
  isSequence,
  isTimestamp,
  limits,
  normalizeSequences,
  normalizeTopics,
  type NameCursor
} from '../storage/validation';
import type { ReceiveMode, Risk } from '../domain/types';
import type {
  GroupOverviewPage,
  GroupRecord,
  InboxPage,
  MemberSummary,
  RevisionDetail,
  RevisionSummary,
  SessionDetail,
  SessionSummary
} from '../storage/types';

export const COLLAB_PROTOCOL_VERSION = 1;
const MAX_MESSAGE_BYTES = 64 * 1024;

export interface WorkspaceRootOption {
  id: string;
  label: string;
}

export type CollabErrorCode =
  | 'UNTRUSTED'
  | 'NO_PROJECT'
  | 'ROOT_SELECTION_REQUIRED'
  | 'INVALID_PROJECT_ROOT'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_BUSY'
  | 'STORAGE_IO'
  | 'SCHEMA_UNKNOWN'
  | 'SCHEMA_UNSUPPORTED'
  | 'PROJECT_MISMATCH'
  | 'INVALID_INPUT'
  | 'INVALID_VIEW'
  | 'NOT_FOUND'
  | 'NOT_AUTHORIZED'
  | 'CONFLICT'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INVALID_STATE'
  | 'PREVIEW_STALE'
  | 'COPY_FAILED'
  | 'WORKER_TIMEOUT'
  | 'WORKER_FAILED'
  | 'OUTCOME_UNKNOWN';

export interface CollabError {
  code: CollabErrorCode;
  message: string;
  outcome?: 'unknown';
  requestId?: string;
}

export interface CollabProjectContext {
  status: 'ready' | 'untrusted' | 'no_project' | 'select_root' | 'unavailable';
  roots: WorkspaceRootOption[];
  selectedRootId?: string;
  projectLabel?: string;
  error?: CollabError;
}

export interface CollabSnapshotData {
  context: CollabProjectContext;
  groups: GroupRecord[];
  nextGroupCursor?: NameCursor;
  independentSessions: SessionSummary[];
  nextIndependentCursor?: NameCursor;
  activeGroup?: GroupOverviewPage;
}

export interface CollabPreviewData {
  previewId: string;
  groupId: string;
  membershipId: string;
  targetName: string;
  targetRole: string;
  targetAgent: string;
  seqs: number[];
  digest: string;
  text: string;
  redactions: number;
  byteLength: number;
  expiresAtMs: number;
  stateRevision: number;
}

export interface CollabCopyData {
  copied: true;
  previewId: string;
  membershipId: string;
  seqs: number[];
}

export interface CollabConfirmReceiptData {
  groupId: string;
  membershipId: string;
  seqs: number[];
  replayed: boolean;
}

export interface CollabSessionDetailData {
  detail: SessionDetail;
  inbox?: InboxPage;
}

export interface CollabEnvelopeBase {
  protocol: 1;
  requestId: string;
  viewId: string;
  expectedStateRevision?: number;
}

export type CollabRequest =
  | (CollabEnvelopeBase & {
    type: 'collab.snapshot';
    payload: {
      groupId?: string;
      groupAfter?: NameCursor;
      memberAfter?: NameCursor;
      independentAfter?: NameCursor;
      limit?: number;
    };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.selectRoot';
    payload: { rootId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.listRevisions';
    payload: { groupId: string; beforeSeq?: number; limit?: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.getRevision';
    payload: { groupId: string; seq: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.getSession';
    payload: { sessionId: string; beforeSeq?: number; limit?: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.createGroup';
    payload: { name: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.createSession';
    payload: { agent: string; name: string; role: string; mode?: ReceiveMode };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.join';
    payload: { sessionId: string; groupId: string; topics: string[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.switchGroup';
    payload: { groupId: string; membershipId: string; targetGroupId: string; topics: string[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.leave';
    payload: { groupId: string; membershipId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.saveProfile';
    payload: {
      sessionId: string;
      groupId?: string;
      membershipId?: string;
      name?: string;
      role?: string;
      rules?: string;
      workNote?: string;
      fileLabel?: string | null;
      mode?: ReceiveMode;
      topics?: string[];
    };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.publish';
    payload: {
      groupId: string;
      sourceMemberId?: string;
      subject: string;
      baseSeq?: number;
      topic: string;
      title: string;
      body: string;
      risk: Risk;
    };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.withdraw';
    payload: { groupId: string; seq: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.deleteContent';
    payload: { groupId: string; seq: number };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.preview';
    payload: { groupId: string; membershipId: string; seqs: number[] };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.copy';
    payload: { previewId: string };
  })
  | (CollabEnvelopeBase & {
    type: 'collab.confirmReceipt';
    payload: { groupId: string; membershipId: string; seqs: number[] };
  });

export type CollabResponseData =
  | CollabSnapshotData
  | CollabSessionDetailData
  | CollabPreviewData
  | CollabCopyData
  | CollabConfirmReceiptData
  | { revisions: RevisionSummary[]; nextCursor?: number }
  | { revision: RevisionDetail }
  | { groupId: string }
  | { sessionId: string }
  | { groupId: string; membershipId: string }
  | { groupId: string; seq: number }
  | { members: MemberSummary[] }
  | null;

export type CollabResponseMessage =
  | {
    protocol: 1;
    type: 'collab.response';
    requestId: string;
    viewId: string;
    stateRevision: number;
    ok: true;
    data: CollabResponseData;
  }
  | {
    protocol: 1;
    type: 'collab.response';
    requestId: string;
    viewId: string;
    stateRevision: number;
    ok: false;
    error: CollabError;
  };

export interface CollabInitMessage {
  protocol: 1;
  type: 'collab.init';
  viewId: string;
  context: CollabProjectContext;
}

export type DecodeCollabResult =
  | { ok: true; request: CollabRequest }
  | { ok: false; requestId: string; viewId: string; error: CollabError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const set = new Set(allowed);
  return Object.keys(record).every(key => set.has(key));
}

function optionalString(value: unknown, maxLength: number): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= maxLength);
}

function requiredString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function optionalOpaqueId(value: unknown): value is string | undefined {
  return value === undefined || isOpaqueId(value);
}

function optionalCursor(value: unknown): value is NameCursor | undefined {
  return value === undefined || isNameCursor(value);
}

function optionalLimit(value: unknown): value is number | undefined {
  return value === undefined || isPageSize(value);
}

function optionalSeq(value: unknown): value is number | undefined {
  return value === undefined || isSequence(value);
}

function invalid(requestId: string, viewId: string, message: string): DecodeCollabResult {
  return { ok: false, requestId, viewId, error: { code: 'INVALID_INPUT', message } };
}

export function isCollabMessage(raw: unknown): boolean {
  return isRecord(raw) && typeof raw.type === 'string' && raw.type.startsWith('collab.');
}

export function decodeCollabRequest(raw: unknown): DecodeCollabResult {
  if (!isRecord(raw)) return invalid('', '', 'Collaboration message must be an object.');
  const requestId = isOpaqueId(raw.requestId) ? raw.requestId : '';
  const viewId = isOpaqueId(raw.viewId) ? raw.viewId : '';

  let serializedBytes = 0;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  } catch {
    return invalid(requestId, viewId, 'Collaboration message could not be serialized.');
  }
  if (serializedBytes > MAX_MESSAGE_BYTES) {
    return invalid(requestId, viewId, 'Collaboration message exceeds size limit.');
  }

  if (!hasOnlyKeys(raw, ['protocol', 'type', 'requestId', 'viewId', 'expectedStateRevision', 'payload'])) {
    return invalid(requestId, viewId, 'Collaboration envelope contains unknown fields.');
  }
  if (raw.protocol !== COLLAB_PROTOCOL_VERSION) {
    return invalid(requestId, viewId, 'Unsupported collaboration protocol version.');
  }
  if (!requestId || !viewId) {
    return invalid(requestId, viewId, 'Missing or invalid request or view identifier.');
  }
  if (raw.expectedStateRevision !== undefined && !isTimestamp(raw.expectedStateRevision)) {
    return invalid(requestId, viewId, 'Invalid expected state revision.');
  }
  if (!isRecord(raw.payload)) {
    return invalid(requestId, viewId, 'Collaboration payload must be an object.');
  }

  const envelope: CollabEnvelopeBase = {
    protocol: 1,
    requestId,
    viewId,
    ...(raw.expectedStateRevision === undefined
      ? {}
      : { expectedStateRevision: raw.expectedStateRevision })
  };
  const payload = raw.payload;

  switch (raw.type) {
    case 'collab.snapshot':
      if (!hasOnlyKeys(payload, ['groupId', 'groupAfter', 'memberAfter', 'independentAfter', 'limit']) ||
        !optionalOpaqueId(payload.groupId) || !optionalCursor(payload.groupAfter) ||
        !optionalCursor(payload.memberAfter) || !optionalCursor(payload.independentAfter) ||
        !optionalLimit(payload.limit)) {
        return invalid(requestId, viewId, 'Invalid snapshot request.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.snapshot',
          payload: {
            ...(payload.groupId === undefined ? {} : { groupId: payload.groupId }),
            ...(payload.groupAfter === undefined ? {} : { groupAfter: payload.groupAfter }),
            ...(payload.memberAfter === undefined ? {} : { memberAfter: payload.memberAfter }),
            ...(payload.independentAfter === undefined ? {} : { independentAfter: payload.independentAfter }),
            ...(payload.limit === undefined ? {} : { limit: payload.limit })
          }
        }
      };

    case 'collab.selectRoot':
      if (!hasOnlyKeys(payload, ['rootId']) || !isOpaqueId(payload.rootId)) {
        return invalid(requestId, viewId, 'Invalid workspace root identifier.');
      }
      return { ok: true, request: { ...envelope, type: 'collab.selectRoot', payload: { rootId: payload.rootId } } };

    case 'collab.listRevisions':
      if (!hasOnlyKeys(payload, ['groupId', 'beforeSeq', 'limit']) ||
        !isOpaqueId(payload.groupId) || !optionalSeq(payload.beforeSeq) || !optionalLimit(payload.limit)) {
        return invalid(requestId, viewId, 'Invalid revision list request.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.listRevisions',
          payload: {
            groupId: payload.groupId,
            ...(payload.beforeSeq === undefined ? {} : { beforeSeq: payload.beforeSeq }),
            ...(payload.limit === undefined ? {} : { limit: payload.limit })
          }
        }
      };

    case 'collab.getRevision':
      if (!hasOnlyKeys(payload, ['groupId', 'seq']) ||
        !isOpaqueId(payload.groupId) || !isSequence(payload.seq)) {
        return invalid(requestId, viewId, 'Invalid revision lookup.');
      }
      return {
        ok: true,
        request: { ...envelope, type: 'collab.getRevision', payload: { groupId: payload.groupId, seq: payload.seq } }
      };

    case 'collab.getSession':
      if (!hasOnlyKeys(payload, ['sessionId', 'beforeSeq', 'limit']) ||
        !isOpaqueId(payload.sessionId) || !optionalSeq(payload.beforeSeq) || !optionalLimit(payload.limit)) {
        return invalid(requestId, viewId, 'Invalid session lookup.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.getSession',
          payload: {
            sessionId: payload.sessionId,
            ...(payload.beforeSeq === undefined ? {} : { beforeSeq: payload.beforeSeq }),
            ...(payload.limit === undefined ? {} : { limit: payload.limit })
          }
        }
      };

    case 'collab.createGroup':
      if (!hasOnlyKeys(payload, ['name']) || !requiredString(payload.name, limits.group * 2)) {
        return invalid(requestId, viewId, 'Invalid group name.');
      }
      return { ok: true, request: { ...envelope, type: 'collab.createGroup', payload: { name: payload.name } } };

    case 'collab.createSession':
      if (!hasOnlyKeys(payload, ['agent', 'name', 'role', 'mode']) ||
        !requiredString(payload.agent, limits.agent * 2) ||
        !requiredString(payload.name, limits.session * 2) ||
        !requiredString(payload.role, limits.role * 2) ||
        (payload.mode !== undefined && !isReceiveMode(payload.mode))) {
        return invalid(requestId, viewId, 'Invalid session creation payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.createSession',
          payload: {
            agent: payload.agent,
            name: payload.name,
            role: payload.role,
            ...(payload.mode === undefined ? {} : { mode: payload.mode })
          }
        }
      };

    case 'collab.join': {
      const topics = Array.isArray(payload.topics) && payload.topics.every(v => typeof v === 'string')
        ? normalizeTopics(payload.topics)
        : undefined;
      if (!hasOnlyKeys(payload, ['sessionId', 'groupId', 'topics']) ||
        !isOpaqueId(payload.sessionId) || !isOpaqueId(payload.groupId) || !topics) {
        return invalid(requestId, viewId, 'Invalid join payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.join',
          payload: { sessionId: payload.sessionId, groupId: payload.groupId, topics }
        }
      };
    }

    case 'collab.switchGroup': {
      const topics = Array.isArray(payload.topics) && payload.topics.every(v => typeof v === 'string')
        ? normalizeTopics(payload.topics)
        : undefined;
      if (!hasOnlyKeys(payload, ['groupId', 'membershipId', 'targetGroupId', 'topics']) ||
        !isOpaqueId(payload.groupId) || !isOpaqueId(payload.membershipId) ||
        !isOpaqueId(payload.targetGroupId) || !topics) {
        return invalid(requestId, viewId, 'Invalid switch group payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.switchGroup',
          payload: {
            groupId: payload.groupId,
            membershipId: payload.membershipId,
            targetGroupId: payload.targetGroupId,
            topics
          }
        }
      };
    }

    case 'collab.leave':
      if (!hasOnlyKeys(payload, ['groupId', 'membershipId']) ||
        !isOpaqueId(payload.groupId) || !isOpaqueId(payload.membershipId)) {
        return invalid(requestId, viewId, 'Invalid leave group payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.leave',
          payload: { groupId: payload.groupId, membershipId: payload.membershipId }
        }
      };

    case 'collab.saveProfile': {
      if (!hasOnlyKeys(payload, [
        'sessionId', 'groupId', 'membershipId', 'name', 'role', 'rules', 'workNote', 'fileLabel', 'mode', 'topics'
      ]) || !isOpaqueId(payload.sessionId) || !optionalOpaqueId(payload.groupId) ||
        !optionalOpaqueId(payload.membershipId) ||
        !optionalString(payload.name, limits.session * 2) ||
        !optionalString(payload.role, limits.role * 2) ||
        !optionalString(payload.rules, limits.rules) ||
        !optionalString(payload.workNote, limits.workNote) ||
        (payload.fileLabel !== undefined && payload.fileLabel !== null &&
          !optionalString(payload.fileLabel, limits.fileLabel)) ||
        (payload.mode !== undefined && !isReceiveMode(payload.mode))) {
        return invalid(requestId, viewId, 'Invalid session profile update.');
      }
      let topics: string[] | undefined;
      if (payload.topics !== undefined) {
        if (!Array.isArray(payload.topics) || !payload.topics.every(v => typeof v === 'string')) {
          return invalid(requestId, viewId, 'Invalid subscription topics.');
        }
        topics = normalizeTopics(payload.topics);
        if (!topics || !payload.groupId || !payload.membershipId) {
          return invalid(requestId, viewId, 'Updating subscriptions requires an active group membership.');
        }
      }
      const hasProfileField = [
        payload.name, payload.role, payload.rules, payload.workNote, payload.fileLabel, payload.mode
      ].some(value => value !== undefined);
      if (!hasProfileField && topics === undefined) {
        return invalid(requestId, viewId, 'No profile changes provided.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.saveProfile',
          payload: {
            sessionId: payload.sessionId,
            ...(payload.groupId === undefined ? {} : { groupId: payload.groupId }),
            ...(payload.membershipId === undefined ? {} : { membershipId: payload.membershipId }),
            ...(payload.name === undefined ? {} : { name: payload.name }),
            ...(payload.role === undefined ? {} : { role: payload.role }),
            ...(payload.rules === undefined ? {} : { rules: payload.rules }),
            ...(payload.workNote === undefined ? {} : { workNote: payload.workNote }),
            ...(payload.fileLabel === undefined ? {} : { fileLabel: payload.fileLabel }),
            ...(payload.mode === undefined ? {} : { mode: payload.mode }),
            ...(topics === undefined ? {} : { topics })
          }
        }
      };
    }

    case 'collab.publish':
      if (!hasOnlyKeys(payload, ['groupId', 'sourceMemberId', 'subject', 'baseSeq', 'topic', 'title', 'body', 'risk']) ||
        !isOpaqueId(payload.groupId) || !optionalOpaqueId(payload.sourceMemberId) ||
        !requiredString(payload.subject, limits.subject * 2) ||
        !optionalSeq(payload.baseSeq) ||
        !requiredString(payload.topic, 32) ||
        !requiredString(payload.title, limits.title * 2) ||
        !requiredString(payload.body, limits.body) ||
        !isRisk(payload.risk)) {
        return invalid(requestId, viewId, 'Invalid publish payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.publish',
          payload: {
            groupId: payload.groupId,
            ...(payload.sourceMemberId === undefined ? {} : { sourceMemberId: payload.sourceMemberId }),
            subject: payload.subject,
            ...(payload.baseSeq === undefined ? {} : { baseSeq: payload.baseSeq }),
            topic: payload.topic,
            title: payload.title,
            body: payload.body,
            risk: payload.risk
          }
        }
      };

    case 'collab.withdraw':
    case 'collab.deleteContent':
      if (!hasOnlyKeys(payload, ['groupId', 'seq']) ||
        !isOpaqueId(payload.groupId) || !isSequence(payload.seq)) {
        return invalid(requestId, viewId, 'Invalid revision action payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: raw.type,
          payload: { groupId: payload.groupId, seq: payload.seq }
        }
      };

    case 'collab.preview':
    case 'collab.confirmReceipt': {
      const seqs = Array.isArray(payload.seqs) && payload.seqs.every(v => typeof v === 'number')
        ? normalizeSequences(payload.seqs)
        : undefined;
      if (!hasOnlyKeys(payload, ['groupId', 'membershipId', 'seqs']) ||
        !isOpaqueId(payload.groupId) || !isOpaqueId(payload.membershipId) || !seqs) {
        return invalid(requestId, viewId, 'Invalid revision selection.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: raw.type,
          payload: { groupId: payload.groupId, membershipId: payload.membershipId, seqs }
        }
      };
    }

    case 'collab.copy':
      if (!hasOnlyKeys(payload, ['previewId']) || !isOpaqueId(payload.previewId)) {
        return invalid(requestId, viewId, 'Invalid preview identifier.');
      }
      return { ok: true, request: { ...envelope, type: 'collab.copy', payload: { previewId: payload.previewId } } };

    default:
      return invalid(requestId, viewId, 'Unsupported collaboration request type.');
  }
}
