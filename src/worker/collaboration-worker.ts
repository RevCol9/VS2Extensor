import { parentPort } from 'node:worker_threads';
import { isPullCommand } from '../collaboration/storage/store-pull';
import { isProposalInput } from '../collaboration/domain/proposal';
import { isDecision } from '../collaboration/domain/decision';
import { isRestoreCommand } from '../collaboration/storage/store-native-restore';
import type { CommandTime } from '../collaboration/storage/command';
import { isRevisionDiffQuery } from '../collaboration/storage/store-diff';
import { isRevisionGraphQuery, isRevisionImpactQuery } from '../collaboration/storage/store-graph';
import { isRevisionLabelsQuery, isSaveRevisionLabelsInput } from '../collaboration/storage/store-labels';
import { isMemoryTransferQuery, isImportMemoryInput } from '../collaboration/storage/store-transfer';
import { isNameCursor, isPendingQuery, isReceiptCursor } from '../collaboration/storage/validation';
import { isRevisionSearchQuery } from '../collaboration/storage/store-search';
import { isNativeSource, type BindSessionInput, type RevokeBindingInput } from '../collaboration/storage/store-bindings';
import { isHistoryPage, type JoinHistoryInput, type UnlinkHistoryInput } from '../collaboration/storage/store-history';
import type { ApproveContextInput, RevokeApprovalInput } from '../collaboration/storage/store-approvals';
import {
  openCollaborationStore,
  type CollaborationStore,
  type ConfirmReceiptsInput,
  type CreateGroupInput,
  type CreateSessionInput,
  type DeleteGroupInput,
  type DeleteSessionInput,
  type JoinGroupInput,
  type MembershipCommandInput,
  type PublishRevisionInput,
  type RecordCompactionEventInput,
  type RecordRestoreResultInput,
  type RenameGroupInput,
  type RevisionCommandInput,
  type SaveProfileInput,
  type SavePreCompactInput,
  type SaveSessionBlockersInput,
  type SetSubscriptionsInput,
  type SwitchGroupInput
} from '../collaboration/storage/store';
import type {
  StorageErrorCode,
  StorageResult
} from '../collaboration/storage/types';
import type {
  CollaborationWorkerRequest,
  CollaborationWorkerResponse
} from '../collaboration/storage/worker-protocol';

const port = parentPort;
if (!port) throw new Error('Collaboration worker must run inside a worker thread.');

let store: CollaborationStore | undefined;
let generation = 0;
let queue = Promise.resolve();

port.on('message', (request: CollaborationWorkerRequest) => {
  if (!request || !Number.isSafeInteger(request.callId) || request.callId < 1 ||
    !Number.isSafeInteger(request.generation) || request.generation < 1) {
    port.postMessage({
      type: 'response', callId: request?.callId, generation: request?.generation,
      result: invalid('Missing or invalid call identity.')
    });
    return;
  }
  queue = queue
    .then(async () => {
      const response = await handleRequest(request);
      port.postMessage(response);
    })
    .catch(error => {
      port.postMessage(responseFor(request, {
        ok: false,
        code: 'STORAGE_IO' satisfies StorageErrorCode,
        message: error instanceof Error ? error.message : String(error)
      }));
    });
});

async function handleRequest(
  request: CollaborationWorkerRequest
): Promise<CollaborationWorkerResponse> {
  if (request.type === 'open' || request.type === 'close') {
    if (request.generation <= generation) {
      return responseFor(request, invalid('Obsolete connection generation.'));
    }
    generation = request.generation;
    store?.close();
    store = undefined;
    if (request.type === 'close') return responseFor(request, success(null, 0));
    if (typeof request.dataRoot !== 'string' || typeof request.projectId !== 'string') {
      return responseFor(request, invalid('Invalid project binding.'));
    }
    const opened = await openCollaborationStore({
      dataRoot: request.dataRoot,
      projectId: request.projectId
    });
    if (!opened.ok) return responseFor(request, opened);
    store = opened.store;
    const state = opened.store.getStateRevision();
    if (!state.ok) {
      store.close();
      store = undefined;
      return responseFor(request, state);
    }
    return responseFor(request, success({
      projectId: opened.store.projectId,
      databasePath: opened.store.databasePath
    }, state.data));
  }

  if (request.type !== 'query' && request.type !== 'mutate') {
    return responseFor(request, invalid('Unsupported request type.'));
  }
  if (request.generation !== generation) {
    return responseFor(request, invalid('Obsolete connection generation.'));
  }
  if (!store) {
    return responseFor(request, unavailable('Collaboration store is not open.'));
  }
  if ((request.type === 'query' || request.type === 'mutate') && memoryOperations.has(request.operation) &&
      Object.keys(request).some(key => !['type', 'operation', 'payload', 'callId', 'generation'].includes(key) &&
        !(key === 'requestId' && request.type === 'mutate'))) {
    return responseFor(request, invalid('Invalid memory request envelope.'));
  }
  if (!isRecord(request.payload) || 'requestId' in request.payload ||
    'projectId' in request.payload || 'generation' in request.payload || 'callId' in request.payload) {
    return responseFor(request, invalid('Invalid request payload or duplicate identity.'));
  }

  const result = request.type === 'query'
    ? handleQuery(store, request.operation, request.payload)
    : handleMutation(store, request.operation, { ...request.payload, requestId: request.requestId });
  return responseFor(request, result);
}

