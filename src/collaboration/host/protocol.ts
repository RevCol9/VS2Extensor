import { isRevisionSearchQuery } from '../storage/store-search';
import { isRevisionDiffQuery } from '../storage/store-diff';
import { isRevisionGraphQuery, isRevisionImpactQuery } from '../storage/store-graph';
import { isRevisionLabelsQuery, isSaveRevisionLabelsInput } from '../storage/store-labels';
import {
  isNameCursor,
  isOpaqueId,
  isPageSize,
  isPendingQuery,
  isReceiptCursor,
  isReceiveMode,
  isRisk,
  isSequence,
  isTimestamp,
  limits,
  normalizePrerequisites,
  normalizeSequences,
  normalizeTopics,
  type NameCursor
} from '../storage/validation';
import {
  COLLAB_PROTOCOL_VERSION,
  type CollabEnvelopeBase,
  type DecodeCollabResult
} from './types';

export * from './types';

const MAX_MESSAGE_BYTES = 64 * 1024;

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

function parseRestoreScope(payload: Record<string, unknown>) {
  const { beforeSeq, taskRequiredSeqs } = payload;
  if (taskRequiredSeqs === undefined) {
    if (beforeSeq === undefined) return {};
    if (isSequence(beforeSeq)) return { beforeSeq };
  } else if (beforeSeq === undefined && Array.isArray(taskRequiredSeqs)) {
    const selected = normalizeSequences(taskRequiredSeqs);
    if (selected) return { taskRequiredSeqs: selected };
  }
  return undefined;
}

function parseTopics(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(v => typeof v === 'string')
    ? normalizeTopics(value)
    : undefined;
}

function invalid(requestId: string, viewId: string, message: string): DecodeCollabResult {
  return { ok: false, requestId, viewId, error: { code: 'INVALID_INPUT', message } };
}

export function isCollabMessage(raw: unknown): boolean {
  return isRecord(raw) && typeof raw.type === 'string' && raw.type.startsWith('collab.');
}

export function decodeCollabRequest(raw: unknown, activeViewId?: string): DecodeCollabResult {
  if (!isRecord(raw)) return invalid('', '', 'Collaboration message must be an object.');
  const requestId = isOpaqueId(raw.requestId) ? raw.requestId : '';
  const viewId = isOpaqueId(raw.viewId) ? raw.viewId : '';
  if (activeViewId && viewId && requestId && viewId !== activeViewId) {
    return { ok: false, requestId, viewId, error: { code: 'INVALID_VIEW', message: 'Sidebar view is no longer active.' } };
  }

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
    ...(raw.expectedStateRevision === undefined ? {} : { expectedStateRevision: raw.expectedStateRevision })
  };
  return decodePayload(envelope, raw.type, raw.payload);
}

