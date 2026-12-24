# 🍅 Tomato Live — Backend

Food-delivery backend for the *Build Tomato Live – Backend Engineering Challenge (Round 2)*.
Node.js · Express · TypeScript · MongoDB (Mongoose) · Redis GEO · BullMQ · JWT · Zod · SSE · Swagger · Vitest.

> **Honesty note.** Everything marked ✅ below was exercised by the automated tests or the simulator in
> [`TEST_RESULTS.md`](TEST_RESULTS.md). Items under **"Not verified"** were *not* tested and need your manual check.
> No deployment URL exists yet — see [Deployment](#deployment).

## Contents
1. [Feature status](#feature-status) · 2. [Quick start (Windows PowerShell)](#quick-start-windows-powershell) · 3. [Quick start (macOS/Linux)](#quick-start-macoslinux) · 4. [Environment variables](#environment-variables) · 5. [Test accounts](#test-accounts) · 6. [API usage](#api-usage) · 7. [Tests & simulator](#tests--simulator) · 8. [Deployment](#deployment) · 9. [Project layout](#project-layout) · 10. [Assumptions](#assumptions-where-the-brief-was-silent) · 11. [Not verified](#not-verified--needs-manual-check)

Docs: [`ARCHITECTURE.md`](ARCHITECTURE.md) · [`AI_USAGE.md`](AI_USAGE.md) · [`TEST_RESULTS.md`](TEST_RESULTS.md) · Swagger UI at **`/docs`** (raw spec `/docs.json`).

---

## Feature status

| # | Requirement | Status | Evidence |
|---|---|---|---|
| M1 | Auth, 4 roles, JWT, RBAC, Zod validation, uniform error envelope | ✅ | `tests/auth.test.ts` (9) |
| M2 | Orders: `Idempotency-Key`, legal state machine, cancellation rules, duplicate prevention | ✅ | `tests/orders.test.ts` (13), incl. 20 concurrent same-key requests → 1 order |
| M3 | Rider GPS pings, Redis GEO, offline after 60 s, nearest-rider query | ✅ | `tests/locations.test.ts` (4) |
| M4 | BullMQ dispatch, 30 s offers, next-rider cascade, no double assignment, capacity, atomic accept, late-accept safety | ✅ | `tests/dispatch.test.ts` (17) incl. 2-worker race & stress test; 50/50 Windows sim |
| M5 | SSE tracking, location + status broadcast, live ETA, authenticated subscriptions | ✅ | `tests/tracking.test.ts` (7) |
| M6 | HMAC-SHA256 webhook, timestamp window, replay/duplicate idempotency, pay-before-accept | ✅ | `tests/payments.test.ts` (11) |
| M7 | `/api/support/ask`, tool calls, delay classification, deterministic fallback | ✅ fallback & tool loop (against **fake** providers) · ⚠️ real LLM providers untested | `tests/support.test.ts` (9) |
| — | Rate limiting, structured logs (pino), `/health` + `/health/ready`, indexes, graceful shutdown | ✅ | health in tests; shutdown verified in prior Linux session |
| — | Simulator: moving riders & concurrent orders | ✅ verified | `scripts/simulator.ts` (50/50 delivered on Windows; 200/200 in prior Linux run) |

---

## Quick start (Windows PowerShell)

Prerequisites: **Node.js ≥ 20**, **Git**, and **Docker Desktop** (easiest way to get MongoDB + Redis ≥ 6.2).

```powershell
# 1. Install dependencies (uses package-lock.json)
cd tomato-live
npm ci

# 2. Configure environment
Copy-Item .env.example .env
# Generate a JWT secret and write it into .env:
$secret = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
(Get-Content .env) -replace '^JWT_SECRET=.*', "JWT_SECRET=$secret" | Set-Content .env

# 3. Start MongoDB + Redis (Docker)
docker compose up -d mongo redis
docker compose ps            # both should be "running"

# 4. (optional) create demo accounts
npm run seed

# 5. Run the API (hot reload). Workers run inside this process by default.
npm run dev
```

Open <http://localhost:3000/docs> and <http://localhost:3000/health/ready>.

Production-style run:
```powershell
npm run build
$env:NODE_ENV = "production"; npm start        # needs JWT_SECRET in .env or the environment
```
Everything in Docker: `docker compose up --build` (app on :3000).

**No Docker on Windows?**
1. **MongoDB**: Install MongoDB Community Server 7+ / 8+ as a Windows service (listens on `127.0.0.1:27017`).
2. **Redis >= 6.2**: Install **Memurai Developer** (Redis 7.2.5-compatible for Windows):
   ```powershell
   # Option A (elevated PowerShell): installs Memurai as a Windows service
   winget install --id Memurai.MemuraiDeveloper --exact --accept-package-agreements --accept-source-agreements
   ```
   If the MSI fails with `1603` (no admin rights), extract and run Memurai in user space:
   ```powershell
   msiexec /a "$env:LOCALAPPDATA\Temp\WinGet\Memurai.MemuraiDeveloper.4.1.2\Memurai-Developer-v4.1.2.msi" /qn TARGETDIR="$env:LOCALAPPDATA\Memurai"
   & "$env:LOCALAPPDATA\Memurai\Memurai\memurai.exe" --port 6379 --bind 127.0.0.1 --maxmemory-policy noeviction
   ```
   (Or use Redis inside WSL2: `wsl --install`, then `sudo apt install redis-server && redis-server --maxmemory-policy noeviction`.)

## Quick start (macOS/Linux)
```bash
npm ci && cp .env.example .env     # edit JWT_SECRET
docker compose up -d mongo redis
npm run seed && npm run dev
```

---

## Environment variables
Full commented list in [`.env.example`](.env.example). The important ones:

| Variable | Default | Purpose |
|---|---|---|
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/tomato_live` | MongoDB (standalone is enough; **no transactions/replica set needed**) |
| `REDIS_URL` | `redis://127.0.0.1:6379` | GEO, BullMQ, pub/sub. **Redis ≥ 6.2**, `maxmemory-policy noeviction` |
| `JWT_SECRET` | *(dev fallback)* | **Required in production** (≥ 16 chars) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret(s), comma-separated for rotation |
| `ENABLE_EVAL_ENDPOINTS` | `false` | Enables `POST /api/eval/actors` — **set `true` on the evaluation deployment** |
| `RUN_WORKERS` | `true` | Run the BullMQ worker inside the API process |
| `OFFER_TTL_SECONDS` / `DISPATCH_RADIUS_KM` | `30` / `5` | Offer window / search radius |
| `OFFER_COOLDOWN_SECONDS` / `MAX_OFFERS_PER_RIDER` | `60` / `3` | Cooldown before re-offering an expired rider / max offers per rider per order |
| `RIDER_OFFLINE_AFTER_SECONDS` | `60` | Liveness window |
| `AI_PROVIDER` / `AI_API_KEY` / `AI_MODEL` / `AI_BASE_URL` | `none` | Optional LLM (`openai` = OpenAI-compatible, `anthropic`). Keys are only read from env, never returned or logged |
| `TRUST_PROXY` | `0` | Set `1` behind Render/Railway/Heroku |

## Test accounts
* **Evaluation / quick tests:** `POST /api/eval/actors` (needs `ENABLE_EVAL_ENDPOINTS=true`) returns users with 24 h JWTs — no passwords involved.
* **Demo accounts:** `npm run seed` creates (password `Password123!`):
  `admin@tomato.test`, `customer@tomato.test`, `restaurant@tomato.test`, `rider1@tomato.test`, `rider2@tomato.test`.
  These are local demo credentials only; change/delete them anywhere public.
* **Self-registration:** `POST /api/auth/register` for customer / restaurant (needs `location`) / rider. Admins require `ADMIN_REGISTRATION_SECRET` or the seed script.

---

## API usage

All errors: `{ "error": { "code", "message", "details?", "request_id" } }`. Auth: `Authorization: Bearer <jwt>`.

### Evaluation endpoints
| Method & path | Who | Notes |
|---|---|---|
| `POST /api/eval/actors` | public (flag) | Returns `{riders:[{id,token,capacity}], restaurants:[{id,token}], customers:[{id,token}]}` (restaurants/customers also include `location`) |
| `POST /api/orders` | customer | Header `Idempotency-Key`. Body `{restaurant_id, items:[{name,quantity,price}], total?, delivery_location?}` → `201 {id,status,total,...}` |
| `GET /api/orders/:id` | customer/restaurant/rider/admin (participants) | Order + `eta` + `rider_location` |
| `POST /api/orders/:id/status` | role-dependent | Body `{status}` → updated order. 402 unpaid, 409 illegal |
| `GET /api/orders/:id/track` | participants | **SSE**; `?token=` or Bearer; `Accept: application/json` → one-shot snapshot |
| `POST /api/riders/:id/location` | rider (self) | `{lat,lng}` |
| `GET /api/riders/:id/offers` | rider (self) | `{offers:[{offer_id,order_id,expires_at,...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | rider (self) | `200 {offer_id,order_id,status:"ACCEPTED",order}` or 409 (`OFFER_EXPIRED`, `RIDER_AT_CAPACITY`, `ORDER_ALREADY_ASSIGNED`, …) |
| `POST /api/payments/webhook` | HMAC | See below |
| `POST /api/support/ask` | customer/admin | `{question, order_id?}` → `{answer, source, data, delay_classification}` |
| `GET /docs` | public | Swagger UI |

Extras: `POST /api/auth/{register,login}`, `GET /api/auth/me`, `GET /api/orders`, `GET /api/riders/nearest`, `GET /api/support/delay-report` (admin), `GET /health`, `GET /health/ready`.

### End-to-end walkthrough (bash; PowerShell equivalents below)
```bash
B=http://localhost:3000
A=$(curl -s -X POST $B/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":13.0827,"lng":80.2707},"rider_capacity":2}')
CT=$(echo $A | jq -r .customers[0].token);  RT=$(echo $A | jq -r .restaurants[0].token)
RID=$(echo $A | jq -r .riders[0].id);       RTK=$(echo $A | jq -r .riders[0].token); REST=$(echo $A | jq -r .restaurants[0].id)

# rider comes online (put them within ~5 km of the restaurant: use the restaurant's `location` from the eval response)
curl -s -X POST $B/api/riders/$RID/location -H "authorization: Bearer $RTK" -H 'content-type: application/json' -d '{"lat":13.09,"lng":80.27}'

# place order (idempotent) -> pay via signed webhook -> restaurant accepts
O=$(curl -s -X POST $B/api/orders -H "authorization: Bearer $CT" -H 'Idempotency-Key: demo-1' -H 'content-type: application/json' \
  -d "{\"restaurant_id\":\"$REST\",\"items\":[{\"name\":\"Biryani\",\"quantity\":1,\"price\":500}]}"); OID=$(echo $O | jq -r .id)
BODY="{\"id\":\"event_123\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$OID\",\"amount\":500}}"
T=$(date +%s); SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac 'whsec_aiopen_r2_test' -hex | awk '{print $2}')
curl -s -X POST $B/api/payments/webhook -H 'content-type: application/json' -H "X-Signature: t=$T,v1=$SIG" -d "$BODY"
curl -s -X POST $B/api/orders/$OID/status -H "authorization: Bearer $RT" -H 'content-type: application/json' -d '{"status":"ACCEPTED"}'

# worker offers it to the rider; rider accepts
curl -s $B/api/riders/$RID/offers -H "authorization: Bearer $RTK"
# curl -s -X POST $B/api/riders/$RID/offers/<offer_id>/accept -H "authorization: Bearer $RTK"

# live tracking (leave running, then ping the rider again / change status in another terminal)
curl -N "$B/api/orders/$OID/track" -H "authorization: Bearer $CT"
# support
curl -s -X POST $B/api/support/ask -H "authorization: Bearer $CT" -H 'content-type: application/json' -d "{\"question\":\"where is my order?\",\"order_id\":\"$OID\"}"
```

PowerShell: sign and send a webhook
```powershell
$secret = "whsec_aiopen_r2_test"
$body   = '{"id":"event_123","type":"payment.succeeded","data":{"order_id":"<ORDER_ID>","amount":500}}'
$t      = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$h      = New-Object System.Security.Cryptography.HMACSHA256 (,[Text.Encoding]::UTF8.GetBytes($secret))
$sig    = ($h.ComputeHash([Text.Encoding]::UTF8.GetBytes("$t.$body")) | ForEach-Object { $_.ToString("x2") }) -join ""
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/payments/webhook -ContentType "application/json" `
  -Headers @{ "X-Signature" = "t=$t,v1=$sig" } -Body $body
```
> The signature is over the **exact bytes sent** — don't let a client re-serialise the JSON after signing.

PowerShell: create actors
```powershell
$a = Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/actors -ContentType "application/json" `
     -Body '{"riders":10,"restaurants":5,"customers":10,"near":{"lat":13.0827,"lng":80.2707},"rider_capacity":2}'
$a.riders[0]
```

### Order state machine
`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus `CANCELLED`.
* `ACCEPTED`/`READY`: owning restaurant (or admin). `ACCEPTED` requires `payment_status = PAID` (else **402**).
* `PICKED_UP`/`DELIVERED`: the **assigned rider** (or admin).
* Cancel: customer while `PLACED`/`ACCEPTED`; restaurant up to `READY`; admin until `DELIVERED`. Nobody after `DELIVERED`/`CANCELLED`. Paid + cancelled ⇒ `refund_required: true` (no refund processing is implemented).
* Dispatch starts when an order becomes `ACCEPTED`.

---

## Tests & simulator
```bash
docker compose up -d mongo redis      # tests need real MongoDB and Redis >= 6.2 (or Memurai on Windows)
npm run typecheck
npm test                              # Uses Mongo db "tomato_live_test" and Redis DB 15 (flushed!)
```
Override with `MONGODB_URI` / `REDIS_URL` env vars if needed. **Never point tests at a database you care about** — they wipe it.

Simulator (against a running server with `ENABLE_EVAL_ENDPOINTS=true`):
```powershell
$env:BASE_URL = "http://localhost:3000"; npm run simulate     # defaults: 200 orders, 100 riders, capacity 2
```
Tunables: `ORDERS RIDERS RESTAURANTS CUSTOMERS CAPACITY ARRIVAL_SECONDS SIM_SPEED_KMH PING_MS TIMEOUT_S`. Exit code 0 only if all orders were delivered and every invariant held.

---

## Deployment
The app is a single Docker image (`Dockerfile`) needing **MongoDB** and **Redis ≥ 6.2**. Nothing has been deployed by the author of this repo; there is **no live URL**.

Suggested free-tier path (untested):
1. **MongoDB Atlas** M0 → copy the connection string.
2. **Redis**: Render Key Value / Railway Redis / Redis Cloud — set `maxmemory-policy noeviction`. Use the `rediss://` URL if TLS.
3. **Render** → New Web Service from the GitHub repo (Docker). Or use `render.yaml` as a Blueprint. Set env: `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ENABLE_EVAL_ENDPOINTS=true`, `TRUST_PROXY=1`, `NODE_ENV=production`.
4. Verify: `GET <url>/health/ready` → `200`, `GET <url>/docs`, then run `BASE_URL=<url> npm run simulate`.

Notes: SSE needs a proxy that doesn't buffer (we send `X-Accel-Buffering: no`); free tiers that sleep will drop SSE streams and delay BullMQ delayed jobs — use an always-on instance for evaluation.

Scaling: `RUN_WORKERS=false` on API replicas and `npm run worker` as a separate process. SSE fan-out already goes through Redis pub/sub, so any replica can serve any stream.

---

## Project layout
```
tomato-live/
├── src/
│   ├── config/index.ts            env parsing (Zod), typed config
│   ├── infra/                     logger (pino), mongo, redis clients
│   ├── common/                    errors, validation helpers, geo math
│   ├── middleware/                auth (JWT/RBAC), rate limit, error handler
│   ├── models/                    user, order, offer, paymentEvent, supportInteraction (+indexes)
│   ├── modules/
│   │   ├── auth/  orders/ (service, state machine, routes)
│   │   ├── riders/ (location=Redis GEO, offers/accept)
│   │   ├── dispatch/ (queue, service, BullMQ worker)
│   │   ├── tracking/ (SSE hub, ETA, snapshot)
│   │   ├── payments/ (HMAC verify, idempotent processing)
│   │   ├── support/ (tools, delay classifier, LLM adapters, fallback)
│   │   ├── eval/  health/
│   ├── docs/openapi.ts            Swagger spec
│   ├── app.ts  server.ts  worker.ts
├── scripts/ simulator.ts seed.ts
├── tests/  (vitest + supertest, real Mongo/Redis)
├── Dockerfile docker-compose.yml render.yaml .env.example
└── README.md ARCHITECTURE.md AI_USAGE.md TEST_RESULTS.md
```

## Assumptions (where the brief was silent)
These are my interpretations; adjust if the evaluator's contract differs.
1. **`POST /api/orders` body**: `{restaurant_id, items?, total?, delivery_location?}` (camelCase aliases accepted). Needs `items` and/or `total`; if both and items are priced they must agree. `delivery_location` defaults to the customer's saved location (eval customers have one). `total` is trusted otherwise — there is no menu/pricing service.
2. **`POST /api/orders/:id/status` body**: `{status: "ACCEPTED"}`; case-insensitive.
3. **Who moves which status** (see state machine above). `PICKED_UP`/`DELIVERED` by a rider who isn't assigned → 403.
4. **Dispatch trigger** = order reaches `ACCEPTED` (so a rider can head to the kitchen while food is prepared).
5. **Webhook `amount`** must equal the order `total` (same unit) else `422 AMOUNT_MISMATCH`. Unknown order → 404 (not stored, provider may retry).
6. **Late acceptance** (after 30 s) → `409 OFFER_EXPIRED`, never a silent success.
7. **Capacity counts accepted, active orders** (`ACCEPTED`/`READY`/`PICKED_UP`), not pending offers. Consequence: a nearby rider can hold several pending offers and some accepts will return `RIDER_AT_CAPACITY` (≈1,000 such harmless rejections in the 200-order simulation).
8. `Idempotency-Key` is optional by default (`IDEMPOTENCY_KEY_REQUIRED=true` to enforce). Replays return the original `201` plus `Idempotent-Replayed: true`.
9. `/api/support/ask` requires a customer/admin JWT (order data is private).

## Not verified / needs manual check
* ❌ **No public deployment was made**; Render/Atlas/Redis-cloud steps are untested instructions.
* ❌ **Real LLM providers** (OpenAI-compatible and Anthropic adapters) were only tested against local *fake* servers that implement the wire format. Verify with a real key and set `AI_MODEL` explicitly.
* ❌ **Docker image build / `docker compose`** were not executed locally (Docker Desktop is not installed on this Windows machine).
* ❌ Not tested: multiple API instances behind a load balancer (Redis pub/sub design should support it), MongoDB Atlas/TLS Redis connectivity, Redis restarts mid-run, browser `EventSource`, `npm audit` vulnerability triage.
* Verified locally on Windows (`Node v24.14.1`, `MongoDB 8.x`, `Memurai Developer 4.1.2 / Redis 7.2.5`) and in the prior author's Linux sandbox (`Node 22.24`, `MongoDB 8.0.40`, `Redis 7.0.15`).
* The rate limiter is in-memory per instance (not shared across replicas).

## Publishing to GitHub
```powershell
git init -b main
git add .
git status                      # confirm no .env / node_modules
git commit -m "Tomato Live backend"
# create an EMPTY public repo on github.com first (no README), then:
git remote add origin https://github.com/<your-username>/tomato-live.git
git push -u origin main
# or with GitHub CLI:  gh repo create tomato-live --public --source . --remote origin --push
```
