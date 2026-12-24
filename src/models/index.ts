import { logger } from '../infra/logger';
import { User } from './user.model';
import { Order } from './order.model';
import { Offer } from './offer.model';
import { PaymentEvent } from './paymentEvent.model';
import { SupportInteraction } from './supportInteraction.model';

export { User, Order, Offer, PaymentEvent, SupportInteraction };

/**
 * Safely migrate legacy `offers` unique index (`orderId_1_riderId_1`) to the partial unique index
 * `uniq_pending_order_rider` so expired offers are preserved while allowing post-cooldown retries.
 */
export async function migrateOfferIndexes(): Promise<{ droppedLegacyIndexes: string[] }> {
  const droppedLegacyIndexes: string[] = [];
  let indexes: { name?: string; key?: Record<string, unknown>; unique?: boolean; partialFilterExpression?: unknown }[];
  try {
    indexes = await Offer.collection.indexes();
  } catch (err) {
    const code = (err as { code?: number; codeName?: string })?.code;
    const codeName = (err as { codeName?: string })?.codeName;
    // Collection does not exist yet on a fresh database: nothing to migrate.
    if (code === 26 || codeName === 'NamespaceNotFound') return { droppedLegacyIndexes };
    throw err;
  }

  for (const idx of indexes) {
    const name = idx.name;
    if (!name || name === 'uniq_pending_order_rider') continue;
    const isOrderRiderKey = idx.key?.orderId === 1 && idx.key?.riderId === 1 && Object.keys(idx.key).length === 2;
    const isLegacyFullUnique = idx.unique === true && !idx.partialFilterExpression;
    if (name === 'orderId_1_riderId_1' || (isOrderRiderKey && isLegacyFullUnique)) {
      try {
        await Offer.collection.dropIndex(name);
        droppedLegacyIndexes.push(name);
        logger.info({ index: name }, 'dropped legacy offers unique index before partial index sync');
      } catch (err) {
        const code = (err as { code?: number; codeName?: string })?.code;
        const codeName = (err as { codeName?: string })?.codeName;
        // Tolerate concurrent drop across rolling instances.
        if (code !== 27 && codeName !== 'IndexNotFound') throw err;
      }
    }
  }
  return { droppedLegacyIndexes };
}

/** Build all indexes before serving traffic: unique indexes are part of the concurrency guarantees. */
export async function ensureIndexes(): Promise<void> {
  await migrateOfferIndexes();
  await Promise.all([User, Order, Offer, PaymentEvent, SupportInteraction].map((m) => m.createIndexes()));
}
