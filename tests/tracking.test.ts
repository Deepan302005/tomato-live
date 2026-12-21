import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { config } from '../src/config';
import { Offer } from '../src/models';
import { computeEta } from '../src/modules/tracking/eta';
import { Actor, Actors, auth, makeActors, openSse, payOrder, ping, placeOrder, resetData, setStatus, setupInfra, teardownInfra, waitFor } from './helpers';

let app: Express;
let server: http.Server;
let base: string;
let a: Actors;
const original = { ...config.dispatch };

beforeAll(async () => {
  app = await setupInfra({ worker: true });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { Object.assign(config.dispatch, original); server?.closeAllConnections(); if (server) await new Promise((r) => server.close(r)); await teardownInfra(); });
beforeEach(async () => { Object.assign(config.dispatch, original, { offerTtlMs: 5000, retryDelayMs: 250 }); await resetData(); a = await makeActors(app, 1, 1, 2, 1); });

const at = (r: Actor, km: number) => ({ lat: r.location!.lat + km / 111.32, lng: r.location!.lng });

async function assignedOrder() {
  const R = a.restaurants[0], rider = a.riders[0];
  await ping(app, rider, at(R, 2));
  const o = await placeOrder(app, a.customers[0], R, 400);
  await payOrder(app, o);
  await setStatus(app, R.token, o.id, 'ACCEPTED');
  const offer = await waitFor(async () => (await request(app).get(`/api/riders/${rider.id}/offers`).set(auth(rider.token))).body.offers[0]);
  await request(app).post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`).set(auth(rider.token)).send({});
  return o;
}

describe('M5 live tracking (SSE)', () => {
  it('requires authentication and ownership', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0]);
    const none = await fetch(`${base}/api/orders/${o.id}/track`);
    expect(none.status).toBe(401);
    const other = await fetch(`${base}/api/orders/${o.id}/track`, { headers: { Authorization: `Bearer ${a.customers[1].token}` } });
    expect(other.status).toBe(403);
    const bad = await fetch(`${base}/api/orders/${o.id}/track?token=forged.jwt.token`);
    expect(bad.status).toBe(401);
    const missing = await fetch(`${base}/api/orders/507f1f77bcf86cd799439011/track`, { headers: { Authorization: `Bearer ${a.customers[0].token}` } });
    expect(missing.status).toBe(404);
  });

  it('streams snapshot, rider locations with a continuously updated ETA, and status changes', async () => {
    const o = await assignedOrder();
    const sse = await openSse(`${base}/api/orders/${o.id}/track`, a.customers[0].token);
    try {
      expect(sse.status).toBe(200);
      expect(sse.contentType).toContain('text/event-stream');
      const snap = await sse.next('snapshot');
      expect(snap.data).toMatchObject({ order_id: o.id, status: 'ACCEPTED', rider: { id: a.riders[0].id } });
      expect(snap.data.eta.eta_seconds).toBeGreaterThan(0);

      // rider moves closer to the restaurant -> ETA must shrink and the location must be broadcast
      const R = a.restaurants[0];
      await ping(app, a.riders[0], at(R, 1.5));
      const l1 = await sse.next('location', (d) => Math.abs(d.lat - at(R, 1.5).lat) < 1e-6);
      await ping(app, a.riders[0], at(R, 0.1));
      const l2 = await sse.next('location', (d) => Math.abs(d.lat - at(R, 0.1).lat) < 1e-6);
      expect(l1.data.rider_id).toBe(a.riders[0].id);
      expect(l2.data.eta.distance_to_next_stop_km).toBeLessThan(l1.data.eta.distance_to_next_stop_km);
      expect(l2.data.eta.eta_seconds).toBeLessThanOrEqual(l1.data.eta.eta_seconds);
      expect(l2.data.eta.eta_at).toBeTypeOf('string');

      // status changes are pushed
      await setStatus(app, R.token, o.id, 'READY');
      await sse.next('status', (d) => d.status === 'READY');
      await setStatus(app, a.riders[0].token, o.id, 'PICKED_UP');
      await sse.next('status', (d) => d.status === 'PICKED_UP');
      await ping(app, a.riders[0], at(R, 0.05));
      const l3 = await sse.next('location', (d) => d.eta?.basis === 'rider_to_customer');
      expect(l3.data.eta.basis).toBe('rider_to_customer');
      await setStatus(app, a.riders[0].token, o.id, 'DELIVERED');
      await sse.next('status', (d) => d.status === 'DELIVERED');
      await sse.next('end');
    } finally {
      await sse.close();
    }
  });

  it('browser-style ?token= auth works, the restaurant and assigned rider may subscribe, JSON snapshot on Accept: application/json', async () => {
    const o = await assignedOrder();
    const viaQuery = await openSse(`${base}/api/orders/${o.id}/track`, a.customers[0].token, 'query');
    await viaQuery.next('snapshot');
    await viaQuery.close();
    for (const t of [a.restaurants[0].token, a.riders[0].token]) {
      const s = await openSse(`${base}/api/orders/${o.id}/track`, t);
      expect(s.status).toBe(200);
      await s.close();
    }
    const json = await request(app).get(`/api/orders/${o.id}/track`).set(auth(a.customers[0].token)).set('Accept', 'application/json');
    expect(json.status).toBe(200);
    expect(json.body).toMatchObject({ order_id: o.id, status: 'ACCEPTED' });
  });

  it('fans out to several subscribers and reports terminal orders then closes', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0]);
    const s1 = await openSse(`${base}/api/orders/${o.id}/track`, a.customers[0].token);
    const s2 = await openSse(`${base}/api/orders/${o.id}/track`, a.customers[0].token);
    await s1.next('snapshot'); await s2.next('snapshot');
    await setStatus(app, a.customers[0].token, o.id, 'CANCELLED');
    await s1.next('status', (d) => d.status === 'CANCELLED');
    await s2.next('end');
    await s1.close(); await s2.close();
    const done = await openSse(`${base}/api/orders/${o.id}/track`, a.customers[0].token);
    await done.next('end');
    await done.close();
  });
});

describe('ETA computation (pure)', () => {
  const pickup = { lat: 13.0, lng: 80.0 };
  const dropoff = { lat: 13.0, lng: 80.05 }; // ~5.4 km
  it('PICKED_UP: rider -> customer; shrinks as the rider approaches', () => {
    const far = computeEta({ status: 'PICKED_UP', pickup, dropoff, rider: { lat: 13.0, lng: 80.0 }, riderAssigned: true });
    const near = computeEta({ status: 'PICKED_UP', pickup, dropoff, rider: { lat: 13.0, lng: 80.04 }, riderAssigned: true });
    expect(near.eta_seconds!).toBeLessThan(far.eta_seconds!);
    expect(far.basis).toBe('rider_to_customer');
  });
  it('before pickup: max(prep remaining, rider->restaurant) + restaurant->customer', () => {
    const now = new Date();
    const e = computeEta({ status: 'ACCEPTED', pickup, dropoff, rider: { lat: 13.0, lng: 80.0 }, riderAssigned: true, acceptedAt: now, now });
    const delivery = computeEta({ status: 'PICKED_UP', pickup, dropoff, rider: pickup, riderAssigned: true }).eta_seconds!;
    expect(e.eta_seconds!).toBeGreaterThanOrEqual(delivery + config.eta.prepMinutes * 60 - 2);
    expect(e.basis).toBe('rider_to_restaurant_to_customer');
  });
  it('DELIVERED -> 0 and CANCELLED -> null', () => {
    expect(computeEta({ status: 'DELIVERED', pickup, dropoff, riderAssigned: true }).eta_seconds).toBe(0);
    expect(computeEta({ status: 'CANCELLED', pickup, dropoff, riderAssigned: false }).eta_seconds).toBeNull();
  });
});

void Offer;