function handleQuery(
  current: CollaborationStore,
  operation: string,
  payload: Record<string, unknown>
): StorageResult<unknown> {
  switch (operation) {
    case 'getStateRevision':
      if (Object.keys(payload).length) break;
      return current.getStateRevision();
    case 'getBinding':
      if (!matches(payload, { sessionId: string })) break;
      return current.getBinding(payload.sessionId);
    case 'getHistoryProfiles':
      if (!matches(payload, { sources: isHistoryPage })) break;
      return current.getHistoryProfiles(payload.sources);
    case 'getRevisionHead':
      if (!matches(payload, {
        groupId: string, subject: string, sessionId: string, membershipId: string, source: isNativeSource
      })) break;
      return current.getRevisionHead(payload.groupId, payload.subject, payload.sessionId, payload.membershipId, payload.source);
    case 'getPullOwners':
      if (!matches(payload, { bindingIds: strings })) break;
      return current.getPullOwners(payload.bindingIds);
    case 'listProposals':
      if (!matches(payload, { sessionId: string, membershipId: string })) break;
      return current.listProposals(payload.sessionId, payload.membershipId);
    case 'hasCommand':
      if (!matches(payload, { commandId: string })) break;
      return current.hasCommand(payload.commandId);
    case 'getOverviewPage':
      if (!matches(payload, {
        groupId: optional(string), groupAfter: optional(isNameCursor), memberAfter: optional(isNameCursor),
        independentAfter: optional(isNameCursor), limit: optional(integer), expectedStateRevision: optional(integer)
      })) break;
      return current.getOverviewPage(payload, payload.expectedStateRevision);
    case 'listGroups':
      if (!matches(payload, namePage)) break;
      return current.listGroups(payload.after, payload.limit);
    case 'listMembers':
      if (!matches(payload, { ...namePage, groupId: string })) break;
      return current.listMembers(payload.groupId, payload.after, payload.limit);
    case 'listIndependentSessions':
      if (!matches(payload, namePage)) break;
      return current.listIndependentSessions(payload.after, payload.limit);
    case 'getSession':
      if (!matches(payload, { sessionId: string })) break;
      return current.getSession(payload.sessionId);
    case 'getSessionDetail':
      if (!matches(payload, { sessionId: string })) break;
      return current.getSessionDetail(payload.sessionId);
    case 'getSessionPage':
      if (!matches(payload, {
        sessionId: string, beforeSeq: optional(integer), limit: optional(integer),
        pendingOnly: optional((value): value is boolean => typeof value === 'boolean')
      })) break;
      return current.getSessionPage(payload.sessionId, payload.beforeSeq, payload.limit, payload.pendingOnly);
    case 'projectGroupOverview':
      if (!matches(payload, { ...namePage, groupId: string })) break;
      return current.projectGroupOverview(payload.groupId, payload.after, payload.limit);
    case 'projectInbox':
      if (!matches(payload, { ...page, membershipId: string })) break;
      return current.projectInbox(payload.groupId, payload.membershipId, payload.beforeSeq, payload.limit);
    case 'listRevisions':
      if (!matches(payload, page)) break;
      return current.listRevisions(payload.groupId, payload.beforeSeq, payload.limit);
    case 'getRevision':
      if (!matches(payload, { ...namePage, groupId: string, seq: integer })) break;
      return current.getRevision(payload.groupId, payload.seq, payload.after, payload.limit);
    case 'searchRevisions':
      if (!isRevisionSearchQuery(payload)) break;
      return current.searchRevisions(payload);
    case 'getRevisionDiff':
      if (!isRevisionDiffQuery(payload)) break;
      return current.getRevisionDiff(payload);
    case 'getRevisionGraph':
      if (!isRevisionGraphQuery(payload)) break;
      return current.getRevisionGraph(payload);
    case 'getRevisionImpact':
      if (!isRevisionImpactQuery(payload)) break;
      return current.getRevisionImpact(payload);
    case 'getRevisionLabels':
      if (!isRevisionLabelsQuery(payload)) break;
      return current.getRevisionLabels(payload);
    case 'previewMemoryTransfer':
      if (!isMemoryTransferQuery(payload)) break;
      return current.previewMemoryTransfer(payload);
    case 'getPendingPage':
      if (!isPendingQuery(payload)) break;
      return current.getPendingPage(payload);
    case 'getRevisionTimeline':
      if (!matches(payload, { ...timelineTarget, beforeSeq: optional(integer) })) break;
      return current.getRevisionTimeline(payload.groupId, payload.seq, payload.expectedStateRevision, payload.beforeSeq, payload.limit);
    case 'getRevisionReceipts':
      if (!matches(payload, { ...timelineTarget, after: optional(isReceiptCursor) })) break;
      return current.getRevisionReceipts(payload.groupId, payload.seq, payload.expectedStateRevision, payload.after, payload.limit);
    case 'getDeliverableRevisions':
      if (!matches(payload, { groupId: string, membershipId: string, seqs })) break;
      return current.getDeliverableRevisions(payload.groupId, payload.membershipId, payload.seqs);
    case 'getSessionContextState':
      if (!matches(payload, { sessionId: string })) break;
      return current.getSessionContextState(payload.sessionId);
    case 'getRestoreBundle':
      if (!matches(payload, {
        sessionId: string, targetSessionId: optional(string), beforeSeq: optional(integer),
        taskRequiredSeqs: optional(seqs), skipRevisions: optional((v): v is boolean => typeof v === 'boolean')
      })) break;
      return current.getRestoreBundle(payload.sessionId, payload.targetSessionId, payload);
    default:
      return invalid('Unsupported query operation.');
  }
  return invalid('Invalid query payload.');
}

