import { Router } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { authenticate, authorize } from '../../middleware/auth';
import { createOrder, getOrderView, listOrders, transitionOrder } from './orders.service';
import { trackRouter } from '../tracking/tracking.routes';

export const ordersRouter = Router();

ordersRouter.post('/', authenticate, authorize('customer'), asyncHandler(async (req, res) => {
  const key = req.header('Idempotency-Key');
  const { order, replayed } = await createOrder(req.user!, req.body, key);
  if (replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(201).json(order);
}));

ordersRouter.get('/', authenticate, asyncHandler(async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  res.json({ orders: await listOrders(req.user!, status) });
}));

// SSE: GET /api/orders/:id/track  (declared before '/:id' is irrelevant for Express, but kept adjacent for clarity)
ordersRouter.use('/:id/track', trackRouter);

ordersRouter.get('/:id', authenticate, asyncHandler(async (req, res) => {
  res.json(await getOrderView(req.user!, req.params.id));
}));

ordersRouter.post('/:id/status', authenticate, asyncHandler(async (req, res) => {
  res.json(await transitionOrder(req.user!, req.params.id, req.body));
}));
