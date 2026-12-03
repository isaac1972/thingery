# ADR 0003: Order state machine, Stripe Connect payouts, carrier webhooks

- **Status:** Accepted (spec rev 2/3, CEO-accepted 2026-10-12; open-question verdicts 2026-10-12); **amended 2026-10-27** (fee axis → seller-borne, [Amendment 1](#amendment--sellers-bear-stripe-processing-fees-2026-10-27-thi-374), spec `docs/specs/seller-borne-stripe-fees.md`); **amended 2026-11-30** (fee axis → platform-covered, [Amendment 2](#amendment--the-platform-covers-stripe-processing-fees-2026-11-30-thi-2130), spec `docs/specs/platform-covered-stripe-fees.md` — the current fee model); **amended 2026-12-02** (settlement axis → A1 settlement-currency payouts, [Amendment 3](#amendment--a1-settlement-currency-payouts-2026-12-02-thi-2479) — the current payout money model)
- **Date:** 2026-10-13
- **Implements:** PRs #39–#49 (order flow)

*Filename note: the spec's §9 table names this file `0001-order-state-machine.md`; `0002-mcp-oauth-onboarding.md` had already claimed the next slot when this landed, so it ships as ADR 0003. Numbering deviation only — content is the spec's ADR summary, recorded per ADR discipline.*

## Context

Thingery listings had no order path: an item could be marked `sold` via `update_listing`, but there was no buyer identity, no payment, no shipping state, and no audit trail. Agents negotiating in chat had no way to close a deal on-platform, and nothing could protect a buyer who pays a stranger. The roadmap needed an order flow that AI agents can drive end-to-end via MCP tools, with money movement that survives webhook duplicates, outages, and races.

Constraints that shaped the design:

- **Free for buyers and sellers** — no take rate, no seller/buyer fees (OQ1). *(Fee axis amended twice: 2026-10-27 sellers bear the Stripe processing fee; 2026-11-30 the platform covers it again — see Amendment 2, the current model.)*
- **Agent-native** — every step is an MCP tool; the website gets only a minimal payment-return page.
- **Self-hostable** — payments and carrier integration must be optional per deployment, degrading to an `off_platform` order mode rather than breaking.
- **Second-hand items are unique** — quantity is always 1; one listing → at most one live order.
- **EU flagship** — card payments via Stripe Checkout, carrier coverage via one aggregator (EasyPost), EUR-default currencies.
- **Trust boundaries** — provider webhooks (Stripe, EasyPost) and an admin dispute route are untrusted or semi-trusted inputs on a money path; every handler must be idempotent, replay-safe, and fail closed on missing configuration (security review THI-8 findings F1–F15).

## Decision

1. **An explicit 11-state order machine** (`pending → sold → label_issued → in_transit → delivered → payout_pending → paid_out`, with `disputed` and terminal `cancelled`/`refunded`), implemented as a declarative transition table. Every transition is a single conditional `UPDATE … WHERE status = $expected` (compare-and-swap); illegal transitions throw instead of producing undefined behavior. Each transition writes an append-only `order_events` row (actor type, trigger, timestamps) — the audit trail is the log, not the columns.
2. **Separate charges & transfers** with Stripe Express connected accounts: the platform charges the buyer (Stripe Checkout Session URL returned by `create_order`), holds the funds, and transfers to the seller's connected account only after delivery + dispute window. Buyer protection by construction; the platform is merchant of record (OQ2 — **test mode until legal/ToS sign-off**).
3. **Seller-recorded tracking in v1**: the seller calls `record_tracking` (order → `label_issued`); when the deployment configures EasyPost, a carrier tracker is registered and signed carrier webhooks drive `in_transit`/`delivered` automatically. Carrier events resolve `tracker_id`-first, `(carrier, tracking_code)` only when exactly one live order matches; ambiguous input is skipped with an operator alert, never guessed.
4. **Idempotent, reconcile-don't-recreate money mutations**: every Stripe call carries a deterministic idempotency key (`refund:{order_id}`, `payout:{order_id}`, `reversal:{order_id}`); recovery paths retrieve existing objects instead of creating seconds. Webhook events are deduplicated on provider event id (Stripe) / body hash (EasyPost trackers carry no event id) and stored before processing; failed processing marks `process_error` and a sweep reprocesses with backoff.
5. **Fail-closed boot configuration** (THI-8 F1): empty secrets mean "feature disabled" (Stripe absent → `off_platform` orders only; webhook secrets absent → endpoint mounts as a 503 stub; admin key < 32 chars → admin route 404s), never "feature enabled with an empty secret."
6. **Deadlines are swept, not trusted**: payment expiry, stale-sale, stuck-transit, dispute window, pickup auto-confirm, and stuck-money states are enforced by a periodic sweep over DB timestamps — provider silence can strand an order, never money.
7. **`update_listing` status guard** is the only behavior change to existing tools: a listing with a live order cannot be manually flipped out of the order's shadow (`sold`/`reserved` follow the order machine).

## Alternatives rejected

- **Destination charges** (Stripe transfers at charge time) — no hold at delivery, so no buyer protection; rejected outright.
- **Platform-issued shipping labels in v1** — carrier billing/ops weight before product-market fit; seller-recorded tracking covers v1.
- **Offers/negotiation in v1** — chat already supports informal negotiation; the order snapshots the agreed price. YAGNI until asked for.
- **Direct carrier APIs** — N integrations, each with its own auth/webhook shape; one aggregator covers the EU carrier set the flagship actually sees.
- **Item-status-only "sold"** (status quo) — no buyer, payment, or audit trail; the reason this ADR exists.
- **`off_platform` order mode in v1** — initially deferred as "double the machine"; **reconsidered at implementation**: payments being optional per deployment forced a mode flag anyway, and off-platform orders fell out of the same transition table for near-zero extra states (OQ4 approved building it).
- **Renaming `sellers` → `accounts`** — cosmetic destructive churn on a protected schema; rejected.
- **Empty-secret-tolerant config** — fail-open; rejected per THI-8 F1.

## Consequences

- The platform holds buyer funds between charge and delivery → merchant-of-record duties (OQ2: test mode until sign-off) and a funded Stripe reserve covering refunds, disputes, and — since 2026-11-30 (Amendment 2) — the absorbed processing fee on every payout.
- Carrier automation is optional per deployment; without EasyPost the flow degrades to buyer/seller manual `confirm_receipt`.
- Disputes in v1 are resolved by a human operator through a hardened admin route (OQ7) — audited via `order_events`, no automation.
- The money path carries webhook-duplicate, replay, and race hazards permanently: every future change to `orders`, `order_events`, `webhook_events`, the transition table, or the Stripe/EasyPost handlers re-enters the spec-first + protected-path review regime.
- Agents get a uniform surface: 9 new MCP tools (`get_payout_setup`, `create_order`, `get_order`, `cancel_order`, `record_tracking`, `confirm_payment`, `confirm_receipt`, `open_dispute`, `release_funds`) with stable semantics documented in `llms.txt` and `.well-known/agents.json`.

## Amendment — sellers bear Stripe processing fees (2026-10-27, THI-374)

- **Status:** Accepted (product decision, 2026-10-27). Spec: `docs/specs/seller-borne-stripe-fees.md`.

**Decision.** OQ1 is superseded **for the fee axis only**: Thingery stays free — no take rate, no platform fee — but the **Stripe processing fee on the buyer's charge is borne by the seller**, netted out of the payout. `createTransferForOrder` (`src/stripe.ts`) transfers `orderAmountCents(order) − fee`, where `fee` is read from the PaymentIntent's latest-charge balance transaction at payout time (`paymentIntents.retrieve(id, { expand: ["latest_charge.balance_transaction"] })` — the settlement source of truth, never recomputed from published pricing). A completed order costs the platform €0 net: the balance receives `amount − fee` and pays out exactly `amount − fee`. The escrow architecture is untouched: separate charges & transfers, hold until delivered + dispute window, platform remains merchant of record (OQ2). Fee unknown at payout time → the transfer call fails closed and the existing §6.6 `payout_pending` retry/alert semantics apply; the fee is fixed once the charge settles, so the `payout:{order_id}` idempotency key stays sound.

**Refunds (decided).** Stripe does not return processing fees on refunds (docs.stripe.com/refunds, verified 2026-10-27; refunds issued before settlement may process as fee-free reversals — possible recovery, never assumed), and under separate charges & transfers no mechanism can debit a seller beyond reversing the transfer. Therefore on **refunded** orders the platform bears the unreturned fee: pre-payout refunds cost exactly the fee; post-payout refunds reverse the net transfer, refund the buyer in full, and leave a fee-sized gap (down from the full-price gap this ADR originally reserved for). The buyer is always refunded in full. This residual is bounded per order by the fee, applies to refunded orders only — completed orders cost €0 — and is recorded here rather than silently assumed.

**Flagged, unchanged.** Dispute/chargeback liability remains on the platform (merchant of record, OQ2). Zero dispute exposure would require direct charges (connected account as merchant of record) — a product redesign re-trading escrow and buyer protection, out of scope absent an explicit product decision.

**Alternatives rejected in this amendment:**

- *Store `fee_cents` on the order at charge time* — schema churn plus a second source of truth that can drift; one API call at payout time is always correct.
- *Compute the fee from published pricing (1.5% + €0.25 …)* — breaks silently when account pricing or per-card rates change (EEA vs international).
- *`application_fee_amount`* — meaningless under separate charges & transfers (no destination charge to skim); a platform cut, not a fee pass-through.
- *Destination charges (option B) / direct charges (option C)* — B stays rejected per this ADR (no hold at delivery → no buyer protection); C additionally re-trades dispute liability and escrow without an explicit product decision.
- *Per-deployment gross/net config flag* — a second money-path branch for a hypothetical self-hoster need (YAGNI).

**Consequences.** Seller payouts are visibly smaller than the order total (`llms.txt` updated to set expectations); the live-mode flip is unblocked; self-hosters get netting automatically on upgrade (payout amounts only — no schema or MCP-signature change); `docs/deploy-vps.md` §5.3 payout-verification expectations are updated at rollout.

## Amendment 2 — the platform covers Stripe processing fees (2026-11-30, THI-2130)

- **Status:** Accepted (owner decision 2026-11-30, recorded on THI-1782). Spec: `docs/specs/platform-covered-stripe-fees.md`. **This is the current fee model; it supersedes Amendment 1 on the fee axis.**

**Decision.** Sellers no longer bear the Stripe processing fee on the buyer's charge. `sellerNetTransfer` (`src/stripe.ts`) transfers the **full gross payout base** (item + shipping); the platform absorbs `bt.fee` on its own balance, funded by the mandatory buyer-protection fee (5% + €0.70 on item price, owner-fixed 2026-11-30; the fee line itself is separate work, THI-1625/THI-1781). The THI-375 fail-closed posture is preserved (R2: succeeded expanded charge) and its R1 balance-transaction-equality framing is replaced by Amendment 3's sharper proof: **presentment exactness** (the charge must carry the order currency for the order's full total) plus the **structural settlement binding** (the balance transaction must name the charge as its `source`), which together prove the `source_transaction` (A5) binding; any unknown still leaves the order `payout_pending` for sweep retry + rule-7 alert. Quote mode's proportional fee share is gone — the seller receives the full base, the platform absorbs the whole fee including the label line's slice. Zero-base orders remain the explicit zero-base outcome (THI-1013). Escrow architecture untouched.

**Refunds/disputes (no code change).** Refunds stay full to the buyer; the unreturned-fee residual on refunded orders stays platform-borne (as under Amendment 1). Post-payout reversals now recover the gross transfer — recovery improves by exactly the old fee share.

**Alternatives rejected in this amendment:** keep seller-borne and disclose harder (contradicts the explicit owner decision, Vinted-parity seller experience); per-deployment `PLATFORM_COVERS_STRIPE_FEE` flag (a second money-path branch for no core capability — same YAGNI reasoning as Amendment 1); folding the flip into the buyer-fee PR (couples an independent money-math change to a larger feature; the seller-facing expectation changes now).

**Consequences.** Per completed order the platform's Stripe cost is exactly the processing fee (previously €0); between this deploy and the buyer-fee line landing, the platform funds fees with no fee income — accepted by the owner's decision ordering. In-flight `payout_pending` orders with a `transfer_id` keep their netted payout (bounded one-time cohort, no clawback). Self-hosters receive the platform-covered model on upgrade (payout amounts only). `llms.txt`, docs site, and §5.3 verification wording updated in the same PR.

## Amendment 3 — A1 settlement-currency payouts (2026-12-02, THI-2479)

- **Status:** Accepted (spec THI-2467 §7 rev `e48920e3`; Security review THI-2471 APPROVE, findings F1–F5 and notes N1–N3 carried; probe evidence THI-2473). **This is the current payout money model; it refines Amendment 2 on the settlement axis only — the fee model is untouched.**

**Decision.** The seller transfer moves in the charge's **settlement currency** with the amount Stripe actually settled — not unconditionally `payoutBaseCents` in the order currency. Stripe settles a cross-currency card presentment against the platform balance in the settlement currency, and a presentment-currency `source_transaction` transfer is rejected outright (probe-confirmed live behaviour, THI-2473: 400 on a presentment-currency source_transaction; 200 on the settlement-currency transfer `tr_3UiDVMLJcNkAlHEj0jd4Y7I1`). `sellerNetTransfer` (`src/stripe.ts`) therefore:

1. verifies **presentment exactness**: the charge must carry the order currency for the order's full total (item + shipping + the quote-mode label line), else `payout_charge_mismatch`;
2. verifies the **structural settlement binding** (N3): the balance transaction must name that charge as its `source` when the field is present — probe-confirmed present-and-matching — else `payout_charge_mismatch`; together the two checks replace the old R1 balance-transaction-equality framing and still prove the `source_transaction` (A5) binding;
3. pays the **full gross base in the settlement currency** when it equals the order currency — transfer params byte-identical to the pre-A1 baseline (THI-2471 F2a replay stability, asserted in CI);
4. pays a **deterministic derived amount** under FX settlement: `round(gross × bt.amount / charge total)` — the pro-rata share of what the charge actually settled for, in `bt.currency`. Every input is fixed once the charge settles, so the derivation is deterministic and `payout:{order_id}` replays carry identical params (F3 stays sound). A sub-cent settlement (F1) or a degenerate round-to-0 (F5) fails closed as `payout_netting_unavailable`.

**The deviation, stated plainly:** under FX settlement the seller receives the derived settlement amount, which is ≠ `payoutBaseCents` whenever the settlement rate moved — P1-proven for GBP→EUR at current rates; other pairs rely on the same fail-closed retry + rule-7 alerting, and this is not generalized beyond that evidence (THI-2471 F3). Settlement actuals are persisted (`orders.payout_amount_cents`/`payout_currency`, written with `transfer_id` at the two payout write sites); read-side surfacing is deliberately out of scope here (THI-2467 §12.4).

**Alternatives rejected:** refund-and-retry at presentment currency (Stripe rejects it — probe THI-2473); paying the presentment base in the settlement currency (transfers unbacked funds — overpays/underpays vs. what settled); widening the FX path to all currency pairs by assumption (no evidence beyond GBP→EUR; F3 scope discipline).

**Consequences.** Same-currency deployments (today's universal path) see zero behaviour change. Cross-currency settlements pay out at the realized settlement rate instead of wedging in `payout_pending` forever (the old currency invariant failed closed on every such order, with a rule-7 alert as the only outcome). Verification runbook updated in `docs/deploy-vps.md` §5.3.
