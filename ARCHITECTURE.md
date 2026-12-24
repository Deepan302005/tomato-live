# Tomato Live — Architecture

## 1. System diagram

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app<br/>REST + SSE]
    Rd[Rider app<br/>GPS pings, offers]
    Rs[Restaurant app]
    PSP[Payment provider<br/>signed webhook]
  end

  subgraph API["API process (Express, N replicas)"]
    MW[helmet · cors · pino-http · rate-limit · JWT/RBAC · Zod]
    ORD[Orders + state machine]
    RID[Riders: location, offers, accept]
    PAY[Payments webhook<br/>raw body + HMAC]
    TRK[SSE hub + ETA]
    SUP[AI support + tools]
    W[BullMQ Worker<br/>in-process or separate]
  end

  M[(MongoDB<br/>users · orders · offers<br/>paymentevents · support)]
  R[(Redis<br/>GEO + liveness ZSET<br/>BullMQ queues<br/>pub/sub track:*)]
  LLM[[LLM provider<br/>optional]]

  C & Rd & Rs --> MW --> ORD & RID & TRK & SUP
  PSP --> PAY
  ORD & RID & PAY & SUP --> M
  RID -- GEOADD / GEOSEARCH --> R
  ORD -- enqueue dispatch-order --> R
  W -- dequeue --> R
  W -- offers / assignment --> M
  W -- nearest riders --> R
  RID & ORD -- publish track:orderId --> R
  R -- psubscribe track:* --> TRK
  TRK -- text/event-stream --> C
  SUP -. tool-calling, 8 s timeout .-> LLM
```

**Source of truth:** MongoDB for everything durable (orders, offers, payments). Redis holds *ephemeral/derived* state only
(rider positions, liveness, job queue, event fan-out). Losing Redis loses live positions and queued jobs, never orders;
a sweeper re-creates lost jobs (§5).

## 2. Data models (MongoDB)

| Collection | Key fields | Indexes (purpose) |
|---|---|---|
| `users` | `role` (customer/restaurant/rider/admin), `email`, `passwordHash`, `capacity` (rider), `location` (restaurant pickup / customer default drop) | `email` unique; `role` |
| `orders` | `customerId, restaurantId, items[], total, status, history[], pickup, dropoff, paymentStatus, refundRequired, idempotencyKey+requestHash, **riderId, riderSlot**, `currentOffer{offerId,riderId,expiresAt}`, `dispatchStatus/Attempts/HeartbeatAt`, `promisedAt`, per-status timestamps | **`uniq_customer_idem_key`** unique partial `(customerId, idempotencyKey)` · **`uniq_rider_slot`** unique partial `(riderId, riderSlot)` · `(customerId, createdAt)` · `(restaurantId, status, createdAt)` · `(status, dispatchStatus, dispatchHeartbeatAt)` (sweeper) · `currentOffer.expiresAt` sparse |
| `offers` | `orderId, riderId, status (PENDING/ACCEPTED/EXPIRED/CANCELLED), expiresAt, expiredAt, distanceKm` | **`uniq_pending_order_rider`** partial unique `(orderId, riderId)` where `status = 'PENDING'` (at most 1 pending offer per rider/order while preserving `EXPIRED` audit rows) · `idx_offer_order_rider_history` `(orderId, riderId, createdAt)` · `(riderId, status, expiresAt)` (offer inbox) |
| `paymentevents` | `eventId, type, orderId, amount, state (PROCESSING/PROCESSED/REJECTED), outcome, httpStatus` | `eventId` **unique** (webhook idempotency) |
| `supportinteractions` | `userId, orderId, question, intent, source, delayReason, isLate` | `(delayReason, createdAt)` (ops report) · `(userId, createdAt)` |

Redis keys: `riders:geo` (GEO/ZSET lng/lat per rider) · `riders:seen` (ZSET rider → last ping ms) · `track:<orderId>` (pub/sub channel) · BullMQ keys under `bull:dispatch:*`.

### Order state machine
```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant (requires PAID)
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer / restaurant / admin
  ACCEPTED --> CANCELLED: customer / restaurant / admin
  READY --> CANCELLED: restaurant / admin
  PICKED_UP --> CANCELLED: admin only
  DELIVERED --> [*]
  CANCELLED --> [*]
```
Every transition is a single `findOneAndUpdate` filtered on the *expected current status* (compare-and-set), so two racing transitions cannot both succeed; the loser gets `409 STATE_CHANGED`.

