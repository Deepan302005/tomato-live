import type { OrderLean } from '../../models/order.model';
import { getRiderLocation } from '../riders/location.service';
import { computeEta } from './eta';

/** Authoritative tracking view of an order, assembled from MongoDB + Redis (never from caches of text). */
export async function buildSnapshot(o: OrderLean) {
  const riderId = o.riderId ? String(o.riderId) : null;
  const loc = riderId ? await getRiderLocation(riderId) : null;
  const eta = computeEta({
    status: o.status,
    pickup: o.pickup,
    dropoff: o.dropoff,
    rider: loc ? { lat: loc.lat, lng: loc.lng } : null,
    riderAssigned: !!riderId,
    acceptedAt: o.acceptedAt,
    createdAt: o.createdAt,
  });
  return {
    order_id: String(o._id),
    status: o.status,
    payment_status: o.paymentStatus,
    dispatch_status: o.dispatchStatus,
    rider: riderId
      ? { id: riderId, location: loc ? { lat: loc.lat, lng: loc.lng } : null, online: loc?.online ?? false, last_seen_at: loc?.last_seen_at ?? null }
      : null,
    pickup_location: o.pickup,
    delivery_location: o.dropoff,
    eta,
    promised_at: o.promisedAt ? o.promisedAt.toISOString() : null,
  };
}
