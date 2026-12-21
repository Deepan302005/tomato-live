import { Queue } from 'bullmq';
import { createBullConnection } from '../../infra/redis';

export const DISPATCH_QUEUE = 'dispatch';

export interface DispatchJobData {
  orderId: string;
  /** number of consecutive "no eligible rider" retries so far */
  attempt: number;
}
export interface ExpiryJobData {
  orderId: string;
  offerId: string;
}

export const dispatchQueue = new Queue(DISPATCH_QUEUE, {
  connection: createBullConnection(),
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 500 },
    removeOnComplete: { age: 3600, count: 5000 },
    removeOnFail: { age: 86400, count: 5000 },
  },
});

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/**
 * Job ids are unique per scheduling. Duplicate/overlapping dispatch jobs are SAFE (the offer claim is an
 * atomic compare-and-set on the order document), so we do not rely on BullMQ-level dedupe for correctness.
 */
export async function enqueueDispatch(orderId: string, attempt = 0, delayMs = 0) {
  return dispatchQueue.add('dispatch-order', { orderId, attempt } satisfies DispatchJobData, {
    jobId: `dispatch_${orderId}_${uid()}`,
    delay: delayMs,
  });
}

export async function enqueueOfferExpiry(orderId: string, offerId: string, delayMs: number) {
  return dispatchQueue.add('offer-expiry', { orderId, offerId } satisfies ExpiryJobData, {
    jobId: `expire_${offerId}`,
    delay: delayMs,
  });
}