## 3. Dispatch workflow

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant API
  participant Q as BullMQ (Redis)
  participant W as Worker
  participant DB as MongoDB
  participant G as Redis GEO
  participant Rider

  R->>API: POST /orders/:id/status ACCEPTED
  API->>DB: CAS PLACED→ACCEPTED (needs PAID)
  API->>Q: add dispatch-order(orderId)  — HTTP request ends here
  Q->>W: dispatch-order
  W->>G: GEOSEARCH pickup, radius ASC, filter online (<60 s)
  W->>DB: drop already-offered riders and riders at capacity
  W->>DB: INSERT offer (unique orderId+riderId)
  W->>DB: CAS order.currentOffer (only if riderId=null and no live offer)
  W->>Q: add offer-expiry(offerId) delay=30 s
  Rider->>API: GET /riders/:id/offers
  alt accepts in time
    Rider->>API: POST …/accept
    API->>DB: ONE atomic CAS on the order (see §4)
  else no answer
    Q->>W: offer-expiry (t+30 s)
    W->>DB: CAS clear currentOffer (loses to a concurrent accept)
    W->>Q: dispatch-order → next nearest eligible rider
  end
```
* **Candidate priority & cooldown retry:** Riders who have never received an offer for the order (fresh, nearest first) are always tried before previously expired riders. Expired `Offer` rows remain `EXPIRED` (never reused or deleted, so old `offer_id`s remain rejected with `409 OFFER_EXPIRED`). After `OFFER_COOLDOWN_SECONDS` (default `60 s`) and below `MAX_OFFERS_PER_RIDER` (default `3`), a rider may receive a **new** `Offer` document (`new offer_id`) if no fresh rider is eligible.
* No eligible rider ⇒ re-queue every `DISPATCH_RETRY_DELAY_MS` up to `DISPATCH_MAX_ATTEMPTS`, then `dispatch_status = FAILED`.
* **Index migration:** `ensureIndexes()` runs `migrateOfferIndexes()` at startup to drop the legacy full-unique `offers.orderId_1_riderId_1` index if present before creating `uniq_pending_order_rider`. You can also run `npm run migrate:indexes` ahead of a rolling deploy.
* Cancellation clears `currentOffer` and cancels pending offers; late workers see a non-dispatchable order and stop.
* **Sweeper** (repeatable job every 15 s): removes stale riders from Redis, runs expiry for offers whose timer job was lost, and re-enqueues orders stuck in `SEARCHING` (covers crash between "order accepted" and "job enqueued").

## 4. Concurrency strategy

Principle: **the database decides, jobs and API calls only propose.** There are no transactions, locks or in-memory state; each invariant is enforced by one atomic single-document update or one unique index.

| Invariant | Mechanism |
|---|---|
| An order is never assigned to two riders | Accept = one `findOneAndUpdate` on the *order*: `{_id, riderId:null, status∈{ACCEPTED,READY}, currentOffer.offerId==offer, currentOffer.expiresAt>now}` → `$set riderId, riderSlot, currentOffer:null`. Only one concurrent caller can match `riderId:null`. Tested with forged competing offers (1 winner of 4). |
| At most one outstanding offer per order | Partial unique index `uniq_pending_order_rider` prevents two `PENDING` offers per `(orderId, riderId)`, and offer creation is followed by a CAS on `order.currentOffer` (`null` or expired). If a concurrent dispatch job loses the CAS (`lost_race`), its unclaimed `Offer` row is deleted immediately so backup riders remain eligible for future attempts. Concurrent dispatch jobs: 12 parallel `processDispatch` calls (both initial and post-cooldown retry) + 2 competing BullMQ `Worker` instances → exactly 1 `offered`. |
| A rider never exceeds capacity | Each active order occupies a **slot** `riderSlot ∈ [0, capacity)`; unique partial index `(riderId, riderSlot)` makes a 3rd concurrent claim fail with `E11000`. Accept tries slots 0…cap-1; all taken ⇒ `409 RIDER_AT_CAPACITY` (offer stays pending so the rider can retry before expiry). Slot is `$unset` atomically with `DELIVERED`/`CANCELLED`. No counter ⇒ nothing to drift or reconcile. |
| Late acceptance is safe | Expiry is part of the accept predicate (`expiresAt > now` evaluated by MongoDB), so a delayed/lost timer job cannot make an expired offer acceptable. Verified by freezing the queue. |
| Expiry vs. accept race | Expiry clears `currentOffer` only if `riderId:null` — it loses to a concurrent accept; it then leaves the (accepted) offer untouched. |
| Duplicate accept requests | Already-`ACCEPTED` offer ⇒ idempotent `200` (header `Idempotent-Replayed`). 15 parallel accepts ⇒ 1 assignment. |
| Duplicate order creation | Unique partial index `(customerId, idempotencyKey)` + request hash. 20 parallel creates ⇒ 1 order; different body ⇒ `409`. |
| Duplicate webhook | Unique `eventId` claimed by upsert; state change itself is idempotent (`paymentStatus != PAID` guard). 15 parallel deliveries ⇒ 1 applied. Stale `PROCESSING` claims (>30 s) are taken over. |
| Cancel vs. pay race | Payment update computes `refundRequired = (status == CANCELLED)` atomically; cancel flags `refundRequired` if already PAID — either order ends consistent. |

Crash safety: every step is idempotent and re-runnable; partial states (orphan `PENDING` offer row, missing job) are either invisible (inbox joins on `order.currentOffer`) or healed by the sweeper.

## 5. Real-time tracking & ETA
* `POST /riders/:id/location` → `GEOADD` + `ZADD riders:seen` (one `MULTI`), then publishes a `location` event for each of the rider's active orders (found through the `(riderId, riderSlot)` index) with a freshly computed ETA.
* Liveness is evaluated **at read time** (`seen ≥ now-60 s`), so a rider disappears from every query exactly 60 s after the last ping; the sweeper only reclaims memory.
* SSE endpoint authenticates (Bearer or `?token=`), authorises (customer/restaurant/assigned rider/admin), sends a `snapshot`, then relays events from **one Redis `PSUBSCRIBE track:*`** per process, so replicas are interchangeable. Heartbeat comment every 15 s; `end` event + close on terminal status; `shutdown` event on SIGTERM.
* **ETA** (`tracking/eta.ts`, pure function): haversine × road factor ÷ average speed. Before pickup: `max(remaining prep, rider→restaurant) + restaurant→customer`; after pickup: `rider→customer`. Recomputed on every ping and status change.

## 6. Payments
`express.raw()` is mounted on the webhook route *before* `express.json()`, so the HMAC is computed over the exact received bytes (`HMAC-SHA256(secret, "<t>.<raw body>")`). Order of checks: header present/parsable → MAC (timing-safe, all configured secrets) → timestamp tolerance (after MAC, so the clock window can't be probed) → JSON/Zod → order lookup → event-id claim → amount check → state change.

## 7. AI support
Tools (`get_order_status`, `get_rider_location`, `get_delay_analysis`) read MongoDB/Redis; **ownership and the order id are enforced server-side** (the model cannot read another order by changing arguments). If the model answers without calling any tool, or the provider errors/times out (8 s) or has no key, a **deterministic template** built from the same facts is returned. Every response also contains the authoritative `data` block and an ops-oriented `delay_classification` (rule-based: reason code, owner, evidence), persisted for `/api/support/delay-report`. Limitation: the LLM's *wording* is not machine-verified against the facts; `data` is the contractually reliable part.

## 8. Cross-cutting
Zod-validated env; uniform error envelope with `request_id` (`X-Request-Id`); pino JSON logs (auth/signature headers redacted); rate limiting per verified user id / IP (webhook & eval outside the limiter); `helmet`, CORS; `/health` + `/health/ready`; graceful shutdown (stop listening → close SSE → drain BullMQ worker → close queue → Mongo/Redis).

## 9. Trade-offs & known limitations
1. **Pending offers don't reserve capacity.** Simple and deadlock-free, but a popular rider can receive more pending offers than slots; surplus accepts return `RIDER_AT_CAPACITY` (≈1,000 in the 200-order run). Alternative: count live offers during eligibility (fewer wasted offers, but also fewer visible offers per rider).
2. **Sequential offers (one rider at a time)** per the brief: worst-case latency = 30 s × riders tried. Parallel/batched offers would be faster but violate "offer to the next rider".
3. **Mongo-time vs app-time:** expiry compares against the API server's clock; multi-instance deployments need NTP-synced hosts (skew of seconds shifts expiry by seconds).
4. **BullMQ delayed jobs** may fire slightly late; correctness doesn't depend on it (see §4) but the *next* offer is delayed accordingly.
5. **In-memory rate limiter** (per replica). Use `rate-limit-redis` for a global limit.
6. **SSE auth is checked at connect**; a token that expires mid-stream isn't revoked until reconnect.
7. **Client-asserted `total`** (no catalog service); cross-checked against item prices when present.
8. **No pickup-proximity validation**, no refund execution, no payout logic, no rider "reject" endpoint (ignoring the offer = rejection).
9. **Redis GEO precision** ≈ 0.6 m; fine for dispatch.
10. Mongoose models auto-create indexes at boot (`ensureIndexes()` awaits them). For large production datasets, create indexes via migrations instead.
