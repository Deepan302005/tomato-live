import request from 'supertest';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { Worker } from 'bullmq';
import { config } from '../src/config';
import { redis, KEYS, createBullConnection } from '../src/infra/redis';
import { Offer, Order, ensureIndexes } from '../src/models';
import { processDispatch, processExpiry } from '../src/modules/dispatch/dispatch.service';
import { DISPATCH_QUEUE, dispatchQueue, enqueueDispatch } from '../src/modules/dispatch/queue';
import { Actor, Actors, auth, makeActors, payOrder, ping, placeOrder, resetData, setStatus, setupInfra, sleep, teardownInfra, waitFor } from './helpers';

let app: Express;
let a: Actors;
const original = { ...config.dispatch };

beforeAll(async () => { app = await setupInfra({ worker: true }); });
afterAll(async () => { Object.assign(config.dispatch, original); await teardownInfra(); });
beforeEach(async () => {
  Object.assign(config.dispatch, original, { offerTtlMs: 1500, retryDelayMs: 250 });
  await resetData();
});

/** position `km` north of the restaurant */
const at = (r: Actor, km: number) => ({ lat: r.location!.lat + km / 111.32, lng: r.location!.lng });
const offersOf = async (rider: Actor) => (await request(app).get(`/api/riders/${rider.id}/offers`).set(auth(rider.token))).body.offers as { offer_id: string; order_id: string }[];
const accept = (rider: Actor, offerId: string) => request(app).post(`/api/riders/${rider.id}/offers/${offerId}/accept`).set(auth(rider.token)).send({});
const acceptedOrder = async (rider: Actor, offerId: string) => {
  const r = await accept(rider, offerId);
  expect(r.status).toBe(200);
  return r.body;
};
async function acceptedOrderFlow(customerIdx = 0, restIdx = 0, total = 500) {
  const o = await placeOrder(app, a.customers[customerIdx], a.restaurants[restIdx], total);
  await payOrder(app, o);
  expect((await setStatus(app, a.restaurants[restIdx].token, o.id, 'ACCEPTED')).status).toBe(200);
  return o;
}
const firstOffer = (rider: Actor) => waitFor(async () => (await offersOf(rider))[0], 10000, 80);

