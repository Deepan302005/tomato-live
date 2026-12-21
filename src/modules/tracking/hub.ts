import type { Response } from 'express';
import { KEYS, redis, redisSub } from '../../infra/redis';
import { logger } from '../../infra/logger';
import type { TrackEvent } from './events';

interface Client {
  res: Response;
  userId: string;
  heartbeat: NodeJS.Timeout;
}

const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);

export function sseWrite(res: Response, event: string, data: unknown, id?: string) {
  if (res.writableEnded) return;
  res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Process-local registry of SSE connections. Events arrive through ONE Redis pattern subscription,
 * so any API instance can serve any order's stream and rider pings handled by another instance still
 * reach the subscriber (horizontal scaling friendly).
 */
class TrackingHub {
  private clients = new Map<string, Set<Client>>();
  private started = false;
  private seq = 0;

  async start() {
    if (this.started) return;
    this.started = true;
    redisSub.on('pmessage', (_pattern: string, channel: string, message: string) => this.onMessage(channel, message));
    await redisSub.psubscribe(KEYS.trackPattern);
  }

  private onMessage(channel: string, message: string) {
    const orderId = channel.slice('track:'.length);
    const set = this.clients.get(orderId);
    if (!set || set.size === 0) return;
    let evt: TrackEvent;
    try {
      evt = JSON.parse(message) as TrackEvent;
    } catch {
      return;
    }
    const id = String(++this.seq);
    for (const c of set) sseWrite(c.res, evt.type, { ...evt.data, order_id: evt.order_id, at: evt.at }, id);
    const status = (evt.data as { status?: string }).status;
    if (evt.type === 'status' && status && TERMINAL.has(status)) {
      for (const c of [...set]) {
        clearInterval(c.heartbeat);
        set.delete(c);
        sseWrite(c.res, 'end', { reason: status });
        c.res.end();
      }
      if (set.size === 0) this.clients.delete(orderId);
    }
  }

  add(orderId: string, userId: string, res: Response): () => void {
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': keep-alive\n\n');
    }, 15000);
    heartbeat.unref();
    const client: Client = { res, userId, heartbeat };
    let set = this.clients.get(orderId);
    if (!set) this.clients.set(orderId, (set = new Set()));
    set.add(client);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      clearInterval(heartbeat);
      const s = this.clients.get(orderId);
      s?.delete(client);
      if (s && s.size === 0) this.clients.delete(orderId);
    };
  }

  connectionCount(): number {
    let n = 0;
    for (const s of this.clients.values()) n += s.size;
    return n;
  }

  /** Graceful shutdown: tell clients to reconnect elsewhere and close the sockets. */
  closeAll() {
    for (const set of this.clients.values()) {
      for (const c of set) {
        clearInterval(c.heartbeat);
        sseWrite(c.res, 'shutdown', { reconnect: true });
        c.res.end();
      }
    }
    this.clients.clear();
  }

  async stop() {
    this.closeAll();
    if (this.started) {
      this.started = false;
      try {
        await redisSub.punsubscribe(KEYS.trackPattern);
      } catch (err) {
        logger.debug({ err: (err as Error).message }, 'punsubscribe failed');
      }
    }
  }
}

export const trackingHub = new TrackingHub();
// `redis` import retained so the publisher connection is initialised alongside the subscriber.
void redis;
