import 'dotenv/config';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1'));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.string().default('info'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  CORS_ORIGIN: z.string().default('*'),
  BODY_LIMIT: z.string().default('100kb'),

  MONGODB_URI: z.string().default('mongodb://127.0.0.1:27017/tomato_live'),
  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),

  JWT_SECRET: z.string().min(16).optional(),
  JWT_EXPIRES_IN: z.string().default('12h'),

  // Comma-separated list so a secret can be rotated without downtime.
  PAYMENT_WEBHOOK_SECRET: z.string().default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_ENDPOINTS: bool(false),
  IDEMPOTENCY_KEY_REQUIRED: bool(false),

  RUN_WORKERS: bool(true),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(20),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_MAX_CANDIDATES: z.coerce.number().int().positive().default(50),
  OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
  OFFER_COOLDOWN_SECONDS: z.coerce.number().nonnegative().default(60),
  MAX_OFFERS_PER_RIDER: z.coerce.number().int().positive().default(3),
  DISPATCH_RETRY_DELAY_MS: z.coerce.number().int().positive().default(3000),
  DISPATCH_MAX_ATTEMPTS: z.coerce.number().int().positive().default(120),
  DISPATCH_EXHAUSTED_BACKOFF_MS: z.coerce.number().int().positive().default(15000),
  DISPATCH_EXHAUSTED_MAX_BACKOFF_MS: z.coerce.number().int().positive().default(30000),
  DISPATCH_EXHAUSTED_MAX_ATTEMPTS: z.coerce.number().int().positive().default(6),
  DISPATCH_EXHAUSTED_MAX_WAIT_MS: z.coerce.number().int().positive().default(180000),
  RIDER_OFFLINE_AFTER_SECONDS: z.coerce.number().positive().default(60),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  RATE_LIMIT_USER_MAX: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_ANON_MAX: z.coerce.number().int().positive().default(240),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(30),

  ETA_AVG_SPEED_KMH: z.coerce.number().positive().default(22),
  ETA_ROAD_FACTOR: z.coerce.number().positive().default(1.3),
  ETA_PREP_MINUTES: z.coerce.number().nonnegative().default(12),
  PROMISE_BUFFER_MINUTES: z.coerce.number().nonnegative().default(10),

  AI_PROVIDER: z.enum(['none', 'openai', 'anthropic']).default('none'),
  AI_API_KEY: z.string().optional(),
  AI_MODEL: z.string().optional(),
  AI_BASE_URL: z.string().optional(),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid environment configuration:', JSON.stringify(parsed.error.flatten().fieldErrors));
  process.exit(1);
}
const env = parsed.data;

if (env.NODE_ENV === 'production' && !env.JWT_SECRET) {
  // eslint-disable-next-line no-console
  console.error('JWT_SECRET is required in production');
  process.exit(1);
}

// Mutable on purpose: tests shorten TTLs/timeouts at runtime.
export const config = {
  env: env.NODE_ENV,
  isProd: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  port: env.PORT,
  logLevel: env.LOG_LEVEL,
  trustProxy: env.TRUST_PROXY,
  corsOrigin: env.CORS_ORIGIN,
  bodyLimit: env.BODY_LIMIT,
  mongoUri: env.MONGODB_URI,
  redisUrl: env.REDIS_URL,
  jwt: {
    secret: env.JWT_SECRET ?? 'dev-only-insecure-secret-change-me',
    expiresIn: env.JWT_EXPIRES_IN,
  },
  webhook: {
    secrets: env.PAYMENT_WEBHOOK_SECRET.split(',').map((s) => s.trim()).filter(Boolean),
    toleranceSeconds: env.WEBHOOK_TOLERANCE_SECONDS,
  },
  enableEvalEndpoints: env.ENABLE_EVAL_ENDPOINTS,
  idempotencyKeyRequired: env.IDEMPOTENCY_KEY_REQUIRED,
  dispatch: {
    runWorkers: env.RUN_WORKERS,
    concurrency: env.WORKER_CONCURRENCY,
    radiusKm: env.DISPATCH_RADIUS_KM,
    maxCandidates: env.DISPATCH_MAX_CANDIDATES,
    offerTtlMs: Math.round(env.OFFER_TTL_SECONDS * 1000),
    offerCooldownMs: Math.round(env.OFFER_COOLDOWN_SECONDS * 1000),
    maxOffersPerRider: env.MAX_OFFERS_PER_RIDER,
    retryDelayMs: env.DISPATCH_RETRY_DELAY_MS,
    maxAttempts: env.DISPATCH_MAX_ATTEMPTS,
    exhaustedBackoffMs: env.DISPATCH_EXHAUSTED_BACKOFF_MS,
    exhaustedMaxBackoffMs: env.DISPATCH_EXHAUSTED_MAX_BACKOFF_MS,
    maxExhaustedAttempts: env.DISPATCH_EXHAUSTED_MAX_ATTEMPTS,
    exhaustedMaxWaitMs: env.DISPATCH_EXHAUSTED_MAX_WAIT_MS,
    riderOfflineAfterMs: Math.round(env.RIDER_OFFLINE_AFTER_SECONDS * 1000),
  },
  rateLimit: {
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    userMax: env.RATE_LIMIT_USER_MAX,
    anonMax: env.RATE_LIMIT_ANON_MAX,
    authMax: env.RATE_LIMIT_AUTH_MAX,
  },
  eta: {
    speedKmh: env.ETA_AVG_SPEED_KMH,
    roadFactor: env.ETA_ROAD_FACTOR,
    prepMinutes: env.ETA_PREP_MINUTES,
    promiseBufferMinutes: env.PROMISE_BUFFER_MINUTES,
  },
  ai: {
    provider: env.AI_PROVIDER,
    apiKey: env.AI_API_KEY,
    model: env.AI_MODEL,
    baseUrl: env.AI_BASE_URL,
    timeoutMs: env.AI_TIMEOUT_MS,
  },
};
export type Config = typeof config;