describe('M4 dispatch runs in BullMQ workers, not in the HTTP request', () => {
  it('the status request only enqueues a job; the offer appears only once a worker runs it', async () => {
    a = await makeActors(app, 1, 1, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    await dispatchQueue.pause();
    try {
      const o = await acceptedOrderFlow();
      const waiting = await dispatchQueue.getJobs(['waiting', 'paused', 'delayed']);
      expect(waiting.filter((j) => j.name === 'dispatch-order' && j.data.orderId === o.id)).toHaveLength(1);
      expect(await Offer.countDocuments({})).toBe(0); // nothing was dispatched inside the HTTP request
      expect((await Order.findById(o.id).lean())?.dispatchStatus).toBe('SEARCHING');
      await dispatchQueue.resume();
      const offer = await firstOffer(a.riders[0]);
      expect(offer.order_id).toBe(o.id);
    } finally {
      await dispatchQueue.resume();
    }
  });
});

describe('M4 dispatch behaviour', () => {
  it('offers to the NEAREST online rider within the radius and exposes {offer_id, order_id}', async () => {
    a = await makeActors(app, 3, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 3));
    await ping(app, a.riders[1], at(R, 1));
    await ping(app, a.riders[2], at(R, 9)); // outside the 5 km radius
    const o = await acceptedOrderFlow();
    const offer = await firstOffer(a.riders[1]);
    expect(offer).toMatchObject({ offer_id: expect.any(String), order_id: o.id });
    expect(await offersOf(a.riders[0])).toEqual([]);
    expect(await offersOf(a.riders[2])).toEqual([]);
    expect(await Offer.countDocuments({ orderId: o.id })).toBe(1);
  });

  it('offline riders (no ping for 60s) are never offered orders', async () => {
    a = await makeActors(app, 2, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 0.5));
    await ping(app, a.riders[1], at(R, 2));
    await redis.zadd(KEYS.riderSeen, Date.now() - 61_000, a.riders[0].id);
    await acceptedOrderFlow();
    await firstOffer(a.riders[1]);
    expect(await offersOf(a.riders[0])).toEqual([]);
  });

  it('keeps searching when no rider is online and offers as soon as one appears', async () => {
    a = await makeActors(app, 1, 1, 1);
    const o = await acceptedOrderFlow();
    await sleep(700);
    expect((await Order.findById(o.id).lean())?.dispatchStatus).toBe('SEARCHING');
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    expect((await firstOffer(a.riders[0])).order_id).toBe(o.id);
  });

  it('gives up with dispatch_status FAILED after the configured attempts', async () => {
    config.dispatch.maxAttempts = 2;
    a = await makeActors(app, 0, 1, 1);
    const o = await acceptedOrderFlow();
    const st = await waitFor(async () => (await Order.findById(o.id).lean())?.dispatchStatus === 'FAILED', 6000, 100);
    expect(st).toBe(true);
  });

  it('un-accepted offer expires after the TTL and is passed to the next nearest rider; late acceptance is rejected', async () => {
    a = await makeActors(app, 2, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 1));
    await ping(app, a.riders[1], at(R, 2));
    const o = await acceptedOrderFlow();
    const first = await firstOffer(a.riders[0]);
    expect(await offersOf(a.riders[1])).toEqual([]); // only one rider holds the order at a time

    const second = await firstOffer(a.riders[1]);    // arrives after ~1.5 s
    expect(second.order_id).toBe(o.id);
    expect(await offersOf(a.riders[0])).toEqual([]); // first offer is gone

    const late = await accept(a.riders[0], first.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');

    const ok = await accept(a.riders[1], second.offer_id);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      order_id: o.id,
      status: 'ACCEPTED',
      order: { rider_id: a.riders[1].id, dispatch_status: 'ASSIGNED' },
    });
    expect((await Order.findById(o.id).lean())?.riderId?.toString()).toBe(a.riders[1].id);
    expect((await Order.findById(o.id).lean())?.dispatchStatus).toBe('ASSIGNED');
    expect((await Offer.findById(first.offer_id).lean())?.status).toBe('EXPIRED');
    expect((await Offer.findById(second.offer_id).lean())?.status).toBe('ACCEPTED');
  });

  it('continuous pings from two riders: expired offer 1 cascades to rider 2 who accepts and becomes ASSIGNED', async () => {
    a = await makeActors(app, 2, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 0.8));
    await ping(app, a.riders[1], at(R, 1.8));
    const o = await acceptedOrderFlow();

    const first = await firstOffer(a.riders[0]);
    expect(first.order_id).toBe(o.id);

    // Keep both riders continuously pinging while offer 1 expires
    let pinging = true;
    const pinger = (async () => {
      while (pinging) {
        await ping(app, a.riders[0], at(R, 0.8));
        await ping(app, a.riders[1], at(R, 1.8));
        await sleep(150);
      }
    })();
    try {
      const second = await firstOffer(a.riders[1]);
      expect(second.order_id).toBe(o.id);
      const res = await accept(a.riders[1], second.offer_id);
      expect(res.status).toBe(200);
      expect(res.body.order).toMatchObject({ id: o.id, rider_id: a.riders[1].id, dispatch_status: 'ASSIGNED' });
      expect((await Offer.findById(first.offer_id).lean())?.status).toBe('EXPIRED');
      expect((await Offer.findById(second.offer_id).lean())?.status).toBe('ACCEPTED');
    } finally {
      pinging = false;
      await pinger;
    }
  });

  it('recovers from orphan PENDING Offer records (expired and unexpired) not referenced by currentOffer', async () => {
    a = await makeActors(app, 2, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 0.8));
    await ping(app, a.riders[1], at(R, 1.6));
    await dispatchQueue.pause();
    const o = await acceptedOrderFlow();

    // Case A: unexpired orphan PENDING offer on rider 1 (e.g., crash before setting currentOffer)
    const orphan = await Offer.create({
      orderId: o.id,
      riderId: a.riders[1].id,
      status: 'PENDING',
      distanceKm: 1.6,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await dispatchQueue.resume();
    const first = await firstOffer(a.riders[0]);
    expect(first.order_id).toBe(o.id);

    // Rider 0 ignores -> expires -> dispatch must recover orphan PENDING offer for rider 1
    const second = await firstOffer(a.riders[1]);
    expect(second.offer_id).toBe(String(orphan._id));
    const ok = await accept(a.riders[1], second.offer_id);
    expect(ok.status).toBe(200);
    expect(ok.body.order).toMatchObject({ rider_id: a.riders[1].id, dispatch_status: 'ASSIGNED' });

    // Case B: expired orphan PENDING offer on a fresh order
    const o2 = await placeOrder(app, a.customers[0], R, 600);
    await payOrder(app, o2);
    await dispatchQueue.pause();
    await setStatus(app, R.token, o2.id, 'ACCEPTED');
    await Offer.create({
      orderId: o2.id,
      riderId: a.riders[0].id,
      status: 'PENDING',
      distanceKm: 0.8,
      expiresAt: new Date(Date.now() - 10_000),
    });
    expect(await processDispatch({ orderId: o2.id, attempt: 0 })).toBe('offered');
    const rec = await firstOffer(a.riders[0]);
    expect(rec.order_id).toBe(o2.id);
    await dispatchQueue.resume();
  });

  it('recovers from stale CANCELLED Offer records on dispatchable orders', async () => {
    a = await makeActors(app, 2, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 0.8));
    await ping(app, a.riders[1], at(R, 1.5));
    await dispatchQueue.pause();
    const o = await acceptedOrderFlow();

    // Pre-existing stale CANCELLED offer for rider 1 while order is still dispatchable
    await Offer.create({
      orderId: o.id,
      riderId: a.riders[1].id,
      status: 'CANCELLED',
      distanceKm: 1.5,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await dispatchQueue.resume();
    await firstOffer(a.riders[0]);
    const second = await firstOffer(a.riders[1]);
    expect(second.order_id).toBe(o.id);
    const ok = await accept(a.riders[1], second.offer_id);
    expect(ok.status).toBe(200);
    expect(ok.body.order).toMatchObject({ rider_id: a.riders[1].id, dispatch_status: 'ASSIGNED' });
  });

  it('never re-offers during cooldown to a rider whose offer EXPIRED, and preserves active/accepted offers', async () => {
    config.dispatch.maxAttempts = 3;
    config.dispatch.offerCooldownMs = 30_000;
    a = await makeActors(app, 2, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 0.8));
    const o = await acceptedOrderFlow();

    const first = await firstOffer(a.riders[0]);
    // Active offer must never be deleted by concurrent processDispatch
    expect(await processDispatch({ orderId: o.id, attempt: 0 })).toBe('offer_outstanding');
    expect(await Offer.findById(first.offer_id).lean()).not.toBeNull();

    // Wait for expiry and maxAttempts=3 retries during cooldown -> rider 0 is NOT rapidly re-offered
    const failed = await waitFor(async () => (await Order.findById(o.id).lean())?.dispatchStatus === 'FAILED', 8000, 100);
    expect(failed).toBe(true);
    expect(await Offer.countDocuments({ orderId: o.id, riderId: a.riders[0].id })).toBe(1);
    expect((await Offer.findById(first.offer_id).lean())?.status).toBe('EXPIRED');

    // Accepted offer is never deleted or expired by processDispatch / processExpiry
    await ping(app, a.riders[1], at(R, 1.0));
    await Order.updateOne({ _id: o.id }, { $set: { dispatchStatus: 'SEARCHING' } });
    expect(await processDispatch({ orderId: o.id, attempt: 0 })).toBe('offered');
    const second = await firstOffer(a.riders[1]);
    expect((await accept(a.riders[1], second.offer_id)).status).toBe(200);
    expect(await processDispatch({ orderId: o.id, attempt: 0 })).toBe('skipped');
    expect(await processExpiry({ orderId: o.id, offerId: second.offer_id }, true)).toBe('already_accepted');
    expect((await Offer.findById(second.offer_id).lean())?.status).toBe('ACCEPTED');
  });

  it('retries expired rider with a NEW offer ID after cooldown, while old expired offer ID stays rejected', async () => {
    config.dispatch.offerTtlMs = 800;
    config.dispatch.offerCooldownMs = 600;
    config.dispatch.retryDelayMs = 150;
    config.dispatch.maxOffersPerRider = 2;
    a = await makeActors(app, 1, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 0.8));
    const o = await acceptedOrderFlow();

    const first = await firstOffer(a.riders[0]);
    // Wait until offer 1 expires
    await waitFor(async () => (await Offer.findById(first.offer_id).lean())?.status === 'EXPIRED', 5000, 50);

    // Immediately during cooldown: no second offer yet
    await sleep(100);
    expect(await Offer.countDocuments({ orderId: o.id, riderId: a.riders[0].id })).toBe(1);

    // After cooldown elapses: worker issues a NEW offer ID (old offer remains EXPIRED)
    const second = await waitFor(
      async () => (await offersOf(a.riders[0])).find((of) => of.offer_id !== first.offer_id),
      6000,
      80,
    );
    expect(second.offer_id).not.toBe(first.offer_id);
    expect((await Offer.findById(first.offer_id).lean())?.status).toBe('EXPIRED');

    // Old expired offer ID must still be rejected with 409 OFFER_EXPIRED
    const oldAccept = await accept(a.riders[0], first.offer_id);
    expect(oldAccept.status).toBe(409);
    expect(oldAccept.body.error.code).toBe('OFFER_EXPIRED');

    // New offer ID succeeds and assigns the order
    const ok = await accept(a.riders[0], second.offer_id);
    expect(ok.status).toBe(200);
    expect(ok.body.order).toMatchObject({ id: o.id, rider_id: a.riders[0].id, dispatch_status: 'ASSIGNED' });
    expect((await Offer.findById(first.offer_id).lean())?.status).toBe('EXPIRED');
    expect((await Offer.findById(second.offer_id).lean())?.status).toBe('ACCEPTED');
  });

  it('always prioritizes fresh riders who never received an offer over cooldown-elapsed riders', async () => {
    config.dispatch.offerCooldownMs = 100;
    a = await makeActors(app, 2, 1, 1);
    const R = a.restaurants[0];
    // Rider 0 is closer (0.5 km), Rider 1 is farther (2.5 km) and initially offline
    await ping(app, a.riders[0], at(R, 0.5));
    await dispatchQueue.pause();
    const o = await acceptedOrderFlow();

    // Rider 0 gets offer 1, expires, and finishes cooldown
    expect(await processDispatch({ orderId: o.id, attempt: 0 })).toBe('offered');
    const first = await Offer.findOne({ orderId: o.id, riderId: a.riders[0].id }).lean();
    await processExpiry({ orderId: o.id, offerId: String(first!._id) }, false);
    await sleep(150);

    // Rider 1 comes online (never received an offer for this order) -> must be chosen ahead of Rider 0
    await ping(app, a.riders[1], at(R, 2.5));
    expect(await processDispatch({ orderId: o.id, attempt: 0 })).toBe('offered');
    const r1Offers = await offersOf(a.riders[1]);
    expect(r1Offers).toHaveLength(1);
    expect(r1Offers[0].order_id).toBe(o.id);
    expect(await offersOf(a.riders[0])).toEqual([]);
    await dispatchQueue.resume();
  });

  it('bounds retries by maxOffersPerRider and marks dispatch_status FAILED when exhausted', async () => {
    config.dispatch.offerTtlMs = 400;
    config.dispatch.offerCooldownMs = 100;
    config.dispatch.retryDelayMs = 100;
    config.dispatch.maxOffersPerRider = 2;
    config.dispatch.maxAttempts = 4;
    a = await makeActors(app, 1, 1, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 0.5));
    const o = await acceptedOrderFlow();

    const failed = await waitFor(async () => (await Order.findById(o.id).lean())?.dispatchStatus === 'FAILED', 10000, 100);
    expect(failed).toBe(true);
    const offers = await Offer.find({ orderId: o.id, riderId: a.riders[0].id }).lean();
    expect(offers).toHaveLength(2);
    expect(offers.every((of) => of.status === 'EXPIRED')).toBe(true);
  });

  it('migrates legacy unique index orderId_1_riderId_1 to partial uniq_pending_order_rider safely', async () => {
    a = await makeActors(app, 1, 1, 1);
    const R = a.restaurants[0];
    const o = await placeOrder(app, a.customers[0], R);

    // Simulate a legacy production DB having the old full-unique index
    await Offer.collection.dropIndex('uniq_pending_order_rider');
    await Offer.collection.createIndex({ orderId: 1, riderId: 1 }, { unique: true, name: 'orderId_1_riderId_1' });

    await ensureIndexes();
    const names = (await Offer.collection.indexes()).map((i) => i.name);
    expect(names).not.toContain('orderId_1_riderId_1');
    expect(names).toContain('uniq_pending_order_rider');

    // Allows a new PENDING offer after an EXPIRED offer, while still blocking two concurrent PENDING offers
    await Offer.create({ orderId: o.id, riderId: a.riders[0].id, status: 'EXPIRED', expiresAt: new Date(Date.now() - 1000) });
    await Offer.create({ orderId: o.id, riderId: a.riders[0].id, status: 'PENDING', expiresAt: new Date(Date.now() + 30_000) });
    await expect(
      Offer.create({ orderId: o.id, riderId: a.riders[0].id, status: 'PENDING', expiresAt: new Date(Date.now() + 30_000) }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('late acceptance after expiry is rejected even if the expiry timer has not run yet (DB-enforced)', async () => {
    a = await makeActors(app, 1, 1, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    await dispatchQueue.pause(); // freeze: no expiry job will fire
    const o = await acceptedOrderFlow();
    await dispatchQueue.resume();
    const offer = await firstOffer(a.riders[0]);
    await dispatchQueue.pause();
    await Order.updateOne({ _id: o.id }, { $set: { 'currentOffer.expiresAt': new Date(Date.now() - 1000) } });
    await Offer.updateOne({ _id: offer.offer_id }, { $set: { expiresAt: new Date(Date.now() + 60_000) } }); // even if the Offer row still looks valid
    const r = await accept(a.riders[0], offer.offer_id);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('OFFER_EXPIRED');
    expect((await Order.findById(o.id).lean())?.riderId).toBeNull();
    await dispatchQueue.resume();
  });

  it('cancelling an order withdraws its outstanding offer', async () => {
    a = await makeActors(app, 1, 1, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    const o = await acceptedOrderFlow();
    const offer = await firstOffer(a.riders[0]);
    expect((await setStatus(app, a.customers[0].token, o.id, 'CANCELLED')).status).toBe(200);
    expect(await offersOf(a.riders[0])).toEqual([]);
    const r = await accept(a.riders[0], offer.offer_id);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('OFFER_CANCELLED');
  });

  it('a rider cannot see or accept another rider\'s offer', async () => {
    a = await makeActors(app, 2, 1, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    await acceptedOrderFlow();
    const offer = await firstOffer(a.riders[0]);
    expect((await accept(a.riders[1], offer.offer_id)).status).toBe(404);
    expect((await request(app).get(`/api/riders/${a.riders[0].id}/offers`).set(auth(a.riders[1].token))).status).toBe(403);
  });
});

describe('M4/M5 full delivery lifecycle through the API', () => {
  it('accept -> READY -> PICKED_UP -> DELIVERED frees the rider slot', async () => {
    a = await makeActors(app, 1, 1, 2, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    const o = await acceptedOrderFlow();
    await acceptedOrder(a.riders[0], (await firstOffer(a.riders[0])).offer_id);
    expect((await setStatus(app, a.restaurants[0].token, o.id, 'READY')).status).toBe(200);
    expect((await setStatus(app, a.riders[0].token, o.id, 'PICKED_UP')).body.status).toBe('PICKED_UP');
    expect((await Order.findById(o.id).lean())?.riderSlot).toBe(0);
    expect((await setStatus(app, a.riders[0].token, o.id, 'DELIVERED')).body.status).toBe('DELIVERED');
    expect((await Order.findById(o.id).lean())?.riderSlot).toBeUndefined();
    // capacity 1 is free again: next order can be accepted by the same rider
    const o2 = await acceptedOrderFlow(1);
    await acceptedOrder(a.riders[0], (await firstOffer(a.riders[0])).offer_id);
    expect((await Order.findById(o2.id).lean())?.riderId?.toString()).toBe(a.riders[0].id);
  });

  it('cancelling an assigned order frees the rider slot', async () => {
    a = await makeActors(app, 1, 1, 2, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    const o1 = await acceptedOrderFlow(0);
    await acceptedOrder(a.riders[0], (await firstOffer(a.riders[0])).offer_id);
    expect((await setStatus(app, a.customers[0].token, o1.id, 'CANCELLED')).status).toBe(200);
    expect((await Order.findById(o1.id).lean())?.riderSlot).toBeUndefined();

    const o2 = await acceptedOrderFlow(1);
    await acceptedOrder(a.riders[0], (await firstOffer(a.riders[0])).offer_id);
    expect((await Order.findById(o2.id).lean())?.riderId?.toString()).toBe(a.riders[0].id);
  });
});

describe('Concurrency safety (atomic operations + DB constraints)', () => {
  it('concurrent dispatch jobs for ONE order create exactly ONE live offer and do not burn backup riders', async () => {
    a = await makeActors(app, 2, 1, 1);
    const R = a.restaurants[0];
    await ping(app, a.riders[0], at(R, 0.5));
    await ping(app, a.riders[1], at(R, 1.0));
    await dispatchQueue.pause();
    const o = await acceptedOrderFlow();
    const results = await Promise.all(Array.from({ length: 12 }, () => processDispatch({ orderId: o.id, attempt: 0 })));
    expect(results.filter((r) => r === 'offered')).toHaveLength(1);
    const live = await Offer.find({ orderId: o.id, status: 'PENDING' }).lean();
    expect(live).toHaveLength(1);
    expect(String(live[0].riderId)).toBe(a.riders[0].id);
    const order = await Order.findById(o.id).lean();
    expect(String(order?.currentOffer?.offerId)).toBe(String(live[0]._id));
    // losing workers must NOT have burned rider[1] with a CANCELLED offer row
    expect(await Offer.countDocuments({ orderId: o.id })).toBe(1);
    await processExpiry({ orderId: o.id, offerId: String(live[0]._id) }, false);
    expect(await processDispatch({ orderId: o.id, attempt: 0 })).toBe('offered');
    const nextLive = await Offer.find({ orderId: o.id, status: 'PENDING' }).lean();
    expect(nextLive).toHaveLength(1);
    expect(String(nextLive[0].riderId)).toBe(a.riders[1].id);
    await dispatchQueue.resume();
  });

  it('concurrent dispatch workers during post-cooldown retry create exactly ONE new PENDING offer', async () => {
    config.dispatch.offerCooldownMs = 100;
    config.dispatch.maxOffersPerRider = 2;
    a = await makeActors(app, 1, 1, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 0.5));
    await dispatchQueue.pause();
    const o = await acceptedOrderFlow();

    expect(await processDispatch({ orderId: o.id, attempt: 0 })).toBe('offered');
    const first = await Offer.findOne({ orderId: o.id, riderId: a.riders[0].id }).lean();
    await processExpiry({ orderId: o.id, offerId: String(first!._id) }, false);
    await sleep(150);

    const results = await Promise.all(Array.from({ length: 12 }, () => processDispatch({ orderId: o.id, attempt: 0 })));
    expect(results.filter((r) => r === 'offered')).toHaveLength(1);
    const pending = await Offer.find({ orderId: o.id, status: 'PENDING' }).lean();
    expect(pending).toHaveLength(1);
    expect(String(pending[0]._id)).not.toBe(String(first!._id));
    expect(await Offer.countDocuments({ orderId: o.id, status: 'EXPIRED' })).toBe(1);
    await dispatchQueue.resume();
  });

  it('two real BullMQ Worker instances processing duplicate dispatch jobs for the same order create only ONE offer', async () => {
    a = await makeActors(app, 3, 1, 1);
    const R = a.restaurants[0];
    for (let i = 0; i < 3; i++) await ping(app, a.riders[i], at(R, 0.5 + i * 0.3));
    const extraWorker = new Worker(
      DISPATCH_QUEUE,
      async (job) => (job.name === 'dispatch-order' ? processDispatch(job.data) : 'ignored'),
      { connection: createBullConnection(), concurrency: 10 },
    );
    await extraWorker.waitUntilReady();
    try {
      const o = await acceptedOrderFlow();
      await Promise.all(Array.from({ length: 6 }, () => enqueueDispatch(o.id, 0, 0)));
      const offer = await firstOffer(a.riders[0]);
      expect(offer.order_id).toBe(o.id);
      await sleep(300);
      expect(await Offer.countDocuments({ orderId: o.id, status: 'PENDING' })).toBe(1);
    } finally {
      await extraWorker.close();
    }
  });

  it('concurrent accepts: even with several PENDING offers on one order, only the current one can win', async () => {
    a = await makeActors(app, 4, 1, 1);
    await dispatchQueue.pause();
    const o = await acceptedOrderFlow();
    const exp = new Date(Date.now() + 60_000);
    // forge offers to 4 riders for the SAME order (as a buggy dispatcher might) but only one is the order's current offer
    const offers = await Offer.insertMany(a.riders.map((r) => ({ orderId: o.id, riderId: r.id, status: 'PENDING', expiresAt: exp })));
    await Order.updateOne({ _id: o.id }, { $set: { currentOffer: { offerId: offers[2]._id, riderId: offers[2].riderId, expiresAt: exp } } });
    const rs = await Promise.all(a.riders.map((r, i) => accept(r, String(offers[i]._id))));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs[2].status).toBe(200);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(3);
    const order = await Order.findById(o.id).lean();
    expect(String(order?.riderId)).toBe(a.riders[2].id);
    expect(await Order.countDocuments({ _id: o.id, riderId: { $ne: null } })).toBe(1);
    await dispatchQueue.resume();
  });

  it('the same offer accepted 15x concurrently assigns once (others get the idempotent replay)', async () => {
    a = await makeActors(app, 1, 1, 1);
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    const o = await acceptedOrderFlow();
    const offer = await firstOffer(a.riders[0]);
    const rs = await Promise.all(Array.from({ length: 15 }, () => accept(a.riders[0], offer.offer_id)));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(new Set(rs.map((r) => r.body.order_id))).toEqual(new Set([o.id]));
    expect(await Order.countDocuments({ riderId: a.riders[0].id })).toBe(1);
    expect(rs.filter((r) => !r.headers['idempotent-replayed'])).toHaveLength(1);
  });

  it('rider capacity is never exceeded: 6 offers accepted concurrently by a capacity-2 rider => exactly 2 succeed', async () => {
    a = await makeActors(app, 1, 1, 6, 2);
    await ping(app, a.riders[0], at(a.restaurants[0], 1));
    for (let i = 0; i < 6; i++) await acceptedOrderFlow(i);
    const offers = await waitFor(async () => { const l = await offersOf(a.riders[0]); return l.length === 6 ? l : undefined; }, 12000, 100);
    const rs = await Promise.all(offers.map((of) => accept(a.riders[0], of.offer_id)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(2);
    const failed = rs.filter((r) => r.status !== 200);
    expect(failed).toHaveLength(4);
    expect(new Set(failed.map((r) => r.body.error.code))).toEqual(new Set(['RIDER_AT_CAPACITY']));
    const mine = await Order.find({ riderId: a.riders[0].id, riderSlot: { $type: 'number' } }).lean();
    expect(mine.map((m) => m.riderSlot).sort()).toEqual([0, 1]);
    // DB constraint check: forcing a third slot-0 holder directly is rejected by the unique index
    const stray = await Order.findOne({ riderId: null, status: 'ACCEPTED' }).lean();
    await expect(Order.updateOne({ _id: stray!._id }, { $set: { riderId: a.riders[0].id, riderSlot: 0 } })).rejects.toMatchObject({ code: 11000 });
  });

  it('stress: 24 orders, 5 riders (cap 2), riders auto-accept in parallel => never double-assigned, never over capacity', async () => {
    a = await makeActors(app, 5, 1, 24, 2);
    const R = a.restaurants[0];
    for (let i = 0; i < 5; i++) await ping(app, a.riders[i], at(R, 0.5 + i * 0.3));
    for (let i = 0; i < 24; i++) await acceptedOrderFlow(i, 0, 100 + i);

    let running = true;
    const agent = async (rider: Actor) => {
      while (running) {
        const offers = await offersOf(rider);
        await Promise.all(offers.map((o) => accept(rider, o.offer_id)));
        await ping(app, rider, at(R, 0.5)); // keep online
        await sleep(120);
      }
    };
    const agents = a.riders.map(agent);
    await waitFor(async () => (await Order.countDocuments({ riderId: { $ne: null } })) === 10, 25000, 200); // 5 riders x 2
    await sleep(2500); // keep the race going to catch any late over-assignment
    running = false;
    await Promise.all(agents);

    const assigned = await Order.find({ riderId: { $ne: null } }).lean();
    expect(assigned).toHaveLength(10);
    const perRider = new Map<string, number>();
    for (const o of assigned) perRider.set(String(o.riderId), (perRider.get(String(o.riderId)) ?? 0) + 1);
    expect([...perRider.values()].every((n) => n <= 2)).toBe(true);
    expect(perRider.size).toBe(5);
    // at most one accepted offer per order
    const acc = await Offer.aggregate([{ $match: { status: 'ACCEPTED' } }, { $group: { _id: '$orderId', n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }]);
    expect(acc).toEqual([]);
    // at most one live (pending) offer per order at any time
    const pend = await Offer.aggregate([{ $match: { status: 'PENDING', expiresAt: { $gt: new Date() } } }, { $group: { _id: '$orderId', n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }]);
    expect(pend).toEqual([]);
    expect(await mongoose.connection.collection('orders').countDocuments({ riderSlot: { $type: 'number' } })).toBe(10);
  }, 60000);
});
