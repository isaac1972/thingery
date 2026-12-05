# Spec: rate-limit create_order per buyer account (quote-path abuse surface)

- **Status:** Implemented in this PR. **No protected path** touched (`db/schema.sql`, `src/tools.ts`, `src/auth.ts`, `src/routes.ts` untouched) — the tool handler, description, and error surface are byte-identical; the limiter lives inside the shared `createOrder` core. Rate limits are load-bearing per the repo conventions, so Security review + CEO sign-off are stated in the PR description.
- **Date:** 2026-12-05
- **Origin:** Security review of the pick-up-point purchase spec (2026-12-05), finding F3 (LOW severity / LOW exploitability, OWASP API #4 Unrestricted Resource Consumption) — non-blocking for that feature, independent of it. Every `create_order` call triggers a provider shipment creation (a live carrier quote probe) and a Stripe Checkout session, but only *purchase* was quota'd before this change (`MAX_LABELS_PER_SELLER_PER_DAY`, `src/fulfillment.ts`): the quote path had no per-buyer/per-token throttle.
- **Touches:** `src/order-flow.ts` (limiter + entry check + injectable param), `tests/order-create-ratelimit.test.ts` (new), `scripts/gen-tool-docs.ts` (orders reference intro — regenerated `docs-site/tools/orders.mdx`), this doc.

## Problem

An authenticated buyer can loop `create_order` and each call costs a Sendcloud/Shippo address validation (already separately capped per account/day), a live carrier shipment creation inside the quote path, one Stripe Checkout session, and several DB writes. Beyond cost, the unthrottled quote outcome is a **validity oracle**: `quote_failed` vs. a quoted label lets a caller probe point ids / addresses against carrier-side validation, and pushes junk input at the carrier account. Point ids and addresses are public data and no spend occurs, so severity is low — but the path sits on the named spam/abuse surface and deserved the same per-identity brake as every other expensive authenticated tool.

## Context

- The repo standardizes on the in-process token bucket `RateLimiter` (`src/rate-limit.ts`) with per-feature exported limiters (`addressWriteLimiter` 30/h, `addressVerificationLimiter` 20/day, `orderMessageLimiter` 20/h, `quoteShippingAllowed` 20/h). In-memory and per process matches the deployed single-instance posture (swap for Redis when federating, documented in `src/rate-limit.ts`).
- The existing abuse caps on the same path (`F8`, `src/order-flow.ts`) bound *state* (max 3 pending orders, 60-min reorder cooldown), not *rate*: they never fire while orders are being paid or cancelled in a tight loop, and both checks run after the item read. The quote probe fires before any cap matters.
- Calibration: `quote_shipping` — a strict read-only subset of the same quoting core — is capped at 20/h/account. `create_order` is strictly more expensive (live shipment + checkout session + writes), so it gets **10 per account per hour**, comfortably above any legitimate flow (each completed order also consumes at most one retry slot through the address-suggestion loop).

## Proposed design

- `ORDER_CREATE_PER_BUYER_PER_HOUR = 10` (named constant, not env — no knob is named by the review; same posture as the quote_shipping cap) and `orderCreateLimiter = new RateLimiter(ORDER_CREATE_PER_BUYER_PER_HOUR, 60 * 60_000)`, both exported from `src/order-flow.ts` for tests (`.reset()` convention).
- The check runs **first** in `createOrder`, before the DB pool is touched: no item read, no reservation, no provider call, no Stripe session on a rejected call. Bucket key: `createorder:acct:${input.buyerId}` — the resolved account id, so every authenticated surface (MCP buyer token `thg_`/`thgo_`, chat tool-loop) shares one bucket per identity. There is no unauthenticated path to this function (both callers require an account first).
- Rejection: `logSecurityEvent({ type: "rate_limit", route: "/mcp" }, { sellerId: <buyerId> })` (same event the order-message limiter emits) + `OrderFlowError("rate_limited", "Order creation limit reached (10 per hour per account). Try again later.")`. The MCP handler already maps `OrderFlowError` codes 1:1 onto tool-error codes, and the chat loop already renders `OrderFlowError.message` — so `rate_limited` surfaces with its name everywhere without touching `src/tools.ts` or `src/chat.ts`.
- Test seam: `createOrder(input, limiter = orderCreateLimiter)` — same injectable-default pattern as `sendOrderMessage(input, limiter = orderMessageLimiter)`; production callers pass nothing.
- Fail-closed semantics (the `src/fulfillment.ts` quota precedent): the slot is consumed before any validation, so a call that later fails (`not_found`, `self_order`, `item_unavailable`, suggested-address loop) has still spent one token — over-counting, never under-counting.

### Explicit state machine (authenticated call → outcome)

| Input | Response |
|---|---|
| calls 1–10/h per account | existing `createOrder` behavior — every code as before (`not_found`, `self_order`, `too_many_pending_orders`, `address_verification_suggested`, success, …) |
| call 11+/h per account | code `rate_limited`, no DB/provider/Stripe I/O, one `rate_limit` security event |
| token refill (continuous, 10/h) | calls allowed again; no penalty state, no hysteresis |
| unauthenticated caller | unchanged: rejected at the tool/auth layer (`unauthorized`) — never reaches `createOrder`, consumes nothing |

## API / MCP tool changes

None. The `create_order` tool signature, description, and handler in `src/tools.ts` are byte-identical; within the normal bucket the response shape is unchanged. The over-limit shape reuses the existing `{ error, code: "rate_limited" }` error envelope. Documented in the MCP reference (orders page intro, generated by `npm run docs:tools` — `scripts/gen-tool-docs.ts` is not a protected path).

## Data model changes

None (no migration; in-memory counter like the other v1 limiters).

## Test plan

New `tests/order-create-ratelimit.test.ts` (DB-backed, same harness as the address-verification suite; fresh seeded buyer per test so the shared module-global bucket starts empty):

- **Limit triggers:** 10 orders succeed, the 11th call (distinct active item, fresh bucket exhausted via a small injected limiter) throws `OrderFlowError` code `rate_limited`; exactly 10 order rows exist; the rejected call left no reservation and ran zero provider fetches.
- **Window resets:** with the bucket exhausted, a fresh `RateLimiter` instance (and, on a small limiter, continuous refill under a moved clock) allows order creation again.
- **Surfaces:** the registered `create_order` tool returns an `isError` result with code `rate_limited` when the default bucket is exhausted; the chat loop renders the message.
- **Unauthenticated/seller paths per spec:** tool call without an account → `unauthorized` and zero quota consumed; seller ordering their own item → `self_order` as before (the spent slot is the documented fail-closed over-count).
- Regression safety: the existing order suites seed a unique buyer per test (≤3 calls each), so no pre-existing test trips the shared default bucket; the one exception (`chat-order-tools.test.ts`, fixed seeded ids shared across its tests) resets the bucket in its `beforeEach` — same convention as its own per-test TRUNCATE.

## Rollout & rollback

Additive check on a non-protected module; no migration, no config, no env var (fixed 10/h like the sibling caps). Rollback = single-commit revert. Residual risk: a buyer placing more than 10 orders in an hour gets `rate_limited` with a named code and self-heals within the window — bounded by the F8 pending cap (3) in practice. The address-suggestion retry loop needs ≤2 calls per completed order and stays well inside the budget.

## Open questions

None. Limit value mirrors the accepted sibling caps; the review finding pre-accepted "a small per-identity counter with a named rejection code, consistent with the existing quota style".