function decodePayload(
  envelope: CollabEnvelopeBase,
  type: unknown,
  payload: Record<string, unknown>
): DecodeCollabResult {
  const { requestId, viewId } = envelope;
  switch (type) {
    case 'collab.listHistory': {
      const { agent, cursor, refresh } = payload;
      if (!hasOnlyKeys(payload, ['agent', 'cursor', 'refresh']) ||
          (agent !== 'codex' && agent !== 'claude-code' && agent !== 'antigravity-app' && agent !== 'agy') ||
          !optionalOpaqueId(cursor) || (refresh !== undefined && typeof refresh !== 'boolean') || (refresh && cursor)) {
        return invalid(requestId, viewId, 'Invalid history directory request.');
      }
      return { ok: true, request: { ...envelope, type, payload: { agent, cursor, refresh } } };
    }
    case 'collab.previewHistory': {
      const { ref, cursor, crossProject } = payload;
      if (!hasOnlyKeys(payload, ['ref', 'cursor', 'crossProject']) || !isOpaqueId(ref) || !optionalOpaqueId(cursor) ||
          (crossProject !== undefined && crossProject !== true)) {
        return invalid(requestId, viewId, 'Invalid history selection.');
      }
      return { ok: true, request: { ...envelope, type, payload: { ref, cursor, ...(crossProject && { crossProject }) } } };
    }
    case 'collab.openHistoryProject': {
      const { ref } = payload;
      if (!hasOnlyKeys(payload, ['ref']) || !isOpaqueId(ref)) {
        return invalid(requestId, viewId, 'Invalid history project.');
      }
      return { ok: true, request: { ...envelope, type, payload: { ref } } };
    }
    case 'collab.closeHistory':
      if (Object.keys(payload).length) return invalid(requestId, viewId, 'Unexpected history fields.');
      return { ok: true, request: { ...envelope, type, payload: {} } };

    case 'collab.joinHistory': {
      const { ref, groupId, newGroupName, name, role, mode, reuseSessionId, switchFrom } = payload;
      const topics = parseTopics(payload.topics);
      const { expectedStateRevision } = envelope;
      if (expectedStateRevision === undefined || !isOpaqueId(ref) || !topics ||
          !hasOnlyKeys(payload, ['ref', 'groupId', 'newGroupName', 'name', 'role', 'mode', 'topics', 'reuseSessionId', 'switchFrom']) ||
          (groupId === undefined ? !requiredString(newGroupName, limits.group * 2) :
            !isOpaqueId(groupId) || newGroupName !== undefined)) {
        return invalid(requestId, viewId, 'Invalid history group selection.');
      }
      const target = { ref, topics, ...(isOpaqueId(groupId) ? { groupId } : { newGroupName: String(newGroupName) }) };
      if (reuseSessionId !== undefined) {
        if (!isOpaqueId(reuseSessionId) || !optionalOpaqueId(switchFrom) ||
            name !== undefined || role !== undefined || mode !== undefined) {
          return invalid(requestId, viewId, 'Invalid history profile selection.');
        }
        return { ok: true, request: { ...envelope, type, expectedStateRevision,
          payload: { ...target, reuseSessionId, switchFrom } } };
      }
      if (!requiredString(name, limits.session * 2) || !requiredString(role, limits.role * 2) ||
          (mode !== undefined && !isReceiveMode(mode)) || switchFrom !== undefined) {
        return invalid(requestId, viewId, 'Invalid history profile.');
      }
      return { ok: true, request: { ...envelope, type, expectedStateRevision, payload: { ...target, name, role, mode } } };
    }
    case 'collab.unlinkHistory': {
      const { expectedStateRevision } = envelope;
      if (expectedStateRevision === undefined || !hasOnlyKeys(payload, ['sessionId']) || !isOpaqueId(payload.sessionId)) {
        return invalid(requestId, viewId, 'Invalid history association.');
      }
      return { ok: true, request: { ...envelope, type, expectedStateRevision, payload: { sessionId: payload.sessionId } } };
    }
    case 'collab.getHistoryBase': {
      const { ref, groupId, sessionId, membershipId, subject } = payload;
      if (!hasOnlyKeys(payload, ['ref', 'groupId', 'sessionId', 'membershipId', 'subject']) || !isOpaqueId(ref) ||
          !isOpaqueId(groupId) || !isOpaqueId(membershipId) ||
          !isOpaqueId(sessionId) || !requiredString(subject, limits.subject * 2)) {
        return invalid(requestId, viewId, 'Invalid subject or group.');
      }
      return { ok: true, request: { ...envelope, type, payload: { ref, groupId, sessionId, membershipId, subject } } };
    }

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
      if (!hasOnlyKeys(payload, ['groupId', 'seq', 'after', 'limit']) ||
        !isOpaqueId(payload.groupId) || !isSequence(payload.seq) ||
        !optionalCursor(payload.after) || !optionalLimit(payload.limit)) {
        return invalid(requestId, viewId, 'Invalid revision page.');
      }
      return {
        ok: true,
        request: {
          ...envelope, type, payload: {
            groupId: payload.groupId, seq: payload.seq,
            ...(payload.after === undefined ? {} : { after: payload.after }),
            ...(payload.limit === undefined ? {} : { limit: payload.limit })
          }
        }
      };

    case 'collab.searchRevisions':
    case 'collab.getRevisionDiff':
    case 'collab.getRevisionGraph':
    case 'collab.getRevisionImpact':
    case 'collab.getRevisionLabels':
    case 'collab.saveRevisionLabels': {
      const { expectedStateRevision } = envelope;
      if (expectedStateRevision === undefined || 'expectedStateRevision' in payload || 'requestId' in payload) {
        return invalid(requestId, viewId, 'Invalid memory request.');
      }
      const target = { ...payload, expectedStateRevision };
      const base = { ...envelope, expectedStateRevision };
      if (type === 'collab.searchRevisions' && isRevisionSearchQuery(target)) {
        const { expectedStateRevision: _, ...fields } = target;
        return { ok: true, request: { ...base, type, payload: fields } };
      }
      if (type === 'collab.getRevisionDiff' && isRevisionDiffQuery(target)) {
        const { expectedStateRevision: _, ...fields } = target;
        return { ok: true, request: { ...base, type, payload: fields } };
      }
      if (type === 'collab.getRevisionGraph' && isRevisionGraphQuery(target)) {
        const { expectedStateRevision: _, ...fields } = target;
        return { ok: true, request: { ...base, type, payload: fields } };
      }
      if (type === 'collab.getRevisionImpact' && isRevisionImpactQuery(target)) {
        const { expectedStateRevision: _, ...fields } = target;
        return { ok: true, request: { ...base, type, payload: fields } };
      }
      if (type === 'collab.getRevisionLabels' && isRevisionLabelsQuery(target)) {
        const { expectedStateRevision: _, ...fields } = target;
        return { ok: true, request: { ...base, type, payload: fields } };
      }
      const input = { ...target, requestId };
      if (type === 'collab.saveRevisionLabels' && isSaveRevisionLabelsInput(input)) {
        const { requestId: _, expectedStateRevision: __, ...fields } = input;
        return { ok: true, request: { ...base, type, payload: fields } };
      }
      return invalid(requestId, viewId, 'Invalid memory request.');
    }

    case 'collab.cancelMemoryTransfer':
      if (!hasOnlyKeys(payload, ['previewRequestId']) || !isOpaqueId(payload.previewRequestId)) {
        return invalid(requestId, viewId, 'Invalid transfer cancellation.');
      }
      return { ok: true, request: { ...envelope, type, payload: { previewRequestId: payload.previewRequestId } } };

    case 'collab.previewMemoryTransfer':
    case 'collab.confirmMemoryTransfer': {
      const { groupId, direction, previewId } = payload;
      const { expectedStateRevision } = envelope;
      if (expectedStateRevision === undefined || !isOpaqueId(groupId) ||
          (direction !== 'import' && direction !== 'export')) return invalid(requestId, viewId, 'Invalid memory transfer.');
      if (type === 'collab.previewMemoryTransfer' && hasOnlyKeys(payload, ['groupId', 'direction'])) {
        return { ok: true, request: { ...envelope, type, expectedStateRevision, payload: { groupId, direction } } };
      }
      if (type === 'collab.confirmMemoryTransfer' && isOpaqueId(previewId) &&
          hasOnlyKeys(payload, ['groupId', 'direction', 'previewId'])) {
        return { ok: true, request: { ...envelope, type, expectedStateRevision, payload: { groupId, direction, previewId } } };
      }
      return invalid(requestId, viewId, 'Invalid memory transfer.');
    }

    case 'collab.getPendingPage': {
      const query = { ...payload, expectedStateRevision: envelope.expectedStateRevision };
      if ('expectedStateRevision' in payload || !isPendingQuery(query)) {
        return invalid(requestId, viewId, 'Invalid pending items query.');
      }
      const { expectedStateRevision, ...target } = query;
      return { ok: true, request: { ...envelope, type, expectedStateRevision, payload: target } };
    }

    case 'collab.getRevisionTimeline':
    case 'collab.getRevisionReceipts': {
      const { expectedStateRevision } = envelope;
      const { groupId, seq, limit, beforeSeq, after } = payload;
      if (expectedStateRevision === undefined || !isOpaqueId(groupId) ||
        !isSequence(seq) || !optionalLimit(limit)) {
        return invalid(requestId, viewId, 'Invalid timeline request.');
      }
      const target = { groupId, seq, ...(limit === undefined ? {} : { limit }) };
      if (type === 'collab.getRevisionTimeline') {
        if (!hasOnlyKeys(payload, ['groupId', 'seq', 'beforeSeq', 'limit']) || !optionalSeq(beforeSeq)) {
          return invalid(requestId, viewId, 'Invalid timeline page.');
        }
        return { ok: true, request: { ...envelope, type, expectedStateRevision,
          payload: { ...target, ...(beforeSeq === undefined ? {} : { beforeSeq }) } } };
      }
      if (!hasOnlyKeys(payload, ['groupId', 'seq', 'after', 'limit']) ||
        (after !== undefined && !isReceiptCursor(after))) {
        return invalid(requestId, viewId, 'Invalid receipt page.');
      }
      return { ok: true, request: { ...envelope, type, expectedStateRevision,
        payload: { ...target, ...(after === undefined ? {} : { after }) } } };
    }

    case 'collab.withdraw':
    case 'collab.deleteContent':
      if (!hasOnlyKeys(payload, ['groupId', 'seq']) ||
        !isOpaqueId(payload.groupId) || !isSequence(payload.seq)) {
        return invalid(requestId, viewId, 'Invalid revision reference.');
      }
      return { ok: true, request: { ...envelope, type, payload: { groupId: payload.groupId, seq: payload.seq } } };

    case 'collab.openProposalPull':
    case 'collab.listProposals':
    case 'collab.dismissProposal': {
      const { sessionId, membershipId, id } = payload;
      const { expectedStateRevision } = envelope;
      if (expectedStateRevision === undefined || !isOpaqueId(sessionId) || !isOpaqueId(membershipId) ||
          !hasOnlyKeys(payload, type === 'collab.dismissProposal' ? ['sessionId', 'membershipId', 'id'] :
            ['sessionId', 'membershipId'])) return invalid(requestId, viewId, 'Invalid proposal scope.');
      if (type === 'collab.dismissProposal') {
        if (!isOpaqueId(id)) return invalid(requestId, viewId, 'Invalid proposal.');
        return { ok: true, request: { ...envelope, type, expectedStateRevision, payload: { sessionId, membershipId, id } } };
      }
      return { ok: true, request: { ...envelope, type, expectedStateRevision, payload: { sessionId, membershipId } } };
    }

    case 'collab.compactCodex':
    case 'collab.openPull':
    case 'collab.stopPull':
    case 'collab.pairSession':
    case 'collab.unpairSession':
      if (!hasOnlyKeys(payload, ['sessionId']) || !isOpaqueId(payload.sessionId) ||
          envelope.expectedStateRevision === undefined) {
        return invalid(requestId, viewId, 'Invalid session action.');
      }
      return { ok: true, request: { ...envelope, type, expectedStateRevision: envelope.expectedStateRevision,
        payload: { sessionId: payload.sessionId } } };

    case 'collab.getSession':
      if (!hasOnlyKeys(payload, ['sessionId', 'beforeSeq', 'limit', 'pendingOnly']) ||
        (payload.pendingOnly !== undefined && typeof payload.pendingOnly !== 'boolean') ||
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
            ...(payload.pendingOnly ? { pendingOnly: true } : {}),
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

    case 'collab.renameGroup':
      if (envelope.expectedStateRevision === undefined || !hasOnlyKeys(payload, ['groupId', 'name']) ||
        !isOpaqueId(payload.groupId) || !requiredString(payload.name, limits.group * 2)) {
        return invalid(requestId, viewId, 'Invalid group rename payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.renameGroup',
          expectedStateRevision: envelope.expectedStateRevision,
          payload: { groupId: payload.groupId, name: payload.name }
        }
      };

    case 'collab.deleteGroup':
      if (envelope.expectedStateRevision === undefined || !hasOnlyKeys(payload, ['groupId']) || !isOpaqueId(payload.groupId)) {
        return invalid(requestId, viewId, 'Invalid group delete payload.');
      }
      return { ok: true, request: { ...envelope, type, expectedStateRevision: envelope.expectedStateRevision,
        payload: { groupId: payload.groupId } } };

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

    case 'collab.deleteSession':
      if (!hasOnlyKeys(payload, ['sessionId']) || !isOpaqueId(payload.sessionId)) {
        return invalid(requestId, viewId, 'Invalid session delete payload.');
      }
      return { ok: true, request: { ...envelope, type: 'collab.deleteSession', payload: { sessionId: payload.sessionId } } };

    case 'collab.join': {
      const topics = parseTopics(payload.topics);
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
      const topics = parseTopics(payload.topics);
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

    case 'collab.saveProfile':
      return decodeSaveProfile(envelope, payload);

    case 'collab.publish': {
      const requiresSeqs = normalizePrerequisites(payload.requiresSeqs);
      if (!hasOnlyKeys(payload, ['groupId', 'sourceMemberId', 'subject', 'baseSeq', 'requiresSeqs', 'topic', 'title', 'body', 'risk', 'historyRef']) ||
        (payload.historyRef !== undefined && (!isOpaqueId(payload.historyRef) || !isOpaqueId(payload.sourceMemberId) ||
          envelope.expectedStateRevision === undefined)) ||
        (payload.requiresSeqs !== undefined && !requiresSeqs) ||
        !isOpaqueId(payload.groupId) || !optionalOpaqueId(payload.sourceMemberId) ||
        !requiredString(payload.subject, limits.subject * 2) || !optionalSeq(payload.baseSeq) ||
        !requiredString(payload.topic, 32) || !requiredString(payload.title, limits.title * 2) ||
        !requiredString(payload.body, limits.body) || !isRisk(payload.risk)) {
        return invalid(requestId, viewId, 'Invalid publish payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.publish',
          payload: {
            ...(payload.historyRef === undefined ? {} : { historyRef: payload.historyRef }),
            groupId: payload.groupId,
            ...(payload.sourceMemberId === undefined ? {} : { sourceMemberId: payload.sourceMemberId }),
            subject: payload.subject,
            ...(payload.baseSeq === undefined ? {} : { baseSeq: payload.baseSeq }),
            ...(requiresSeqs ? { requiresSeqs } : {}),
            topic: payload.topic,
            title: payload.title,
            body: payload.body,
            risk: payload.risk
          }
        }
      };
    }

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
        request: { ...envelope, type, payload: { groupId: payload.groupId, membershipId: payload.membershipId, seqs } }
      };
    }

    case 'collab.approveContext': {
      const criticalSeqs = Array.isArray(payload.criticalSeqs)
        ? (payload.criticalSeqs.length ? normalizeSequences(payload.criticalSeqs) : []) : undefined;
      if (!hasOnlyKeys(payload, ['previewId', 'criticalSeqs']) || !isOpaqueId(payload.previewId) || !criticalSeqs) {
        return invalid(requestId, viewId, 'Invalid approval selection.');
      }
      return { ok: true, request: { ...envelope, type, payload: { previewId: payload.previewId, criticalSeqs } } };
    }

    case 'collab.revokeApproval':
      if (!hasOnlyKeys(payload, ['groupId', 'membershipId', 'seq']) || !isOpaqueId(payload.groupId) ||
          !isOpaqueId(payload.membershipId) || !isSequence(payload.seq) || envelope.expectedStateRevision === undefined) {
        return invalid(requestId, viewId, 'Invalid approval reference.');
      }
      return { ok: true, request: { ...envelope, type, expectedStateRevision: envelope.expectedStateRevision,
        payload: { groupId: payload.groupId, membershipId: payload.membershipId, seq: payload.seq } } };

    case 'collab.copy':
      if (!hasOnlyKeys(payload, ['previewId']) || !isOpaqueId(payload.previewId)) {
        return invalid(requestId, viewId, 'Invalid preview identifier.');
      }
      return { ok: true, request: { ...envelope, type: 'collab.copy', payload: { previewId: payload.previewId } } };

    case 'collab.saveBlockers': {
      if (!hasOnlyKeys(payload, ['sessionId', 'blockers']) ||
        !isOpaqueId(payload.sessionId) || !Array.isArray(payload.blockers) || payload.blockers.length > 12) {
        return invalid(requestId, viewId, 'Invalid open blockers payload.');
      }
      const blockers = [];
      for (const item of payload.blockers) {
        if (!isRecord(item) ||
          !hasOnlyKeys(item, ['id', 'text', 'createdEpoch', 'lastTouchedEpoch', 'status']) ||
          !requiredString(item.id, 48) || !requiredString(item.text, 200) ||
          !Number.isSafeInteger(item.createdEpoch) || (item.createdEpoch as number) < 0 ||
          !Number.isSafeInteger(item.lastTouchedEpoch) || (item.lastTouchedEpoch as number) < 0 ||
          (item.status !== 'open' && item.status !== 'closed')) {
          return invalid(requestId, viewId, 'Invalid open blocker item.');
        }
        blockers.push({
          id: item.id,
          text: item.text,
          createdEpoch: item.createdEpoch as number,
          lastTouchedEpoch: item.lastTouchedEpoch as number,
          status: item.status as 'open' | 'closed'
        });
      }
      return { ok: true, request: { ...envelope, type: 'collab.saveBlockers', payload: { sessionId: payload.sessionId, blockers } } };
    }

    case 'collab.restorePreview': {
      const budgetTokens = payload.budgetTokens;
      const maxUtf8Bytes = payload.maxUtf8Bytes;
      const validBudget = budgetTokens === undefined ||
        (Number.isSafeInteger(budgetTokens) && (budgetTokens as number) > 0 && (budgetTokens as number) <= 200_000);
      const validBytes = maxUtf8Bytes === undefined ||
        (Number.isSafeInteger(maxUtf8Bytes) && (maxUtf8Bytes as number) > 0 && (maxUtf8Bytes as number) <= 512_000);
      const scope = parseRestoreScope(payload);
      // Legacy clients may send a selection, but it never grants restore access.
      const validLegacySelection = payload.allowedNewSeqs === undefined ||
        (Array.isArray(payload.allowedNewSeqs) && normalizeSequences(payload.allowedNewSeqs));
      if (!hasOnlyKeys(payload, ['sessionId', 'budgetTokens', 'maxUtf8Bytes', 'taskRequiredSeqs', 'beforeSeq', 'allowedNewSeqs']) ||
        !isOpaqueId(payload.sessionId) || !validBudget || !validBytes || !scope || !validLegacySelection) {
        return invalid(requestId, viewId, 'Invalid restore preview request.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.restorePreview',
          payload: {
            sessionId: payload.sessionId,
            ...(budgetTokens === undefined ? {} : { budgetTokens: budgetTokens as number }),
            ...(maxUtf8Bytes === undefined ? {} : { maxUtf8Bytes: maxUtf8Bytes as number }),
            ...scope
          }
        }
      };
    }

    case 'collab.reviewHandoff': {
      const seqs = Array.isArray(payload.seqs) && normalizeSequences(payload.seqs);
      if (!hasOnlyKeys(payload, ['previewId', 'seqs']) || !isOpaqueId(payload.previewId) ||
          envelope.expectedStateRevision === undefined || !seqs) {
        return invalid(requestId, viewId, 'Invalid handoff review.');
      }
      return { ok: true, request: { ...envelope, type, expectedStateRevision: envelope.expectedStateRevision,
        payload: { previewId: payload.previewId, seqs } } };
    }

    case 'collab.copyRestore':
    case 'collab.executeHandoff':
      if (!hasOnlyKeys(payload, ['previewId']) || !isOpaqueId(payload.previewId)) {
        return invalid(requestId, viewId, 'Invalid preview identifier.');
      }
      return { ok: true, request: { ...envelope, type, payload: { previewId: payload.previewId } } };

    case 'collab.confirmRestore':
      if (!hasOnlyKeys(payload, ['sessionId', 'epoch', 'planDigest', 'byteLength', 'omittedCount']) ||
        !isOpaqueId(payload.sessionId) ||
        !Number.isSafeInteger(payload.epoch) || (payload.epoch as number) < 0 ||
        !requiredString(payload.planDigest, 128) ||
        !Number.isSafeInteger(payload.byteLength) || (payload.byteLength as number) < 0 ||
        !Number.isSafeInteger(payload.omittedCount) || (payload.omittedCount as number) < 0) {
        return invalid(requestId, viewId, 'Invalid restore confirmation payload.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.confirmRestore',
          payload: {
            sessionId: payload.sessionId,
            epoch: payload.epoch as number,
            planDigest: payload.planDigest,
            byteLength: payload.byteLength as number,
            omittedCount: payload.omittedCount as number
          }
        }
      };

    case 'collab.handoffPreview': {
      const scope = parseRestoreScope(payload);
      const budgetTokens = payload.budgetTokens;
      const validBudget = budgetTokens === undefined ||
        (Number.isSafeInteger(budgetTokens) && (budgetTokens as number) > 0 && (budgetTokens as number) <= 200_000);
      const validBool = (v: unknown): v is boolean | undefined => v === undefined || typeof v === 'boolean';
      if (!hasOnlyKeys(payload, [
        'sourceSessionId', 'targetMode', 'targetSessionId', 'targetAgent',
        'targetName', 'targetRole', 'includeRole', 'includeBlockers',
        'includeAgreements', 'includeWorkNote', 'budgetTokens', 'beforeSeq', 'taskRequiredSeqs'
      ]) || !scope || !isOpaqueId(payload.sourceSessionId) ||
        (payload.targetMode !== 'new' && payload.targetMode !== 'existing') ||
        !optionalOpaqueId(payload.targetSessionId) ||
        !requiredString(payload.targetAgent, limits.agent * 2) ||
        !optionalString(payload.targetName, limits.session * 2) ||
        !optionalString(payload.targetRole, limits.role * 2) ||
        !validBool(payload.includeRole) || !validBool(payload.includeBlockers) ||
        !validBool(payload.includeAgreements) || !validBool(payload.includeWorkNote) ||
        !validBudget) {
        return invalid(requestId, viewId, 'Invalid cross-tool handoff preview request.');
      }
      return {
        ok: true,
        request: {
          ...envelope,
          type: 'collab.handoffPreview',
          payload: {
            ...scope,
            sourceSessionId: payload.sourceSessionId,
            targetMode: payload.targetMode,
            ...(payload.targetSessionId === undefined ? {} : { targetSessionId: payload.targetSessionId }),
            targetAgent: payload.targetAgent,
            ...(payload.targetName === undefined ? {} : { targetName: payload.targetName }),
            ...(payload.targetRole === undefined ? {} : { targetRole: payload.targetRole }),
            ...(payload.includeRole === undefined ? {} : { includeRole: payload.includeRole }),
            ...(payload.includeBlockers === undefined ? {} : { includeBlockers: payload.includeBlockers }),
            ...(payload.includeAgreements === undefined ? {} : { includeAgreements: payload.includeAgreements }),
            ...(payload.includeWorkNote === undefined ? {} : { includeWorkNote: payload.includeWorkNote }),
            ...(budgetTokens === undefined ? {} : { budgetTokens: budgetTokens as number })
          }
        }
      };
    }

    default:
      return invalid(requestId, viewId, 'Unsupported collaboration request type.');
  }
}

