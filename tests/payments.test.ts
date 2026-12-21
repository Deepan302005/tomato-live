import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { Order, PaymentEvent } from '../src/models';
import { computeSignature } from '../src/modules/payments/signature';
import { Actors, SECRET, makeActors, placeOrder, resetData, setupInfra, teardownInfra, webhookRequest } from './helpers';

let app: Express;
let a: Actors;
let order: { id: string; total: number };
beforeAll(async () => { app = await setupInfra(); });
afterAll(teardownInfra);
beforeEach(async () => {
  await resetData();
  a = await makeActors(app, 1, 1, 1);
  order = await placeOrder(app, a.customers[0], a.restaurants[0], 500);
});

const evt = (id: string, orderId = order.id, amount = 500, type = 'payment.succeeded') => ({ id, type, data: { order_id: orderId, amount } });
const paymentStatus = async () => (await Order.findById(order.id).lean())!.paymentStatus;

describe('M6 payment webhook', () => {
  it('accepts a correctly signed payment.succeeded and marks the order PAID', async () => {
    const r = await webhookRequest(app, evt('event_123'));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ received: true, duplicate: false, outcome: 'PAID' });
    expect(await paymentStatus()).toBe('PAID');
  });

  it('signature is computed over the RAW body (odd whitespace / key order preserved)', async () => {
    const raw = `{ "type":"payment.succeeded",\n   "data":{"amount":500 ,"order_id":"${order.id}"},  "id":"evt_raw" }`;
    const r = await webhookRequest(app, null, { rawOverride: raw });
    expect(r.status).toBe(200);
    // the same bytes re-serialised would NOT verify -> proves we do not hash re-stringified JSON
    const t = Math.floor(Date.now() / 1000);
    const reserialised = JSON.stringify(JSON.parse(raw));
    expect(computeSignature(SECRET, t, reserialised)).not.toBe(computeSignature(SECRET, t, raw));
  });

  it('rejects missing, malformed, wrong-secret and tampered signatures with 401', async () => {
    const body = JSON.stringify(evt('evt_bad'));
    const send = (h?: string) => {
      const r = request(app).post('/api/payments/webhook').set('Content-Type', 'application/json');
      if (h) r.set('X-Signature', h);
      return r.send(body);
    };
    const t = Math.floor(Date.now() / 1000);
    expect((await send()).body.error.code).toBe('SIGNATURE_MISSING');
    expect((await send('garbage')).body.error.code).toBe('SIGNATURE_MALFORMED');
    expect((await webhookRequest(app, evt('evt_bad'), { secret: 'whsec_wrong' })).body.error.code).toBe('SIGNATURE_MISMATCH');
    const goodSigForOtherBody = `t=${t},v1=${computeSignature(SECRET, t, body + ' ')}`;
    const tampered = await send(goodSigForOtherBody);
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe('SIGNATURE_MISMATCH');
    expect(await paymentStatus()).toBe('UNPAID');
  });

  it('rejects stale and future timestamps (replay protection) even with a valid MAC', async () => {
    const old = await webhookRequest(app, evt('evt_old'), { t: Math.floor(Date.now() / 1000) - 3600 });
    expect(old.status).toBe(401);
    expect(old.body.error.code).toBe('TIMESTAMP_OUT_OF_TOLERANCE');
    const future = await webhookRequest(app, evt('evt_future'), { t: Math.floor(Date.now() / 1000) + 3600 });
    expect(future.body.error.code).toBe('TIMESTAMP_OUT_OF_TOLERANCE');
    expect(await paymentStatus()).toBe('UNPAID');
    expect(await PaymentEvent.countDocuments({})).toBe(0);
  });

  it('duplicate event ids are processed once and answered idempotently', async () => {
    const first = await webhookRequest(app, evt('dup_1'));
    const second = await webhookRequest(app, evt('dup_1'));
    expect(first.body.duplicate).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ duplicate: true, outcome: 'PAID' });
    expect(await PaymentEvent.countDocuments({ eventId: 'dup_1' })).toBe(1);
  });

  it('a replayed (valid, fresh) request with a NEW timestamp but same event id is still a no-op', async () => {
    await webhookRequest(app, evt('dup_2'));
    await Order.updateOne({ _id: order.id }, { $set: { paymentStatus: 'UNPAID' } }); // simulate state we must not re-apply
    const replay = await webhookRequest(app, evt('dup_2'));
    expect(replay.body.duplicate).toBe(true);
    expect(await paymentStatus()).toBe('UNPAID'); // proves the event was NOT re-applied
  });

  it('15 concurrent deliveries of one event: one applies, the rest are duplicates', async () => {
    const rs = await Promise.all(Array.from({ length: 15 }, () => webhookRequest(app, evt('storm'))));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(await PaymentEvent.countDocuments({ eventId: 'storm' })).toBe(1);
    expect(await paymentStatus()).toBe('PAID');
  });

  it('rejects an amount that does not match the order total (and replays that rejection)', async () => {
    const r = await webhookRequest(app, evt('evt_amt', order.id, 499));
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('AMOUNT_MISMATCH');
    expect(await paymentStatus()).toBe('UNPAID');
    const again = await webhookRequest(app, evt('evt_amt', order.id, 499));
    expect(again.status).toBe(422);
    expect(again.body.error.request_id).toBeTypeOf('string');
  });

  it('payment.failed marks FAILED, a later success still pays; unknown types are ignored; unknown order -> 404', async () => {
    expect((await webhookRequest(app, evt('f1', order.id, 500, 'payment.failed'))).body.outcome).toBe('MARKED_FAILED');
    expect(await paymentStatus()).toBe('FAILED');
    expect((await webhookRequest(app, { id: 'f2', type: 'payment.failed', data: { order_id: order.id } })).body.outcome).toBe('NO_CHANGE');
    expect((await webhookRequest(app, evt('s1'))).body.outcome).toBe('PAID');
    expect((await webhookRequest(app, evt('x1', order.id, 500, 'refund.created'))).body.outcome).toBe('IGNORED_UNKNOWN_TYPE');
    expect((await webhookRequest(app, evt('x2', '507f1f77bcf86cd799439011'))).status).toBe(404);
  });

  it('malformed (but correctly signed) bodies -> 400', async () => {
    expect((await webhookRequest(app, null, { rawOverride: 'not json' })).status).toBe(400);
    expect((await webhookRequest(app, { id: 'e', type: 'payment.succeeded', data: {} })).status).toBe(400);
  });

  it('payment arriving for an already-cancelled order flags refund_required', async () => {
    await Order.updateOne({ _id: order.id }, { $set: { status: 'CANCELLED' } });
    await webhookRequest(app, evt('late_pay'));
    const o = await Order.findById(order.id).lean();
    expect(o?.paymentStatus).toBe('PAID');
    expect(o?.refundRequired).toBe(true);
  });
});
