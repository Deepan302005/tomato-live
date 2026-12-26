import crypto from 'crypto';
import { z } from 'zod';
import { config } from '../../config';
import { Errors } from '../../common/errors';
import { haversineKm } from '../../common/geo';
import { logger } from '../../infra/logger';
import { parse, objectId, pointSchema } from '../../common/validate';
import type { AuthUser } from '../../middleware/auth';
import { Offer, Order, User } from '../../models';
import type { OrderLean, OrderStatus } from '../../models/order.model';
import { enqueueDispatch } from '../dispatch/queue';
import { travelSeconds } from '../tracking/eta';
import { publishTrack } from '../tracking/events';
import { buildSnapshot } from '../tracking/snapshot';
import { serializeOrder } from './orders.serializer';
import { assertLegal, authorizeActor } from './stateMachine';

// ---------- request schemas (snake_case canonical, camelCase aliases accepted) ----------

function normalizeCreateBody(b: unknown): unknown {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
  const o = { ...(b as Record<string, unknown>) };
  const alias = (to: string, ...from: string[]) => {
    if (o[to] === undefined) for (const f of from) if (o[f] !== undefined) { o[to] = o[f]; break; }
  };
  alias('restaurant_id', 'restaurantId');
  alias('delivery_location', 'deliveryLocation', 'delivery', 'dropoff', 'customer_location', 'location');
  if (Array.isArray(o.items)) {
    o.items = o.items.map((it) => {
      if (typeof it === 'string') return { name: it, quantity: 1 };
      if (it && typeof it === 'object') {
        const i = { ...(it as Record<string, unknown>) };
        if (i.quantity === undefined && i.qty !== undefined) i.quantity = i.qty;
        if (i.price === undefined && i.unit_price !== undefined) i.price = i.unit_price;
        return i;
      }
      return it;
    });
  }
  return o;
}

const itemSchema = z.object({
  name: z.string().trim().min(1).max(200).default('Item'),
  quantity: z.coerce.number().int().min(1).max(100).default(1),
  price: z.coerce.number().min(0).optional(),
});

export const createOrderSchema = z.preprocess(
  normalizeCreateBody,
  z
    .object({
      restaurant_id: objectId,
      items: z.array(itemSchema).min(1).max(100).optional(),
      total: z.coerce.number().min(0).max(10_000_000).optional(),
      delivery_location: pointSchema.optional(),
    })
    .refine((v) => (v.items && v.items.length > 0) || v.total !== undefined, {
      message: 'Provide items and/or total',
      path: ['items'],
    }),
);

export const statusSchema = z.object({
  status: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'])),
  reason: z.string().trim().max(500).optional(),
});

const idemKeySchema = z.string().trim().min(1).max(255);

// ---------- helpers ----------

const isDup = (e: unknown, index?: string) =>
  !!e && typeof e === 'object' && (e as { code?: number }).code === 11000 &&
  (index ? String((e as { message?: string }).message).includes(index) : true);

function canView(user: AuthUser, o: { customerId: unknown; restaurantId: unknown; riderId?: unknown }): boolean {
  if (user.role === 'admin') return true;
  const id = user.id;
  return String(o.customerId) === id && user.role === 'customer'
    || String(o.restaurantId) === id && user.role === 'restaurant'
    || (!!o.riderId && String(o.riderId) === id && user.role === 'rider');
}

/** Visibility incl. riders that currently hold an offer for the order (they need the addresses). */
export async function assertCanView(user: AuthUser, o: OrderLean): Promise<void> {
  if (canView(user, o)) return;
  if (user.role === 'rider' && (await Offer.exists({ orderId: o._id, riderId: user.id, status: 'PENDING', expiresAt: { $gt: new Date() } }))) return;
  throw Errors.forbidden('You do not have access to this order');
}

export async function loadOrder(id: string): Promise<OrderLean> {
  parse(objectId, id);
  const o = (await Order.findById(id).lean()) as OrderLean | null;
  if (!o) throw Errors.notFound('Order');
  return o;
}

// ---------- create ----------

