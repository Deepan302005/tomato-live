import { Types } from 'mongoose';
import { Errors } from '../../common/errors';
import { parse, objectId } from '../../common/validate';
import { Offer, Order, User } from '../../models';
import type { OrderLean } from '../../models/order.model';
import { DISPATCHABLE_STATUSES } from '../../models/order.model';
import { serializeOrder } from '../orders/orders.serializer';
import { publishTrack } from '../tracking/events';
import { buildSnapshot } from '../tracking/snapshot';

/** Pending, unexpired offers that are still the order's current offer. */
export async function listOffers(riderId: string) {
  const now = new Date();
  const offers = await Offer.find({ riderId, status: 'PENDING', expiresAt: { $gt: now } }).sort({ createdAt: 1 }).lean();
  if (offers.length === 0) return { offers: [] };
  const orders = await Order.find({
    _id: { $in: offers.map((o) => o.orderId) },
    riderId: null,
    status: { $in: DISPATCHABLE_STATUSES },
    'currentOffer.offerId': { $in: offers.map((o) => o._id) },
  })
    .select('currentOffer pickup dropoff')
    .lean();
  const live = new Map(orders.map((o) => [String(o.currentOffer!.offerId), o]));
  return {
    offers: offers
      .filter((o) => live.has(String(o._id)))
      .map((o) => ({
        offer_id: String(o._id),
        order_id: String(o.orderId),
        expires_at: o.expiresAt.toISOString(),
        distance_km: o.distanceKm ?? null,
      })),
  };
}

const isDupSlot = (e: unknown) =>
  !!e && typeof e === 'object' && (e as { code?: number }).code === 11000 && String((e as { message?: string }).message).includes('uniq_rider_slot');

/**
 * Accept an offer.
 *
 * Correctness rests on ONE atomic compare-and-set on the order document:
 *   match  { _id, riderId: null, status in (ACCEPTED, READY), currentOffer.offerId == offer, currentOffer.expiresAt > now }
 *   set    { riderId, riderSlot: k, currentOffer: null, ... }
 * - Two riders can never both win (riderId must still be null; only one offer is current).
 * - A late acceptance fails the `expiresAt > now` predicate, so expiry is enforced by the database, not by a timer.
 * - Capacity: riderSlot k must be unique per rider (partial unique index). We try k = 0..capacity-1; if every slot
 *   is taken the insert is rejected by the index (E11000) and the offer is left pending (the rider may retry before it expires).
 */
export async function acceptOffer(riderId: string, offerId: string) {
  parse(objectId, offerId);
  const offer = await Offer.findOne({ _id: offerId, riderId }).lean();
  if (!offer) throw Errors.notFound('Offer');

  const respond = async () => {
    const o = (await Order.findById(offer.orderId).lean()) as OrderLean;
    return { offer_id: String(offer._id), order_id: String(offer.orderId), status: 'ACCEPTED' as const, order: serializeOrder(o) };
  };

  if (offer.status === 'ACCEPTED') return { ...(await respond()), replayed: true };
  if (offer.status === 'CANCELLED') throw Errors.conflict('OFFER_CANCELLED', 'This offer was cancelled (order cancelled or reassigned)');
  if (offer.status === 'EXPIRED') throw Errors.conflict('OFFER_EXPIRED', 'This offer has expired');

  const now = new Date();
  if (offer.expiresAt <= now) throw Errors.conflict('OFFER_EXPIRED', 'This offer has expired');

  const rider = await User.findOne({ _id: riderId, role: 'rider' }).select('capacity').lean();
  if (!rider) throw Errors.forbidden('Only riders can accept offers');
  const capacity = rider.capacity ?? 2;

  let claimed: OrderLean | null = null;
  let sawSlotConflict = false;
  for (let slot = 0; slot < capacity && !claimed; slot++) {
    try {
      claimed = (await Order.findOneAndUpdate(
        {
          _id: offer.orderId,
          riderId: null,
          status: { $in: DISPATCHABLE_STATUSES },
          'currentOffer.offerId': offer._id,
          'currentOffer.expiresAt': { $gt: now },
        },
        {
          $set: { riderId: new Types.ObjectId(riderId), riderSlot: slot, assignedAt: now, dispatchStatus: 'ASSIGNED', currentOffer: null },
        },
        { new: true },
      ).lean()) as OrderLean | null;
      if (!claimed) break; // predicate failed (expired / taken / cancelled): slots are irrelevant
    } catch (e) {
      if (isDupSlot(e)) { sawSlotConflict = true; continue; }
      throw e;
    }
  }

  if (!claimed) {
    if (sawSlotConflict) {
      throw Errors.conflict('RIDER_AT_CAPACITY', `Rider already carries the maximum of ${capacity} active order(s)`, { capacity });
    }
    const cur = (await Order.findById(offer.orderId).lean()) as OrderLean | null;
    if (cur?.status === 'CANCELLED') throw Errors.conflict('ORDER_CANCELLED', 'Order was cancelled');
    if (cur?.riderId && String(cur.riderId) === riderId) return { ...(await respond()), replayed: true }; // concurrent duplicate accept
    if (cur?.riderId) throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order was assigned to another rider');
    throw Errors.conflict('OFFER_EXPIRED', 'This offer has expired');
  }

  await Offer.updateOne({ _id: offer._id, status: 'PENDING' }, { $set: { status: 'ACCEPTED', acceptedAt: now } });
  const snap = await buildSnapshot(claimed);
  await publishTrack(String(claimed._id), 'rider_assigned', { rider_id: riderId, status: claimed.status, eta: snap.eta, rider: snap.rider });
  return {
    offer_id: String(offer._id),
    order_id: String(claimed._id),
    status: 'ACCEPTED' as const,
    order: serializeOrder(claimed),
    replayed: false,
  };
}
