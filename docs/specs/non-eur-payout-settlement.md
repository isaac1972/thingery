# Spec: Non-EUR payouts on an EUR-settling platform (settlement-currency transfers)

- **Status:** Accepted and implemented (Security review APPROVE, 2026-12-02; conditions F1–F5 and notes N1–N3 are carried by the landed shape; the review trail is cited in ADR 0003, Amendment 3)
- **Date:** 2026-12-02
- **Author:** Architect
- **Decision:** the seller payout moves in the charge's **settlement currency** for the amount Stripe actually settled. The guard verifies **presentment exactness** against the immutable order row and a **structural settlement binding** (the balance transaction must name the charge). This replaces the old balance-transaction-equality invariant (the R1 hardening, see ADR 0003), which made every cross-currency payout fail closed forever. Same-currency payouts are byte-identical to the pre-change behavior.

## Problem

A platform account whose Stripe settlement currency differs from a listing's currency (the flagship: EUR-settling platform, non-EUR listings) could never pay out non-EUR orders. `sellerNetTransfer` (`src/stripe.ts`) required the charge's balance transaction to equal the charge in **both** currency and amount (`bt.currency === order.currency && bt.amount === chargeTotal`). A GBP charge on an EUR-settling platform produces a balance transaction in **EUR** — Stripe converts at charge time; fee included — so the equality can never hold and every payout attempt throws `payout_charge_mismatch`. The order wedges in `payout_pending` with `payout_attempt_failed` events on every sweep.

Downstream, `REVIEW_ELIGIBLE_STATUSES` (`src/reviews.ts`) requires `paid_out`, so non-EUR volume could never produce reviews. An order that cannot pay out is not a sellable product.

## Context

- **Money model (ADR 0003, Amendment 2):** the seller receives the full gross payout base (`payoutBaseCents` = item + flat shipping; quote-mode label line excluded from the payout); the platform absorbs the Stripe processing fee. There is no fee split between charge and payout.
- **Charge binding (A5):** every payout transfer uses `source_transaction: charge.id` — the transfer is tied to the buyer's charge, not the platform's available balance. The guard must fail closed on any unknown base.
- **Settlement mechanics:** charge currency = presentment; the platform account's settlement currency determines the balance transaction's currency and amount (converted at charge time). This is Stripe's normal behavior, not corruption.
- **Settle paths are amount-agnostic (verified):** after `createTransferForOrder` succeeds, `orders.transfer_id` is written and the order settles via `transfer.created/updated` webhook → `#20 transfer_paid → paid_out` (lookup by `transfer_id` only), or inline reconcile in `releaseWithReconcile` (also `transfer_id`-keyed, no amount assertions). Dispute-lost reversal (`#22l`, `src/reversal.ts`) calls `createReversal(transfer_id, {})` — full reversal, no amount parameter.
- **Retry machinery (unchanged):** sweep rule 4 retries `payout_pending AND transfer_id IS NULL` every sweep; failures append deduped `payout_attempt_failed` order events; rule 7 alerts stale `payout_pending`.

**Root cause:** the old invariant conflated two distinct properties — (1) *presentment exactness*: the buyer's charge is exactly this order's total in the order currency; (2) *settlement equality*: the balance transaction equals the charge. Cross-currency settlement legitimately breaks (2) while (1) holds. The old guard treated a normal FX settlement as corruption.

## Decision drivers

1. Fail closed on unknowns; never transfer against an unverified base.
2. No wrong money movement in any race; transfer params deterministic across retries.
3. Test mode ≡ live mode: one code path, no env branches, no flags on the money path.
4. EUR byte-identical: existing EUR orders produce identical transfer params and guard outcomes.
5. Expand-contract: additive schema only; no mutation of settled rows.
6. Simplicity: currency-agnostic by construction — no currency allowlists, no new configuration.

## Options considered

