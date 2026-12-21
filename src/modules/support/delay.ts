import { config } from '../../config';
import type { OrderLean } from '../../models/order.model';
import type { buildSnapshot } from '../tracking/snapshot';

export const DELAY_REASONS = [
  'ON_TIME',
  'ORDER_CANCELLED',
  'COMPLETED',
  'PAYMENT_PENDING',
  'AWAITING_RESTAURANT_ACCEPTANCE',
  'RESTAURANT_PREP_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDER_ASSIGNMENT_PENDING',
  'RIDER_OFFLINE',
  'RIDER_DELAYED_TO_RESTAURANT',
  'AWAITING_PICKUP',
  'DELIVERY_RUNNING_LATE',
  'UNKNOWN',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export interface DelayAnalysis {
  is_late: boolean;
  reason: DelayReason;
  minutes_late: number;
  promised_at: string | null;
  projected_delivery_at: string | null;
  evidence: string[];
  owner: 'none' | 'customer_payment' | 'restaurant' | 'dispatch' | 'rider' | 'ops';
}

type Snapshot = Awaited<ReturnType<typeof buildSnapshot>>;
const mins = (ms: number) => Math.round(ms / 60000);

/**
 * Deterministic delay classification from REAL order data (status history, timestamps, dispatch state, rider liveness, ETA).
 * Used both for the customer answer and for operations reporting. No LLM involved, so it cannot hallucinate.
 */
export function analyzeDelay(o: OrderLean, snap: Snapshot, now = new Date()): DelayAnalysis {
  const promised = o.promisedAt ?? null;
  const base = (p: Partial<DelayAnalysis>): DelayAnalysis => ({
    is_late: false, reason: 'ON_TIME', minutes_late: 0,
    promised_at: promised ? promised.toISOString() : null, projected_delivery_at: null, evidence: [], owner: 'none', ...p,
  });

  if (o.status === 'CANCELLED') return base({ reason: 'ORDER_CANCELLED', evidence: ['order is cancelled'] });
  if (o.status === 'DELIVERED') {
    const late = !!(promised && o.deliveredAt && o.deliveredAt > promised);
    return base({ is_late: late, reason: 'COMPLETED', minutes_late: late ? mins(o.deliveredAt!.getTime() - promised!.getTime()) : 0,
      evidence: [`delivered at ${o.deliveredAt?.toISOString() ?? 'unknown time'}`] });
  }

  const etaSec = snap.eta.eta_seconds;
  const projected = etaSec !== null ? new Date(now.getTime() + etaSec * 1000) : null;
  const overdueNow = !!(promised && now > promised);
  const projectedLate = !!(promised && projected && projected > promised);
  const isLate = overdueNow || projectedLate;
  const lateBy = promised ? Math.max(0, mins(Math.max(now.getTime(), projected?.getTime() ?? 0) - promised.getTime())) : 0;
  const common = { promised_at: promised ? promised.toISOString() : null, projected_delivery_at: projected ? projected.toISOString() : null, minutes_late: isLate ? lateBy : 0 };

  if (!isLate) {
    return base({ ...common, reason: 'ON_TIME', evidence: [`projected arrival ${projected?.toISOString() ?? 'n/a'} is within the promised time`] });
  }

  const ev: string[] = [];
  const since = (d?: Date | null) => (d ? now.getTime() - d.getTime() : 0);
  const prepMs = config.eta.prepMinutes * 60000;

  if (o.paymentStatus !== 'PAID') {
    ev.push(`payment_status=${o.paymentStatus}`);
    return base({ ...common, is_late: true, reason: 'PAYMENT_PENDING', evidence: ev, owner: 'customer_payment' });
  }
  if (o.status === 'PLACED') {
    ev.push(`paid but not accepted by the restaurant for ${mins(since(o.createdAt))} min`);
    return base({ ...common, is_late: true, reason: 'AWAITING_RESTAURANT_ACCEPTANCE', evidence: ev, owner: 'restaurant' });
  }

  const hasRider = !!o.riderId;
  if (!hasRider) {
    ev.push(`no rider assigned; dispatch_status=${o.dispatchStatus}`, `${mins(since(o.acceptedAt))} min since acceptance`);
    if (o.dispatchStatus === 'OFFERED') return base({ ...common, is_late: true, reason: 'RIDER_ASSIGNMENT_PENDING', evidence: ev, owner: 'dispatch' });
    return base({ ...common, is_late: true, reason: 'NO_RIDER_AVAILABLE', evidence: ev, owner: 'dispatch' });
  }

  if (snap.rider && !snap.rider.online) {
    ev.push(snap.rider.last_seen_at ? `rider last seen ${snap.rider.last_seen_at}` : 'rider has no location on record');
    return base({ ...common, is_late: true, reason: 'RIDER_OFFLINE', evidence: ev, owner: 'rider' });
  }

  if (o.status === 'ACCEPTED' && since(o.acceptedAt) > prepMs) {
    ev.push(`accepted ${mins(since(o.acceptedAt))} min ago, expected prep is ${config.eta.prepMinutes} min, still not READY`);
    return base({ ...common, is_late: true, reason: 'RESTAURANT_PREP_DELAY', evidence: ev, owner: 'restaurant' });
  }
  if (o.status === 'READY') {
    ev.push(`food ready for ${mins(since(o.readyAt))} min, rider not yet picked up`);
    const toPickup = snap.eta.distance_to_next_stop_km;
    if (toPickup !== null) ev.push(`rider is ${toPickup} km from the restaurant`);
    return base({ ...common, is_late: true, reason: since(o.readyAt) > 5 * 60000 ? 'AWAITING_PICKUP' : 'RIDER_DELAYED_TO_RESTAURANT', evidence: ev, owner: 'rider' });
  }
  if (o.status === 'ACCEPTED') {
    ev.push('rider assigned and heading to the restaurant while food is being prepared');
    return base({ ...common, is_late: true, reason: 'RIDER_DELAYED_TO_RESTAURANT', evidence: ev, owner: 'rider' });
  }
  if (o.status === 'PICKED_UP') {
    ev.push(`rider is ${snap.eta.distance_to_next_stop_km ?? '?'} km from the customer`, `ETA ${etaSec ?? '?'} s`);
    return base({ ...common, is_late: true, reason: 'DELIVERY_RUNNING_LATE', evidence: ev, owner: 'rider' });
  }
  return base({ ...common, is_late: true, reason: 'UNKNOWN', evidence: ['no specific cause identified'], owner: 'ops' });
}