export async function createOrder(customer: AuthUser, body: unknown, idemKeyHeader: string | undefined) {
  const v = parse(createOrderSchema, body) as z.output<typeof createOrderSchema> & {
    restaurant_id: string;
    items?: z.output<typeof itemSchema>[];
    total?: number;
    delivery_location?: { lat: number; lng: number };
  };

  let idemKey: string | undefined;
  if (idemKeyHeader !== undefined) idemKey = parse(idemKeySchema, idemKeyHeader);
  else if (config.idempotencyKeyRequired) throw Errors.badRequest('Idempotency-Key header is required');

  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ r: v.restaurant_id, i: v.items ?? null, t: v.total ?? null, d: v.delivery_location ?? null }))
    .digest('hex');

  const replay = async () => {
    const existing = (await Order.findOne({ customerId: customer.id, idempotencyKey: idemKey }).lean()) as OrderLean | null;
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request body');
    }
    return existing;
  };

  if (idemKey) {
    const existing = await replay();
    if (existing) return { order: serializeOrder(existing), replayed: true };
  }

  const [restaurant, cust] = await Promise.all([
    User.findOne({ _id: v.restaurant_id, role: 'restaurant' }).lean(),
    User.findById(customer.id).lean(),
  ]);
  if (!restaurant) throw Errors.notFound('Restaurant');
  if (!restaurant.location) throw Errors.badRequest('Restaurant has no location configured');
  const dropoff = v.delivery_location ?? cust?.location;
  if (!dropoff) throw Errors.badRequest('delivery_location is required (customer has no saved location)');

  const priced = v.items?.length && v.items.every((i) => i.price !== undefined);
  const computed = priced ? v.items!.reduce((s, i) => s + i.price! * i.quantity, 0) : undefined;
  if (v.total !== undefined && computed !== undefined && Math.abs(computed - v.total) > 0.005) {
    throw Errors.validation([{ path: 'total', message: `total (${v.total}) does not match sum of items (${computed})`, code: 'custom' }]);
  }
  const total = v.total ?? computed;
  if (total === undefined) throw Errors.validation([{ path: 'total', message: 'total is required when items carry no price', code: 'custom' }]);

  const pickup = { lat: restaurant.location.lat, lng: restaurant.location.lng };
  const now = new Date();
  const promiseSeconds = config.eta.prepMinutes * 60 + travelSeconds(pickup, dropoff) + config.eta.promiseBufferMinutes * 60;

  try {
    const doc = await Order.create({
      customerId: customer.id,
      restaurantId: v.restaurant_id,
      items: v.items ?? [],
      total,
      pickup,
      dropoff: { lat: dropoff.lat, lng: dropoff.lng },
      status: 'PLACED',
      history: [{ status: 'PLACED', at: now, by: customer.id }],
      idempotencyKey: idemKey,
      requestHash: idemKey ? requestHash : undefined,
      promisedAt: new Date(now.getTime() + promiseSeconds * 1000),
    });
    const lean = doc.toObject() as unknown as OrderLean;
    await publishTrack(String(doc._id), 'status', { status: 'PLACED' });
    return { order: serializeOrder(lean), replayed: false };
  } catch (e) {
    // Concurrent request with the same key won the unique index: return its order.
    if (idemKey && isDup(e, 'uniq_customer_idem_key')) {
      const existing = await replay();
      if (existing) return { order: serializeOrder(existing), replayed: true };
    }
    throw e;
  }
}

// ---------- read ----------

export async function getOrderView(user: AuthUser, id: string) {
  const o = await loadOrder(id);
  await assertCanView(user, o);
  const snap = await buildSnapshot(o);
  return { ...serializeOrder(o), rider_location: snap.rider?.location ?? null, eta: snap.eta };
}

export async function listOrders(user: AuthUser, status?: string, limit = 50) {
  const q: Record<string, unknown> = {};
  if (user.role === 'customer') q.customerId = user.id;
  else if (user.role === 'restaurant') q.restaurantId = user.id;
  else if (user.role === 'rider') q.riderId = user.id;
  if (status) q.status = status.toUpperCase();
  const rows = (await Order.find(q).sort({ createdAt: -1 }).limit(Math.min(limit, 200)).lean()) as OrderLean[];
  return rows.map(serializeOrder);
}

