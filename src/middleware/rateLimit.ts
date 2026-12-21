import { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { config } from '../config';
import { verifyToken } from './auth';

function envelope(req: Request, message: string) {
  return { error: { code: 'RATE_LIMITED', message, request_id: String(req.id ?? '') } };
}

/**
 * Authenticated callers are limited per user id (verified token, so it cannot be spoofed);
 * anonymous callers per IP. Webhook / eval / health routes are mounted outside this limiter.
 */
export const globalLimiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  limit: (req: Request) => (req.user ? config.rateLimit.userMax : config.rateLimit.anonMax),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => {
    const h = req.headers.authorization;
    if (h && /^Bearer\s+/i.test(h)) {
      const u = verifyToken(h.replace(/^Bearer\s+/i, '').trim());
      if (u) {
        req.user = u;
        return `u:${u.id}`;
      }
    }
    return `ip:${ipKeyGenerator(req.ip ?? '0.0.0.0')}`;
  },
  handler: (req, res) => res.status(429).json(envelope(req, 'Too many requests, slow down')),
});

export const authLimiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  limit: config.rateLimit.authMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `auth:${ipKeyGenerator(req.ip ?? '0.0.0.0')}`,
  handler: (req, res) => res.status(429).json(envelope(req, 'Too many authentication attempts')),
});
