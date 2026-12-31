import { randomUUID } from 'node:crypto';
import { isProposalInput, proposalLifetimeMs, type ProposalInput } from '../domain/proposal';
import type { NativeSource } from '../storage/store-bindings';
import { MAX_PAGE_SIZE } from '../storage/validation';
import type { SessionPage } from '../storage/types';
import type { ActiveProjectBinding } from './handlers';
import type { CollabPullStatusMessage, PullStatus } from './types';
import { observeDecisions } from './decision-watch';

export interface ProposalScope {
  membershipId: string;
  expectedStateRevision: number;
  groupName: string;
  sessionName: string;
  topics: readonly string[];
}

export interface ProposalGrant extends Pick<ProposalScope, 'membershipId' | 'expectedStateRevision'> {
  expiresAtMs: number;
  autoDetect?: true | 'local';
  submit(eventId: string, proposal: ProposalInput, turnRef?: string): Promise<boolean>;
}

export interface ProposalPrompt extends Pick<ProposalScope, 'sessionName' | 'groupName' | 'topics'> {
  approve(detection?: { home: string; localOnly?: true; onInvalid(): void }): Promise<ProposalGrant | undefined>;
}

export type OpenPull = (active: ActiveProjectBinding, binding: NativeSource & { id: string },
  signal: AbortSignal, current: () => Promise<boolean>, onClose: () => void, owner: string,
  prompt?: ProposalPrompt) => Promise<boolean>;

interface Channel {
  controller: AbortController;
  id: string;
  owner: string;
  proposalExpiresAtMs?: number;
  autoDetect?: true | 'local';
}

// Only the window holding a live authenticated channel can assert "connected".
// The database owner can survive a crash or belong to another window.
export class PullConnections {
  private readonly channels = new Map<string, Channel>();
  private readonly pending = new Map<string, Channel>();
  private readonly interrupted = new Map<string, Pick<Channel, 'id' | 'owner'>>();
  private version = 0;

  constructor(private readonly notify: (sessionId: string, status: PullStatus, version: number,
    proposals?: Pick<CollabPullStatusMessage, 'proposalExpiresAtMs' | 'autoDetect' | 'proposalSaved'>) => void) {}

  private publish(sessionId: string, status: PullStatus, saved?: CollabPullStatusMessage['proposalSaved']) {
    const channel = this.channels.get(sessionId);
    const expires = channel?.proposalExpiresAtMs;
    this.notify(sessionId, status, ++this.version, expires && expires > Date.now() ? {
      proposalExpiresAtMs: expires, ...(channel.autoDetect && { autoDetect: channel.autoDetect }), ...(saved && { proposalSaved: saved })
    } : undefined);
  }

  connected(sessionId: string) {
    return this.channels.has(sessionId);
  }

  cancelPending(sessionId: string) {
    const attempt = this.pending.get(sessionId);
    this.pending.delete(sessionId);
    attempt?.controller.abort();
  }

  stop(sessionId: string, status?: PullStatus) {
    this.cancelPending(sessionId);
    this.disconnect(sessionId, status);
  }

  private disconnect(sessionId: string, status?: PullStatus) {
    const channel = this.channels.get(sessionId);
    this.channels.delete(sessionId);
    const lost = this.interrupted.delete(sessionId);
    // Detach first. Abort can synchronously invoke the adapter's close callback.
    channel?.controller.abort();
    if (status && (channel || lost)) this.publish(sessionId, status);
  }

  clear(reason: 'rotate' | 'reset' | 'invalidated') {
    for (const id of this.pending.keys()) this.cancelPending(id);
    if (reason === 'rotate') return;
    for (const id of this.channels.keys()) this.disconnect(id, reason === 'invalidated' ? 'unknown' : undefined);
    this.interrupted.clear();
  }

