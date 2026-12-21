import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/asyncHandler';
import { Errors } from '../../common/errors';
import { objectId, parse, latSchema, lngSchema } from '../../common/validate';
import { config } from '../../config';
import { authenticate, authorize } from '../../middleware/auth';
import { acceptOffer, listOffers } from './offers.service';
import { locationSchema, nearestRiders, recordPing } from './location.service';

export const ridersRouter = Router();

/** A rider may only act on their own id; admins may act for anyone. */
function assertSelf(req: { user?: { id: string; role: string } }, id: string) {
  parse(objectId, id);
  if (req.user!.role !== 'admin' && req.user!.id !== id) throw Errors.forbidden('You can only access your own rider resources');
}

const nearestSchema = z.object({
  lat: latSchema,
  lng: lngSchema,
  radius_km: z.coerce.number().positive().max(100).default(config.dispatch.radiusKm),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

// GET /api/riders/nearest?lat=&lng=&radius_km=&limit=  — nearest ONLINE riders (admin / restaurant)
ridersRouter.get('/nearest', authenticate, authorize('admin', 'restaurant'), asyncHandler(async (req, res) => {
  const q = parse(nearestSchema, req.query);
  const riders = await nearestRiders({ lat: q.lat, lng: q.lng }, q.radius_km, q.limit);
  res.json({ riders });
}));

ridersRouter.post('/:id/location', authenticate, authorize('rider', 'admin'), asyncHandler(async (req, res) => {
  assertSelf(req, req.params.id);
  const loc = parse(locationSchema, req.body);
  await recordPing(req.params.id, { lat: loc.lat, lng: loc.lng });
  res.json({ ok: true, rider_id: req.params.id, lat: loc.lat, lng: loc.lng, recorded_at: new Date().toISOString() });
}));

ridersRouter.get('/:id/offers', authenticate, authorize('rider', 'admin'), asyncHandler(async (req, res) => {
  assertSelf(req, req.params.id);
  res.json(await listOffers(req.params.id));
}));

ridersRouter.post('/:id/offers/:offerId/accept', authenticate, authorize('rider', 'admin'), asyncHandler(async (req, res) => {
  assertSelf(req, req.params.id);
  const { replayed, ...body } = await acceptOffer(req.params.id, req.params.offerId);
  if (replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.json(body);
}));
