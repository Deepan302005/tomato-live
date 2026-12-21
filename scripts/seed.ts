/** Creates documented demo accounts (password: Password123!). Usage: npm run seed */
import bcrypt from 'bcryptjs';
import { connectMongo, disconnectMongo } from '../src/infra/mongo';
import { ensureIndexes, User } from '../src/models';

const ACCOUNTS = [
  { name: 'Admin', email: 'admin@tomato.test', role: 'admin' },
  { name: 'Demo Customer', email: 'customer@tomato.test', role: 'customer', location: { lat: 13.0674, lng: 80.2376 } },
  { name: 'Demo Restaurant', email: 'restaurant@tomato.test', role: 'restaurant', location: { lat: 13.0827, lng: 80.2707 } },
  { name: 'Demo Rider 1', email: 'rider1@tomato.test', role: 'rider', capacity: 2 },
  { name: 'Demo Rider 2', email: 'rider2@tomato.test', role: 'rider', capacity: 2 },
] as const;

(async () => {
  await connectMongo();
  await ensureIndexes();
  const passwordHash = await bcrypt.hash('Password123!', 10);
  for (const a of ACCOUNTS) {
    await User.updateOne({ email: a.email }, { $setOnInsert: { ...a, passwordHash } }, { upsert: true });
    console.log(`ok  ${a.role.padEnd(10)} ${a.email}`);
  }
  await disconnectMongo();
})().catch((e) => { console.error(e); process.exit(1); });
