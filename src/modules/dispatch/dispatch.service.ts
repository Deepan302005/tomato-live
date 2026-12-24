import { Types } from 'mongoose';
import { config } from '../../config';
import { logger } from '../../infra/logger';
import { Offer, Order, User } from '../../models';
import type { OrderLean } from '../../models/order.model';
import { DISPATCHABLE_STATUSES } from '../../models/order.model';
import { nearestRiders, sweepStaleRiders } from '../riders/location.service';
import { DispatchJobData, ExpiryJobData, enqueueDispatch, enqueueOfferExpiry } from './queue';

const isDup = (e: unknown) => !!e && typeof e === 'object' && (e as { code?: number }).code === 11000;

interface Candidate {
  rider_id: string;
  distance_km: number;
  isRetry: boolean;
  priorExpiredCount: number;
  lastExpiredMs: number;
}

/**
 * One dispatch step for an order: offer it to the nearest eligible online rider.
 * Runs ONLY inside BullMQ workers. Idempotent and safe to run concurrently / twice.
 */
export async function processDispatch(data: DispatchJobData): Promise<string> {
  const { orderId, attempt } = data;
  const now = new Date();
  const nowMs = now.getTime();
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

  // Reconcile stale CANCELLED or expired-orphan PENDING offers (never touch EXPIRED audit rows or ACCEPTED/active offers).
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

  // Build per-rider offer history from preserved EXPIRED and ACCEPTED audit records.
  const historyRows = await Offer.find({ orderId, status: { $in: ['EXPIRED', 'ACCEPTED'] } })
    .select('riderId status expiredAt expiresAt')
    .lean();
  const acceptedRiders = new Set<string>();
  const expiredStats = new Map<string, { count: number; lastExpiredMs: number }>();
  for (const row of historyRows) {
    const rid = String(row.riderId);
    if (row.status === 'ACCEPTED') {
      acceptedRiders.add(rid);
      continue;
    }
    const expMs = (row.expiredAt ?? row.expiresAt).getTime();
    const prev = expiredStats.get(rid);
    expiredStats.set(rid, {
      count: (prev?.count ?? 0) + 1,
      lastExpiredMs: prev ? Math.max(prev.lastExpiredMs, expMs) : expMs,
    });
  }

  const freshPool: Candidate[] = [];
  const retryPool: Candidate[] = [];
  let alreadyAcceptedCount = 0;
  let coolingDownCount = 0;
  let maxOffersExcludedCount = 0;

  for (const n of nearby) {
    if (acceptedRiders.has(n.rider_id)) {
      alreadyAcceptedCount++;
      continue;
    }
    const exp = expiredStats.get(n.rider_id);
    if (!exp) {
      freshPool.push({ rider_id: n.rider_id, distance_km: n.distance_km, isRetry: false, priorExpiredCount: 0, lastExpiredMs: 0 });
      continue;
    }
    if (exp.count >= config.dispatch.maxOffersPerRider) {
      maxOffersExcludedCount++;
      continue;
    }
    if (nowMs - exp.lastExpiredMs < config.dispatch.offerCooldownMs) {
      coolingDownCount++;
      continue;
    }
    retryPool.push({
      rider_id: n.rider_id,
      distance_km: n.distance_km,
      isRetry: true,
      priorExpiredCount: exp.count,
      lastExpiredMs: exp.lastExpiredMs,
    });
  }

  // Prioritize riders who have never received an offer; for retries, prefer fewest offers then longest rested.
  retryPool.sort(
    (a, b) => a.priorExpiredCount - b.priorExpiredCount || a.lastExpiredMs - b.lastExpiredMs || a.distance_km - b.distance_km,
  );
  const preCapacity = [...freshPool, ...retryPool];

  let eligibleFresh: Candidate[] = [];
  let eligibleRetry: Candidate[] = [];
  if (preCapacity.length) {
    const ids = preCapacity.map((c) => c.rider_id);
    const [riders, loads] = await Promise.all([
      User.find({ _id: { $in: ids }, role: 'rider' }).select('capacity').lean(),
      Order.aggregate<{ _id: unknown; n: number }>([
        { $match: { riderId: { $in: ids.map((i) => new Types.ObjectId(i)) }, riderSlot: { $type: 'number' } } },
        { $group: { _id: '$riderId', n: { $sum: 1 } } },
      ]),
    ]);
    const cap = new Map(riders.map((r) => [String(r._id), r.capacity ?? 2]));
    const load = new Map(loads.map((l) => [String(l._id), l.n]));
    const hasCapacity = (c: Candidate) => cap.has(c.rider_id) && (load.get(c.rider_id) ?? 0) < cap.get(c.rider_id)!;
    eligibleFresh = freshPool.filter(hasCapacity);
    eligibleRetry = retryPool.filter(hasCapacity);
  }

  const candidates = [...eligibleFresh, ...eligibleRetry];
  const capacityFilteredCount = preCapacity.length - candidates.length;
  logger.info(
    {
      orderId,
      attempt,
      radiusKm: config.dispatch.radiusKm,
      nearbyCount: nearby.length,
      freshCount: freshPool.length,
      retryCandidateCount: retryPool.length,
      alreadyAcceptedCount,
      coolingDownCount,
      maxOffersExcludedCount,
      capacityFilteredCount,
      eligibleCount: candidates.length,
    },
    'dispatch candidates evaluated',
  );

  for (const cand of candidates) {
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

      // Partial unique index only conflicts on PENDING; only inspect PENDING/CANCELLED so EXPIRED IDs are never reused.
      const existing = await Offer.findOne({ orderId, riderId: cand.rider_id, status: { $in: ['PENDING', 'CANCELLED'] } }).lean();
      if (!existing) continue;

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
      {
        orderId,
        attempt,
        riderId: cand.rider_id,
        offerId: String(offerId),
        distanceKm: cand.distance_km,
        offerType: cand.isRetry ? 'retry' : 'fresh',
        priorExpiredOffers: cand.priorExpiredCount,
        reusedOrphan,
      },
      'dispatch offer created',
    );
    return 'offered';
  }

  const reason =
    nearby.length === 0
      ? 'NO_ONLINE_RIDERS_IN_RADIUS'
      : preCapacity.length === 0
        ? coolingDownCount > 0 && maxOffersExcludedCount === 0
          ? 'ALL_NEARBY_RIDERS_IN_COOLDOWN'
          : maxOffersExcludedCount > 0 && coolingDownCount === 0
            ? 'ALL_NEARBY_RIDERS_MAX_OFFERS_REACHED'
            : 'ALL_NEARBY_RIDERS_UNAVAILABLE_AFTER_OFFERS'
        : candidates.length === 0
          ? 'ALL_CANDIDATE_RIDERS_AT_CAPACITY_OR_INELIGIBLE'
          : 'ALL_CANDIDATES_CONCURRENTLY_CLAIMED';

  // Nobody eligible right now: keep trying until riders appear / cool down / free up, then give up.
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
        freshCount: freshPool.length,
        retryCandidateCount: retryPool.length,
        coolingDownCount,
        maxOffersExcludedCount,
        capacityFilteredCount,
        eligibleCount: candidates.length,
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
  const now = new Date();
  const cleared = await Order.updateOne(
    { _id: orderId, riderId: null, 'currentOffer.offerId': offerId },
    { $set: { currentOffer: null, dispatchStatus: 'SEARCHING', dispatchHeartbeatAt: now } },
  );
  if (cleared.modifiedCount === 1) {
    await Offer.updateOne({ _id: offerId, status: 'PENDING' }, { $set: { status: 'EXPIRED', expiredAt: now } });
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
  await Offer.updateOne({ _id: offerId, status: 'PENDING' }, { $set: { status: 'EXPIRED', expiredAt: now } });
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
