import { randomUUID } from 'node:crypto';
import type { NativeSource } from '../storage/store-bindings';
import { MAX_PAGE_SIZE } from '../storage/validation';
import type { SessionPage } from '../storage/types';
import type { ActiveProjectBinding } from './handlers';
import type { PullStatus } from './types';

export type OpenPull = (active: ActiveProjectBinding, binding: NativeSource & { id: string },
  signal: AbortSignal, current: () => Promise<boolean>, onClose: () => void, owner: string) => Promise<boolean>;

interface Channel {
  controller: AbortController;
  id: string;
  owner: string;
}

// Only the window holding a live authenticated channel can assert "connected".
// The database owner can survive a crash or belong to another window.
export class PullConnections {
  private readonly channels = new Map<string, Channel>();
  private readonly pending = new Map<string, Channel>();
  private readonly interrupted = new Map<string, Pick<Channel, 'id' | 'owner'>>();
  private version = 0;

  constructor(private readonly notify: (sessionId: string, status: PullStatus, version: number) => void) {}

  private publish(sessionId: string, status: PullStatus) {
    this.notify(sessionId, status, ++this.version);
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
    open: OpenPull, stillCurrent: () => Promise<boolean>) {
    this.cancelPending(sessionId);
    const controller = new AbortController();
    const channel = { controller, id: binding.id, owner: randomUUID() };
    this.pending.set(sessionId, channel);
    const owns = () => this.pending.get(sessionId) === channel || this.channels.get(sessionId) === channel;
    const current = async () => owns() && await stillCurrent() && owns();
    const closed = () => {
      if (this.pending.get(sessionId) === channel) this.pending.delete(sessionId);
      if (this.channels.get(sessionId) !== channel) return;
      this.channels.delete(sessionId);
      // Retain at most one page of interruption hints for this project, never live handles.
      if (this.interrupted.size >= MAX_PAGE_SIZE) {
        const oldest = this.interrupted.keys().next().value;
        if (oldest !== undefined) this.interrupted.delete(oldest);
      }
      this.interrupted.set(sessionId, { id: channel.id, owner: channel.owner });
      this.publish(sessionId, 'interrupted');
    };
    let ready = false;
    try {
      ready = await open(active, binding, controller.signal, current, closed, channel.owner);
    } catch {
      // A launch failure is not evidence of a previously authenticated connection.
    }
    if (controller.signal.aborted) return 'cancelled';
    if (!ready || !owns() || !active.connection.isActive()) {
      if (owns()) this.cancelPending(sessionId);
      return 'unavailable';
    }
    // Publish the authenticated successor before aborting its predecessor. Abort may call closed() inline.
    const previous = this.channels.get(sessionId);
    this.pending.delete(sessionId);
    this.interrupted.delete(sessionId);
    this.channels.set(sessionId, channel);
    previous?.controller.abort();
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
      return { pullStatus, pullVersion };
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
