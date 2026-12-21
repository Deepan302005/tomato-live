import type { Express } from 'express';
import type { Worker } from 'bullmq';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../src/app';
import { connectMongo, disconnectMongo } from '../src/infra/mongo';
import { disconnectRedis, redis } from '../src/infra/redis';
import { ensureIndexes } from '../src/models';
import { startDispatchWorker } from '../src/modules/dispatch/dispatch.worker';
import { dispatchQueue } from '../src/modules/dispatch/queue';
import { trackingHub } from '../src/modules/tracking/hub';
import { signPayload } from '../src/modules/payments/signature';

export const SECRET = 'whsec_aiopen_r2_test';
export const CHENNAI = { lat: 13.0827, lng: 80.2707 };

let worker: Worker | undefined;

export async function setupInfra(opts: { worker?: boolean } = {}): Promise<Express> {
  await connectMongo();
  await ensureIndexes();
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  await redis.flushdb();
  await trackingHub.start();
  if (opts.worker) worker = await startDispatchWorker();
  return createApp();
}

export async function teardownInfra() {
  trackingHub.closeAll();
  if (worker) await worker.close();
  worker = undefined;
  await dispatchQueue.close();
  await trackingHub.stop();
  await disconnectMongo();
  await disconnectRedis();
}

export async function resetData() {
  await dispatchQueue.obliterate({ force: true }).catch(() => undefined);
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  await redis.flushdb();
}

export interface Actor { id: string; token: string; capacity?: number; location?: { lat: number; lng: number } }
export interface Actors { riders: Actor[]; restaurants: Actor[]; customers: Actor[] }

export async function makeActors(app: Express, riders = 3, restaurants = 1, customers = 2, capacity = 2): Promise<Actors> {
  const r = await request(app).post('/api/eval/actors').send({ riders, restaurants, customers, near: CHENNAI, rider_capacity: capacity });
  if (r.status !== 201) throw new Error(`eval actors failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as Actors;
}

export const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

export async function placeOrder(app: Express, customer: Actor, restaurant: Actor, total = 500, key?: string) {
  const req = request(app).post('/api/orders').set(auth(customer.token));
  if (key) req.set('Idempotency-Key', key);
  const r = await req.send({ restaurant_id: restaurant.id, items: [{ name: 'Biryani', quantity: 1, price: total }] });
  if (r.status !== 201) throw new Error(`placeOrder failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; status: string; total: number };
}

export function webhookRequest(app: Express, payload: unknown, opts: { secret?: string; t?: number; rawOverride?: string; header?: string } = {}) {
  const raw = opts.rawOverride ?? JSON.stringify(payload);
  const header = opts.header ?? signPayload(opts.secret ?? SECRET, raw, opts.t);
  return request(app).post('/api/payments/webhook').set('Content-Type', 'application/json').set('X-Signature', header).send(raw);
}

export async function payOrder(app: Express, order: { id: string; total: number }, eventId = `evt_${Math.random().toString(36).slice(2)}`) {
  const r = await webhookRequest(app, { id: eventId, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  if (r.status !== 200) throw new Error(`payOrder failed ${r.status} ${JSON.stringify(r.body)}`);
}

export const setStatus = (app: Express, token: string, orderId: string, status: string) =>
  request(app).post(`/api/orders/${orderId}/status`).set(auth(token)).send({ status });

export const ping = (app: Express, rider: Actor, loc = CHENNAI) =>
  request(app).post(`/api/riders/${rider.id}/location`).set(auth(rider.token)).send(loc);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 10000, intervalMs = 100): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(intervalMs);
  }
}

/** Minimal SSE client (Node fetch streaming) for tests. */
export async function openSse(url: string, token: string, via: 'header' | 'query' = 'header') {
  const ctrl = new AbortController();
  const res = await fetch(via === 'query' ? `${url}?token=${token}` : url, {
    headers: via === 'header' ? { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } : { Accept: 'text/event-stream' },
    signal: ctrl.signal,
  });
  const events: { event: string; data: any }[] = [];
  let buffer = '';
  const pump = (async () => {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
        }
      }
    } catch { /* aborted */ }
  })();
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    events,
    next: (event: string, pred: (d: any) => boolean = () => true, timeout = 8000) =>
      waitFor(async () => events.find((e) => e.event === event && pred(e.data)), timeout, 50),
    close: async () => { ctrl.abort(); await pump; },
    res,
  };
}