- **FX-converted acceptance with a tolerance band** — rejected: a band guesses Stripe's FX margin; too tight flakes, too loose accepts wrong-money settlements. Nondeterministic acceptance is exactly what fail-closed forbids.
- **Presentment-currency transfer with the guard moved to presentment level (option B)** — selected on design: exact presentment check, structural settlement binding, transfer params unchanged. **Superseded by evidence:** Stripe rejects a presentment-currency `source_transaction` transfer outright when settlement differs (probe outcome below), so B is unimplementable as-is. Its guard design survives in the landed shape.
- **Transfer from available balance in order currency (no `source_transaction`)** — rejected: loses the charge binding, introduces `balance_insufficient` timing failures, breaks reconcile-don't-recreate.
- **Do nothing / EUR-only listings** — rejected: kills the non-EUR product; a currency allowlist on payouts is product policy masquerading as money safety.

## Landed design (settlement-currency transfers)

### Guard — `sellerNetTransfer` (`src/stripe.ts`)

Steps 1–2 unchanged: retrieve the PaymentIntent with `expand: ["latest_charge.balance_transaction"]`; the expanded charge must be an object in `succeeded` state (else `payout_netting_unavailable`). Then:

1. `bt` = the expanded balance transaction; absent → `payout_netting_unavailable`.
2. `gross = payoutBaseCents(order)`; `chargeTotal = chargeTotalCents(order)`; `presentment = order.currency.toLowerCase()`.
3. **Presentment exactness:** `charge.currency === presentment && charge.amount === chargeTotal`, else `payout_charge_mismatch`. A manipulated charge or wrong total fails closed *before* any settlement math.
4. **Structural settlement binding:** if `bt.source` is present and differs from `charge.id` → `payout_charge_mismatch`. A balance transaction bound to another charge cannot prove the A5 binding. An absent/null `source` skips this check (presentment + settlement checks still hold).
5. **Settlement amount:**
   - Same-currency settlement (`bt.currency === presentment`): `bt.amount` must equal `chargeTotal` (error message byte-identical to the pre-change wording — parser stability, note N2); the seller receives the **full gross base** in the order currency, exactly as before. This is the universal path today; params are byte-identical to the pre-change snapshot.
   - FX settlement (`bt.currency !== presentment`): require `bt.amount ≥ 1` (sub-cent settlement, F1 → `payout_netting_unavailable`); the transfer amount is the **derived settlement share** `round(gross × bt.amount / chargeTotal)` in `bt.currency` — the pro-rata share of what the charge actually settled for. A degenerate round-to-0 fails closed (F5). One structured observability line is logged: `[payout] order <id>: FX settlement accepted bt=<amount> <currency> derived=<amount> for charge=<amount> <currency> (presentment verified exact)`.
6. `gross < 1` → `payout_netting_unavailable` (unchanged).

The `sellerNetTransfer` return shape becomes `{ amountCents, currency, sourceChargeId }` where `currency` is the settlement currency (equals `order.currency.toLowerCase()` in the same-currency case). Exported signatures are unchanged.

### Transfer construction — `createTransferForOrder`

`amount`/`currency` come from the guard (same-currency: gross / order currency, byte-identical; FX: derived share / `bt.currency`); `source_transaction = charge.id` and the `payout:{order_id}` idempotency key are unchanged. `ensureTransferable` still runs after netting, before the transfer.

### Determinism and idempotency (F3)

Under same-currency settlement, params depend only on the immutable order row and the charge identity. Under FX settlement they additionally depend on the settled balance transaction — fixed once the charge settles — so repeated attempts under `payout:{order_id}` carry identical params: replay returns the same transfer; drift can only produce `idempotency_error`, never a second or different transfer.

### Settle, reversal, refund paths — no change

Webhook settle by `transfer_id`, inline reconcile by `transfer_id`, `#22l` full reversal, and refund semantics are all amount-agnostic and untouched.

### Payout state machine — no new states or transitions

Entries into `payout_pending` (`#16` `dispute_window_elapsed`, `#17` `release_funds`, `#19` `admin_release`), the attempt path (inline or sweep rule 4 → guard → `transfers.create` → `transfer_id` persisted), success settle (`#20` → `paid_out`), failure (throw → stays `payout_pending`, `transfer_id` NULL, deduped `payout_attempt_failed`, sweep retry + rule-7 alert), and exit to `refunded` (`#22l`) are all unchanged. The change alters only the *acceptance predicate of an attempt*.

### Race analysis (no wrong money movement)

