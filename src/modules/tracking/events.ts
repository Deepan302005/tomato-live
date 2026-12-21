import { KEYS, redis } from '../../infra/redis';
import { logger } from '../../infra/logger';

export type TrackEventType = 'snapshot' | 'location' | 'status' | 'eta' | 'rider_assigned';
export interface TrackEvent {
  type: TrackEventType;
  order_id: string;
  at: string;
  data: Record<string, unknown>;
}

/** Fan-out through Redis pub/sub so SSE subscribers on any API instance receive the event. */
export async function publishTrack(orderId: string, type: TrackEventType, data: Record<string, unknown>) {
  const evt: TrackEvent = { type, order_id: orderId, at: new Date().toISOString(), data };
  try {
    await redis.publish(KEYS.trackChannel(orderId), JSON.stringify(evt));
  } catch (err) {
    logger.warn({ err: (err as Error).message, orderId }, 'failed to publish tracking event');
  }
}
