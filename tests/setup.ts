// Runs before every test file, before application modules are imported.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/tomato_live_test';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6379/15'; // DB 15 is flushed by the tests
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
process.env.ENABLE_EVAL_ENDPOINTS = 'true';
process.env.ADMIN_REGISTRATION_SECRET = 'test-admin-secret';
process.env.RATE_LIMIT_USER_MAX = '100000';
process.env.RATE_LIMIT_ANON_MAX = '100000';
process.env.RATE_LIMIT_AUTH_MAX = '100000';
process.env.AI_PROVIDER = 'none';