| Race | Outcome |
|---|---|
| Two payout callers concurrently (inline release + sweep rule 4) | Same idempotency key → Stripe returns the same transfer; both writers store the same `transfer_id`. One transfer, ever. |
| Guard re-read while funds settle | Charge and balance transaction are fixed at settlement; every attempt re-reads the same immutable values. |
| Dispute lost after payout (`#22l`) | Full reversal by `transfer_id`, amount-agnostic; debt model unchanged. |
| Refund after payout | Existing refund semantics unchanged; amounts computed from the order row as before. |
| Guard accepts a manipulated charge | Impossible to under-verify: amount + currency must match the order row exactly at presentment level; the balance transaction must name that charge; the derived amount is bounded by what the charge settled; Stripe bounds `source_transaction` transfers server-side. |

### Test/live parity

Single code path guarded by charge math only. No `STRIPE_*` env reads, no flags, no mode checks on the money path.

### Observability and parser stability (N2)

- The same-currency `payout_charge_mismatch` message shape is **stable** — byte-identical to the pre-change wording; tooling that parses payout failures keeps working.
- The FX path adds exactly one structured line per payout (`[payout] … FX settlement accepted …`); no other log surface changes.

## Probe — generic test-mode decision procedure

Executed once per settlement/presentment pair before relying on the FX path; run in **test mode** against the wedged test order, using its canonical `payout:{order_id}` idempotency key (a successful probe transfer **is** the order's real payout — the sweep's replay of the same key returns the same transfer):

1. `GET /v1/payment_intents/:id?expand[]=latest_charge.balance_transaction` → record `charge.amount/currency`, `balance_transaction.amount/currency`, and whether `balance_transaction.source === charge.id`.
2. **Presentment-currency attempt:** `POST /v1/transfers` `{amount: chargeTotal, currency: order.currency, destination: <seller account>, source_transaction: charge.id}` with the canonical key.
   - **201** → presentment-currency transfers are accepted (option B viable). The order settles normally.
   - **400 (currency constraint)** → settlement-currency transfer required (the landed design). A failed 400 does not consume the idempotency key, so the follow-up attempt with `{amount: bt.amount, currency: bt.currency}`, same key, is safe and settles the order live.
3. Record the `balance_transaction.source` observation either way — it decides whether the structural binding assertion is enforceable at the pinned API version.

**Recorded outcome (2026-12-02):** presentment-currency attempt → 400; settlement-currency attempt → 200; `bt.source` present and matching. The landed design is therefore the settlement-currency shape with the structural binding assertion active. Evidence trail: ADR 0003, Amendment 3.

## Security review record

**Verdict: APPROVE (2026-12-02), with conditions F1–F4 as PR-level requirements and notes N1–N3 — all carried by the landed shape.** Reviewed before implementation, against the pre-change tree; no blocking money-safety finding, no release veto. Residual risks accepted: cross-pair bound semantics (covered by fail-closed retry + rule-7 alerting), the pre-existing orphan-transfer crash window (unchanged), the FX spread cost (platform fee-pool cost, owner FYI).

- **F1 — regression tests for every new acceptance branch.** FX settlement with `bt.amount = 0` must throw; an absent `bt.source` field must NOT throw when the structural binding holds. Landed in the test matrix below.
- **F2 — probe hygiene.** (a) *Key poisoning:* after a successful probe, the implementation's params must stay byte-identical to the probe's so the app's idempotent replay cannot wedge on `idempotency_error`. (b) *Sequencing:* deploy inside Stripe's idempotency retention window, or use the documented fallback — replay after expiry fails closed (`amount_already_transferred`), the order stays `payout_pending`, and the operator writes the probe's transfer id onto the order row, letting reconcile settle it. Landed in the probe recipe; the reconcile fallback was exercised for real (probe-created transfer reconciled onto the wedged order; settlement via webhook redelivery).
- **F3 — scope the generalization claim.** "Any non-EUR listing currency works" is unproven across Stripe's per-pair bound semantics; claim only "proven for GBP→EUR at current rates; other pairs rely on fail-closed retry + rule-7 alerting." See Evidence scope below.
- **F4 — amend docs carrying the old invariant.** ADR 0003's R1 balance-transaction-equality framing and the deploy runbook's "cross-currency fails closed by design" paragraph were rewritten in the same PR as the code (ADR 0003, Amendment 3); this spec is the standing design record.
- **N1 — settlement actuals typed `payout_amount_cents BIGINT`, `payout_currency CHAR(3)`** (matching `orders.currency`). Adopted.
- **N2 — same-currency `payout_charge_mismatch` message shape stable** so alert/event parsers don't drift; only the FX path adds a new log line. Adopted (see Observability).
- **N3 — `bt.source === charge.id` assertion only if the probe shows the field present-and-matching**; an absent field must not spuriously throw. Adopted (probe confirmed present-and-matching; the assertion fires only when the field is present and differs).

