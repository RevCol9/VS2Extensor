import type { ProjectConnection } from '../../src/collaboration/storage/worker-client';
import type { WorkerCommand } from '../../src/collaboration/storage/worker-protocol';
import type { PendingCounts, PendingPage } from '../../src/collaboration/storage/store-pending';
import type { RevisionSearchPage } from '../../src/collaboration/storage/store-search';
import type { RevisionReceiptPage, RevisionTimelinePage } from '../../src/collaboration/storage/store-timeline';
import type { RestoreBundle, SessionPage } from '../../src/collaboration/storage/types';
import type { PendingCursor, ReceiptCursor } from '../../src/collaboration/storage/validation';

// Compile only. An unused @ts-expect-error makes typecheck fail if an API is widened.
declare const connection: ProjectConnection;
declare function expectType<T>(value: T): void;

const page = await connection.query('getSessionPage', { sessionId: 's', pendingOnly: true });
if (page.ok) {
  expectType<SessionPage>(page.data);
  expectType<PendingCounts | undefined>(page.data.inbox?.pendingCounts);
  // @ts-expect-error a page is not a restore bundle
  expectType<RestoreBundle>(page.data);
}

const anchor = { groupId: 'g', seq: 1 };
const target = { ...anchor, expectedStateRevision: 0 };
const timeline = await connection.query('getRevisionTimeline', { ...target, beforeSeq: 2, limit: 1 });
if (timeline.ok) {
  expectType<RevisionTimelinePage>(timeline.data);
  // @ts-expect-error timeline entries never expose the body
  expectType<string>(timeline.data.items[0].body);
}
const after: ReceiptCursor = { receivedAtMs: 1, membershipId: 'm' };
const receipts = await connection.query('getRevisionReceipts', { ...target, after });
if (receipts.ok) {
  expectType<RevisionReceiptPage>(receipts.data);
  expectType<ReceiptCursor | undefined>(receipts.data.nextCursor);
}
// @ts-expect-error timeline queries require the snapshot revision
await connection.query('getRevisionTimeline', anchor);
// @ts-expect-error receipt queries require the snapshot revision
await connection.query('getRevisionReceipts', anchor);
// @ts-expect-error delivery name cursors cannot page receipts
await connection.query('getRevisionReceipts', { ...target, after: { name: 'A', id: 'm' } });
// @ts-expect-error the subject is resolved from the anchor
expectType<WorkerCommand>({ type: 'query', operation: 'getRevisionTimeline', payload: { ...target, subject: 'x' } });

const scope = { groupId: 'g', expectedStateRevision: 0 };
const search = { ...scope, query: '接口', status: 'all' } as const;
const hits = await connection.query('searchRevisions', {
  ...search, topic: 'api', after: { rank: 2, seq: 3 }, limit: 1
});
if (hits.ok) {
  expectType<RevisionSearchPage>(hits.data);
  expectType<{ rank: number; seq: number } | undefined>(hits.data.nextCursor);
  expectType<string | undefined>(hits.data.items[0].snippet);
  // @ts-expect-error search hits are locators, never full details
  hits.data.items[0].body;
  // @ts-expect-error dependencies require a fresh detail read
  hits.data.items[0].requiresSeqs;
}
// @ts-expect-error search requires a snapshot revision
await connection.query('searchRevisions', { groupId: 'g', query: 'v3', status: 'active' });
// @ts-expect-error receipt cursors cannot page search hits
await connection.query('searchRevisions', { ...search, after });
// @ts-expect-error a caller cannot supply a session identity
expectType<WorkerCommand>({ type: 'query', operation: 'searchRevisions', payload: { ...search, sessionId: 's' } });
// @ts-expect-error search is read-only
await connection.mutate('searchRevisions', search);

