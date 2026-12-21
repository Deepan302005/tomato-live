import type { OrderLean } from '../../models/order.model';

/** Public order JSON. `id`, `status` and `total` are the contractual fields. */
export function serializeOrder(o: OrderLean) {
  return {
    id: String(o._id),
    status: o.status,
    total: o.total,
    currency: o.currency,
    payment_status: o.paymentStatus,
    customer_id: String(o.customerId),
    restaurant_id: String(o.restaurantId),
    rider_id: o.riderId ? String(o.riderId) : null,
    items: (o.items ?? []).map((i) => ({ name: i.name, quantity: i.quantity, ...(i.price !== undefined ? { price: i.price } : {}) })),
    pickup_location: { lat: o.pickup.lat, lng: o.pickup.lng },
    delivery_location: { lat: o.dropoff.lat, lng: o.dropoff.lng },
    dispatch_status: o.dispatchStatus,
    refund_required: o.refundRequired ?? false,
    cancel_reason: o.cancelReason ?? null,
    promised_at: o.promisedAt ? o.promisedAt.toISOString() : null,
    created_at: o.createdAt.toISOString(),
    updated_at: o.updatedAt.toISOString(),
    status_history: (o.history ?? []).map((h) => ({ status: h.status, at: h.at.toISOString() })),
  };
}
