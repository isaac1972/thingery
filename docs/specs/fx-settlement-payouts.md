# Spec: Payouts under cross-currency (FX) settlement

- **Status:** Proposed (P2P launch, December 2026 — launch blocker for non-EUR volume)
- **Date:** 2026-12-02
- **Author:** Architect
- **Decision:** the seller payout transfer is issued in the **balance transaction's settlement currency** with the FX-converted payout base, and the payout-netting anti-manipulation invariant (the 2026-11 hardening, R1 — see `src/stripe.ts` comments) is checked in the **presentment currency** (the charge itself), where it is actually verifiable. A cross-currency balance transaction (charge in GBP, platform settles in EUR) is accepted as Stripe's settlement source of truth; a presentment mismatch still fails closed exactly as before.

## Problem

The platform's Stripe account settles in EUR. Any charge presented in another currency (today: GBP listings in TEST mode; any non-EUR currency generally) produces a balance transaction in the **settlement** currency with Stripe's FX conversion applied. `sellerNetTransfer` (`src/stripe.ts` payout-netting hardening, 2026-11) compares `bt.currency` against `order.currency` and `bt.amount` against `chargeTotalCents` — both comparisons are invalid across currencies — so every non-EUR order fails closed with:

```
payout_charge_mismatch: balance transaction 2277 eur ≠ charge 1899 gbp
```

Consequences (verified on prod TEST, 2026-12-02 GBP leg): GBP orders wedge in `payout_pending` (sweep rule 4 retries forever, rule-7 alerts spam), and because reviews are gated on order completion (`REVIEW_ELIGIBLE_STATUSES = ["completed","paid_out"]`, `src/reviews.ts`), **non-EUR orders can never reach reviews** — the list → pay → payout → review trade flow cannot complete for non-EUR. This blocks any non-EUR launch volume.

Verified prod-TEST data for the stuck order (charge `pi_3UiDVMLJcNkAlHEj0GabtO9z` / `ch_3UiDVMLJcNkAlHEj0iCWoDc9`, 2026-12-02):

| field | charge (presentment) | balance transaction (settlement) |
| --- | --- | --- |
| amount | 1899 | 2277 |
| currency | `gbp` | `eur` |
| fee | — | 143 |
| net | — | 2134 |
| exchange_rate | — | 1.1991 |
| status | succeeded, paid | pending (card funds; settles async — A5 already covers this) |

`bt.amount = round(charge.amount × bt.exchange_rate)` — the BT is Stripe's own integer-rounded conversion of exactly this charge. There is no independent way to re-derive Stripe's FX rate; the BT **is** the settlement source of truth.

## Context (repo @ a0524c0)

- One payout funnel: `createTransferForOrder` (`src/stripe.ts`), three call sites (`releaseFunds` src/fulfillment.ts #17, `attemptPayout` src/orders-sweep.ts rule 4, `releaseWithReconcile` src/routes.ts admin #19). All pass the full order row; none touch the transfer currency.
- `sellerNetTransfer` returns `{ amountCents, sourceChargeId }`; guards: R1 (`bt.currency === order.currency && bt.amount === chargeTotal`), R2 (expanded `latest_charge` is a succeeded charge object), gross ≥ 1. Fail-closed → `payout_pending` + sweep retry + rule-7 alert.
- `createTransferForOrder` sends `currency: order.currency.toLowerCase()` — under FX settlement this contradicts Stripe's `source_transaction` requirement (the transfer must be in the source BT's settlement currency; a GBP transfer against an EUR-settled charge would be rejected by Stripe even without our guard).
- Fee model (`docs/specs/platform-covered-stripe-fees.md`, ADR 0003 amendment 2): seller receives the full base (`payoutBaseCents` = item + flat shipping; label line excluded); platform absorbs `bt.fee`. Unchanged by this spec.
- Idempotency: `payout:{order_id}` Stripe key (F3). The BT is fixed at charge time (`bt.status: pending` still pins `amount`/`currency`), so FX-derived transfer params are deterministic across retries.
- Settlement side: `transfer.created`/`transfer.updated` webhooks → transition #20 key on `transfer.id` only (`src/webhooks-stripe.ts`); `releaseWithReconcile` reconciles by `transfer_id`. **All currency-agnostic — no changes needed downstream.**
- No order column stores transfer amount/currency (`db/schema.sql`: `transfer_id TEXT` only) — nothing recorded can become stale or mislabeled.
- EUR orders (the whole existing volume): `bt.currency === charge.currency === order.currency` → the same-currency path is byte-identical to today.

## Rejected alternatives

