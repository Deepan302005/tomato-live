/**
 * Load simulator: N orders + M moving riders against a RUNNING server (needs ENABLE_EVAL_ENDPOINTS=true).
 *
 *   BASE_URL=http://localhost:3000 npm run simulate
 *   env: ORDERS=200 RIDERS=100 RESTAURANTS=10 CUSTOMERS=50 CAPACITY=2 ARRIVAL_SECONDS=40 SIM_SPEED_KMH=600 PING_MS=1000 TIMEOUT_S=300
 *
 * Riders ping their GPS, poll offers, accept, wait for READY, move toward the customer and deliver.
 * Afterwards it verifies invariants from the API's point of view and prints a JSON report.
 */
import crypto from 'crypto';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const N_ORDERS = Number(process.env.ORDERS ?? 200);
const N_RIDERS = Number(process.env.RIDERS ?? 100);
const N_REST = Number(process.env.RESTAURANTS ?? 10);
const N_CUST = Number(process.env.CUSTOMERS ?? 50);
const CAP = Number(process.env.CAPACITY ?? 2);
const ARRIVAL_S = Number(process.env.ARRIVAL_SECONDS ?? 40);
const SPEED_KMH = Number(process.env.SIM_SPEED_KMH ?? 600); // accelerated so a run finishes in minutes
const PING_MS = Number(process.env.PING_MS ?? 1000);
const TIMEOUT_S = Number(process.env.TIMEOUT_S ?? 300);
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NEAR = { lat: 13.0827, lng: 80.2707 };

type Pt = { lat: number; lng: number };
interface Actor { id: string; token: string; location?: Pt }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stats = { http: 0, httpErrors: 0, offersAccepted: 0, acceptRejected: {} as Record<string, number>, pings: 0, delivered: 0, failed: 0 };

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  stats.http++;
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (res.status >= 500) stats.httpErrors++;
  return { status: res.status, body: json };
}

const km = (a: Pt, b: Pt) => {
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};
const step = (from: Pt, to: Pt, distKm: number): Pt => {
  const d = km(from, to);
  if (d <= distKm || d === 0) return to;
  const f = distKm / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
};
const sign = (raw: string) => {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
};

interface Job { orderId: string; dropoff: Pt; pickup: Pt; state: 'assigned' | 'picked' | 'done' }
let running = true;
let maxActiveSeen = 0; // highest number of simultaneously active orders observed for any single rider

async function riderAgent(rider: Actor, restaurants: Map<string, Actor>) {
  let pos: Pt = { lat: NEAR.lat + (Math.random() - 0.5) * 0.06, lng: NEAR.lng + (Math.random() - 0.5) * 0.06 };
  const jobs: Job[] = [];
  const hop = (SPEED_KMH * PING_MS) / 3_600_000;
  while (running) {
    const target = jobs.find((j) => j.state !== 'done');
    if (target) pos = step(pos, target.state === 'assigned' ? target.pickup : target.dropoff, hop);
    stats.pings++;
    await api('POST', `/api/riders/${rider.id}/location`, rider.token, pos);

    const offers = await api('GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const o of offers.body?.offers ?? []) {
      const r = await api('POST', `/api/riders/${rider.id}/offers/${o.offer_id}/accept`, rider.token, {});
      if (r.status === 200) {
        stats.offersAccepted++;
        const ord = r.body.order;
        if (!jobs.find((j) => j.orderId === ord.id)) jobs.push({ orderId: ord.id, pickup: ord.pickup_location, dropoff: ord.delivery_location, state: 'assigned' });
      } else {
        const code = r.body?.error?.code ?? String(r.status);
        stats.acceptRejected[code] = (stats.acceptRejected[code] ?? 0) + 1;
      }
    }
    for (const j of jobs) {
      if (j.state === 'assigned' && km(pos, j.pickup) < 0.05) {
        const r = await api('POST', `/api/orders/${j.orderId}/status`, rider.token, { status: 'PICKED_UP' });
        if (r.status === 200) j.state = 'picked'; // 409 until the restaurant marks READY: retry next tick
      } else if (j.state === 'picked' && km(pos, j.dropoff) < 0.05) {
        const r = await api('POST', `/api/orders/${j.orderId}/status`, rider.token, { status: 'DELIVERED' });
        if (r.status === 200) { j.state = 'done'; stats.delivered++; }
      }
    }
    await sleep(PING_MS);
  }
}

