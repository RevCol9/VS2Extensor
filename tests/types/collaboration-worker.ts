import type { ProjectConnection } from '../../src/collaboration/storage/worker-client';
import type { WorkerCommand } from '../../src/collaboration/storage/worker-protocol';
import type { RestoreBundle, SessionPage } from '../../src/collaboration/storage/types';

// Compile only. An unused @ts-expect-error makes typecheck fail if an API is widened.
declare const connection: ProjectConnection;
declare function expectType<T>(value: T): void;

const page = await connection.query('getSessionPage', { sessionId: 's', pendingOnly: true });
if (page.ok) {
  expectType<SessionPage>(page.data);
  // @ts-expect-error a page is not a restore bundle
  expectType<RestoreBundle>(page.data);
}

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
