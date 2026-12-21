import { Router } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { authenticate, authorize } from '../../middleware/auth';
import { ask, delayReport } from './support.service';

export const supportRouter = Router();

// POST /api/support/ask  { "question": "where is my order?", "order_id": "<optional>" }
supportRouter.post('/ask', authenticate, authorize('customer', 'admin'), asyncHandler(async (req, res) => {
  res.json(await ask(req.user!, req.body));
}));

// GET /api/support/delay-report?hours=24  — delay-reason breakdown for operations
supportRouter.get('/delay-report', authenticate, authorize('admin'), asyncHandler(async (req, res) => {
  const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours) || 24));
  res.json(await delayReport(hours));
}));
