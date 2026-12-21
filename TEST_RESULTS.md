# Test Results

> Every result below is recorded directly from actual tool execution. Nothing is fabricated or extrapolated.

## 1. Windows Environment Verification (Current Session)
* **OS / Shell:** Windows (PowerShell 5.1)
* **Node.js / npm:** `v24.14.1` / `11.11.0`
* **MongoDB:** Local Windows MongoDB 8.x (`127.0.0.1:27017`)
* **Redis:** Memurai Developer `4.1.2` (`redis_version:7.2.5`, `--maxmemory-policy noeviction` on `127.0.0.1:6379`)
* **Docker:** Not installed in this Windows environment (`docker` / `wsl` unavailable)

### Build & Type Check
* `npm ci` → exit `0` (`244 packages`)
* `npm run typecheck` (`tsc --noEmit`) → exit `0`, no errors
* `npm run build` (`tsc -p tsconfig.build.json`) → exit `0`

### Automated Test Suite — `npm test`
```
 Test Files  7 passed (7)
      Tests  70 passed (70)
   Duration  51.35s
```
Breakdown:
* `tests/dispatch.test.ts` — **17 passed** (includes real BullMQ workers, 2 competing BullMQ `Worker` instances, 12 parallel `processDispatch` calls verifying backup riders are not burned, 4-rider competing accept race, 15x duplicate accept idempotency, capacity-2 with 6 concurrent accepts + `E11000` slot index test, cancellation freeing rider slot, and 24-order / 5-rider stress test)
* `tests/orders.test.ts` — **13 passed** (includes 20 concurrent same-key order creations → 1 order)
* `tests/payments.test.ts` — **11 passed** (includes raw-body HMAC, replay tolerance, 15 concurrent webhook deliveries → 1 applied, amount mismatch + replayed 422 `request_id`, `payment.failed` with and without `amount`)
* `tests/support.test.ts` — **9 passed** (deterministic DB fallback + fake OpenAI-compatible and Anthropic tool-calling servers)
* `tests/auth.test.ts` — **9 passed** (4 roles, JWT, RBAC, Zod envelope, `/health`, `/health/ready`, `/docs`, `/api/eval/actors`)
* `tests/tracking.test.ts` — **7 passed** (SSE auth, live location + shrinking ETA, multi-subscriber fan-out, terminal `end` close, pure ETA unit tests)
* `tests/locations.test.ts` — **4 passed** (Redis GEO ordering, radius filter, 60s offline detection, coordinate validation)

### Seed & Production Build Simulation on Windows (`node dist/server.js`)
* `npm run seed` → exit `0` (created/verified all 5 demo accounts in `mongodb://127.0.0.1:27017/tomato_live`)
* `GET /health/ready` → `200` (`{"status":"ready","checks":{"mongo":"ok","redis":"ok"},"sse_connections":0}`)
* `npm run simulate` (`ORDERS=50`, `RIDERS=35`, `RESTAURANTS=5`, `CUSTOMERS=20`, `CAPACITY=2`, `ARRIVAL_SECONDS=8`, `SIM_SPEED_KMH=600`, `TIMEOUT_S=180`) → **exit `0`**:
```json
{
  "base_url": "http://127.0.0.1:3105",
  "duration_seconds": 145,
  "config": {
    "orders": 50,
    "riders": 35,
    "rider_capacity": 2,
    "sim_speed_kmh": 600
  },
  "orders_created": 50,
  "final_statuses": {
    "DELIVERED": 50
  },
  "delivered": 50,
  "offers_accepted": 50,
  "accept_rejections": {
    "RIDER_AT_CAPACITY": 481
  },
  "gps_pings_sent": 4902,
  "http_requests": 12793,
  "http_5xx": 0,
  "idempotency_retries": {
    "sent": 5,
    "sameId": 5
  },
  "invariants": {
    "max_active_orders_observed_for_any_rider_during_run": 2,
    "capacity_respected": true,
    "picked_up_or_delivered_without_rider": 0,
    "no_5xx": true,
    "idempotent_retries_returned_same_order": true
  }
}
```
*(An earlier 50-order / 25-rider run with zero surplus capacity and `TIMEOUT_S=90` reached 43/50 delivered before timeout, and with `TIMEOUT_S=180` reached 49/50 delivered with 0 5xx and max capacity 2 — confirming 30s offer cascades when all riders are saturated.)*

---

## 2. Prior Author Baseline (Linux Sandbox, Before Continuation Fixes)
* Prior session ran on Node `v22.24.0`, MongoDB `8.0.40`, Redis `7.0.15` (68 tests passed, plus a 200-order / 100-rider simulation delivering 200/200 in 198s with 0 5xx, and a manual `SIGTERM` SSE shutdown check). Those 200-order numbers have not been re-run after the continuation patches. On Windows, the 50-order / 35-rider simulation passed before the final connection/worker-shutdown hardening edits, and `npm run typecheck`, `npm run build`, and all 70 Vitest tests passed after the final code edits.

---

## 3. Still Unverified / Needs Manual Check
* **Docker / `docker compose`**: `docker` is not installed in this Windows environment, so `Dockerfile` and `docker-compose.yml` have not been built or run locally.
* **Public deployment**: No live deployment to Render, MongoDB Atlas, or managed Redis/Key Value has been executed yet.
* **Real LLM providers**: `AI_PROVIDER=openai` and `AI_PROVIDER=anthropic` were verified only against local fake HTTP servers; live API calls with real credentials have not been tested.
* **Multi-replica API + separate worker process**: Running `RUN_WORKERS=false` on multiple API replicas behind a load balancer with `npm run worker` in a separate process is designed via Redis pub/sub and BullMQ (`dist/worker.js` compiles cleanly), but splitting them across separate OS processes behind a proxy has not been executed end-to-end.
* **Browser `EventSource` client & `SIGTERM` on Windows**: SSE was verified with Node `fetch` streaming in `tests/tracking.test.ts`; browser UI `EventSource` and Windows `SIGINT`/`SIGTERM` process shutdown were not manually re-tested in this session.
* **Rate-limit stress & `npm audit`**: `npm audit` reported **5 vulnerabilities (`2 moderate, 1 high, 2 critical`)** — `mongodb` driver advisories (`GHSA-qmhq-mh7j-xr7c`, `GHSA-77w5-j825-v4qm`, `GHSA-c5cf-gf4q-92vj` via `mongoose@8.x`), `semver` ReDoS (`GHSA-rfgr-cjwv-66j6` via `bullmq@5.x`), and `zod <4.6.6` (`GHSA-mrhx-c7xc-m3w5` via `zod@3.x`). All require breaking major upgrades (`mongoose@9`, `bullmq@6`, `zod@4`) and were left pinned for compatibility; mitigated by `BODY_LIMIT=100kb`, `.max(100)` array caps, and trusted `MONGODB_URI`.