type Check<T> = (value: unknown) => value is T;

function matches<T extends object>(
  payload: Record<string, unknown>,
  fields: { [K in keyof T]-?: Check<T[K]> }
): payload is T & Record<string, unknown> {
  for (const key in fields) {
    if (!fields[key](payload[key])) return false;
  }
  return Object.keys(payload).every(key => Object.hasOwn(fields, key));
}

function optional<T>(check: Check<T>): Check<T | undefined> {
  return (value): value is T | undefined => value === undefined || check(value);
}

const string: Check<string> = value => typeof value === 'string';
const integer: Check<number> = (value): value is number => Number.isSafeInteger(value);
const time: Check<CommandTime> = (value): value is CommandTime => value === 'now' || integer(value);
const namePage = { after: optional(isNameCursor), limit: optional(integer) };
const page = { groupId: string, beforeSeq: optional(integer), limit: optional(integer) };
const timelineTarget = { groupId: string, seq: integer, expectedStateRevision: integer, limit: optional(integer) };
const strings: Check<string[]> = (value): value is string[] =>
  Array.isArray(value) && value.every(string);
const seqs: Check<number[]> = (value): value is number[] =>
  Array.isArray(value) && value.every(integer);
const mode = optional((value): value is 'auto' | 'paused' | 'confirm' =>
  value === 'auto' || value === 'paused' || value === 'confirm');
const base = { requestId: string, expectedStateRevision: optional(integer) };
const proposalEvent = { requestId: string, bindingId: string, owner: string, membershipId: string,
  eventId: string, expiresAtMs: integer };
const member = { ...base, groupId: string, membershipId: string };
type SubscriptionUpdate = NonNullable<SaveProfileInput['subscriptions']>;
const subscriptions: Check<SubscriptionUpdate> = (value): value is SubscriptionUpdate =>
  isRecord(value) && matches<SubscriptionUpdate>(value, { groupId: string, membershipId: string, topics: strings });