const cursor: PendingCursor = { seq: 1, membershipId: 'm' };
const pending = await connection.query('getPendingPage', {
  ...scope, membershipId: 'm', kind: 'verify', after: cursor, limit: 1
});
if (pending.ok) {
  expectType<PendingPage>(pending.data);
  expectType<PendingCounts>(pending.data.counts);
  expectType<PendingCursor | undefined>(pending.data.nextCursor);
  const item = pending.data.items[0];
  expectType<'approval' | 'verify' | 'blocked'>(item.kind);
  expectType<'unavailable' | 'overflow' | 'handedOff' | 'failed' | 'unknown' | 'authorized' | undefined>(item.reason);
  expectType<true | undefined>(item.received);
  // @ts-expect-error only the Host wraps the page
  pending.data.pending;
  // @ts-expect-error pending summaries cannot deliver content
  item.body;
  // @ts-expect-error even a blocked item cannot reveal its prerequisites
  item.requiresSeqs;
  // @ts-expect-error private binding identity stays out of pending summaries
  item.bindingId;
  // @ts-expect-error private session notes stay out of pending summaries
  item.workNote;
}
// @ts-expect-error pending pages require a snapshot revision
await connection.query('getPendingPage', { groupId: 'g' });
// @ts-expect-error a receipt cursor cannot page pending items
await connection.query('getPendingPage', { ...scope, after });
// @ts-expect-error inbox readiness is not a pending kind
await connection.query('getPendingPage', { ...scope, kind: 'ready' });
// @ts-expect-error member filtering cannot be replaced with a session selector
expectType<WorkerCommand>({ type: 'query', operation: 'getPendingPage', payload: { ...scope, sessionId: 's' } });
// @ts-expect-error pending pages are read-only
await connection.mutate('getPendingPage', scope);
const receiptWrite = { ...scope, membershipId: 'm', seqs: [1], receivedAtMs: 1 };
// @ts-expect-error a pending cursor must never extend the receipt write contract
expectType<WorkerCommand>({ type: 'mutate', requestId: 'r', operation: 'confirmReceipts', payload: { ...receiptWrite, after: cursor } });

// @ts-expect-error a raw query must carry the payload for its specific operation
expectType<WorkerCommand>({ type: 'query', operation: 'getRestoreBundle', payload: { groupId: 'g' } });
// @ts-expect-error group data cannot be used as a pull command
expectType<WorkerCommand>({ type: 'mutate', operation: 'pull', requestId: 'r', payload: { id: 'g', name: 'G' } });
const bundle = await connection.query('getRestoreBundle', { sessionId: 's', targetSessionId: 't' });
if (bundle.ok) expectType<RestoreBundle>(bundle.data);
const groups = await connection.query('listGroups');
if (groups.ok) expectType<string>(groups.data[0].name);
const channel = { owner: 'owner', bindingId: 'binding' };
const pull = await connection.mutate('pull', { ...channel, action: 'claim', tokens: 2048, deadline: 1 });
if (pull.ok && pull.data && typeof pull.data === 'object') {
  expectType<string>(pull.data.planId);
  // @ts-expect-error a claim cannot be used as a session page
  expectType<SessionPage>(pull.data);
}
// @ts-expect-error sessionId is required
await connection.query('getSessionPage');
// @ts-expect-error pendingOnly must be boolean
await connection.query('getSessionPage', { sessionId: 's', pendingOnly: 'yes' });
// @ts-expect-error restore targets are session IDs
await connection.query('getRestoreBundle', { sessionId: 's', targetSessionId: 1 });
// @ts-expect-error state revision accepts no payload fields
await connection.query('getStateRevision', { sessionId: 's' });
// @ts-expect-error send requires the claimed plan
await connection.mutate('pull', { ...channel, action: 'send', tokens: 2048, deadline: 1 });
// @ts-expect-error request identity travels outside the payload
await connection.mutate('createGroup', { id: 'g', name: 'group', requestId: 'r' });
// @ts-expect-error native restore complete requires a correlation key
await connection.mutate('nativeRestore', { action: 'complete', sessionId: 's', bindingId: 'b' });
// @ts-expect-error operation and payload must belong to the same call
await connection.query('getBinding', { commandId: 'r' });
// @ts-expect-error no pull command accepts a made-up action
await connection.mutate('pull', { ...channel, action: 'read' });
const created = await connection.mutate('createGroup', { id: 'g', name: 'group' });
if (created.ok) {
  expectType<string>(created.data);
  // @ts-expect-error mutation returns an ID rather than a page
  expectType<SessionPage>(created.data);
}
