import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { config } from '../src/config';
import { Order } from '../src/models';
import { Actors, auth, makeActors, payOrder, ping, placeOrder, resetData, setStatus, setupInfra, teardownInfra, waitFor } from './helpers';

let app: Express;
let a: Actors;
const origAi = { ...config.ai };
const origDispatch = { ...config.dispatch };

beforeAll(async () => { app = await setupInfra({ worker: true }); });
afterAll(teardownInfra);
beforeEach(async () => { await resetData(); a = await makeActors(app, 1, 1, 2, 1); config.dispatch.offerTtlMs = 20000; });
afterEach(() => { Object.assign(config.ai, origAi); Object.assign(config.dispatch, origDispatch); });

const ask = (token: string, body: object) => request(app).post('/api/support/ask').set(auth(token)).send(body);

describe('M7 AI support - deterministic fallback (no provider configured)', () => {
  it('"where is my order?" is answered from real DB state at every stage', async () => {
    const R = a.restaurants[0], rider = a.riders[0];
    const o = await placeOrder(app, a.customers[0], R, 300);
    let r = await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ source: 'fallback', fallback_reason: 'no_provider_configured', intent: 'where', order_id: o.id });
    expect(r.body.data.status).toBe('PLACED');
    expect(r.body.answer).toMatch(/waiting for the restaurant/);
    expect(r.body.answer).toMatch(/Payment has not been confirmed/);
    expect(r.body.answer).not.toMatch(/rider was last seen/); // no invented location

    await payOrder(app, o);
    await setStatus(app, R.token, o.id, 'ACCEPTED');
    r = await ask(a.customers[0].token, { message: 'where is my order' }); // alias + no order_id -> latest active order
    expect(r.body.order_id).toBe(o.id);
    expect(r.body.answer).toMatch(/finding a rider/);
    expect(r.body.data.rider_location).toBeNull();

    await ping(app, rider, { lat: R.location!.lat + 0.01, lng: R.location!.lng });
    const offer = await waitFor(async () => (await request(app).get(`/api/riders/${rider.id}/offers`).set(auth(rider.token))).body.offers[0]);
    await request(app).post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`).set(auth(rider.token)).send({});
    await setStatus(app, R.token, o.id, 'READY');
    await setStatus(app, rider.token, o.id, 'PICKED_UP');
    await ping(app, rider, { lat: R.location!.lat + 0.02, lng: R.location!.lng });
    r = await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id });
    expect(r.body.data.status).toBe('PICKED_UP');
    expect(r.body.data.rider_location.lat).toBeCloseTo(R.location!.lat + 0.02, 4); // Redis GEO quantises to ~0.6 m
    expect(r.body.data.rider_location.lng).toBeCloseTo(R.location!.lng, 4);
    expect(r.body.answer).toMatch(/on its way/);
    expect(r.body.answer).toMatch(/km from the delivery address/);
    expect(r.body.data.eta_seconds).toBeGreaterThan(0);

    await setStatus(app, rider.token, o.id, 'DELIVERED');
    r = await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id });
    expect(r.body.answer).toMatch(/delivered/);
  });

  it('"why is my order late?" classifies the reason from real data', async () => {
    const R = a.restaurants[0];
    const o = await placeOrder(app, a.customers[0], R);
    await Order.updateOne({ _id: o.id }, { $set: { promisedAt: new Date(Date.now() - 20 * 60000) } });
    let r = await ask(a.customers[0].token, { question: 'Why is my order late?', order_id: o.id });
    expect(r.body.intent).toBe('late');
    expect(r.body.delay_classification).toMatchObject({ is_late: true, reason: 'PAYMENT_PENDING', owner: 'customer_payment' });
    expect(r.body.answer).toMatch(/payment has not been confirmed/);

    await payOrder(app, o);
    r = await ask(a.customers[0].token, { question: 'why is it late', order_id: o.id });
    expect(r.body.delay_classification.reason).toBe('AWAITING_RESTAURANT_ACCEPTANCE');

    await setStatus(app, R.token, o.id, 'ACCEPTED');
    await Order.updateOne({ _id: o.id }, { $set: { dispatchStatus: 'FAILED' } });
    r = await ask(a.customers[0].token, { question: 'why is it late', order_id: o.id });
    expect(r.body.delay_classification).toMatchObject({ reason: 'NO_RIDER_AVAILABLE', owner: 'dispatch' });
    expect(r.body.delay_classification.evidence.join(' ')).toMatch(/no rider assigned/);

    await Order.updateOne({ _id: o.id }, { $set: { riderId: a.riders[0].id, riderSlot: 0, dispatchStatus: 'ASSIGNED', acceptedAt: new Date(Date.now() - 40 * 60000) } });
    await ping(app, a.riders[0], R.location!);
    r = await ask(a.customers[0].token, { question: 'why is it late', order_id: o.id });
    expect(r.body.delay_classification.reason).toBe('RESTAURANT_PREP_DELAY');
    expect(r.body.answer).toMatch(/restaurant is taking longer/);
  });

  it('reports ON_TIME honestly and admin can read the ops delay report', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0]);
    const r = await ask(a.customers[0].token, { question: 'why is my order late?', order_id: o.id });
    expect(r.body.delay_classification).toMatchObject({ is_late: false, reason: 'ON_TIME' });
    expect(r.body.answer).toMatch(/not running late/);
    const admin = await request(app).post('/api/auth/register').send({ name: 'A', email: 'ops@x.com', password: 'password123', role: 'admin', admin_secret: 'test-admin-secret' });
    const rep = await request(app).get('/api/support/delay-report').set(auth(admin.body.token));
    expect(rep.status).toBe(200);
    expect(rep.body.reasons[0]).toMatchObject({ reason: 'ON_TIME', count: 1 });
    expect((await request(app).get('/api/support/delay-report').set(auth(a.customers[0].token))).status).toBe(403);
  });

  it('enforces ownership, auth and validation; handles customers without orders', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0]);
    expect((await ask(a.customers[1].token, { question: 'where is my order?', order_id: o.id })).status).toBe(403);
    expect((await ask(a.customers[0].token, { question: 'where?', order_id: '507f1f77bcf86cd799439011' })).status).toBe(404);
    expect((await ask(a.customers[0].token, { question: '' })).status).toBe(400);
    expect((await request(app).post('/api/support/ask').send({ question: 'hi' })).status).toBe(401);
    const none = await ask(a.customers[1].token, { question: 'where is my order?' });
    expect(none.status).toBe(200);
    expect(none.body.order_id).toBeNull();
    expect(none.body.answer).toMatch(/couldn't find any orders/);
  });
});

// ---------- LLM path against fake providers ----------
interface Fake { url: string; calls: any[]; close: () => Promise<void> }
async function fakeProvider(handler: (body: any, headers: http.IncomingHttpHeaders, n: number) => { status?: number; json?: any; delayMs?: number }): Promise<Fake> {
  const calls: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      calls.push({ path: req.url, body, headers: req.headers });
      const out = handler(body, req.headers, calls.length);
      setTimeout(() => { res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out.json ?? {})); }, out.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

describe('M7 AI support - LLM tool-calling path (fake OpenAI-compatible provider)', () => {
  it('model calls tools, tool results come from the DB, final text is returned; the API key never leaks', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0], 250);
    const fake = await fakeProvider((body, _h, n) => {
      if (n === 1) {
        expect(body.tools.map((t: any) => t.function.name)).toEqual(['get_order_status', 'get_rider_location', 'get_delay_analysis']);
        // the model tries to read a DIFFERENT order id: the server must override it
        return { json: { choices: [{ message: { content: null, tool_calls: [{ id: 'c1', function: { name: 'get_order_status', arguments: JSON.stringify({ order_id: '507f1f77bcf86cd799439011' }) } }] } }] } };
      }
      const toolMsg = body.messages.find((m: any) => m.role === 'tool');
      const facts = JSON.parse(toolMsg.content);
      return { json: { choices: [{ message: { content: `Your order is ${facts.status} (payment ${facts.payment_status}).` } }] } };
    });
    try {
      Object.assign(config.ai, { provider: 'openai', apiKey: 'sk-super-secret-123', baseUrl: fake.url, model: 'test-model' });
      const r = await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id });
      expect(r.status).toBe(200);
      expect(r.body.source).toBe('llm');
      expect(r.body.answer).toBe('Your order is PLACED (payment UNPAID).');
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[0].headers.authorization).toBe('Bearer sk-super-secret-123');
      expect(JSON.stringify(r.body)).not.toContain('sk-super-secret');
      expect(r.body.data.status).toBe('PLACED');
    } finally { await fake.close(); }
  });

  it('falls back when the model answers without consulting tools (would be a guess)', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0]);
    const fake = await fakeProvider(() => ({ json: { choices: [{ message: { content: 'Your order is at the door!' } }] } }));
    try {
      Object.assign(config.ai, { provider: 'openai', apiKey: 'k', baseUrl: fake.url });
      const r = await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id });
      expect(r.body.source).toBe('fallback');
      expect(r.body.answer).not.toMatch(/door/);
      expect(r.body.answer).toMatch(/waiting for the restaurant/);
    } finally { await fake.close(); }
  });

  it('falls back on provider HTTP errors and on timeouts', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0]);
    const bad = await fakeProvider(() => ({ status: 503, json: { error: 'down' } }));
    try {
      Object.assign(config.ai, { provider: 'openai', apiKey: 'k', baseUrl: bad.url });
      const r = await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ source: 'fallback', fallback_reason: 'provider_unavailable' });
    } finally { await bad.close(); }
    const slow = await fakeProvider(() => ({ delayMs: 1500, json: {} }));
    try {
      Object.assign(config.ai, { provider: 'openai', apiKey: 'k', baseUrl: slow.url, timeoutMs: 300 });
      const r = await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id });
      expect(r.body).toMatchObject({ source: 'fallback', fallback_reason: 'provider_timeout' });
    } finally { await slow.close(); }
    Object.assign(config.ai, { provider: 'openai', apiKey: 'k', baseUrl: 'http://127.0.0.1:1' }); // connection refused
    expect((await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id })).body.source).toBe('fallback');
  });

  it('provider configured without an API key => fallback', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0]);
    Object.assign(config.ai, { provider: 'anthropic', apiKey: undefined });
    expect((await ask(a.customers[0].token, { question: 'where is my order?', order_id: o.id })).body.source).toBe('fallback');
  });
});

describe('M7 AI support - Anthropic adapter (fake Messages API)', () => {
  it('runs a tool_use -> tool_result loop', async () => {
    const o = await placeOrder(app, a.customers[0], a.restaurants[0]);
    await Order.updateOne({ _id: o.id }, { $set: { promisedAt: new Date(Date.now() - 30 * 60000) } });
    const fake = await fakeProvider((body, _h, n) => {
      if (n === 1) return { json: { content: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id: 'tu1', name: 'get_delay_analysis', input: { order_id: o.id } }] } };
      const last = body.messages[body.messages.length - 1];
      expect(last.role).toBe('user');
      expect(last.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu1' });
      const facts = JSON.parse(last.content[0].content);
      return { json: { content: [{ type: 'text', text: `Delayed: ${facts.reason}` }] } };
    });
    try {
      Object.assign(config.ai, { provider: 'anthropic', apiKey: 'sk-ant-xyz', baseUrl: fake.url, model: 'm' });
      const r = await ask(a.customers[0].token, { question: 'why is my order late?', order_id: o.id });
      expect(r.body).toMatchObject({ source: 'llm', answer: 'Delayed: PAYMENT_PENDING' });
      expect(fake.calls[0].headers['x-api-key']).toBe('sk-ant-xyz');
      expect(fake.calls[0].path).toBe('/v1/messages');
      expect(fake.calls[0].body.tools[0].input_schema.type).toBe('object');
    } finally { await fake.close(); }
  });
});