function handleMutation(
  current: CollaborationStore,
  operation: string,
  payload: Record<string, unknown>
): StorageResult<unknown> {
  switch (operation) {
    case 'saveRevisionLabels':
      if (!isSaveRevisionLabelsInput(payload)) break;
      return current.saveRevisionLabels(payload);
    case 'importMemory':
      if (!isImportMemoryInput(payload)) break;
      return current.importMemory(payload);
    case 'pull': {
      const { requestId, ...command } = payload;
      if (typeof requestId !== 'string' || !isPullCommand(command)) break;
      return current.pull(command);
    }
    case 'submitProposal':
      if (!matches(payload, { ...proposalEvent, proposal: isProposalInput, turnRef: optional(string) })) break;
      return current.submitProposal(payload);
    case 'submitDecision':
      if (!matches(payload, { ...proposalEvent, decision: isDecision })) break;
      return current.submitDecision(payload);
    case 'dismissProposal':
      if (!matches(payload, {
        requestId: string, sessionId: string, membershipId: string, id: string, expectedStateRevision: integer
      })) break;
      return current.dismissProposal(payload);
    case 'approveContext':
      if (!matches<ApproveContextInput>(payload, {
        ...member, expectedStateRevision: integer, bindingId: string, seqs, criticalSeqs: seqs,
        digest: string, deadlineMs: integer,
        language: optional((value): value is 'zh-CN' | 'en' => value === 'zh-CN' || value === 'en')
      })) break;
      return current.approveContext(payload);
    case 'revokeApproval':
      if (!matches<RevokeApprovalInput>(payload, { ...member, expectedStateRevision: integer, seq: integer })) break;
      return current.revokeApproval(payload);
    case 'bindSession':
      if (!matches<BindSessionInput>(payload, {
        requestId: string, sessionId: string, expectedStateRevision: integer, source: isNativeSource
      })) break;
      return current.bindSession(payload);
    case 'joinHistory':
      if (!matches<JoinHistoryInput>(payload, {
        ...member, expectedStateRevision: integer, source: isNativeSource, sessionId: string, topics: strings,
        newGroupName: optional(string), name: optional(string), role: optional(string), mode,
        reuse: optional((value): value is true => value === true), switchFrom: optional(string)
      })) break;
      return current.joinHistory(payload);
    case 'unlinkHistory':
      if (!matches<UnlinkHistoryInput>(payload, { requestId: string, expectedStateRevision: integer, sessionId: string })) break;
      return current.unlinkHistory(payload);
    case 'revokeBinding':
      if (!matches<RevokeBindingInput>(payload, {
        requestId: string, sessionId: string, expectedStateRevision: integer, bindingId: string
      })) break;
      return current.revokeBinding(payload);
    case 'createGroup':
      if (!matches<CreateGroupInput>(payload, { ...base, id: string, name: string })) break;
      return current.createGroup(payload);
    case 'renameGroup':
      if (!matches<RenameGroupInput>(payload, { ...base, groupId: string, name: string })) break;
      return current.renameGroup(payload);
    case 'deleteGroup':
      if (!matches<DeleteGroupInput>(payload, { ...base, groupId: string })) break;
      return current.deleteGroup(payload);
    case 'createSession':
      if (!matches<CreateSessionInput>(payload, {
        ...base, id: string, agent: string, name: string, role: string, mode
      })) break;
      return current.createSession(payload);
    case 'deleteSession':
      if (!matches<DeleteSessionInput>(payload, { ...base, sessionId: string })) break;
      return current.deleteSession(payload);
    case 'saveProfile':
      if (!matches<SaveProfileInput>(payload, {
        ...base, id: string, name: optional(string), role: optional(string),
        rules: optional(string), workNote: optional(string), mode,
        fileLabel: optional((value): value is string | null => value === null || string(value)),
        subscriptions: optional(subscriptions)
      })) break;
      return current.saveProfile(payload);
    case 'joinGroup':
      if (!matches<JoinGroupInput>(payload, {
        ...member, sessionId: string, topics: strings, joinedAtMs: time
      })) break;
      return current.joinGroup(payload);
    case 'switchGroup':
      if (!matches<SwitchGroupInput>(payload, {
        ...member, targetGroupId: string, newMembershipId: string, topics: strings,
        leftAtMs: time, joinedAtMs: time
      })) break;
      return current.switchGroup(payload);
    case 'leaveGroup':
      if (!matches<MembershipCommandInput & { leftAtMs: CommandTime }>(payload, {
        ...member, leftAtMs: time
      })) break;
      return current.leaveGroup(payload);
    case 'setSubscriptions':
      if (!matches<SetSubscriptionsInput>(payload, { ...member, topics: strings })) break;
      return current.setSubscriptions(payload);
    case 'publishRevision':
      if (!matches<PublishRevisionInput>(payload, {
        ...base, groupId: string, sourceMemberId: optional(string), subject: string,
        baseSeq: optional(integer), requiresSeqs: optional(seqs), topic: string, title: string, body: string,
        risk: (value): value is 'normal' | 'critical' => value === 'normal' || value === 'critical',
        status: (value): value is 'active' | 'review' => value === 'active' || value === 'review',
        publishedAtMs: time
      })) break;
      return current.publishRevision(payload);
    case 'withdrawRevision':
    case 'deleteRevisionContent':
      if (!matches<RevisionCommandInput>(payload, { ...base, groupId: string, seq: integer })) break;
      return operation === 'withdrawRevision'
        ? current.withdrawRevision(payload)
        : current.deleteRevisionContent(payload);
    case 'confirmReceipts':
      if (!matches<ConfirmReceiptsInput>(payload, { ...member, seqs, receivedAtMs: time })) break;
      return current.confirmReceipts(payload);
    case 'recordCompactionEvent':
      if (!matches<RecordCompactionEventInput>(payload, {
        ...base,
        sessionId: string,
        eventId: string,
        correlationKey: optional(string),
        source: string,
        outcome: (v): v is 'completed' | 'cancelled' | 'unknown' =>
          v === 'completed' || v === 'cancelled' || v === 'unknown',
        occurredAtMs: time
      })) break;
      return current.recordCompactionEvent(payload);
    case 'savePreCompact':
      if (!matches<SavePreCompactInput>(payload, {
        requestId: string, sessionId: string, bindingId: string, deadline: integer,
        guide: optional((v): v is NonNullable<SavePreCompactInput['guide']> =>
          isRecord(v) && matches(v, { stateRevision: integer, seqs }))
      })) break;
      return current.savePreCompact(payload);
    case 'nativeRestore': {
      const { requestId, ...command } = payload;
      if (typeof requestId !== 'string' || !isRestoreCommand(command)) break;
      return current.nativeRestore(command);
    }
    case 'saveSessionBlockers':
      if (!matches<SaveSessionBlockersInput>(payload, {
        ...base,
        sessionId: string,
        blockers: (v): v is SaveSessionBlockersInput['blockers'] => Array.isArray(v),
        savedAtMs: time
      })) break;
      return current.saveSessionBlockers(payload);
    case 'recordRestoreResult':
      if (!matches<RecordRestoreResultInput>(payload, {
        ...base,
        id: string,
        sessionId: string,
        epoch: integer,
        planDigest: string,
        status: (v): v is 'generated' | 'handed_off' | 'confirmed' =>
          v === 'generated' || v === 'handed_off' || v === 'confirmed',
        byteLength: integer,
        omittedCount: integer,
        timestampMs: time
      })) break;
      return current.recordRestoreResult(payload);
    default:
      return invalid('Unsupported mutation operation.');
  }
  return invalid('Invalid mutation payload.');
}

