import { Router } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { authenticateStream } from '../../middleware/auth';
import { assertCanView, loadOrder } from '../orders/orders.service';
import { trackingHub, sseWrite } from './hub';
import { buildSnapshot } from './snapshot';

export const trackRouter = Router({ mergeParams: true });

/**
 * GET /api/orders/:id/track  — Server-Sent Events.
 * Auth: Authorization: Bearer <jwt>  (or ?token=<jwt> for browser EventSource).
 * Events: snapshot | location | status | eta | end   (plus `: keep-alive` comments every 15s)
 * Send `Accept: application/json` to get a single JSON snapshot instead of a stream.
 */
trackRouter.get('/', authenticateStream, asyncHandler(async (req, res) => {
  const orderId = (req.params as { id: string }).id;
  const order = await loadOrder(orderId);
  await assertCanView(req.user!, order);

  const accept = req.header('accept') ?? '';
  if (accept.includes('application/json') && !accept.includes('text/event-stream')) {
    res.json(await buildSnapshot(order));
    return;
  }

  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  req.socket.setTimeout(0);
  res.flushHeaders();
  res.write('retry: 3000\n\n');

  await trackingHub.start();
  const remove = trackingHub.add(orderId, req.user!.id, res);
  req.on('close', remove);
  res.on('close', remove);

  // Subscribe first, then snapshot: events racing the snapshot are delivered after it rather than lost.
  const snap = await buildSnapshot(order);
  sseWrite(res, 'snapshot', snap);
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    sseWrite(res, 'end', { reason: order.status });
    res.end();
  }
}));
