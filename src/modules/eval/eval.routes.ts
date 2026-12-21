import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/asyncHandler';
import { Errors } from '../../common/errors';
import { jitterPoint } from '../../common/geo';
import { parse, pointSchema } from '../../common/validate';
import { config } from '../../config';
import { signToken } from '../../middleware/auth';
import { User } from '../../models';

export const evalRouter = Router();

const bodySchema = z.object({
  riders: z.coerce.number().int().min(0).max(500).default(5),
  restaurants: z.coerce.number().int().min(0).max(200).default(3),
  customers: z.coerce.number().int().min(0).max(1000).default(5),
  near: pointSchema.default({ lat: 13.0827, lng: 80.2707 }),
  rider_capacity: z.coerce.number().int().min(1).max(20).default(2),
});

const EVAL_TOKEN_TTL = '24h';
// Not a valid bcrypt hash => password login is impossible for these accounts; they authenticate via the returned JWT only.
const NO_PASSWORD = '!eval-actor-token-only';

/**
 * POST /api/eval/actors — creates throw-away riders/restaurants/customers and returns ready-to-use JWTs.
 * Disabled (404) unless ENABLE_EVAL_ENDPOINTS=true.
 */
evalRouter.post('/actors', asyncHandler(async (req, res) => {
  if (!config.enableEvalEndpoints) throw Errors.notFound('Route');
  const b = parse(bodySchema, req.body ?? {});
  const batch = Math.random().toString(36).slice(2, 8);
  const mk = (role: 'rider' | 'restaurant' | 'customer', i: number, extra: Record<string, unknown> = {}) => ({
    name: `${role}-${batch}-${i + 1}`,
    email: `${role}.${batch}.${i + 1}@eval.tomato.live`,
    passwordHash: NO_PASSWORD,
    role,
    ...extra,
  });

  const riders = Array.from({ length: b.riders }, (_, i) => mk('rider', i, { capacity: b.rider_capacity }));
  const restaurants = Array.from({ length: b.restaurants }, (_, i) => mk('restaurant', i, { location: jitterPoint(b.near, 3) }));
  const customers = Array.from({ length: b.customers }, (_, i) => mk('customer', i, { location: jitterPoint(b.near, 4) }));

  const [r, rest, c] = await Promise.all([
    riders.length ? User.insertMany(riders) : [],
    restaurants.length ? User.insertMany(restaurants) : [],
    customers.length ? User.insertMany(customers) : [],
  ]);

  res.status(201).json({
    riders: r.map((u) => ({ id: String(u._id), token: signToken({ id: String(u._id), role: 'rider' }, EVAL_TOKEN_TTL), capacity: u.capacity })),
    restaurants: rest.map((u) => ({ id: String(u._id), token: signToken({ id: String(u._id), role: 'restaurant' }, EVAL_TOKEN_TTL), location: u.location })),
    customers: c.map((u) => ({ id: String(u._id), token: signToken({ id: String(u._id), role: 'customer' }, EVAL_TOKEN_TTL), location: u.location })),
  });
}));
