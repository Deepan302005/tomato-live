import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { KEYS, redis } from '../src/infra/redis';
import { sweepStaleRiders } from '../src/modules/riders/location.service';
import { Actors, CHENNAI, auth, makeActors, ping, resetData, setupInfra, teardownInfra } from './helpers';

let app: Express;
let a: Actors;
beforeAll(async () => { app = await setupInfra(); });
afterAll(teardownInfra);
beforeEach(async () => { await resetData(); a = await makeActors(app, 4, 1, 1); });

const offset = (km: number) => ({ lat: CHENNAI.lat + km / 111.32, lng: CHENNAI.lng });

describe('M3 rider locations (Redis GEO)', () => {
  it('stores pings in a GEO set and answers nearest-rider queries closest-first', async () => {
    await ping(app, a.riders[0], offset(3));
    await ping(app, a.riders[1], offset(1));
    await ping(app, a.riders[2], offset(2));
    expect(await redis.zcard(KEYS.riderGeo)).toBe(3);
    const r = await request(app).get('/api/riders/nearest').query({ ...CHENNAI, radius_km: 10, limit: 5 }).set(auth(a.restaurants[0].token));
    expect(r.status).toBe(200);
    expect(r.body.riders.map((x: any) => x.rider_id)).toEqual([a.riders[1].id, a.riders[2].id, a.riders[0].id]);
    expect(r.body.riders[0].distance_km).toBeCloseTo(1, 1);
  });

  it('respects the radius', async () => {
    await ping(app, a.riders[0], offset(1));
    await ping(app, a.riders[1], offset(8));
    const r = await request(app).get('/api/riders/nearest').query({ ...CHENNAI, radius_km: 5 }).set(auth(a.restaurants[0].token));
    expect(r.body.riders.map((x: any) => x.rider_id)).toEqual([a.riders[0].id]);
  });

  it('a rider is considered offline 60s after the last ping', async () => {
    await ping(app, a.riders[0], offset(1));
    await ping(app, a.riders[1], offset(2));
    // age rider 0's heartbeat to 61s ago (equivalent to waiting 61s)
    await redis.zadd(KEYS.riderSeen, Date.now() - 61_000, a.riders[0].id);
    const r = await request(app).get('/api/riders/nearest').query({ ...CHENNAI, radius_km: 10 }).set(auth(a.restaurants[0].token));
    expect(r.body.riders.map((x: any) => x.rider_id)).toEqual([a.riders[1].id]);
    // a rider 59s old is still online
    await redis.zadd(KEYS.riderSeen, Date.now() - 59_000, a.riders[1].id);
    const r2 = await request(app).get('/api/riders/nearest').query({ ...CHENNAI, radius_km: 10 }).set(auth(a.restaurants[0].token));
    expect(r2.body.riders).toHaveLength(1);
    // housekeeping removes stale entries entirely
    expect(await sweepStaleRiders()).toBe(1);
    expect(await redis.zscore(KEYS.riderGeo, a.riders[0].id)).toBeNull();
    // a fresh ping brings the rider back online
    await ping(app, a.riders[0], offset(1));
    const r3 = await request(app).get('/api/riders/nearest').query({ ...CHENNAI, radius_km: 10 }).set(auth(a.restaurants[0].token));
    expect(r3.body.riders).toHaveLength(2);
  });

  it('riders can only post their own location; validates coordinates', async () => {
    const other = await request(app).post(`/api/riders/${a.riders[1].id}/location`).set(auth(a.riders[0].token)).send(CHENNAI);
    expect(other.status).toBe(403);
    const bad = await request(app).post(`/api/riders/${a.riders[0].id}/location`).set(auth(a.riders[0].token)).send({ lat: 123, lng: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    const ok = await ping(app, a.riders[0]);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, rider_id: a.riders[0].id });
  });
});
