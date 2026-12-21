import { User } from './user.model';
import { Order } from './order.model';
import { Offer } from './offer.model';
import { PaymentEvent } from './paymentEvent.model';
import { SupportInteraction } from './supportInteraction.model';

export { User, Order, Offer, PaymentEvent, SupportInteraction };

/** Build all indexes before serving traffic: unique indexes are part of the concurrency guarantees. */
export async function ensureIndexes(): Promise<void> {
  await Promise.all([User, Order, Offer, PaymentEvent, SupportInteraction].map((m) => m.init()));
}