1. **GBP-source transfer (keep funds in GBP; transfer in order currency).** Requires the platform account to settle GBP (account-level settlement currency change — affects ALL orders and payouts, FX per-conversion costs, cross-currency payouts configuration) or destination charges (`transfer_data`/`on_behalf_of` at PaymentIntent creation — a redesign of charge creation, refunds, reporting, and connected-account onboarding, touching the buyer checkout path weeks before launch). Rejected: blast radius vs. a one-function fix; revisit only if live-mode economics force it (open question below).
2. **Accept BT without any charge check (trust `bt.amount` alone).** Loses the anti-manipulation value of the 2026-11 hardening entirely (partial capture, dashboard tampering). Rejected: the invariant is checkable in the presentment currency, so keep it there.
3. **Block non-EUR listings until live settlement is EUR-only-by-policy.** Fails the launch requirement (GBP volume is expected on day one) and abandons verified TEST-mode evidence. Rejected.
4. **Per-deployment settlement-currency config.** YAGNI — the settlement currency is derivable from the BT itself (`bt.currency`); a config knob would only add a way to be wrong.

## Proposed design

**One function changes its parameter derivation; nothing else moves.** In `sellerNetTransfer` (`src/stripe.ts`):

1. **Presentment check (new, replaces the cross-currency-broken half of R1):**
   `charge.amount !== chargeTotalCents(order) || charge.currency !== order.currency.toLowerCase()` → throw `payout_charge_mismatch: charge <amount> <ccy> ≠ charge total <chargeTotal> <orderCcy>`.
   This preserves R1's semantics in the currency where equality is verifiable: the charge must be exactly this order's charge (catches partial capture, dashboard manipulation, wrong-currency charges). For same-currency-settlement installs this check is implied by the old one (it always held there), so behavior is preserved.
2. **Settlement conversion:**
   - `bt.currency === charge.currency` (same-currency settlement): keep the exact check `bt.amount === chargeTotal` (the 2026-11 hardening invariant, verbatim). `transferAmount = gross`.
   - else (FX settlement): the BT is Stripe's conversion of THIS charge (already proven by step 1 and the expansion path). `transferAmount = round(gross × bt.amount / chargeTotal)`. Since `gross ≤ chargeTotal` (payout base excludes the label line) and `bt.amount > 0`, `transferAmount ≤ bt.amount` — the transfer never draws more than the settled charge (Stripe's `source_transaction` bound). Integer math, deterministic, sub-unit rounding residue stays on the platform balance.
