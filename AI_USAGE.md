# AI Usage Disclosure

## Development
* **Tool:** Claude (Anthropic), used as an AI coding agent in a single chat session with a sandboxed Linux shell
  (Node 22, a locally installed MongoDB 8.0.40 and Redis 7.0.15). The brief was supplied by the repository owner.
* **What the AI did:** designed the architecture, wrote essentially all source, tests, simulator, Docker/deploy files and
  documentation, ran type-checks / tests / the simulator, and fixed the defects those revealed.
* **What the AI did *not* do:** deploy anything, run Docker or Windows PowerShell, call any real LLM provider, or
  have its output reviewed by a human before this file was written.
* **Human involvement so far:** the owner provided requirements only. **[Owner: add your own review notes, changes and
  verification here before submitting — an unreviewed AI-written repository should not be presented as your own review.]**

## Verification of AI-written code (what is actually evidence)
* 68 automated tests against **real** MongoDB/Redis/BullMQ (not mocks) — see `TEST_RESULTS.md`.
* A 200-order / 100-rider simulation against the compiled production build, followed by direct database invariant queries.
* Manual graceful-shutdown test with a live SSE client.

## Defects the AI introduced and caught while testing (honest log)
1. Pinned TypeScript to 5.9 after the unpinned install resolved to a very new major (compatibility risk).
2. Requesting status `PLACED` returned `403` instead of `409 ILLEGAL_TRANSITION` — found by a test, fixed in `stateMachine.ts`.
3. Test-authoring mistakes (wrong actor index; exact-equality on Redis-GEO-quantised coordinates) — fixed in tests, not in the product code.
4. Initial simulator invariant ("max active at end") was vacuous; replaced with sampling *during* the run.
5. Background DB processes were killed between tool calls, which caused one spurious all-red test run; resolved with a restart helper (environment issue, not product code).

## Continuation Audit, Fixes & Windows Verification
* **Tool:** Antigravity IDE coding agent continuing the imported Claude-generated repository on Windows (`Node v24.14.1`, local `MongoDB 8.x`, `Memurai Developer 4.1.2 / Redis 7.2.5`).
* **Audit & fixes made:**
  1. **Concurrent dispatch race (`src/modules/dispatch/dispatch.service.ts`):** When a losing dispatch worker failed the `currentOffer` CAS (`lost_race`), it previously marked its unexposed `Offer` as `CANCELLED`, which permanently blocked that backup rider via the unique `(orderId, riderId)` index. Changed to `Offer.deleteOne` so backup riders remain eligible.
  2. **SSE connection cleanup (`src/modules/tracking/hub.ts`, `tracking.routes.ts`):** Added `res.on('close', remove)` alongside `req.on('close', remove)`, made cleanup idempotent, and cleared heartbeats/client entries immediately when emitting terminal `end` events.
  3. **Error envelope & webhook schema (`src/middleware/rateLimit.ts`, `payments.routes.ts`, `payments.service.ts`):** Added `request_id` to `429` rate-limit responses and replayed `422` webhook rejections; made `data.amount` optional for non-`payment.succeeded` webhook events (e.g., `payment.failed`).
  4. **Deployment & LLM defaults (`render.yaml`, `src/modules/support/llm/index.ts`, `src/modules/riders/location.service.ts`):** Updated `render.yaml` from deprecated `type: redis` to `type: keyvalue`; updated default Anthropic model string to `claude-3-5-haiku-latest`; widened `GEOSEARCH` over-fetch window in `nearestRiders`.
  5. **Additional concurrency & lifecycle tests (`tests/dispatch.test.ts`, `tests/payments.test.ts`, `tests/tracking.test.ts`):** Added a 2-worker BullMQ race test, verified backup riders are not burned on `lost_race`, added cancellation slot-freeing test, and added `payment.failed` without `amount` + replayed `request_id` checks.
* **Verified on Windows after all edits:** `npm ci`, `npm run typecheck`, `npm run build`, `npm test` (70/70 passed), `npm run seed`, and a 50-order / 35-rider `npm run simulate` run against `node dist/server.js` (50/50 delivered, 0 5xx).
* **Still unverified:** Docker build/`docker compose`, live Render/Atlas/Key Value deployment, real OpenAI/Anthropic API calls.

## AI inside the product (M7)
* `POST /api/support/ask` can call an external LLM (OpenAI-compatible or Anthropic API) with **function/tool calling**;
  tools read real order records and enforce ownership server-side.
* Guardrails: system prompt forbids guessing; answers produced **without** a tool call are discarded; provider errors,
  timeouts (default 8 s) or a missing key trigger a deterministic, DB-only fallback; API keys come only from environment
  variables and are never logged or returned (tested).
* **Not verified:** behaviour with a *real* provider. Adapters were tested against local fake servers implementing each
  wire format. The default model names are unverified guesses — set `AI_MODEL`.
* Delay classification is rule-based (no LLM) so it is deterministic and auditable.
* Free-text from users (item names) is deliberately excluded from tool output to reduce prompt-injection surface.