  async open(sessionId: string, active: ActiveProjectBinding, binding: NativeSource & { id: string },
    open: OpenPull, stillCurrent: () => Promise<boolean>, scope?: ProposalScope) {
    this.cancelPending(sessionId);
    const controller = new AbortController();
    const channel: Channel = { controller, id: binding.id, owner: randomUUID() };
    this.pending.set(sessionId, channel);
    const owns = () => this.pending.get(sessionId) === channel || this.channels.get(sessionId) === channel;
    const current = async () => owns() && await stillCurrent() && owns();
    const closed = () => {
      if (this.pending.get(sessionId) === channel) this.cancelPending(sessionId);
      if (this.channels.get(sessionId) !== channel) return;
      this.channels.delete(sessionId);
      controller.abort();
      // Retain at most one page of interruption hints for this project, never live handles.
      if (this.interrupted.size >= MAX_PAGE_SIZE) {
        const oldest = this.interrupted.keys().next().value;
        if (oldest !== undefined) this.interrupted.delete(oldest);
      }
      this.interrupted.set(sessionId, { id: channel.id, owner: channel.owner });
      this.publish(sessionId, 'interrupted');
    };
    // The launcher calls approve only after the native confirmation. A Webview request,
    // a paired session or a previous launch cannot create or extend this capability.
    let settle: ((connected: boolean) => void) | undefined;
    const saved = (change: NonNullable<CollabPullStatusMessage['proposalSaved']> = true) => {
      if (this.channels.get(sessionId) === channel) this.publish(sessionId, 'connected', change);
    };
    const approve: ProposalPrompt['approve'] = async detection => {
      if (!scope || (binding.adapterId !== 'codex' && binding.adapterId !== 'claude-code') ||
          binding.nativeAgentId !== null || (detection && binding.adapterId !== 'codex') || !await current()) return;
      const state = await active.connection.query('getStateRevision');
      if (!state.ok || state.stateRevision !== scope.expectedStateRevision ||
          this.pending.get(sessionId) !== channel || channel.proposalExpiresAtMs) return;
      const expiresAtMs = Date.now() + proposalLifetimeMs;
      channel.proposalExpiresAtMs = expiresAtMs;
      if (detection) {
        const connected = new Promise<boolean>(resolve => { settle = resolve; });
        const stop = await observeDecisions({
          active, home: detection.home, threadId: binding.nativeSessionId, bindingId: binding.id,
          owner: channel.owner, membershipId: scope.membershipId, expiresAtMs, signal: controller.signal,
          connected, current, onSaved: saved,
          onInvalid() {
            if (!owns()) return;
            closed();
            detection.onInvalid();
          }
        }).catch(() => undefined);
        if (!stop || !owns()) {
          stop?.();
          if (owns()) detection.onInvalid();
          return;
        }
        channel.autoDetect = detection.localOnly ? 'local' : true;
      }
      return {
        expiresAtMs, membershipId: scope.membershipId, expectedStateRevision: scope.expectedStateRevision,
        ...(channel.autoDetect && { autoDetect: channel.autoDetect }),
        async submit(eventId, proposal, turnRef) {
          if (detection?.localOnly || !isProposalInput(proposal) || !scope.topics.includes(proposal.topic) ||
              !await current() || !active.connection.isActive() || Date.now() >= expiresAtMs) return false;
          // Bound time in the worker queue as well as the lifetime of the terminal grant.
          const result = await active.connection.mutate('submitProposal', {
            bindingId: binding.id, owner: channel.owner, membershipId: scope.membershipId, eventId, ...(turnRef && { turnRef }),
            expiresAtMs: Math.min(expiresAtMs, Date.now() + 3500), proposal
          }, randomUUID(), 4000);
          if (result.ok && result.data) {
            saved(proposal.operation === 'revise' ? 'corrected' : proposal.operation === 'retract' ? 'withdrawn' : true);
          }
          return result.ok && result.data;
        }
      };
    };
    let ready = false;
    try {
      ready = await open(active, binding, controller.signal, current, closed, channel.owner, scope && {
        groupName: scope.groupName, sessionName: scope.sessionName, topics: scope.topics, approve
      });
    } catch {
      // A launch failure is not evidence of a previously authenticated connection.
    }
    settle?.(ready && owns() && active.connection.isActive());
    if (controller.signal.aborted) return 'cancelled';
    if (!ready || !owns() || !active.connection.isActive() || (scope && !channel.proposalExpiresAtMs)) {
      if (owns()) this.cancelPending(sessionId);
      return 'unavailable';
    }
    // Publish the authenticated successor before aborting its predecessor. Abort may call closed() inline.
    const previous = this.channels.get(sessionId);
    this.pending.delete(sessionId);
    this.interrupted.delete(sessionId);
    this.channels.set(sessionId, channel);
    previous?.controller.abort();
    if (channel.proposalExpiresAtMs) {
      // Keep ordinary pulls available when the separate proposal window ends.
      const expire = setTimeout(() => {
        if (this.channels.get(sessionId) !== channel) return;
        channel.proposalExpiresAtMs = undefined;
        channel.autoDetect = undefined;
        this.publish(sessionId, 'connected');
      }, Math.max(0, channel.proposalExpiresAtMs - Date.now())).unref();
      controller.signal.addEventListener('abort', () => clearTimeout(expire), { once: true });
    }
    this.publish(sessionId, 'connected');
    return 'connected';
  }

