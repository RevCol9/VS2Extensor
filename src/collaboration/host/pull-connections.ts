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
  connected: boolean;
}

// Only the window holding a live authenticated channel can assert "connected".
// The database owner can survive a crash or belong to another window.
export class PullConnections {
  private readonly channels = new Map<string, Channel>();
  private readonly interrupted = new Map<string, Pick<Channel, 'id' | 'owner'>>();
  private version = 0;

  constructor(private readonly notify: (sessionId: string, status: PullStatus, version: number) => void) {}

  private publish(sessionId: string, status: PullStatus) {
    this.notify(sessionId, status, ++this.version);
  }

  connected(sessionId: string) {
    return this.channels.get(sessionId)?.connected === true;
  }

  stop(sessionId: string, status?: PullStatus) {
    const channel = this.channels.get(sessionId);
    this.channels.delete(sessionId);
    const lost = this.interrupted.delete(sessionId);
    // Detach first. Abort can synchronously invoke the adapter's close callback.
    channel?.controller.abort();
    if (status && (channel || lost)) this.publish(sessionId, status);
  }

  clear(reason: 'rotate' | 'reset' | 'invalidated') {
    for (const [id, channel] of this.channels) {
      if (reason === 'rotate' && channel.connected) continue;
      this.stop(id, reason === 'invalidated' ? 'unknown' : undefined);
    }
    if (reason !== 'rotate') this.interrupted.clear();
  }

  async open(sessionId: string, active: ActiveProjectBinding, binding: NativeSource & { id: string },
    open: OpenPull, stillCurrent: () => Promise<boolean>) {
    this.stop(sessionId, 'bound');
    const controller = new AbortController();
    const channel = { controller, id: binding.id, owner: randomUUID(), connected: false };
    this.channels.set(sessionId, channel);
    const owns = () => this.channels.get(sessionId) === channel;
    const current = async () => owns() && await stillCurrent() && owns();
    const closed = () => {
      if (!owns()) return;
      this.channels.delete(sessionId);
      if (channel.connected) {
        // Retain at most one page of interruption hints for this project, never live handles.
        if (this.interrupted.size >= MAX_PAGE_SIZE) {
          const oldest = this.interrupted.keys().next().value;
          if (oldest !== undefined) this.interrupted.delete(oldest);
        }
        this.interrupted.set(sessionId, { id: channel.id, owner: channel.owner });
        this.publish(sessionId, 'interrupted');
      }
    };
    let ready = false;
    try {
      ready = await open(active, binding, controller.signal, current, closed, channel.owner);
    } catch {
      // A launch failure is not evidence of a previously authenticated connection.
    }
    if (controller.signal.aborted) return 'cancelled';
    if (!ready || !owns() || !active.connection.isActive()) {
      if (owns()) this.stop(sessionId);
      return 'unavailable';
    }
    channel.connected = true;
    this.publish(sessionId, 'connected');
    return 'connected';
  }

  // A detail query can straddle a close, a new launch or another window taking over.
  // Stamp its result at request time so a delayed reply cannot undo a newer event.
  snapshot(sessionId: string) {
    const pullVersion = this.version;
    const initial = this.channels.get(sessionId);
    const authenticated = initial?.connected;
    const lastClosed = this.interrupted.get(sessionId);
    return (binding: SessionPage['pullBinding']) => {
      const channel = this.channels.get(sessionId);
      const previous = this.interrupted.get(sessionId);
      let pullStatus: PullStatus = 'unknown';
      if (binding) {
        if (channel?.connected && channel.id === binding.id && channel.owner === binding.owner) {
          pullStatus = 'connected';
        } else if (previous?.id === binding.id && (!binding.owner || previous.owner === binding.owner)) {
          pullStatus = 'interrupted';
        } else if (!binding.owner) {
          pullStatus = 'bound';
        }
      }
      if (previous && previous === lastClosed && pullStatus !== 'interrupted') this.interrupted.delete(sessionId);
      if (authenticated && channel === initial && pullStatus !== 'connected') {
        this.stop(sessionId, binding ? pullStatus : 'unknown');
        return { pullStatus, pullVersion: this.version };
      }
      return { pullStatus, pullVersion };
    };
  }

  // Recheck only open channels, on focus or a write that may revoke them. No polling.
  async recheck(active: ActiveProjectBinding, sessionId?: string) {
    if (sessionId !== undefined) this.interrupted.delete(sessionId);
    const selected = [...this.channels].filter(([id]) => sessionId === undefined || id === sessionId);
    for (let offset = 0; offset < selected.length; offset += MAX_PAGE_SIZE) {
      if (!active.connection.isActive()) return;
      const batch = selected.slice(offset, offset + MAX_PAGE_SIZE);
      const checking = batch.map(([, channel]) => channel.connected);
      const result = await active.connection.query('getPullOwners', { bindingIds: batch.map(([, c]) => c.id) });
      if (!active.connection.isActive()) return;
      const owners = new Map(result.ok ? result.data.map(row => [row.id, row.owner]) : []);
      for (const [index, [id, channel]] of batch.entries()) {
        if (this.channels.get(id) !== channel || channel.connected !== checking[index]) continue;
        if (!owners.has(channel.id) || (channel.connected && owners.get(channel.id) !== channel.owner)) {
          this.stop(id, 'unknown');
        }
      }
    }
  }
}
