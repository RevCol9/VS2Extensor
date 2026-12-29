import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { isPathWithinWorkspace } from '../../workspace/scope';
import { canonical } from '../adapters/codex-file';
import {
  discoverHistory, readHistory, verifyHistory,
  type HistoryDirectory, type HistoryEntry, type HistoryScope, type HistoryTool
} from '../adapters/history';
import type { HostWorkspaceRoot } from './controller';
import { failureResponse, mapFailure, parseRefArray, successResponse } from './errors';
import { checkedMemoryPage, type ActiveProjectBinding, type MemoryScope } from './handlers';
import { resourceId } from './requests';
import { redactCredentials } from './sanitize';
import type { CollabRequest, CollabResponseMessage, HistoryItem, HistoryRequest } from './types';

const PAGE_SIZE = 20;
const TTL = 10 * 60 * 1000;

export function isHistoryRequest(request: CollabRequest): request is HistoryRequest {
  return request.type === 'collab.listHistory' || request.type === 'collab.previewHistory' ||
    request.type === 'collab.joinHistory' || request.type === 'collab.unlinkHistory' ||
    request.type === 'collab.getHistoryBase' || request.type === 'collab.closeHistory';
}

interface Directory {
  key: string;
  tool: HistoryTool;
  expires: number;
  data: HistoryDirectory;
}

function projectLabel(path: string) {
  if (!path) return '';
  const name = basename(path) || path;
  return redactCredentials(name.slice(0, 100) + ' · ' + dirname(path).slice(-240)).text
    .replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ');
}

// Only metadata survives a view rotation. File evidence and byte offsets stay in the host.
// Each new view must select a tool before it can obtain fresh, project-scoped references.
export class HistoryBrowser {
  private directory?: Directory;
  private pending?: AbortController;
  private grant = randomUUID();
  private readonly selections = new Map<string, HistoryEntry>();
  private readonly pages = new Map<string, number>();
  private next?: { ref: string; cursor: string; offset: number };
  private reviewed?: {
    ref: string; groupId: string; membershipId: string; subject: string; version: number; baseSeq?: number
  };

  constructor(
    private readonly now: () => number,
    private readonly home: (tool: HistoryTool) => string | undefined,
    private readonly workerPath?: string
  ) {}

  private revokeReferences() {
    this.grant = randomUUID();
    this.reviewed = undefined;
    this.selections.clear();
    this.pages.clear();
    this.next = undefined;
  }

  get open() { return this.pending !== undefined; }

  // Keep only the reviewed target. The private draft never enters this cache.
  canPublish({ payload, expectedStateRevision }: Extract<CollabRequest, { type: 'collab.publish' }>) {
    const review = this.reviewed;
    return !!review && !!this.directory && this.directory.expires > this.now() &&
      review.ref === payload.historyRef && review.membershipId === payload.sourceMemberId &&
      review.subject === payload.subject && review.groupId === payload.groupId &&
      review.baseSeq === payload.baseSeq && review.version === expectedStateRevision;
  }

  clear(keepDirectory = false) {
    this.pending?.abort();
    this.pending = undefined;
    this.revokeReferences();
    if (!keepDirectory) this.directory = undefined;
  }

  // Begin before resolving the project. Closing the panel also cancels queued discoveries.
  begin() {
    this.pending?.abort();
    this.reviewed = undefined;
    this.pending = new AbortController();
    return this.pending.signal;
  }

