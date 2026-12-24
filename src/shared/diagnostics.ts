// Only fixed labels and local counters may reach a sink. Never pass a request, path or Error object.
const stages = [
  'usage.refresh', 'scan.worker', 'collab.protocol', 'collab.view', 'collab.project.resolve',
  'collab.project.open', 'collab.host', 'collab.host.reconnect', 'collab.worker',
  'collab.worker.timeout', 'collab.worker.lateReply', 'collab.worker.lifecycle', 'collab.migration'
] as const;
const operations = [
  'refresh', 'scan', 'decode', 'dispatch', 'resolve', 'open', 'close', 'query', 'mutate',
  'declaration', 'preflight', 'backup', 'apply', 'verify', 'commit'
] as const;
const codes = new Set([
  'INVALID_VIEW', 'INVALID_INPUT', 'INVALID_STATE', 'INVALID_RESPONSE', 'UNTRUSTED', 'NO_PROJECT',
  'ROOT_SELECTION_REQUIRED', 'INVALID_PROJECT_ROOT', 'INVALID_DATA_ROOT', 'INVALID_PROJECT_ID',
  'STORAGE_UNAVAILABLE', 'STORAGE_BUSY', 'STORAGE_IO', 'SCHEMA_UNKNOWN', 'SCHEMA_UNSUPPORTED',
  'PROJECT_MISMATCH', 'NOT_FOUND', 'NOT_AUTHORIZED', 'CONFLICT', 'REVISION_CONFLICT',
  'IDEMPOTENCY_MISMATCH', 'PREVIEW_STALE', 'COPY_FAILED', 'OUTCOME_UNKNOWN', 'WORKER_TIMEOUT',
  'WORKER_FAILED', 'WORKER_CLOSED', 'WORKER_CANCELLED', 'WORKER_BUSY', 'DATA_DIRECTORY_NOT_FOUND',
  'SCAN_FAILED', 'PROVIDER_FAILED', 'UNKNOWN'
]);

export interface DiagnosticEvent {
  stage: typeof stages[number];
  operation: typeof operations[number];
  code: string;
  durationMs?: number;
  requestId?: number;
  count?: number;
}

export interface DiagnosticsSink {
  record(event: DiagnosticEvent): void;
}

export function sanitizeDiagnosticEvent(event: DiagnosticEvent): DiagnosticEvent | undefined {
  if (!stages.includes(event.stage) || !operations.includes(event.operation)) return;
  const clean: DiagnosticEvent = {
    stage: event.stage, operation: event.operation, code: codes.has(event.code) ? event.code : 'UNKNOWN'
  };
  for (const field of ['durationMs', 'requestId', 'count'] as const) {
    const value = event[field];
    if (value !== undefined && Number.isSafeInteger(value) && value >= 0) clean[field] = value;
  }
  return clean;
}

export function safeRecord(sink: DiagnosticsSink | undefined, event: DiagnosticEvent): void {
  if (!sink) return;
  try {
    const clean = sanitizeDiagnosticEvent(event);
    if (clean) sink.record(clean);
  } catch {
    // A diagnostic failure cannot change a storage or scan outcome.
  }
}

export function createLineDiagnosticsSink(write: (line: string) => void): DiagnosticsSink {
  return { record(event) {
    const clean = sanitizeDiagnosticEvent(event);
    if (clean) write(JSON.stringify(clean));
  } };
}