const memoryOperations = new Set([
  'listProposals', 'submitProposal', 'submitDecision', 'dismissProposal',
  'getHistoryProfiles', 'getRevisionHead', 'joinHistory', 'unlinkHistory',
  'searchRevisions', 'getRevisionDiff', 'getRevisionGraph', 'getRevisionImpact',
  'getRevisionLabels', 'saveRevisionLabels', 'previewMemoryTransfer', 'importMemory'
]);

function responseFor(
  request: CollaborationWorkerRequest,
  result: StorageResult<unknown>
): CollaborationWorkerResponse {
  // SQLite errors and thrown exceptions may quote user input.
  if (!result.ok && (request.type === 'query' || request.type === 'mutate') && memoryOperations.has(request.operation)) {
    result = { ok: false, code: result.code, message: 'Memory operation failed.' };
  }
  return { type: 'response', callId: request.callId, generation: request.generation, result };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function success<T>(data: T, stateRevision: number): StorageResult<T> {
  return { ok: true, data, stateRevision, replayed: false };
}

function invalid(message: string): StorageResult<never> {
  return { ok: false, code: 'INVALID_INPUT', message };
}

function unavailable(message: string): StorageResult<never> {
  return { ok: false, code: 'STORAGE_UNAVAILABLE', message };
}
