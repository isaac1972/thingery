# Spec: The platform covers Stripe processing fees

- **Status:** Accepted design (owner decision 2026-11-30, recorded on THI-1782); pending Security review → merge
- **Date:** 2026-11-30
- **Author:** Architect (THI-2130)
- **Decision:** product decision, 2026-11-30 — sellers no longer bear the Stripe processing fee on the buyer's charge; the platform covers it. Supersedes the fee axis of the 2026-10-27 THI-374 amendment (see ADR 0003 amendment 2). Funded by the mandatory buyer fee (5% + €0.70 on item price, owner-fixed 2026-11-30); the fee line itself is separate work (THI-1625/THI-1781) and is NOT part of this change.

## Problem

Under THI-374 the payout is netted: `sellerNetTransfer` (`src/stripe.ts`) transfers `payoutBase − fee share`, where the fee share is `ceil(bt.fee × gross / chargeTotal)` read from the buyer's charge balance transaction. Sellers therefore see a payout short of the item + shipping total, and agent/seller-facing copy ("payouts are net of Stripe processing fees") sets that expectation. The owner has decided (2026-11-30, Vinted-parity): **the seller receives the full amount; the platform absorbs Stripe's processing fee**, funded by the buyer-protection fee pool.

## Context (repo @ f32c823)