  async handle(
    request: Exclude<HistoryRequest, { type: 'collab.closeHistory' }>, active: ActiveProjectBinding,
    roots: readonly HostWorkspaceRoot[], access: MemoryScope, cancel: AbortSignal
  ): Promise<CollabResponseMessage> {
    const { requestId, viewId } = request;
    const { connection, projectId } = active;
    const signal = AbortSignal.any([cancel, connection.invalidated]);
    const stale = () => failureResponse(requestId, viewId, 0, {
      code: 'INVALID_STATE', message: 'History changed or expired. Refresh the directory and review your selection.'
    });
    const current = () => !signal.aborted && access.isCurrent();
    if (!current()) return stale();
    if (request.type === 'collab.unlinkHistory') {
      const result = await connection.mutate('unlinkHistory', {
        sessionId: request.payload.sessionId, expectedStateRevision: request.expectedStateRevision
      }, requestId);
      return result.ok ? successResponse(requestId, viewId, result.stateRevision, null) : mapFailure(request, result);
    }

    const tool = request.type === 'collab.listHistory' ? request.payload.agent : this.directory?.tool;
    if (!tool) return stale();
    const home = this.home(tool);
    if (!home || roots.some(r => isPathWithinWorkspace(r.fsPath, home))) {
      this.clear();
      if (request.type !== 'collab.listHistory') return stale();
      const state = await connection.query('getStateRevision');
      return state.ok ? successResponse(requestId, viewId, state.stateRevision, { items: [], notice: 'unavailable' })
        : mapFailure(request, state);
    }
    const scope: HistoryScope = { root: active.rootFsPath, home, workerPath: this.workerPath,
      workspaceFolders: roots.map(root => ({ path: root.fsPath, name: root.label })) };
    const key = JSON.stringify([projectId, scope, tool]);
    const valid = (dir: Directory | undefined): dir is Directory =>
      !!dir && this.directory === dir && dir.key === key && dir.expires > this.now() && current() && this.home(tool) === home;

    try {
      if (request.type === 'collab.listHistory') {
        const { cursor, refresh } = request.payload;
        this.next = undefined;
        const start = cursor ? this.pages.get(cursor) : 0;
        if (start === undefined) return stale();
        let dir = this.directory;
        if (refresh || !valid(dir) || dir.data.unavailable) {
          if (cursor) return stale();
          this.revokeReferences();
          this.directory = undefined;
          const data = await discoverHistory(tool, scope, signal, PAGE_SIZE + 1);
          if (!current() || home !== this.home(tool)) return stale();
          this.directory = dir = { key, tool, data, expires: this.now() + TTL };
        }
        if (start && dir.data.loadThrough) {
          await dir.data.loadThrough(start + PAGE_SIZE + 1, signal);
          if (!valid(dir)) return stale();
        }
        const { entries, incomplete, unavailable } = dir.data;
        const page = entries.slice(start, start + PAGE_SIZE);
        const profiles = await connection.query('getHistoryProfiles', {
          sources: page.filter(e => !e.issue).map(e => e.source)
        });
        if (!profiles.ok) return mapFailure(request, profiles);
        if (!await access.sameProject() || !valid(dir)) return stale();

        let profileIndex = 0;
        const items = page.map((entry, index): HistoryItem => {
          const ref = this.grant + '.item.' + (start + index);
          const linked = entry.issue ? null : profiles.data[profileIndex++];
          const root = entry.project && roots.find(r => canonical(r.fsPath) === canonical(entry.project));
          const available = !entry.issue && root && root.id === active.rootId;
          const id = entry.source.nativeSessionId;
          const suffix = id.slice(-12);
          const identityLabel = entries.some(other => other !== entry && other.source.nativeSessionId.endsWith(suffix))
            ? suffix + ' · ' + createHash('sha256').update(id).digest('hex').slice(0, 8) : suffix;
          if (available) this.selections.set(ref, entry);
          return {
            ref, agent: tool, title: entry.title, updatedAt: entry.modifiedMs,
            identityLabel, projectLabel: projectLabel(entry.project),
            ...(root && { rootId: root.id }),
            ...(!available && { unavailableReason: entry.issue ?? 'unverified' }),
            ...(available && linked && { linked })
          };
        });
        const nextCursor = start + page.length < entries.length ? this.grant + '.page.' + (start + page.length) : undefined;
        if (nextCursor) this.pages.set(nextCursor, start + page.length);
        return successResponse(requestId, viewId, profiles.stateRevision, {
          items, nextCursor, notice: unavailable ?? (incomplete ? 'incomplete' : undefined)
        });
      }

      const directory = this.directory;
      const { ref } = request.payload;
      const item = this.selections.get(ref);
      if (!valid(directory) || !item) return stale();
      if (request.type === 'collab.previewHistory') {
        const { cursor } = request.payload;
        if (cursor && (this.next?.cursor !== cursor || this.next.ref !== ref)) return stale();
        const offset = cursor ? this.next?.offset : 0;
        if (offset === undefined) return stale();
        this.next = undefined;
        const page = await readHistory(item, scope, offset, signal);
        if (!page || !valid(directory)) return stale();
        const state = await connection.query('getStateRevision');
        if (!state.ok) return mapFailure(request, state);
        if (!await access.sameProject() || !valid(directory)) return stale();
        if (page.next !== undefined) this.next = { ref, cursor: randomUUID(), offset: page.next };
        return successResponse(requestId, viewId, state.stateRevision, {
          messages: page.messages, nextCursor: this.next?.cursor,
          notice: !page.messages.length ? 'metadata' : page.incomplete ? 'incomplete' : undefined
        });
      }

      if (!await verifyHistory(item, scope, signal) || !await access.sameProject() || !valid(directory)) return stale();
      if (request.type === 'collab.getHistoryBase') {
        const { sessionId, membershipId, groupId, subject } = request.payload;
        const result = await connection.query('getRevisionHead', { sessionId, membershipId, groupId, subject, source: item.source });
        const response = await checkedMemoryPage(request, { active, memoryScope: access }, result, head => ({ head }));
        if (!valid(directory)) return stale();
        if (response.ok && result.ok) {
          this.reviewed = { ref, groupId, membershipId, subject, version: result.stateRevision, baseSeq: result.data?.seq };
        }
        return response;
      }
      const { reuseSessionId, switchFrom, name, role, mode, topics, newGroupName } = request.payload;
      const result = await connection.mutate('joinHistory', {
        source: item.source, topics, expectedStateRevision: request.expectedStateRevision,
        sessionId: reuseSessionId ?? resourceId('ses', projectId, request),
        membershipId: resourceId('mem', projectId, request),
        groupId: request.payload.groupId ?? resourceId('grp', projectId, request),
        ...(newGroupName && { newGroupName }),
        ...(reuseSessionId ? { reuse: true, switchFrom } : { name, role, mode })
      }, requestId);
      if (!result.ok) return mapFailure(request, result);
      const [sessionId, groupId, membershipId] = parseRefArray(result.data);
      if (typeof sessionId !== 'string' || typeof groupId !== 'string' || typeof membershipId !== 'string') return stale();
      return successResponse(requestId, viewId, result.stateRevision, { sessionId, groupId, membershipId });
    } catch {
      return stale();
    }
  }
}
