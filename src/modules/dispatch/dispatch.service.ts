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
  logger.info({ orderId, attempt }, 'dispatch attempt started');

  const order = (await Order.findById(orderId).lean()) as OrderLean | null;
  if (!order || !DISPATCHABLE_STATUSES.includes(order.status) || order.riderId) return 'skipped';

  if (order.currentOffer) {
    if (order.currentOffer.expiresAt > now) return 'offer_outstanding'; // its expiry job drives the next step
    await processExpiry({ orderId, offerId: String(order.currentOffer.offerId) }, false); // lost expiry job: heal
  }

  const currentOrder = order.currentOffer ? ((await Order.findById(orderId).lean()) as OrderLean | null) : order;
  if (!currentOrder || !DISPATCHABLE_STATUSES.includes(currentOrder.status) || currentOrder.riderId) return 'skipped';
  if (currentOrder.currentOffer && currentOrder.currentOffer.expiresAt > new Date()) return 'offer_outstanding';

  // Reconcile stale CANCELLED or expired-orphan PENDING offers so they cannot permanently block a rider.
  const existingOffers = await Offer.find({ orderId }).select('_id status expiresAt').lean();
  const staleCancelledIds = existingOffers.filter((o) => o.status === 'CANCELLED').map((o) => o._id);
  const expiredOrphanIds = existingOffers
    .filter((o) => o.status === 'PENDING' && o.expiresAt <= now)
    .map((o) => o._id);

  if (staleCancelledIds.length || expiredOrphanIds.length) {
    const stillDispatchable = await Order.exists({
      _id: orderId,
      status: { $in: DISPATCHABLE_STATUSES },
      riderId: null,
      $or: [{ currentOffer: null }, { 'currentOffer.expiresAt': { $lte: now } }],
    });
    if (stillDispatchable) {
      if (staleCancelledIds.length) {
        await Offer.deleteMany({ _id: { $in: staleCancelledIds }, status: 'CANCELLED' });
      }
      if (expiredOrphanIds.length) {
        await Offer.deleteMany({ _id: { $in: expiredOrphanIds }, status: 'PENDING', expiresAt: { $lte: now } });
      }
      logger.info(
        { orderId, attempt, removedCancelled: staleCancelledIds.length, removedExpiredOrphans: expiredOrphanIds.length },
        'reconciled stale offer records',
      );
    }
  }

  const nearby = await nearestRiders(currentOrder.pickup, config.dispatch.radiusKm, config.dispatch.maxCandidates);
  // Only exclude riders whose offers genuinely expired or were already accepted.
  const alreadyOffered = new Set(
    (await Offer.find({ orderId, status: { $in: ['EXPIRED', 'ACCEPTED'] } }).distinct('riderId')).map(String),
  );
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

  const capacityFilteredCount = fresh.length - eligible.length;
  logger.info(
    {
      orderId,
      attempt,
      radiusKm: config.dispatch.radiusKm,
      nearbyCount: nearby.length,
      alreadyOfferedCount: alreadyOffered.size,
      freshCount: fresh.length,
      capacityFilteredCount,
      eligibleCount: eligible.length,
    },
    'dispatch candidates evaluated',
  );

  for (const cand of eligible) {
    const expiresAt = new Date(Date.now() + config.dispatch.offerTtlMs);
    let offerId: Types.ObjectId;
    let reusedOrphan = false;

    try {
      const created = await Offer.create({
        orderId,
        riderId: cand.rider_id,
        status: 'PENDING',
        distanceKm: cand.distance_km,
        expiresAt,
      });
      offerId = created._id;
    } catch (e) {
      if (!isDup(e)) throw e;

      const latestOrder = (await Order.findById(orderId).select('status riderId currentOffer').lean()) as Pick<
        OrderLean,
        'status' | 'riderId' | 'currentOffer'
      > | null;
      if (!latestOrder || !DISPATCHABLE_STATUSES.includes(latestOrder.status) || latestOrder.riderId) return 'skipped';
      if (latestOrder.currentOffer && latestOrder.currentOffer.expiresAt > new Date()) return 'offer_outstanding';

      const existing = await Offer.findOne({ orderId, riderId: cand.rider_id }).lean();
      if (!existing || existing.status === 'EXPIRED' || existing.status === 'ACCEPTED') continue;

      if (existing.status === 'CANCELLED' || existing.expiresAt <= new Date()) {
        const del = await Offer.deleteOne({ _id: existing._id, status: existing.status });
        if (del.deletedCount === 0) continue;
        try {
          const recreated = await Offer.create({
            orderId,
            riderId: cand.rider_id,
            status: 'PENDING',
            distanceKm: cand.distance_km,
            expiresAt,
          });
          offerId = recreated._id;
        } catch (e2) {
          if (isDup(e2)) continue;
          throw e2;
        }
      } else {
        // Unreferenced unexpired PENDING orphan offer: claim the order using this offer id.
        offerId = existing._id;
        reusedOrphan = true;
      }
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
        $set: {
          currentOffer: { offerId, riderId: new Types.ObjectId(cand.rider_id), expiresAt },
          dispatchStatus: 'OFFERED',
          dispatchHeartbeatAt: new Date(),
        },
        $inc: { dispatchAttempts: 1 },
      },
      { new: true },
    ).lean();

    if (!claimed) {
      if (!reusedOrphan) {
        const latest = await Order.findById(orderId).select('currentOffer riderId').lean();
        const wonBySameOffer = String(latest?.currentOffer?.offerId ?? '') === String(offerId);
        const acceptedBySameRider = !!latest?.riderId && String(latest.riderId) === cand.rider_id;
        if (!wonBySameOffer && !acceptedBySameRider) {
          await Offer.deleteOne({ _id: offerId, status: 'PENDING' });
        }
      }
      logger.info({ orderId, attempt, riderId: cand.rider_id, offerId: String(offerId) }, 'dispatch offer lost race');
      return 'lost_race';
    }

    if (reusedOrphan) {
      await Offer.updateOne({ _id: offerId, status: 'PENDING' }, { $set: { expiresAt, distanceKm: cand.distance_km } });
    }
    await enqueueOfferExpiry(orderId, String(offerId), config.dispatch.offerTtlMs);
    logger.info(
      { orderId, attempt, riderId: cand.rider_id, offerId: String(offerId), distanceKm: cand.distance_km, reusedOrphan },
      'dispatch offer created',
    );
    return 'offered';
  }

  const reason =
    nearby.length === 0
      ? 'NO_ONLINE_RIDERS_IN_RADIUS'
      : fresh.length === 0
        ? 'ALL_NEARBY_RIDERS_ALREADY_OFFERED'
        : eligible.length === 0
          ? 'ALL_FRESH_RIDERS_AT_CAPACITY_OR_INELIGIBLE'
          : 'ALL_CANDIDATES_CONCURRENTLY_CLAIMED';

  // Nobody eligible right now: keep trying until riders appear / free up, then give up.
  if (attempt + 1 >= config.dispatch.maxAttempts) {
    await Order.updateOne(
      { _id: orderId, riderId: null, status: { $in: DISPATCHABLE_STATUSES }, currentOffer: null },
      { $set: { dispatchStatus: 'FAILED' } },
    );
    logger.warn(
      {
        orderId,
        attempt,
        maxAttempts: config.dispatch.maxAttempts,
        radiusKm: config.dispatch.radiusKm,
        nearbyCount: nearby.length,
        alreadyOfferedCount: alreadyOffered.size,
        freshCount: fresh.length,
        capacityFilteredCount,
        eligibleCount: eligible.length,
        reason,
      },
      'dispatch gave up: no eligible rider',
    );
    return 'failed';
  }
  await Order.updateOne({ _id: orderId, riderId: null, currentOffer: null }, { $set: { dispatchStatus: 'SEARCHING', dispatchHeartbeatAt: new Date() } });
  const retryJob = await enqueueDispatch(orderId, attempt + 1, config.dispatch.retryDelayMs);
  logger.info(
    { orderId, attempt, nextAttempt: attempt + 1, retryDelayMs: config.dispatch.retryDelayMs, retryJobId: retryJob.id, reason },
    'dispatch retry scheduled',
  );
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
    let retryJobId: string | undefined;
    if (requeue) {
      const retryJob = await enqueueDispatch(orderId, 0, 0); // offer to the next eligible rider
      retryJobId = retryJob.id;
    }
    logger.info({ orderId, offerId, outcome: 'expired_requeued', requeued: requeue, retryJobId }, 'offer expired');
    return 'expired_requeued';
  }
  // Not the current offer any more: either accepted (leave it) or stale/cancelled (mark it expired).
  const offer = await Offer.findById(offerId).lean();
  const order = await Order.findById(orderId).select('riderId').lean();
  if (offer && order?.riderId && String(order.riderId) === String(offer.riderId)) {
    logger.info({ orderId, offerId, outcome: 'already_accepted' }, 'offer expiry skipped');
    return 'already_accepted';
  }
  await Offer.updateOne({ _id: offerId, status: 'PENDING' }, { $set: { status: 'EXPIRED' } });
  logger.info({ orderId, offerId, outcome: 'stale' }, 'offer expiry skipped');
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