- Money path: one payout funnel, `createTransferForOrder` (`src/stripe.ts`), three call sites (`releaseFunds` src/fulfillment.ts #17, `attemptPayout` src/orders-sweep.ts rule 4, `releaseWithReconcile` src/routes.ts admin #19) — all pass the full order row; no call-site changes needed.
- `sellerNetTransfer` returns `{ amountCents: net, sourceChargeId }`; `sourceChargeId` feeds the A5 `source_transaction` binding. `sellerNetTransferCents` is a legacy wrapper with no production callers (tests only).
- THI-375 hardenings in the function: R1 (balance transaction must BE this order's charge: `bt.amount === chargeTotalCents`, currency equal) and R2 (expanded latest_charge must be a succeeded charge object). Fail-closed on any unknown → order stays `payout_pending` for sweep retry + rule-7 alert.
- Idempotency: `payout:{order_id}` Stripe key; the fee is fixed once the charge settles, so retries carry identical params. F3 holds.
- Refunds (buyer-paid-shipping §6, unchanged by this spec): pre-payout refunds refund the buyer in full; Stripe does not return the processing fee on refunds, so that cost is platform-borne already today. Post-payout admin refund reverses the full transfer first. Dispute-lost reverses the transfer. None of these derive amounts from the fee share — they act on the transfer/charge as recorded.
- Buyer-fee work (THI-1625/THI-1781) will add a 5% + €0.70 line to the SAME charge (charge total grows; `payoutBaseCents` stays item + shipping). This spec's shape — transfer = `payoutBaseCents`, independent of the charge's line composition — is exactly what keeps that addition orthogonal.

## Proposed design

**One change, in one function.** `sellerNetTransfer` keeps its signature, read path, R1/R2 guards and fail-closed posture; the fee-share arithmetic is deleted and the transfer amount becomes the gross payout base:

```ts
const gross = payoutBaseCents(order);
// … R1/R2 charge-invariant guards unchanged …
if (gross < 1) throw new Error(`payout_netting_unavailable: payout base ${gross}c`);
return { amountCents: gross, sourceChargeId: charge.id };
```

- `createTransferForOrder` transfers `gross` (was `net`). The platform balance absorbs `bt.fee`: charge lands `chargeTotal − fee`, transfer pays out `payoutBase` in full — per completed order the platform's Stripe cost is exactly the processing fee (zero-base orders remain the explicit zero-base outcome, THI-1013, unchanged).
- The `bt.fee` read is no longer used for the amount; the balance-transaction read itself STAYS — it is the R1 guard that proves the transfer is bound to the right charge (`source_transaction`) and the settlement source of truth for the invariants. Fail-closed on unknowns is preserved verbatim (Security review THI-375 posture).
- The `sellerNetTransferCents` wrapper is deleted (no production callers; tests use `sellerNetTransfer`/`createTransferForOrder`).
- Quote mode: the proportional rounded-up fee share (`ceil(bt.fee × gross / chargeTotal)`) and its "operator never absorbs rounding" rule disappear — the seller receives the full item+shipping base; the platform absorbs the whole fee including the label line's slice.
- No per-deployment flag. The fee model is product-level (the 2026-10-27 spec rejected a flag for the same reason); both flips shipped to all installs as product decisions recorded in ADR 0003. Self-hosters receive the platform-covered model on upgrade.

Money flow after the change (€100 order, €1.75 fee): buyer card → platform balance **+€98.25 net** → held until delivered + dispute window → **€100.00** transferred to the seller → platform net cost **€1.75**, funded by the buyer-fee pool (owner-validated economics, THI-1782: ≈3×+ headroom at typical baskets; interim uncovered period between this deploy and the fee-line deploy is accepted by the owner's decision ordering).

**Refund/dispute paths: no code change.** Reversals recover the transfer amount as recorded (now gross — recovery improves by exactly the old fee share); refunds are full to the buyer; the platform-borne unreturned-refund-fee residual is unchanged in kind and bounded per order by the fee.

## Rejected alternatives

- **Keep seller-borne, disclose harder** — rejected: contradicts the explicit owner decision (Vinted-parity seller experience).
- **Per-deployment flag (`PLATFORM_COVERS_STRIPE_FEE`, default off)** — rejected: a money-path branch serving no core capability; the fee model is product policy, flipping it is an ADR-recorded decision, and THI-374 shipped flag-free for the same reason. Revisit only if a self-hoster asks for the old behavior.
- **Flip inside the future buyer-fee PR (THI-1625/THI-1781)** — rejected: couples an independent money-math change to a larger feature; the seller-facing payout expectation changes NOW (owner decision), and small PRs land separately.

## Data model changes

None. No schema, no migration, no backfill. The fee is never stored; the platform's absorbed cost is visible in Stripe balance transactions, not in the DB.

## API / MCP tool changes

None to signatures or schemas (`src/tools.ts` carries no fee/payout-netting wording — verified; no protected-path change). Agent-visible behavior: payouts equal the full item + shipping total. Copy updates (not tool contracts):
- `public/llms.txt` payout sentence (line ~125): payouts are the full amount; Stripe's processing fee is covered by Thingery; Thingery takes no cut; buyers are always refunded in full.
- `docs-site/guides/orders.mdx` (line ~13): same flip.
- `docs/deploy-vps.md` §5.3 payout verification: the €1 test order now pays out €1.00 to the seller; ~€0.27 stays on the platform balance as the absorbed fee.

## Migration plan (expand-contract lens)

Purely additive code deploy; no DB step. In-flight orders at deploy:
- `payout_pending` **with** `transfer_id` → already paid net under THI-374; terminal for money movement; those sellers keep the netted amount (bounded, one-time cohort; no clawback — reversals would be worse than the shortfall).
- `payout_pending` **without** `transfer_id` → first attempt pays gross. Same `payout:{order_id}` key; if no attempt reached Stripe yet, the first attempt is gross and stays gross (params deterministic — no drift).

## Test plan

- `tests/payout-netting.test.ts` rewritten: transfer = gross regardless of fee (fee 0, fee > 0, pathological negative fee); all THI-375 guard tests preserved (missing/unexpanded bt, unexpanded charge, non-succeeded charge, currency mismatch, amount mismatch, missing payment intent → `inconsistent_state`); zero-base unchanged; `payout:{order_id}` key + `source_transaction` binding asserted; gross < 1 fails closed.
- `tests/fulfillment.test.ts:300` → `transfers.create:payout:{id}:10500`; fake comments updated (3 files: fulfillment, orders-sweep, admin-route).
- `tests/shipping-price.test.ts`: flat payout test → `12700`; §4 quote-mode payout test → `12000` (full base; share math gone); R1 label-line-omitted guard unchanged.
- Full suite green = acceptance; no new fakes needed (existing ones already stub the expanded charge).

## Rollout and rollback

- Rollout: spec → Security review verdict stated in the PR (secure-by-design; money path) → merge on green CI (agents merge, THI-36) → deploy by DevOps on agent authority (THI-705). §5.3 runbook wording lands with the PR so rehearsal expectations match the code.
- Rollback: revert the commit. Same accepted rollback edge as THI-374 mirrored: an order whose gross attempt already fired, retried netted within the 24h idempotency window → `idempotency_error` → stays `payout_pending` → rule-7 alert → operator manual payout. Rollback-only path; acceptable.

## Open questions

- None blocking. Recorded: (1) interim economics — between this deploy and the buyer-fee line (THI-1625/THI-1781) the platform funds fees with no fee income; accepted by the owner's decision ordering (fee fixed 2026-11-30, netting flip ordered with it). (2) Platform-repo seller-facing copy (terms THI-1913, web checkout) syncs there — this repo carries no company-side pages.

## PR-sized breakdown (one PR, `feat/thi2130-platform-covered-fees`, ~250 lines)

1. `src/stripe.ts`: gross transfer in `sellerNetTransfer` (guards + header comments updated), delete `sellerNetTransferCents`.
2. `tests/payout-netting.test.ts` rewrite + amount/comment updates in fulfillment, orders-sweep, admin-route, shipping-price tests.
3. Docs: ADR 0003 amendment 2; superseded banner on `docs/specs/seller-borne-stripe-fees.md`; `public/llms.txt`; `docs-site/guides/orders.mdx`; `docs/deploy-vps.md` §5.3.

Sequence: Security reviews this spec before the code lands (THI-375 precedent); verdict cited in the PR description.
