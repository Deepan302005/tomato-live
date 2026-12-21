import { z } from 'zod';
import { config } from '../../config';
import { Point, latSchema, lngSchema } from '../../common/validate';
import { KEYS, redis } from '../../infra/redis';
import { Order } from '../../models';
import { computeEta } from '../tracking/eta';
import { publishTrack } from '../tracking/events';

export const locationSchema = z.object({
  lat: latSchema,
  lng: lngSchema,
  heading: z.coerce.number().min(0).max(360).optional(),
  speed_kmh: z.coerce.number().min(0).max(300).optional(),
});

/**
 * Redis layout:
 *   riders:geo   GEO (ZSET) of latest position per rider      -> nearest queries (GEOSEARCH)
 *   riders:seen  ZSET rider -> last ping epoch ms              -> liveness (offline after 60s)
 * Liveness is evaluated at read time against `seen`, so a rider that stops pinging disappears from
 * every query exactly RIDER_OFFLINE_AFTER_SECONDS later; a sweeper job then deletes the stale entries.
 */
export async function recordPing(riderId: string, p: Point, nowMs = Date.now()) {
  await redis
    .multi()
    .geoadd(KEYS.riderGeo, p.lng, p.lat, riderId)
    .zadd(KEYS.riderSeen, nowMs, riderId)
    .exec();

  // Fan out to live-tracking subscribers of the rider's active orders.
  const orders = await Order.find({ riderId, riderSlot: { $type: 'number' } })
    .select('status pickup dropoff acceptedAt createdAt')
    .lean();
  await Promise.all(
    orders.map((o) => {
      const eta = computeEta({
        status: o.status,
        pickup: o.pickup,
        dropoff: o.dropoff,
        rider: p,
        riderAssigned: true,
        acceptedAt: o.acceptedAt,
        createdAt: o.createdAt,
      });
      return publishTrack(String(o._id), 'location', { rider_id: riderId, lat: p.lat, lng: p.lng, eta });
    }),
  );
}

export interface RiderLocation extends Point {
  last_seen_at: string;
  online: boolean;
}

export async function getRiderLocation(riderId: string): Promise<RiderLocation | null> {
  const [pos, seen] = await Promise.all([redis.geopos(KEYS.riderGeo, riderId), redis.zscore(KEYS.riderSeen, riderId)]);
  const p = pos[0];
  if (!p || seen === null) return null;
  const seenMs = Number(seen);
  return {
    lng: Number(p[0]),
    lat: Number(p[1]),
    last_seen_at: new Date(seenMs).toISOString(),
    online: Date.now() - seenMs <= config.dispatch.riderOfflineAfterMs,
  };
}

export interface NearbyRider {
  rider_id: string;
  distance_km: number;
}

/** Nearest ONLINE riders within radius, closest first. */
export async function nearestRiders(center: Point, radiusKm: number, count: number): Promise<NearbyRider[]> {
  // Over-fetch because offline riders are filtered after the GEO query.
  const raw = (await redis.geosearch(
    KEYS.riderGeo,
    'FROMLONLAT',
    center.lng,
    center.lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    Math.max(count * 4, 200),
    'WITHDIST',
  )) as [string, string][];
  if (raw.length === 0) return [];
  const seen = await redis.zmscore(KEYS.riderSeen, ...raw.map((r) => r[0]));
  const cutoff = Date.now() - config.dispatch.riderOfflineAfterMs;
  const out: NearbyRider[] = [];
  raw.forEach(([id, dist], idx) => {
    const s = seen[idx];
    if (s !== null && Number(s) >= cutoff) out.push({ rider_id: id, distance_km: Math.round(Number(dist) * 1000) / 1000 });
  });
  return out.slice(0, count);
}

/** Remove riders that have not pinged within the offline window (housekeeping; reads already filter). */
export async function sweepStaleRiders(): Promise<number> {
  const cutoff = Date.now() - config.dispatch.riderOfflineAfterMs;
  const stale = await redis.zrangebyscore(KEYS.riderSeen, '-inf', `(${cutoff}`);
  if (stale.length === 0) return 0;
  await redis.multi().zrem(KEYS.riderGeo, ...stale).zrem(KEYS.riderSeen, ...stale).exec();
  return stale.length;
}