function decodeSaveProfile(
  envelope: CollabEnvelopeBase,
  payload: Record<string, unknown>
): DecodeCollabResult {
  const { requestId, viewId } = envelope;
  if (!hasOnlyKeys(payload, [
    'sessionId', 'groupId', 'membershipId', 'name', 'role', 'rules', 'workNote', 'fileLabel', 'mode', 'topics'
  ]) || !isOpaqueId(payload.sessionId) || !optionalOpaqueId(payload.groupId) ||
    !optionalOpaqueId(payload.membershipId) || !optionalString(payload.name, limits.session * 2) ||
    !optionalString(payload.role, limits.role * 2) || !optionalString(payload.rules, limits.rules) ||
    !optionalString(payload.workNote, limits.workNote) ||
    (payload.fileLabel !== undefined && payload.fileLabel !== null &&
      !optionalString(payload.fileLabel, limits.fileLabel)) ||
    (payload.mode !== undefined && !isReceiveMode(payload.mode))) {
    return invalid(requestId, viewId, 'Invalid session profile update.');
  }
  let subscriptions;
  if (payload.topics !== undefined) {
    const topics = parseTopics(payload.topics);
    if (!topics || !payload.groupId || !payload.membershipId) {
      return invalid(requestId, viewId, 'Updating subscriptions requires an active group membership.');
    }
    subscriptions = { groupId: payload.groupId, membershipId: payload.membershipId, topics };
  }
  const hasProfileField = [
    payload.name, payload.role, payload.rules, payload.workNote, payload.fileLabel, payload.mode
  ].some(value => value !== undefined);
  if (!hasProfileField && !subscriptions) {
    return invalid(requestId, viewId, 'No profile changes provided.');
  }
  return {
    ok: true,
    request: {
      ...envelope,
      type: 'collab.saveProfile',
      payload: {
        sessionId: payload.sessionId,
        ...(payload.name === undefined ? {} : { name: payload.name }),
        ...(payload.role === undefined ? {} : { role: payload.role }),
        ...(payload.rules === undefined ? {} : { rules: payload.rules }),
        ...(payload.workNote === undefined ? {} : { workNote: payload.workNote }),
        ...(payload.fileLabel === undefined ? {} : { fileLabel: payload.fileLabel }),
        ...(payload.mode === undefined ? {} : { mode: payload.mode }),
        ...(subscriptions ?? {
          ...(payload.groupId === undefined ? {} : { groupId: payload.groupId }),
          ...(payload.membershipId === undefined ? {} : { membershipId: payload.membershipId })
        })
      }
    }
  };
}