// ---------- status transitions ----------

export async function transitionOrder(actor: AuthUser, id: string, body: unknown) {
  const { status: to, reason } = parse(statusSchema, body);
  const order = await loadOrder(id);

  authorizeActor(actor, order, to as OrderStatus);              // 403
  assertLegal(actor, order.status as OrderStatus, to as OrderStatus); // 409
  if (to === 'ACCEPTED' && order.paymentStatus !== 'PAID') {
    throw Errors.paymentRequired('Order cannot be accepted before a successful payment');
  }
  if (to === 'PICKED_UP' && !order.riderId && actor.role !== 'admin') {
    throw Errors.conflict('NO_RIDER_ASSIGNED', 'Order has no assigned rider');
  }

  const now = new Date();
  const set: Record<string, unknown> = { status: to };
  const unset: Record<string, 1> = {};
  const inc: Record<string, number> = {};
  const filter: Record<string, unknown> = { _id: order._id, status: order.status };

  if (to === 'ACCEPTED') {
    filter.paymentStatus = 'PAID';
    Object.assign(set, { acceptedAt: now, dispatchStatus: 'SEARCHING', dispatchAttempts: 0, dispatchHeartbeatAt: now });
    unset.dispatchNextRetryAt = 1;
    unset.dispatchExhaustedAt = 1;
    inc.dispatchSeq = 1;
  } else if (to === 'READY') set.readyAt = now;
  else if (to === 'PICKED_UP') { set.pickedUpAt = now; if (order.riderId) filter.riderId = order.riderId; }
  else if (to === 'DELIVERED') {
    set.deliveredAt = now;
    set.currentOffer = null;
    unset.riderSlot = 1; // frees the rider's capacity slot atomically with the status change
    unset.dispatchNextRetryAt = 1;
    unset.dispatchExhaustedAt = 1;
    if (order.riderId) filter.riderId = order.riderId;
  } else if (to === 'CANCELLED') {
    Object.assign(set, { cancelReason: reason ?? null, cancelledBy: `${actor.role}:${actor.id}`, dispatchStatus: 'CANCELLED', currentOffer: null });
    unset.riderSlot = 1;
    unset.dispatchNextRetryAt = 1;
    unset.dispatchExhaustedAt = 1;
  }

  const updated = (await Order.findOneAndUpdate(
    filter,
    {
      $set: set,
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
      ...(Object.keys(inc).length ? { $inc: inc } : {}),
      $push: { history: { status: to, at: now, by: `${actor.role}:${actor.id}` } },
    },
    { new: true },
  ).lean()) as OrderLean | null;

  if (!updated) {
    // Lost a race with another transition / webhook: report the current state.
    const cur = await loadOrder(id);
    throw Errors.conflict('STATE_CHANGED', `Order changed concurrently (now ${cur.status}); retry if still applicable`, { current_status: cur.status });
  }

  if (to === 'CANCELLED') {
    await Offer.updateMany({ orderId: updated._id, status: 'PENDING' }, { $set: { status: 'CANCELLED' } });
    // A payment may land before/after the cancel; either path ends with refund_required=true.
    await Order.updateOne({ _id: updated._id, paymentStatus: 'PAID' }, { $set: { refundRequired: true } });
    updated.refundRequired = updated.paymentStatus === 'PAID';
  }
  if (to === 'ACCEPTED') {
    try {
      await enqueueDispatch(String(updated._id), 0, 0, 0, updated.dispatchSeq ?? 1); // the HTTP request only *enqueues*; BullMQ workers do the dispatch
    } catch (err) {
      logger.error({ err: (err as Error).message, orderId: String(updated._id) }, 'failed to enqueue dispatch; sweeper will recover');
    }
  }
  const snap = await buildSnapshot(updated);
  await publishTrack(String(updated._id), 'status', { status: updated.status, eta: snap.eta });
  return serializeOrder(updated);
}
