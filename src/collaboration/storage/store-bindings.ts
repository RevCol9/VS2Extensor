import { randomUUID } from 'node:crypto';
import { commandHash, resultRef } from './command';
import { changed, invalidInput, invalidState, notAuthorized, text, type StoreContext } from './store-helpers';
import { isOpaqueId, isPageSize, isTimestamp } from './validation';

const agents = { codex: 'Codex', 'claude-code': 'Claude Code', 'antigravity-app': 'Antigravity', agy: 'agy CLI' };

// Recognizing a native identity does not enable its transport. Check both sides
// even for older generations, including agy bindings saved under Antigravity.
const codexBinding = "(b.adapter_id = 'codex' AND s.agent = 'Codex')";
const claudeBinding = "(b.adapter_id = 'claude-code' AND s.agent = 'Claude Code')";
export const supportedBinding = `(${codexBinding} OR ${claudeBinding})`;
// Only Claude approvals require a local root (stored as ''). Pull checks both roots.
export const localClaudeRoot = `(${claudeBinding} AND b.native_agent_id = '' AND b.environment_id = 'local:${process.platform}')`;
export const localCodexRoot = `(${codexBinding} AND b.native_agent_id = '' AND b.environment_id = 'local:${process.platform}')`;
export const localPullRoot = `(${localCodexRoot} OR ${localClaudeRoot})`;
export const approvalBinding = `(${codexBinding} OR ${localClaudeRoot})`;

// A store instance owns a different grant for each permission level. The
// scopes share v13's store_id slot and expire together with the connection.
export function proposalStoreId(storeId: string, autoDetect: boolean | 'local' = false) {
  return autoDetect === 'local' ? 'local-decision:' + storeId : autoDetect ? 'decision:' + storeId : storeId;
}

export interface NativeSource {
  environmentId: string;
  adapterId: string;
  installationId: string;
  nativeSessionId: string;
  // null means a verified root. Missing or ambiguous identity is invalid.
  nativeAgentId: string | null;
}

export function sourceAgent(source: NativeSource) {
  return agents[source.adapterId as keyof typeof agents];
}

// Reuse the host-verified native identity without storing paths, titles or conversation IDs.
export function historyKey(source: NativeSource) {
  return commandHash('history', { ...source });
}

interface BindingCommand {
  requestId: string;
  sessionId: string;
  expectedStateRevision: number;
}
export interface BindSessionInput extends BindingCommand { source: NativeSource }
export interface RevokeBindingInput extends BindingCommand { bindingId: string }

export function isNativeSource(value: unknown): value is NativeSource {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 5) return false;
  const s = value as Record<string, unknown>;
  return isOpaqueId(s.environmentId) && isOpaqueId(s.adapterId) && Object.hasOwn(agents, s.adapterId) &&
    isOpaqueId(s.installationId) && isOpaqueId(s.nativeSessionId) &&
    (s.nativeAgentId === null || isOpaqueId(s.nativeAgentId));
}

export function getBinding(ctx: StoreContext, sessionId: string) {
  if (!isOpaqueId(sessionId)) return invalidInput('Invalid session.');
  return ctx.read(() => {
    const row = ctx.database.prepare(`
      SELECT id, environment_id, adapter_id, installation_id, native_session_id, native_agent_id
      FROM bindings WHERE session_id = ?
    `).get(sessionId);
    if (!row) return undefined;
    return {
      id: text(row.id), environmentId: text(row.environment_id), adapterId: text(row.adapter_id),
      installationId: text(row.installation_id), nativeSessionId: text(row.native_session_id),
      nativeAgentId: text(row.native_agent_id) || null
    };
  });
}

// Focus checks need only the exact binding generation and owner, never the native identity.
export function getPullOwners(ctx: StoreContext, bindingIds: string[]) {
  if (!Array.isArray(bindingIds) || !isPageSize(bindingIds.length) ||
      !bindingIds.every(isOpaqueId) || new Set(bindingIds).size !== bindingIds.length) {
    return invalidInput('Invalid binding selection.');
  }
  return ctx.read(() => ctx.database.prepare(`
    SELECT b.id, b.pull_owner FROM bindings b JOIN sessions s ON s.id = b.session_id
    WHERE b.id IN (SELECT value FROM json_each(?)) AND ${supportedBinding}
  `).all(JSON.stringify(bindingIds)).map(row => ({ id: text(row.id), owner: text(row.pull_owner) })));
}

export function bindSession(ctx: StoreContext, input: BindSessionInput) {
  const { sessionId, source } = input;
  if (!isOpaqueId(sessionId) || !isTimestamp(input.expectedStateRevision) || !isNativeSource(source)) {
    return invalidInput('Invalid binding.');
  }
  return ctx.executeCommand(input, 'bindSession', { sessionId, source }, () => {
    const session = ctx.database.prepare('SELECT agent FROM sessions WHERE id = ?').get(sessionId);
    if (session?.agent !== sourceAgent(source)) return invalidState('Incompatible agent.');
    const key = historyKey(source);
    if (ctx.database.prepare(`
      SELECT 1 FROM history_links WHERE (session_id = ? AND source_key <> ?)
        OR (source_key = ? AND session_id <> ?)
    `).get(sessionId, key, key, sessionId)) return invalidState('Unlink the conflicting history source first.');
    // A fresh generation invalidates even an identical re-pair. Never reuse an ID on ABA.
    const id = randomUUID();
    ctx.database.prepare('DELETE FROM bindings WHERE session_id = ?').run(sessionId);
    ctx.database.prepare(`
      INSERT INTO bindings (session_id, id, environment_id, adapter_id, installation_id, native_session_id, native_agent_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(sessionId, id, source.environmentId, source.adapterId, source.installationId,
      source.nativeSessionId, source.nativeAgentId ?? '');
    return changed(resultRef([id]));
  });
}

export function revokeBinding(ctx: StoreContext, input: RevokeBindingInput, bindingActor?: string) {
  const { sessionId, bindingId } = input;
  if (!isOpaqueId(sessionId) || !isOpaqueId(bindingId) || !isTimestamp(input.expectedStateRevision) ||
      (bindingActor !== undefined && bindingActor !== bindingId)) return invalidInput('Invalid revocation.');
  return ctx.executeCommand(input, 'revokeBinding', { sessionId, bindingId }, () => {
    const result = ctx.database.prepare('DELETE FROM bindings WHERE session_id = ? AND id = ?').run(sessionId, bindingId);
    return result.changes === 1 ? changed(resultRef([sessionId])) : notAuthorized('Binding changed.');
  }, bindingActor);
}
