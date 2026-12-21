import { Router } from 'express';
import mongoose from 'mongoose';
import { redis } from '../../infra/redis';
import { trackingHub } from '../tracking/hub';

export const healthRouter = Router();

// Liveness: process is up.
healthRouter.get('/', (_req, res) => {
  res.json({ status: 'ok', uptime_seconds: Math.round(process.uptime()), timestamp: new Date().toISOString() });
});

// Readiness: dependencies reachable.
healthRouter.get('/ready', async (_req, res) => {
  const checks: Record<string, string> = {};
  checks.mongo = mongoose.connection.readyState === 1 ? 'ok' : 'down';
  try {
    checks.redis = (await redis.ping()) === 'PONG' ? 'ok' : 'down';
  } catch {
    checks.redis = 'down';
  }
  const ok = Object.values(checks).every((v) => v === 'ok');
  res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'degraded', checks, sse_connections: trackingHub.connectionCount() });
});
