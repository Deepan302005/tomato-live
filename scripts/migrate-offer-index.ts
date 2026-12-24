/**
 * Standalone idempotent index migration for existing production MongoDB deployments.
 * Drops legacy `offers.orderId_1_riderId_1` unique index (if present) and ensures all current indexes.
 * Usage: npm run migrate:indexes
 */
import { connectMongo, disconnectMongo } from '../src/infra/mongo';
import { ensureIndexes, migrateOfferIndexes, Offer } from '../src/models';

(async () => {
  await connectMongo();
  const res = await migrateOfferIndexes();
  await ensureIndexes();
  const indexes = await Offer.collection.indexes();
  console.log(JSON.stringify({ droppedLegacyIndexes: res.droppedLegacyIndexes, offerIndexes: indexes.map((i) => i.name) }, null, 2));
  await disconnectMongo();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
