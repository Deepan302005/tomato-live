import { Errors } from '../../common/errors';
import { objectId, parse } from '../../common/validate';
import type { AuthUser } from '../../middleware/auth';
import { Order } from '../../models';
import type { OrderLean } from '../../models/order.model';
import { buildSnapshot } from '../tracking/snapshot';
import { analyzeDelay } from './delay';

export interface ToolDef {
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, unknown>; required: string[] };
}

const orderIdParam = {
  type: 'object' as const,
  properties: { order_id: { type: 'string', description: 'The order id the customer is asking about' } },
  required: ['order_id'],
};

export const TOOL_DEFS: ToolDef[] = [
  { name: 'get_order_status', description: 'Get the current status, payment status, timestamps and dispatch state of an order from the database.', parameters: orderIdParam },
  { name: 'get_rider_location', description: 'Get the assigned rider\'s latest known location, whether they are online, distance to the next stop and the live ETA for an order.', parameters: orderIdParam },
  { name: 'get_delay_analysis', description: 'Analyse whether an order is late and classify the delay reason from real order data.', parameters: orderIdParam },
];

/** Load an order the caller is allowed to see (ownership is enforced here, NOT by the model). */
export async function loadOwnedOrder(user: AuthUser, orderId: string): Promise<OrderLean> {
  parse(objectId, orderId);
  const o = (await Order.findById(orderId).lean()) as OrderLean | null;
  if (!o) throw Errors.notFound('Order');
  if (user.role !== 'admin' && String(o.customerId) !== user.id) throw Errors.forbidden('You do not have access to this order');
  return o;
}

export async function orderFacts(o: OrderLean) {
  const snap = await buildSnapshot(o);
  const last = o.history?.[o.history.length - 1];
  return {
    order_id: String(o._id),
    status: o.status,
    payment_status: o.paymentStatus,
    total: o.total,
    placed_at: o.createdAt.toISOString(),
    last_status_change_at: last ? last.at.toISOString() : o.createdAt.toISOString(),
    status_history: (o.history ?? []).map((h) => ({ status: h.status, at: h.at.toISOString() })),
    dispatch_status: o.dispatchStatus,
    rider_assigned: !!o.riderId,
    promised_at: o.promisedAt ? o.promisedAt.toISOString() : null,
    _snap: snap,
  };
}

export type Facts = Awaited<ReturnType<typeof orderFacts>>;

/** Execute a model-requested tool. Returns plain JSON-serialisable facts only (no item names / free text from users). */
export async function executeTool(user: AuthUser, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const orderId = String(args.order_id ?? '');
  try {
    const o = await loadOwnedOrder(user, orderId);
    const f = await orderFacts(o);
    const { _snap: snap, ...status } = f;
    switch (name) {
      case 'get_order_status':
        return status;
      case 'get_rider_location': {
        if (!snap.rider) return { order_id: f.order_id, rider_assigned: false, note: 'No rider has been assigned yet.' };
        return {
          order_id: f.order_id,
          rider_assigned: true,
          rider_online: snap.rider.online,
          location: snap.rider.location,
          last_seen_at: snap.rider.last_seen_at,
          distance_to_next_stop_km: snap.eta.distance_to_next_stop_km,
          eta_seconds: snap.eta.eta_seconds,
          eta_at: snap.eta.eta_at,
          eta_basis: snap.eta.basis,
        };
      }
      case 'get_delay_analysis':
        return { order_id: f.order_id, ...analyzeDelay(o, snap) };
      default:
        return { error: `unknown tool ${name}` };
    }
  } catch (e) {
    return { error: (e as { message?: string }).message ?? 'tool failed' };
  }
}