3. **Fail-closed floors (unchanged posture, now also on the derived amount):** `bt.amount < 1`, `transferAmount < 1`, or `transferAmount > bt.amount` (defensive invariant; unreachable by construction) → throw `payout_netting_unavailable: …` — order stays `payout_pending`, sweep retries, rule-7 alerts. Never guess.
4. **Return shape extends:** `{ amountCents: transferAmount, currency: bt.currency, sourceChargeId }` — `currency` is the **settlement** currency (the BT's, i.e. the only currency a `source_transaction` transfer may use).
5. **`createTransferForOrder`** sends `currency: settlement.currency` (was `order.currency.toLowerCase()`). Amount/idempotency key/`source_transaction`/`destination` unchanged.

Worked example (the stuck order): presentment check `1899 gbp === 1899 gbp` ✓ → FX path: `round(1899 × 2277 / 1899) = 2277` → `transfers.create({ amount: 2277, currency: "eur", destination: acct_…, source_transaction: "ch_3UiD…" }, { idempotencyKey: "payout:f516f309…" })`. Stripe converts EUR→GBP on the connected account's own payout to its GB bank, per Stripe's standard connected-account payout behavior.

**Explicitly unchanged:** transition table (`#16/#17/#19 → payout_pending → #20 paid_out`), zero-base outcome (`payoutBaseCents ≤ 0` short-circuits before netting), `ensureTransferable` order (net → capability check → move money), refund/dispute paths (they act on charge/transfer as recorded; refunds are presentment-currency — untouched), webhook handlers, sweep rules, schema, tool signatures.

### Domain lenses

- **Explicit state machines:** no transition added/removed; the change is inside the action that services legal transitions. Illegal transitions still rejected by `applyTransition`.
- **Webhook idempotency:** `payout:{order_id}` key kept; BT pinned at charge time ⇒ identical params on every retry (drift still can only produce `idempotency_error`, never a second transfer).
- **Expand-contract:** purely behavioral inside one function; no schema step, no feature flag — the old behavior is the rollback.
- **API evolution:** no tool signature change; error strings keep their codes (`payout_charge_mismatch`, `payout_netting_unavailable`); one message variant added.
- **Blast radius:** self-hosters/registry installs with EUR-only volume: byte-identical behavior (same-currency path). Non-EUR deployments: previously wedged orders now converge. Downstream consumers of `transfer.*` webhooks: unaffected (currency-agnostic).
- **Secure by design:** Security review (protected-path money-path discipline — board rule 2026-10-13: written spec + Security review + CEO sign-off) before implementation lands; CEO sign-off stated on the PR.

## Data model changes

None. `transfer_id` remains the only payout artifact on the row; the transfer's amount/currency live at Stripe (retrievable by `transfer_id`).

## API / MCP tool changes

None. `release_funds`, `admin_release`, sweep behavior, and status surfaces are unchanged; `payout_attempt_failed` alerts simply stop firing for non-EUR orders.

## Migration plan

None (no schema change). No backfill: stuck orders self-heal via sweep rule 4's retry arm (`status='payout_pending' AND transfer_id IS NULL`) on the next sweep tick (≤10 min) after deploy.

## Test plan

`tests/payout-netting.test.ts` (DB-free, Stripe faked) — updated + new cases:

1. Same-currency path unchanged: EUR order, BT `eur` equal to charge total → `{amountCents: gross, currency: "eur"}` (existing assertions + `currency`).
2. FX settlement accepted: GBP order 1899, charge `1899 gbp`, BT `2277 eur` → transfer `{amount: 2277, currency: "eur", source_transaction: "ch_1", key: "payout:…"}` (prod-TEST mirror case).
3. FX pro-rata with label line: quote-mode order gross 10000, chargeTotal 10500, BT `12495 gbp`-settle-in-`eur` style mismatch → `round(10000×12495/10500) = 11900 ≤ 12495`.
4. Rounding residue: non-integral pro-rata rounds half-up deterministically (e.g. gross 1000 / chargeTotal 3000 / BT 4901 → 1634).
5. Presentment mismatch still fails closed: charge `usd` vs order `EUR` → `payout_charge_mismatch`; charge amount ≠ chargeTotal (partial capture) → `payout_charge_mismatch`.
6. FX degenerate: BT amount 0 → `payout_netting_unavailable` (never a 0/undefined transfer).
7. Existing guards preserved verbatim: missing BT, unexpanded charge, non-succeeded charge, missing PI, gross < 1 (same-currency path).
8. Zero-base path skips netting entirely (existing).

`tsc --noEmit` clean; full suite green. **E2E acceptance (proof item, step 3 below):** the stuck prod-TEST order f516f309 converges `payout_pending → paid_out` via sweep after deploy, transfer verbatim-recorded, and the buyer posts a review — closing the non-EUR review flow for real.

## Rollout + rollback

- **Rollout:** merge → auto-deploy (deploy.yml on main; post-deploy smoke gates) → sweep retries the stuck order within ≤10 min → `transfer.created` webhook → `paid_out` → review unlocked. TEST mode only on prod (standing posture); no live keys anywhere.
- **Rollback:** revert the code PR and redeploy — restores exact fail-closed behavior (orders return to `payout_pending` retries; no partial state exists to clean up: a successful transfer before rollback simply stays paid_out). No data migration to reverse.

## Open questions

1. **Live-mode FX economics (go-live, not this PR):** under live keys, non-EUR volume settles EUR; Stripe's conversion spread/fees become a real platform cost per order (funded by the buyer-fee pool, same posture as card fees in `docs/specs/platform-covered-stripe-fees.md`). Finance sign-off belongs to the board's go/no-go (2026-12-06); this spec's mechanics are currency-agnostic either way.
2. **Seller-facing currency display:** an order is priced GBP; its payout transfers EUR (then Stripe pays the GB bank in GBP). Seller-visible copy should say the payout equals the full base in the order currency at Stripe's settlement rate. Handed to Docs if launch copy needs it.
3. **Stale spec pointer:** code comments cite `docs/specs/thi1611-payments-card-only.md` (no longer in-tree; superseded by buyer-paid-shipping.md + platform-covered-stripe-fees.md). Cleanup is not part of this change (comment-only churn in a money path).

## PR-sized implementation steps

1. **PR-1 (docs):** this spec. No code. (this document)
2. **PR-2 (code, ~150 lines):** `sellerNetTransfer` presentment check + settlement conversion + `currency` in return shape; `createTransferForOrder` settlement currency; `tests/payout-netting.test.ts` cases 1–8; CHANGELOG entry. Files: `src/stripe.ts`, `tests/payout-netting.test.ts`, `CHANGELOG.md`. Gates: Security review verdict + CEO sign-off stated in the PR, then merge (agents merge per board rules 2026-10-13 / 2026-11-12; deploy auto-runs on main).
3. **E2E proof (no PR):** prod-TEST verification on the parent launch-blocker task with verbatim transfer + webhook + review records.