async function main() {
  const t0 = Date.now();
  console.log(`Simulating ${N_ORDERS} orders / ${N_RIDERS} riders against ${BASE}`);
  const actors = await api('POST', '/api/eval/actors', undefined, { riders: N_RIDERS, restaurants: N_REST, customers: N_CUST, near: NEAR, rider_capacity: CAP });
  if (actors.status !== 201) throw new Error(`eval actors failed (${actors.status}) - is ENABLE_EVAL_ENDPOINTS=true? ${JSON.stringify(actors.body)}`);
  const riders: Actor[] = actors.body.riders, rests: Actor[] = actors.body.restaurants, custs: Actor[] = actors.body.customers;
  const restMap = new Map(rests.map((r) => [r.id, r]));

  const agents = riders.map((r) => riderAgent(r, restMap));
  await sleep(PING_MS * 2); // let every rider come online first

  const orderIds: string[] = [];
  const created: { id: string; restaurant: Actor }[] = [];
  const idemDupes = { sent: 0, sameId: 0 };

  // --- order placement (Poisson-ish arrivals), payment via signed webhook, restaurant accepts + marks ready ---
  const lifecycle = async (i: number) => {
    await sleep(Math.random() * ARRIVAL_S * 1000);
    const c = custs[i % custs.length], rest = rests[i % rests.length];
    const total = 100 + (i % 9) * 50;
    const key = `sim-${i}-${crypto.randomUUID()}`;
    const body = { restaurant_id: rest.id, items: [{ name: 'Meal', quantity: 1, price: total }] };
    const r = await api('POST', '/api/orders', c.token, body, { 'Idempotency-Key': key });
    if (r.status !== 201) { stats.failed++; return; }
    if (i % 10 === 0) { // every 10th order: retry with the same key, must return the same order
      idemDupes.sent++;
      const again = await api('POST', '/api/orders', c.token, body, { 'Idempotency-Key': key });
      if (again.body?.id === r.body.id) idemDupes.sameId++;
    }
    const id = r.body.id as string;
    orderIds.push(id);
    created.push({ id, restaurant: rest });
    const raw = JSON.stringify({ id: `evt_${id}`, type: 'payment.succeeded', data: { order_id: id, amount: total } });
    const pay = await api('POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': sign(raw) });
    if (pay.status !== 200) { stats.failed++; return; }
    const acc = await api('POST', `/api/orders/${id}/status`, rest.token, { status: 'ACCEPTED' });
    if (acc.status !== 200) { stats.failed++; return; }
    await sleep(2000 + Math.random() * 3000); // kitchen prep
    await api('POST', `/api/orders/${id}/status`, rest.token, { status: 'READY' });
  };
  const lifecycles = Array.from({ length: N_ORDERS }, (_, i) => lifecycle(i));

  // --- wait for completion ---
  const deadline = Date.now() + TIMEOUT_S * 1000;
  await Promise.all(lifecycles);
  let statuses: Record<string, number> = {};
  const byId: Record<string, any> = {};
  while (Date.now() < deadline) {
    statuses = {};
    for (let i = 0; i < created.length; i += 25) {
      await Promise.all(created.slice(i, i + 25).map(async ({ id, restaurant }) => {
        const o = await api('GET', `/api/orders/${id}`, restaurant.token);
        if (o.status === 200) { byId[id] = o.body; statuses[o.body.status] = (statuses[o.body.status] ?? 0) + 1; }
      }));
    }
    const live = new Map<string, number>();
    for (const o of Object.values(byId)) if (['ACCEPTED', 'READY', 'PICKED_UP'].includes(o.status) && o.rider_id) live.set(o.rider_id, (live.get(o.rider_id) ?? 0) + 1);
    maxActiveSeen = Math.max(maxActiveSeen, ...live.values(), 0);
    process.stdout.write(`\r  t=${Math.round((Date.now() - t0) / 1000)}s ${JSON.stringify(statuses)}   `);
    if ((statuses.DELIVERED ?? 0) + (statuses.CANCELLED ?? 0) >= created.length) break;
    await sleep(3000);
  }
  running = false;
  await Promise.all(agents);
  console.log();

  // --- invariants ---
  const perRiderActive = new Map<string, number>();
  for (const o of Object.values(byId)) if (['ACCEPTED', 'READY', 'PICKED_UP'].includes(o.status) && o.rider_id) perRiderActive.set(o.rider_id, (perRiderActive.get(o.rider_id) ?? 0) + 1);
  const maxActive = Math.max(0, ...perRiderActive.values());
  const noRider = Object.values(byId).filter((o: any) => ['PICKED_UP', 'DELIVERED'].includes(o.status) && !o.rider_id).length;
  const report = {
    base_url: BASE,
    duration_seconds: Math.round((Date.now() - t0) / 1000),
    config: { orders: N_ORDERS, riders: N_RIDERS, rider_capacity: CAP, sim_speed_kmh: SPEED_KMH },
    orders_created: created.length,
    final_statuses: statuses,
    delivered: statuses.DELIVERED ?? 0,
    offers_accepted: stats.offersAccepted,
    accept_rejections: stats.acceptRejected,
    gps_pings_sent: stats.pings,
    http_requests: stats.http,
    http_5xx: stats.httpErrors,
    idempotency_retries: idemDupes,
    invariants: {
      max_active_orders_observed_for_any_rider_during_run: maxActiveSeen,
      capacity_respected: maxActiveSeen <= CAP && maxActive <= CAP,
      picked_up_or_delivered_without_rider: noRider,
      no_5xx: stats.httpErrors === 0,
      idempotent_retries_returned_same_order: idemDupes.sent === idemDupes.sameId,
    },
  };
  console.log(JSON.stringify(report, null, 2));
  const ok = report.invariants.capacity_respected && noRider === 0 && report.invariants.no_5xx && report.invariants.idempotent_retries_returned_same_order && report.delivered === created.length;
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
