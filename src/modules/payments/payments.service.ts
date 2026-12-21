import { z } from 'zod';
import { AppError, Errors } from '../../common/errors';
import { Order, PaymentEvent } from '../../models';
import { publishTrack } from '../tracking/events';
import { Types } from 'mongoose';

export const webhookSchema = z
  .object({
    id: z.string().min(1).max(200),
    type: z.string().min(1).max(100),
    data: z
      .object({
        order_id: z.string().min(1),
        amount: z.number().finite().nonnegative().optional(),
      })
      .passthrough(),
  })
  .passthrough()
  .superRefine((v, ctx) => {
    if (v.type === 'payment.succeeded' && v.data.amount === undefined) {
      ctx.addIssue({ code: 'custom', path: ['data', 'amount'], message: 'amount is required for payment.succeeded' });
    }
  });

const STALE_PROCESSING_MS = 30_000;
const isDup = (e: unknown) => !!e && typeof e === 'object' && (e as { code?: number }).code === 11000;

interface Result {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Idempotent processing keyed by the provider's event id (unique index).
 *  - first delivery: applies the change and records the outcome
 *  - duplicate delivery: returns the recorded outcome, never re-applies
 * The state change itself is also idempotent (guarded updateOne), so a crash mid-processing is safe to retry.
 */
export async function handleWebhookEvent(evt: z.infer<typeof webhookSchema>): Promise<Result> {
  const { id, type, data } = evt;

  if (!Types.ObjectId.isValid(data.order_id) || !/^[a-f0-9]{24}$/i.test(data.order_id)) {
    throw Errors.notFound('Order'); // not persisted: the provider may retry once the order exists
  }
  const order = await Order.findById(data.order_id).select('total status paymentStatus').lean();
  if (!order) throw Errors.notFound('Order');

  // --- claim the event id ---
  let existing = null as null | { state: string; outcome?: string | null; httpStatus?: number | null; receivedAt?: Date };
  try {
    existing = await PaymentEvent.findOneAndUpdate(
      { eventId: id },
      { $setOnInsert: { eventId: id, type, orderId: order._id, amount: data.amount, state: 'PROCESSING', receivedAt: new Date() } },
      { upsert: true, new: false },
    ).lean();
  } catch (e) {
    if (!isDup(e)) throw e;
    existing = await PaymentEvent.findOne({ eventId: id }).lean();
  }

  if (existing) {
    if (existing.state === 'REJECTED') {
      return { status: existing.httpStatus ?? 422, body: { received: true, duplicate: true, event_id: id, outcome: existing.outcome } };
    }
    if (existing.state === 'PROCESSED') {
      return { status: 200, body: { received: true, duplicate: true, event_id: id, outcome: existing.outcome } };
    }
    // PROCESSING: another delivery is in flight, unless it died a while ago -> take over.
    const stale = existing.receivedAt && Date.now() - existing.receivedAt.getTime() > STALE_PROCESSING_MS;
    if (!stale) return { status: 200, body: { received: true, duplicate: true, event_id: id, outcome: 'IN_PROGRESS' } };
    const took = await PaymentEvent.findOneAndUpdate(
      { eventId: id, state: 'PROCESSING', receivedAt: existing.receivedAt },
      { $set: { receivedAt: new Date() } },
    );
    if (!took) return { status: 200, body: { received: true, duplicate: true, event_id: id, outcome: 'IN_PROGRESS' } };
  }

  // --- apply ---
  let outcome: string;
  if (type === 'payment.succeeded') {
    const amount = data.amount!;
    if (Math.abs(order.total - amount) > 0.005) {
      await PaymentEvent.updateOne({ eventId: id }, { $set: { state: 'REJECTED', outcome: 'AMOUNT_MISMATCH', httpStatus: 422 } });
      throw new AppError(422, 'AMOUNT_MISMATCH', `Amount ${amount} does not match order total ${order.total}`);
    }
    const r = await Order.updateOne(
      { _id: order._id, paymentStatus: { $ne: 'PAID' } },
      [{ $set: { paymentStatus: 'PAID', paidAt: new Date(), refundRequired: { $eq: ['$status', 'CANCELLED'] } } }],
    );
    outcome = r.modifiedCount === 1 ? 'PAID' : 'ALREADY_PAID';
    if (r.modifiedCount === 1) await publishTrack(String(order._id), 'status', { payment_status: 'PAID', status: order.status === 'CANCELLED' ? 'CANCELLED' : undefined });
  } else if (type === 'payment.failed') {
    const r = await Order.updateOne({ _id: order._id, paymentStatus: 'UNPAID' }, { $set: { paymentStatus: 'FAILED' } });
    outcome = r.modifiedCount === 1 ? 'MARKED_FAILED' : 'NO_CHANGE';
  } else {
    outcome = 'IGNORED_UNKNOWN_TYPE';
  }

  await PaymentEvent.updateOne({ eventId: id }, { $set: { state: 'PROCESSED', outcome } });
  return { status: 200, body: { received: true, duplicate: false, event_id: id, outcome } };
}
