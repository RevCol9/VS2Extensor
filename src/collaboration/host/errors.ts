import type { WorkerQueryResult } from '../storage/worker-protocol';
import {
  COLLAB_PROTOCOL_VERSION,
  type CollabError,
  type CollabErrorCode,
  type CollabRequest,
  type CollabResponseData,
  type CollabResponseMessage
} from './types';

export function successResponse(
  requestId: string,
  viewId: string,
  stateRevision: number,
  data: CollabResponseData
): CollabResponseMessage {
  return {
    protocol: COLLAB_PROTOCOL_VERSION,
    type: 'collab.response',
    requestId,
    viewId,
    stateRevision,
    ok: true,
    data
  };
}

export function failureResponse(
  requestId: string,
  viewId: string,
  stateRevision: number,
  error: CollabError
): CollabResponseMessage {
  return {
    protocol: COLLAB_PROTOCOL_VERSION,
    type: 'collab.response',
    requestId,
    viewId,
    stateRevision,
    ok: false,
    error
  };
}

export function mapFailure(
  request: CollabRequest,
  result: Exclude<WorkerQueryResult<unknown>, { ok: true }>
): CollabResponseMessage {
  return failureResponse(request.requestId, request.viewId, 0, sanitizeStorageError(result));
}

export function isWorkerTransportFailure(code: string): boolean {
  switch (code) {
    case 'WORKER_FAILED':
    case 'WORKER_TIMEOUT':
    case 'WORKER_CANCELLED':
    case 'WORKER_CLOSED':
    case 'WORKER_BUSY':
    case 'INVALID_RESPONSE':
      return true;
    default:
      return false;
  }
}

export function sanitizeStorageError(
  result: Exclude<WorkerQueryResult<unknown>, { ok: true }>
): CollabError {
  const outcome = 'outcome' in result && result.outcome === 'unknown' ? 'unknown' as const : undefined;
  const requestId = 'requestId' in result && typeof result.requestId === 'string'
    ? result.requestId
    : undefined;
  if (outcome === 'unknown') {
    return {
      code: 'OUTCOME_UNKNOWN',
      message: 'Write outcome is unknown. Refresh and verify before retrying with the same request.',
      outcome,
      ...(requestId ? { requestId } : {})
    };
  }
  const code = mapErrorCode(result.code);
  return { code, message: safeErrorMessage(code) };
}

function mapErrorCode(code: string): CollabErrorCode {
  switch (code) {
    case 'INVALID_DATA_ROOT':
    case 'INVALID_PROJECT_ID':
    case 'STORAGE_UNAVAILABLE':
      return 'STORAGE_UNAVAILABLE';
    case 'STORAGE_BUSY':
      return 'STORAGE_BUSY';
    case 'STORAGE_IO':
      return 'STORAGE_IO';
    case 'SCHEMA_UNKNOWN':
      return 'SCHEMA_UNKNOWN';
    case 'SCHEMA_UNSUPPORTED':
      return 'SCHEMA_UNSUPPORTED';
    case 'PROJECT_MISMATCH':
      return 'PROJECT_MISMATCH';
    case 'INVALID_INPUT':
      return 'INVALID_INPUT';
    case 'NOT_FOUND':
      return 'NOT_FOUND';
    case 'CONFLICT':
      return 'CONFLICT';
    case 'REVISION_CONFLICT':
      return 'REVISION_CONFLICT';
    case 'IDEMPOTENCY_MISMATCH':
      return 'IDEMPOTENCY_MISMATCH';
    case 'NOT_AUTHORIZED':
      return 'NOT_AUTHORIZED';
    case 'INVALID_STATE':
      return 'INVALID_STATE';
    case 'WORKER_TIMEOUT':
      return 'WORKER_TIMEOUT';
    default:
      return 'WORKER_FAILED';
  }
}

function safeErrorMessage(code: CollabErrorCode): string {
  switch (code) {
    case 'STORAGE_UNAVAILABLE':
      return 'Local collaboration storage is unavailable. Usage statistics remain accessible.';
    case 'STORAGE_BUSY':
      return 'Collaboration database is temporarily busy. Please retry.';
    case 'STORAGE_IO':
      return 'Could not read or write local collaboration storage.';
    case 'SCHEMA_UNKNOWN':
      return 'Collaboration database schema could not be verified. Original file was kept untouched.';
    case 'SCHEMA_UNSUPPORTED':
      return 'Collaboration database was created by a newer version of Extensor.';
    case 'PROJECT_MISMATCH':
      return 'Project database identity does not match this workspace.';
    case 'INVALID_INPUT':
      return 'Input validation failed. Check required fields and length limits.';
    case 'NOT_FOUND':
      return 'Requested collaboration item was not found.';
    case 'CONFLICT':
      return 'State changed in another view. Refresh and review before saving.';
    case 'REVISION_CONFLICT':
      return 'Another revision already moved this subject. Compare with the latest version before republishing.';
    case 'IDEMPOTENCY_MISMATCH':
      return 'Request identifier conflicts with a different operation.';
    case 'NOT_AUTHORIZED':
      return 'Operation is not authorized for the current membership or revision state.';
    case 'INVALID_STATE':
      return 'Action is not allowed in the current state.';
    case 'WORKER_TIMEOUT':
      return 'Collaboration operation timed out.';
    default:
      return 'Collaboration service encountered an error.';
  }
}

export function parseRefArray(ref: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(ref);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function firstRef(ref: string): string {
  const values = parseRefArray(ref);
  return typeof values[0] === 'string' ? values[0] : '';
}