  // A detail query can straddle a close, a new launch or another window taking over.
  // Stamp its result at request time so a delayed reply cannot undo a newer event.
  snapshot(sessionId: string) {
    const pullVersion = this.version;
    const initial = this.channels.get(sessionId);
    const lastClosed = this.interrupted.get(sessionId);
    return (binding: SessionPage['pullBinding']) => {
      const channel = this.channels.get(sessionId);
      const previous = this.interrupted.get(sessionId);
      let pullStatus: PullStatus = 'unknown';
      if (binding) {
        if (channel?.id === binding.id && channel.owner === binding.owner) {
          pullStatus = 'connected';
        } else if (previous?.id === binding.id && (!binding.owner || previous.owner === binding.owner)) {
          pullStatus = 'interrupted';
        } else if (!binding.owner) {
          pullStatus = 'bound';
        }
      }
      if (previous && previous === lastClosed && pullStatus !== 'interrupted') this.interrupted.delete(sessionId);
      if (initial && channel === initial && pullStatus !== 'connected') {
        this.disconnect(sessionId, binding ? pullStatus : 'unknown');
        return { pullStatus, pullVersion: this.version };
      }
      const expires = channel?.proposalExpiresAtMs;
      return { pullStatus, pullVersion, ...(pullStatus === 'connected' && expires && expires > Date.now() &&
        { proposalExpiresAtMs: expires, ...(channel.autoDetect && { autoDetect: channel.autoDetect }) }) };
    };
  }

  // Recheck only open channels, on focus or a write that may revoke them. No polling.
  async recheck(active: ActiveProjectBinding, sessionId?: string) {
    if (sessionId !== undefined) this.interrupted.delete(sessionId);
    const selected = [...this.channels, ...this.pending].filter(([id]) => sessionId === undefined || id === sessionId);
    for (let offset = 0; offset < selected.length; offset += MAX_PAGE_SIZE) {
      if (!active.connection.isActive()) return;
      const batch = selected.slice(offset, offset + MAX_PAGE_SIZE);
      const checking = batch.map(([id, channel]) => this.channels.get(id) === channel);
      const bindingIds = [...new Set(batch.map(([, c]) => c.id))];
      const result = await active.connection.query('getPullOwners', { bindingIds });
      if (!active.connection.isActive()) return;
      const owners = new Map(result.ok ? result.data.map(row => [row.id, row.owner]) : []);
      for (const [index, [id, channel]] of batch.entries()) {
        if (checking[index]) {
          if (this.channels.get(id) === channel && owners.get(channel.id) !== channel.owner) this.disconnect(id, 'unknown');
        } else if (this.pending.get(id) === channel && !owners.has(channel.id)) {
          this.cancelPending(id);
        }
      }
    }
  }
}
