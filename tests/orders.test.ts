import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { Order } from '../src/models';
import { Actors, auth, makeActors, payOrder, placeOrder, resetData, setStatus, setupInfra, teardownInfra } from './helpers';

let app: Express;
let a: Actors;
beforeAll(async () => { app = await setupInfra(); });
afterAll(teardownInfra);
beforeEach(async () => { await resetData(); a = await makeActors(app, 2, 2, 2); });

const [C, R] = [0, 0];

describe('M2 order creation + idempotency', () => {
  it('creates an order with id/status/total', async () => {
    const o = await placeOrder(app, a.customers[C], a.restaurants[R], 500);
    expect(o).toMatchObject({ id: expect.any(String), status: 'PLACED', total: 500 });
  });

  it('same Idempotency-Key + same body returns the same order, no duplicate row', async () => {
    const body = { restaurant_id: a.restaurants[R].id, items: [{ name: 'Dosa', quantity: 2, price: 100 }] };
    const r1 = await request(app).post('/api/orders').set(auth(a.customers[C].token)).set('Idempotency-Key', 'key-1').send(body);
    const r2 = await request(app).post('/api/orders').set(auth(a.customers[C].token)).set('Idempotency-Key', 'key-1').send(body);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.body.id).toBe(r1.body.id);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(r1.body.total).toBe(200);
    expect(await Order.countDocuments({})).toBe(1);
  });

  it('same key with a different body -> 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const mk = (n: number) => ({ restaurant_id: a.restaurants[R].id, items: [{ name: 'Dosa', quantity: n, price: 100 }] });
    await request(app).post('/api/orders').set(auth(a.customers[C].token)).set('Idempotency-Key', 'k').send(mk(1));
    const r = await request(app).post('/api/orders').set(auth(a.customers[C].token)).set('Idempotency-Key', 'k').send(mk(3));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('20 concurrent requests with the same key create exactly one order', async () => {
    const body = { restaurant_id: a.restaurants[R].id, items: [{ name: 'Idli', quantity: 1, price: 50 }] };
    const rs = await Promise.all(Array.from({ length: 20 }, () => request(app).post('/api/orders').set(auth(a.customers[C].token)).set('Idempotency-Key', 'race').send(body)));
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    expect(await Order.countDocuments({})).toBe(1);
  });

  it('keys are scoped per customer', async () => {
    const body = { restaurant_id: a.restaurants[R].id, total: 99 };
    const r1 = await request(app).post('/api/orders').set(auth(a.customers[0].token)).set('Idempotency-Key', 'shared').send(body);
    const r2 = await request(app).post('/api/orders').set(auth(a.customers[1].token)).set('Idempotency-Key', 'shared').send(body);
    expect(r1.body.id).not.toBe(r2.body.id);
  });

  it('validates input: unknown restaurant, bad total mismatch, missing items/total', async () => {
    const h = auth(a.customers[C].token);
    expect((await request(app).post('/api/orders').set(h).send({ restaurant_id: '507f1f77bcf86cd799439011', total: 10 })).status).toBe(404);
    expect((await request(app).post('/api/orders').set(h).send({ restaurant_id: 'xyz', total: 10 })).status).toBe(400);
    expect((await request(app).post('/api/orders').set(h).send({ restaurant_id: a.restaurants[R].id })).status).toBe(400);
    const mismatch = await request(app).post('/api/orders').set(h).send({ restaurant_id: a.restaurants[R].id, total: 5, items: [{ name: 'x', quantity: 1, price: 10 }] });
    expect(mismatch.status).toBe(400);
  });
});

