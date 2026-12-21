/** OpenAPI 3.0 description served at /docs (Swagger UI) and /docs.json. */
const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
const json = (schema: unknown, example?: unknown) => ({ 'application/json': { schema, ...(example ? { example } : {}) } });
const idParam = (name = 'id', desc = 'MongoDB ObjectId') => ({ name, in: 'path', required: true, description: desc, schema: { type: 'string', pattern: '^[a-f0-9]{24}$' } });
const err = (d: string) => ({ description: d, content: json(ref('Error')) });
const secured = [{ bearerAuth: [] }];
const stdErrors = { '400': err('Validation error'), '401': err('Missing/invalid token'), '403': err('Forbidden'), '404': err('Not found') };

export const openApiSpec: Record<string, unknown> = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Food-delivery backend: orders, Redis-GEO rider tracking, BullMQ dispatch with 30s offers, SSE live tracking, HMAC payment webhook and AI support.\n\n' +
      '**Auth:** `Authorization: Bearer <jwt>`. Get tokens from `/api/auth/login` or `/api/eval/actors` (evaluation deployments).\n\n' +
      '**Errors** always look like `{ "error": { "code", "message", "details?", "request_id" } }`.',
  },
  servers: [{ url: '/' }],
  tags: [
    { name: 'Auth' }, { name: 'Orders' }, { name: 'Riders' }, { name: 'Tracking' },
    { name: 'Payments' }, { name: 'Support' }, { name: 'Eval' }, { name: 'Ops' },
  ],
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string', example: 'ILLEGAL_TRANSITION' }, message: { type: 'string' }, details: {}, request_id: { type: 'string' } } } } },
      Point: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', example: 13.0827 }, lng: { type: 'number', example: 80.2707 } } },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          total: { type: 'number', example: 500 },
          payment_status: { type: 'string', enum: ['UNPAID', 'PAID', 'FAILED'] },
          customer_id: { type: 'string' }, restaurant_id: { type: 'string' }, rider_id: { type: 'string', nullable: true },
          dispatch_status: { type: 'string', enum: ['NONE', 'SEARCHING', 'OFFERED', 'ASSIGNED', 'FAILED', 'CANCELLED'] },
          pickup_location: ref('Point'), delivery_location: ref('Point'),
          promised_at: { type: 'string', format: 'date-time', nullable: true },
          created_at: { type: 'string', format: 'date-time' }, updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
  paths: {
    '/api/auth/register': { post: { tags: ['Auth'], summary: 'Register customer / restaurant / rider (admin needs admin_secret)', requestBody: { required: true, content: json({ type: 'object', required: ['name', 'email', 'password', 'role'], properties: { name: { type: 'string' }, email: { type: 'string' }, password: { type: 'string', minLength: 8 }, role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] }, location: ref('Point'), capacity: { type: 'integer', description: 'riders only, default 2' } } }) }, responses: { '201': { description: '{ user, token }' }, '400': err('Validation'), '409': err('Email taken') } } },
    '/api/auth/login': { post: { tags: ['Auth'], summary: 'Log in', requestBody: { required: true, content: json({ type: 'object', required: ['email', 'password'], properties: { email: { type: 'string' }, password: { type: 'string' } } }) }, responses: { '200': { description: '{ user, token }' }, '401': err('Bad credentials') } } },
    '/api/auth/me': { get: { tags: ['Auth'], security: secured, summary: 'Current user', responses: { '200': { description: '{ user }' }, '401': err('Unauthenticated') } } },

    '/api/orders': {
      post: {
        tags: ['Orders'], security: secured, summary: 'Create order (customer). Idempotent via Idempotency-Key.',
        description: 'Same key + same body → the original order is returned (header `Idempotent-Replayed: true`). Same key + different body → 409 `IDEMPOTENCY_KEY_REUSED`. `total` is optional when every item has a price; if both are given they must match. `delivery_location` defaults to the customer\'s saved location.',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 255 } }],
        requestBody: { required: true, content: json({ type: 'object', required: ['restaurant_id'], properties: { restaurant_id: { type: 'string' }, items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, quantity: { type: 'integer' }, price: { type: 'number' } } } }, total: { type: 'number' }, delivery_location: ref('Point') } }, { restaurant_id: '66f0...', items: [{ name: 'Biryani', quantity: 1, price: 500 }] }) },
        responses: { '201': { description: 'Order', content: json(ref('Order')) }, '400': err('Validation'), '404': err('Restaurant not found'), '409': err('Key reused') },
      },
      get: { tags: ['Orders'], security: secured, summary: 'List my orders', parameters: [{ name: 'status', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: '{ orders: Order[] }' } } },
    },
    '/api/orders/{id}': { get: { tags: ['Orders'], security: secured, summary: 'Get order (customer owner, restaurant owner, assigned/offered rider, admin)', parameters: [idParam()], responses: { '200': { description: 'Order + rider_location + eta', content: json(ref('Order')) }, ...stdErrors } } },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'], security: secured, summary: 'Transition order status',
        description: 'PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED. ACCEPTED/READY: owning restaurant (ACCEPTED requires payment → 402). PICKED_UP/DELIVERED: assigned rider. CANCELLED: customer (PLACED/ACCEPTED), restaurant (≤READY), admin (any non-terminal). Illegal moves → 409 `ILLEGAL_TRANSITION`.',
        parameters: [idParam()],
        requestBody: { required: true, content: json({ type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, reason: { type: 'string' } } }) },
        responses: { '200': { description: 'Updated order', content: json(ref('Order')) }, '402': err('Payment required'), '409': err('Illegal transition / cancellation not allowed'), ...stdErrors },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'], security: secured, summary: 'Live tracking (Server-Sent Events)',
        description: 'Auth via Bearer header or `?token=` (browser EventSource). Events: `snapshot`, `location` (rider lat/lng + eta), `status`, `rider_assigned`, `end`, `shutdown`; `: keep-alive` comment every 15 s. Send `Accept: application/json` for a single JSON snapshot.',
        parameters: [idParam(), { name: 'token', in: 'query', required: false, schema: { type: 'string' } }],
        responses: { '200': { description: 'text/event-stream', content: { 'text/event-stream': { schema: { type: 'string' } } } }, '401': err('Unauthenticated'), '403': err('Not your order'), '404': err('Not found') },
      },
    },

    '/api/riders/{id}/location': { post: { tags: ['Riders'], security: secured, summary: 'GPS ping (rider = self, or admin). Stored in Redis GEO; rider is offline 60 s after the last ping.', parameters: [idParam()], requestBody: { required: true, content: json(ref('Point')) }, responses: { '200': { description: '{ ok, rider_id, lat, lng, recorded_at }' }, ...stdErrors } } },
    '/api/riders/nearest': { get: { tags: ['Riders'], security: secured, summary: 'Nearest ONLINE riders (admin/restaurant)', parameters: [{ name: 'lat', in: 'query', required: true, schema: { type: 'number' } }, { name: 'lng', in: 'query', required: true, schema: { type: 'number' } }, { name: 'radius_km', in: 'query', schema: { type: 'number' } }, { name: 'limit', in: 'query', schema: { type: 'integer' } }], responses: { '200': { description: '{ riders: [{ rider_id, distance_km }] }' } } } },
    '/api/riders/{id}/offers': { get: { tags: ['Riders'], security: secured, summary: 'Pending (unexpired) offers for a rider', parameters: [idParam()], responses: { '200': { description: 'Offers', content: json({ type: 'object', properties: { offers: { type: 'array', items: { type: 'object', properties: { offer_id: { type: 'string' }, order_id: { type: 'string' }, expires_at: { type: 'string' } } } } } }, { offers: [{ offer_id: '...', order_id: '...' }] }) }, ...stdErrors } } },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'], security: secured, summary: 'Accept an offer (atomic)',
        description: 'Errors (409): `OFFER_EXPIRED` (incl. late acceptance), `OFFER_CANCELLED`, `ORDER_CANCELLED`, `ORDER_ALREADY_ASSIGNED`, `RIDER_AT_CAPACITY`. Re-accepting an already accepted offer is an idempotent 200.',
        parameters: [idParam(), idParam('offerId')],
        responses: { '200': { description: '{ offer_id, order_id, status: "ACCEPTED", order }' }, '409': err('Offer no longer available / capacity'), ...stdErrors },
      },
    },

    '/api/payments/webhook': {
      post: {
        tags: ['Payments'], summary: 'Mock payment provider webhook (HMAC-SHA256)',
        description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Secret: `PAYMENT_WEBHOOK_SECRET` (supports `whsec_aiopen_r2_test`). Timestamp tolerance 300 s. Events are de-duplicated by `id`. Amount must equal the order total.',
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: json({ type: 'object', required: ['id', 'type', 'data'], properties: { id: { type: 'string' }, type: { type: 'string', example: 'payment.succeeded' }, data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } } } } }, { id: 'event_123', type: 'payment.succeeded', data: { order_id: '...', amount: 500 } }) },
        responses: { '200': { description: '{ received, duplicate, event_id, outcome }' }, '401': err('SIGNATURE_MISSING | SIGNATURE_MALFORMED | SIGNATURE_MISMATCH | TIMESTAMP_OUT_OF_TOLERANCE'), '404': err('Unknown order'), '422': err('AMOUNT_MISMATCH') },
      },
    },

    '/api/support/ask': {
      post: {
        tags: ['Support'], security: secured, summary: 'AI support ("where is my order?", "why is my order late?")',
        description: 'Uses tool calls against real order data. Falls back to a deterministic, DB-only answer when the AI provider is unavailable. Response includes authoritative `data` and an ops `delay_classification`.',
        requestBody: { required: true, content: json({ type: 'object', required: ['question'], properties: { question: { type: 'string' }, order_id: { type: 'string', description: 'optional; defaults to the latest active order' } } }, { question: 'where is my order?' }) },
        responses: { '200': { description: '{ answer, source: "llm"|"fallback", intent, order_id, data, delay_classification }' }, ...stdErrors },
      },
    },
    '/api/support/delay-report': { get: { tags: ['Ops'], security: secured, summary: 'Delay reasons breakdown (admin)', parameters: [{ name: 'hours', in: 'query', schema: { type: 'integer' } }], responses: { '200': { description: '{ window_hours, reasons[] }' } } } },

    '/api/eval/actors': {
      post: {
        tags: ['Eval'], summary: 'Create riders/restaurants/customers with ready-to-use tokens (requires ENABLE_EVAL_ENDPOINTS=true)',
        requestBody: { content: json({ type: 'object', properties: { riders: { type: 'integer' }, restaurants: { type: 'integer' }, customers: { type: 'integer' }, near: ref('Point'), rider_capacity: { type: 'integer' } } }, { riders: 10, restaurants: 5, customers: 10, near: { lat: 13.0827, lng: 80.2707 }, rider_capacity: 2 }) },
        responses: { '201': { description: '{ riders: [{id, token, capacity}], restaurants: [{id, token}], customers: [{id, token}] }' }, '404': err('Disabled') },
      },
    },
    '/health': { get: { tags: ['Ops'], summary: 'Liveness', responses: { '200': { description: '{ status: "ok" }' } } } },
    '/health/ready': { get: { tags: ['Ops'], summary: 'Readiness (MongoDB + Redis)', responses: { '200': { description: 'ready' }, '503': { description: 'degraded' } } } },
  },
};
