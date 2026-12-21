import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { auth, setupInfra, teardownInfra, makeActors } from './helpers';

let app: Express;
beforeAll(async () => { app = await setupInfra(); });
afterAll(teardownInfra);

describe('M1 authentication, roles and validation', () => {
  it('registers, logs in and reads /me for each self-service role', async () => {
    for (const role of ['customer', 'rider', 'restaurant'] as const) {
      const email = `${role}@example.com`;
      const reg = await request(app).post('/api/auth/register').send({
        name: `Test ${role}`, email, password: 'password123', role,
        ...(role === 'restaurant' ? { location: { lat: 13.08, lng: 80.27 } } : {}),
      });
      expect(reg.status).toBe(201);
      expect(reg.body.token).toBeTypeOf('string');
      expect(reg.body.user.role).toBe(role);
      expect(reg.body.user.passwordHash).toBeUndefined();

      const login = await request(app).post('/api/auth/login').send({ email, password: 'password123' });
      expect(login.status).toBe(200);
      const me = await request(app).get('/api/auth/me').set(auth(login.body.token));
      expect(me.status).toBe(200);
      expect(me.body.user.email).toBe(email);
    }
  });

  it('rejects wrong password with 401 in the standard error envelope', async () => {
    const r = await request(app).post('/api/auth/login').send({ email: 'customer@example.com', password: 'nope-nope' });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('UNAUTHENTICATED');
    expect(r.body.error.message).toBeTypeOf('string');
    expect(r.body.error.request_id).toBeTypeOf('string');
  });

  it('Zod validation errors use VALIDATION_ERROR with field details', async () => {
    const r = await request(app).post('/api/auth/register').send({ name: '', email: 'not-an-email', password: '1', role: 'wizard' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(r.body.error.details.map((d: any) => d.path)).toEqual(expect.arrayContaining(['name', 'email', 'password', 'role']));
  });

  it('refuses admin self-registration without the secret, allows it with the secret', async () => {
    const body = { name: 'Admin', email: 'admin@example.com', password: 'password123', role: 'admin' };
    expect((await request(app).post('/api/auth/register').send(body)).status).toBe(403);
    const ok = await request(app).post('/api/auth/register').send({ ...body, admin_secret: 'test-admin-secret' });
    expect(ok.status).toBe(201);
    expect(ok.body.user.role).toBe('admin');
  });

  it('duplicate email -> 409 EMAIL_TAKEN', async () => {
    const r = await request(app).post('/api/auth/register').send({ name: 'x', email: 'customer@example.com', password: 'password123', role: 'customer' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('requires a valid JWT and enforces roles', async () => {
    expect((await request(app).get('/api/orders/507f1f77bcf86cd799439011')).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set(auth('garbage'))).status).toBe(401);
    const a = await makeActors(app, 1, 1, 1);
    // a rider cannot create orders; a customer cannot post rider locations
    const o = await request(app).post('/api/orders').set(auth(a.riders[0].token)).send({ restaurant_id: a.restaurants[0].id, total: 10 });
    expect(o.status).toBe(403);
    expect(o.body.error.code).toBe('FORBIDDEN');
    const l = await request(app).post(`/api/riders/${a.riders[0].id}/location`).set(auth(a.customers[0].token)).send({ lat: 1, lng: 1 });
    expect(l.status).toBe(403);
  });

  it('unknown route and malformed JSON use the same envelope', async () => {
    const nf = await request(app).get('/api/nope');
    expect(nf.status).toBe(404);
    expect(nf.body.error.code).toBe('ROUTE_NOT_FOUND');
    const bad = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{bad json');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
  });

  it('health endpoints and docs are served', async () => {
    expect((await request(app).get('/health')).body.status).toBe('ok');
    const ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.checks).toEqual({ mongo: 'ok', redis: 'ok' });
    expect((await request(app).get('/docs/')).status).toBe(200);
    expect((await request(app).get('/docs.json')).body.openapi).toMatch(/^3\./);
  });
});

describe('POST /api/eval/actors', () => {
  it('returns the exact documented shape with working tokens', async () => {
    const r = await request(app).post('/api/eval/actors').send({ riders: 10, restaurants: 5, customers: 10, near: { lat: 13.0827, lng: 80.2707 }, rider_capacity: 2 });
    expect(r.status).toBe(201);
    expect(r.body.riders).toHaveLength(10);
    expect(r.body.restaurants).toHaveLength(5);
    expect(r.body.customers).toHaveLength(10);
    expect(r.body.riders[0]).toMatchObject({ id: expect.any(String), token: expect.any(String), capacity: 2 });
    expect(Object.keys(r.body.restaurants[0])).toEqual(expect.arrayContaining(['id', 'token']));
    const me = await request(app).get('/api/auth/me').set(auth(r.body.riders[0].token));
    expect(me.status).toBe(200);
    expect(me.body.user.role).toBe('rider');
  });
});
