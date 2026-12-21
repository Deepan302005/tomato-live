import Redis, { RedisOptions } from 'ioredis';
import { config } from '../config';
import { logger } from './logger';

function opts(extra: RedisOptions = {}): RedisOptions {
  return { enableReadyCheck: true, ...extra };
}

/** Shared command connection (GEO, pub/sub publish, caches). */
export const redis = new Redis(config.redisUrl, opts({ maxRetriesPerRequest: 3 }));
redis.on('error', (err) => logger.error({ err: err.message }, 'redis error'));

/** Dedicated subscriber connection for SSE fan-out (a subscribed connection cannot run other commands). */
export const redisSub = new Redis(config.redisUrl, opts({ maxRetriesPerRequest: null }));
redisSub.on('error', (err) => logger.error({ err: err.message }, 'redis sub error'));

/** BullMQ requires maxRetriesPerRequest=null on its blocking connections. */
export function createBullConnection(): Redis {
  const c = new Redis(config.redisUrl, opts({ maxRetriesPerRequest: null }));
  c.on('error', (err) => logger.error({ err: err.message }, 'bullmq redis error'));
  return c;
}

export const KEYS = {
  riderGeo: 'riders:geo',
  riderSeen: 'riders:seen',
  trackChannel: (orderId: string) => `track:${orderId}`,
  trackPattern: 'track:*',
};

export async function disconnectRedis(): Promise<void> {
  await Promise.allSettled([redis.quit(), redisSub.quit()]);
}