describe('M2 state machine', () => {
  it('rejects ACCEPTED before payment with 402', async () => {
    const o = await placeOrder(app, a.customers[C], a.restaurants[R]);
    const r = await setStatus(app, a.restaurants[R].token, o.id, 'ACCEPTED');
    expect(r.status).toBe(402);
    expect(r.body.error.code).toBe('PAYMENT_REQUIRED');
    expect((await request(app).get(`/api/orders/${o.id}`).set(auth(a.customers[C].token))).body.status).toBe('PLACED');
  });

  it('allows PLACED -> ACCEPTED -> READY after payment and rejects illegal jumps', async () => {
    const o = await placeOrder(app, a.customers[C], a.restaurants[R]);
    await payOrder(app, o);
    const rt = a.restaurants[R].token;
    const skip = await setStatus(app, rt, o.id, 'READY');
    expect(skip.status).toBe(409);
    expect(skip.body.error.code).toBe('ILLEGAL_TRANSITION');
    expect(skip.body.error.details.allowed).toEqual(['ACCEPTED', 'CANCELLED']);
    expect((await setStatus(app, rt, o.id, 'ACCEPTED')).body.status).toBe('ACCEPTED');
    expect((await setStatus(app, rt, o.id, 'ACCEPTED')).status).toBe(409); // not idempotent re-accept
    expect((await setStatus(app, rt, o.id, 'READY')).body.status).toBe('READY');
    expect((await setStatus(app, rt, o.id, 'PLACED')).status).toBe(409);
  });

  it('only the owning restaurant may accept; customers cannot; invalid status values are 400', async () => {
    const o = await placeOrder(app, a.customers[C], a.restaurants[R]);
    await payOrder(app, o);
    expect((await setStatus(app, a.restaurants[1].token, o.id, 'ACCEPTED')).status).toBe(403);
    expect((await setStatus(app, a.customers[C].token, o.id, 'ACCEPTED')).status).toBe(403);
    expect((await setStatus(app, a.restaurants[R].token, o.id, 'FLYING')).status).toBe(400);
  });

  it('PICKED_UP needs an assigned rider; restaurants cannot deliver', async () => {
    const o = await placeOrder(app, a.customers[C], a.restaurants[R]);
    await payOrder(app, o);
    await setStatus(app, a.restaurants[R].token, o.id, 'ACCEPTED');
    await setStatus(app, a.restaurants[R].token, o.id, 'READY');
    expect((await setStatus(app, a.restaurants[R].token, o.id, 'PICKED_UP')).status).toBe(403);
    expect((await setStatus(app, a.riders[0].token, o.id, 'PICKED_UP')).status).toBe(403); // not the assigned rider
  });

  it('cancellation rules: customer until ACCEPTED; restaurant until READY; nobody after DELIVERED/CANCELLED', async () => {
    const rt = a.restaurants[R].token, ct = a.customers[C].token;
    const o1 = await placeOrder(app, a.customers[C], a.restaurants[R]);
    expect((await setStatus(app, ct, o1.id, 'CANCELLED')).body.status).toBe('CANCELLED');
    expect((await setStatus(app, ct, o1.id, 'CANCELLED')).status).toBe(409); // terminal
    expect((await setStatus(app, rt, o1.id, 'ACCEPTED')).status).toBe(409);

    const o2 = await placeOrder(app, a.customers[C], a.restaurants[R]);
    await payOrder(app, o2);
    await setStatus(app, rt, o2.id, 'ACCEPTED');
    expect((await setStatus(app, ct, o2.id, 'CANCELLED')).status).toBe(200); // customer may cancel when ACCEPTED
    const doc = await Order.findById(o2.id).lean();
    expect(doc?.refundRequired).toBe(true); // paid order cancelled => refund flagged

    const o3 = await placeOrder(app, a.customers[C], a.restaurants[R]);
    await payOrder(app, o3);
    await setStatus(app, rt, o3.id, 'ACCEPTED');
    await setStatus(app, rt, o3.id, 'READY');
    const late = await setStatus(app, ct, o3.id, 'CANCELLED');
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('CANCELLATION_NOT_ALLOWED');
    expect((await setStatus(app, rt, o3.id, 'CANCELLED')).status).toBe(200); // restaurant may still cancel READY
  });

  it('a different customer cannot read or cancel someone else\'s order', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[R]);
    expect((await request(app).get(`/api/orders/${o.id}`).set(auth(a.customers[1].token))).status).toBe(403);
    expect((await setStatus(app, a.customers[1].token, o.id, 'CANCELLED')).status).toBe(403);
  });

  it('GET /api/orders/:id returns id/status/total plus eta', async () => {
    const o = await placeOrder(app, a.customers[C], a.restaurants[R], 321);
    const g = await request(app).get(`/api/orders/${o.id}`).set(auth(a.customers[C].token));
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ id: o.id, status: 'PLACED', total: 321 });
    expect(g.body.eta.eta_seconds).toBeGreaterThan(0);
    expect((await request(app).get('/api/orders/not-an-id').set(auth(a.customers[C].token))).status).toBe(400);
    expect((await request(app).get('/api/orders/507f1f77bcf86cd799439011').set(auth(a.customers[C].token))).status).toBe(404);
  });
});
