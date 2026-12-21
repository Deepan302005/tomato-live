import express, { Router } from 'express';
import { asyncHandler } from '../../common/asyncHandler';
import { AppError, Errors } from '../../common/errors';
import { parse } from '../../common/validate';
import { config } from '../../config';
import { handleWebhookEvent, webhookSchema } from './payments.service';
import { verifySignature } from './signature';

export const paymentsRouter = Router();

/**
 * POST /api/payments/webhook
 * The route uses express.raw() so the HMAC is computed over the exact bytes received (re-serialising parsed JSON
 * would change whitespace/key order and break verification). This router is mounted BEFORE express.json().
 */
paymentsRouter.post(
  '/webhook',
  express.raw({ type: () => true, limit: '256kb' }),
  asyncHandler(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
    const sig = verifySignature(raw, req.header('x-signature'), config.webhook.secrets, config.webhook.toleranceSeconds);
    if (!sig.ok) throw new AppError(401, sig.code, sig.message);

    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      throw Errors.badRequest('Webhook body is not valid JSON');
    }
    const evt = parse(webhookSchema, json);
    const result = await handleWebhookEvent(evt);
    if (result.status >= 400) {
      res.status(result.status).json({
        error: {
          code: String(result.body.outcome),
          message: `Event rejected: ${String(result.body.outcome)}`,
          event_id: result.body.event_id,
          request_id: String(req.id ?? ''),
        },
        ...result.body,
      });
      return;
    }
    res.status(result.status).json(result.body);
  }),
);