**Evidence scope (F3):** the FX path is proven for GBP→EUR at current rates. Other settlement/presentment pairs rely on the same fail-closed retry + rule-7 alerting until proven per pair; the design is not generalized beyond that evidence. A pair that behaves differently fails closed the same way the old invariant did — wedged in `payout_pending`, alerted, no wrong money movement.

## Test matrix

1. EUR order, exact BT → passes; `transfers.create` params snapshot `{amount: gross, currency: eur, source_transaction}` — captured from the pre-change tree as the regression baseline; CI asserts byte-identical params.
2. EUR order, BT amount mismatch → `payout_charge_mismatch` (unchanged message).
3. GBP order + EUR FX BT → passes; params snapshot `{derived, eur, source_transaction}`.
4. GBP order + EUR BT but `charge.amount ≠ chargeTotal` → `payout_charge_mismatch`.
5. GBP order + EUR BT but `charge.currency ≠ order.currency` → `payout_charge_mismatch`.
6. Missing BT / non-succeeded charge / missing PI → unchanged `payout_netting_unavailable` throws.
7. Zero-base order → zero-base outcome, netting never invoked (unchanged).
8. FX edge cases: `bt.amount = 0` (F1) and degenerate round-to-0 (F5) → `payout_netting_unavailable`; derived amount is `≤ bt.amount` always.
9. Structural binding: `bt.source` bound to another charge → `payout_charge_mismatch`; absent `source` → settlement checks still enforce.

## Data model

Additive, nullable, expand-only (note N1): `orders.payout_amount_cents BIGINT NULL`, `orders.payout_currency CHAR(3)` — written together with `transfer_id` at the two payout write sites; NULL and untouched for all existing/settled rows (no backfill, no destructive step). Under FX settlement the transferred amount no longer equals `payoutBaseCents(order)`, so audit/reconciliation reads actuals from these columns. Surfacing them in `get_order` responses is deliberately out of scope (a later, separate change).

## Rollout, rollback, blast radius

- **Rollout:** shipped behind no flag; the guard change is atomic. Wedged non-EUR orders recover within one sweep interval after deploy.
- **Rollback:** redeploy the previous image. Orders already `paid_out` are correct final states (no reverse migration, no mutation of settled rows). Wedged orders return to the fail-closed retry state — safe, alerts resume.
- **Blast radius:** adopters — `sellerNetTransfer`/`createTransferForOrder` exported signatures unchanged; self-hosted non-EUR deployments gain working payouts (intended); MCP tool surface unchanged; registry listing unchanged; live sessions unaffected. `payout_charge_mismatch` parser stability preserved (N2).

## Open items

1. Surface `payout_amount_cents`/`payout_currency` in order reads (seller-visible payout currency under FX settlement) — a later PR, read-side only.
2. Currency pairs beyond GBP→EUR remain probe-unproven; the FX log line + stale-order alerting is the diagnosability path if one wedges.
3. Double-FX spread on the seller leg under FX settlement (settlement EUR → seller base, e.g. GBP) is a platform fee-pool cost, owner FYI; no code decision.

## Alternatives rejected (final state)

- Presentment-currency `source_transaction` transfer — rejected by Stripe (probe: 400).
- Paying the presentment base denominated in the settlement currency — rejected: transfers unbacked funds; overpays/underpays vs. what actually settled.
- Widening the FX path to all currency pairs by assumption — rejected: no evidence beyond GBP→EUR; scope discipline (F3).
- Currency allowlist on payouts — rejected: product policy masquerading as money safety; currency-agnostic guard covers every pair fail-closed.
