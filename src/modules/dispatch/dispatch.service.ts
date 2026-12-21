import { Types } from 'mongoose';
import { config } from '../../config';
import { logger } from '../../infra/logger';
import { Offer, Order, User } from '../../models';
import type { OrderLean } from '../../models/order.model';
import { DISPATCHABLE_STATUSES } from '../../models/order.model';
import { nearestRiders, sweepStaleRiders } from '../riders/location.service';
import { DispatchJobData, ExpiryJobData, enqueueDispatch, enqueueOfferExpiry } from './queue';

const isDup = (e: unknown) => !!e && typeof e === 'object' && (e as { code?: number }).code === 11000;

/**
 * One dispatch step for an order: offer it to the nearest eligible online rider.
 * Runs ONLY inside BullMQ workers. Idempotent and safe to run concurrently / twice.
 */
export async function processDispatch(data: DispatchJobData): Promise<string> {
  const { orderId, attempt } = data;
  const now = new Date();
  const order = (await Order.findById(orderId).lean()) as OrderLean | null;
  if (!order || !DISPATCHABLE_STATUSES.includes(order.status) || order.riderId) return 'skipped';

  if (order.currentOffer) {
    if (order.currentOffer.expiresAt > now) return 'offer_outstanding'; // its expiry job drives the next step
    await processExpiry({ orderId, offerId: String(order.currentOffer.offerId) }, false); // lost expiry job: heal
  }

  const nearby = await nearestRiders(order.pickup, config.dispatch.radiusKm, config.dispatch.maxCandidates);
  const alreadyOffered = new Set((await Offer.find({ orderId }).distinct('riderId')).map(String));
  const fresh = nearby.filter((n) => !alreadyOffered.has(n.rider_id));

  let eligible: typeof fresh = [];
  if (fresh.length) {
    const ids = fresh.map((f) => f.rider_id);
    const [riders, loads] = await Promise.all([
      User.find({ _id: { $in: ids }, role: 'rider' }).select('capacity').lean(),
      Order.aggregate<{ _id: unknown; n: number }>([
        { $match: { riderId: { $in: ids.map((i) => new Types.ObjectId(i)) }, riderSlot: { $type: 'number' } } },
        { $group: { _id: '$riderId', n: { $sum: 1 } } },
      ]),
    ]);
    const cap = new Map(riders.map((r) => [String(r._id), r.capacity ?? 2]));
    const load = new Map(loads.map((l) => [String(l._id), l.n]));
    eligible = fresh.filter((f) => cap.has(f.rider_id) && (load.get(f.rider_id) ?? 0) < cap.get(f.rider_id)!);
  }

  for (const cand of eligible) {
    const expiresAt = new Date(Date.now() + config.dispatch.offerTtlMs);
    let offer;
    try {
      offer = await Offer.create({ orderId, riderId: cand.rider_id, status: 'PENDING', distanceKm: cand.distance_km, expiresAt });
    } catch (e) {
      if (isDup(e)) continue; // rider already offered this order by a concurrent job
      throw e;
    }
    // Compare-and-set: only ONE outstanding offer per order, and only while the order is unassigned.
    const claimed = await Order.findOneAndUpdate(
      {
        _id: orderId,
        riderId: null,
        status: { $in: DISPATCHABLE_STATUSES },
        $or: [{ currentOffer: null }, { 'currentOffer.expiresAt': { $lte: new Date() } }],
      },
      {
        $set: { currentOffer: { offerId: offer._id, riderId: offer.riderId, expiresAt }, dispatchStatus: 'OFFERED', dispatchHeartbeatAt: new Date() },
        $inc: { dispatchAttempts: 1 },
      },
      { new: true },
    ).lean();
    if (!claimed) {
      // Never exposed to the rider: remove the aborted offer so this rider stays eligible for future attempts.
      await Offer.deleteOne({ _id: offer._id });
      return 'lost_race';
    }
    await enqueueOfferExpiry(orderId, String(offer._id), config.dispatch.offerTtlMs);
    return 'offered';
  }

  // Nobody eligible right now: keep trying until riders appear / free up, then give up.
  if (attempt + 1 >= config.dispatch.maxAttempts) {
    await Order.updateOne(
      { _id: orderId, riderId: null, status: { $in: DISPATCHABLE_STATUSES }, currentOffer: null },
      { $set: { dispatchStatus: 'FAILED' } },
    );
    logger.warn({ orderId }, 'dispatch gave up: no eligible rider');
    return 'failed';
  }
  await Order.updateOne({ _id: orderId, riderId: null, currentOffer: null }, { $set: { dispatchStatus: 'SEARCHING', dispatchHeartbeatAt: new Date() } });
  await enqueueDispatch(orderId, attempt + 1, config.dispatch.retryDelayMs);
  return 'retry_scheduled';
}

/**
 * The offer's 30s timer fired (or the sweeper noticed a lost timer).
 * Clearing `currentOffer` is a compare-and-set that loses to a concurrent accept, so we can never expire
 * an offer that was just accepted.
 */
export async function processExpiry(data: ExpiryJobData, requeue = true): Promise<string> {
  const { orderId, offerId } = data;
  const cleared = await Order.updateOne(
    { _id: orderId, riderId: null, 'currentOffer.offerId': offerId },
    { $set: { currentOffer: null, dispatchStatus: 'SEARCHING', dispatchHeartbeatAt: new Date() } },
  );
  if (cleared.modifiedCount === 1) {
    await Offer.updateOne({ _id: offerId, status: 'PENDING' }, { $set: { status: 'EXPIRED' } });
    if (requeue) await enqueueDispatch(orderId, 0, 0); // offer to the next eligible rider
    return 'expired_requeued';
  }
  // Not the current offer any more: either accepted (leave it) or stale/cancelled (mark it expired).
  const offer = await Offer.findById(offerId).lean();
  const order = await Order.findById(orderId).select('riderId').lean();
  if (offer && order?.riderId && String(order.riderId) === String(offer.riderId)) return 'already_accepted';
  await Offer.updateOne({ _id: offerId, status: 'PENDING' }, { $set: { status: 'EXPIRED' } });
  return 'stale';
}

/** Periodic housekeeping + self-healing for lost jobs (crash between DB write and enqueue, Redis flush, ...). */
export async function processSweep(): Promise<{ staleRiders: number; healedExpiries: number; redispatched: number }> {
  const staleRiders = await sweepStaleRiders();
  const now = Date.now();

  const lost = (await Order.find({
    riderId: null,
    status: { $in: DISPATCHABLE_STATUSES },
    'currentOffer.expiresAt': { $lt: new Date(now - 5000) },
  }).select('currentOffer').limit(200).lean()) as unknown as { _id: unknown; currentOffer: { offerId: unknown } }[];
  for (const o of lost) await processExpiry({ orderId: String(o._id), offerId: String(o.currentOffer.offerId) });

  const staleBefore = new Date(now - (config.dispatch.retryDelayMs * 4 + 10000));
  const stuck = await Order.find({
    riderId: null,
    status: { $in: DISPATCHABLE_STATUSES },
    currentOffer: null,
    dispatchStatus: 'SEARCHING',
    dispatchHeartbeatAt: { $lt: staleBefore },
  }).select('_id').limit(200).lean();
  for (const o of stuck) {
    await Order.updateOne({ _id: o._id }, { $set: { dispatchHeartbeatAt: new Date() } });
    await enqueueDispatch(String(o._id), 0, 0);
  }
  return { staleRiders, healedExpiries: lost.length, redispatched: stuck.length };
}
