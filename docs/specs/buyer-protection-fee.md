# Spec: D3 buyer-protection fee (single-charge line, card-native Stripe orders)

- **Status:** Approved for implementation — board decision 2026-12-05 (THI-1784 plan
  rev 2, `request_confirmation` `a123166a`, accepted by the CEO): **Option A —
  hybrid.** This spec is the implementation mapping of that decision.
- **Decision trail:** THI-1782 (cost model, `c76bd3af`) → THI-1786 (fee schedule
  verified against the platform Stripe account, test mode) → THI-1784 rev 2
  (board acceptance) → this spec.
- **Related:** THI-1625 (B) shipped the checkout plumbing with the fee
  placeholder deliberately empty; ADR 0003 amendment 2 + `docs/specs/platform-covered-stripe-fees.md`
  (platform covers Stripe processing fees); THI-2294 (seller-balance payout leg,
  independent); THI-1913 (intermediary terms wording, mandatory buyer-fee clause —
  amount now final: 2% + €0.40); THI-1781 (VAT on the fee — open, legal brief).

## Problem

The platform nets €0 from orders today: the seller receives charge − Stripe fee
on paper, but since THI-2130 the platform covers the Stripe processing fee, so
the platform balance absorbs every dispute fee (€20 flat, up to €40 per
contested lost dispute) and every unreturned refund processing fee (~1.65% +
€0.25). The verified THI-1786 model shows stressed coverage requires both a
proportional and a fixed component funded from the buyer side. The board chose
the hybrid: the buyer pays a **buyer protection** fee of **2% × (item +
shipping) + €0.40**, rounded to the cent, as **one extra line inside the same
Stripe charge**.

## Invariants (from the board decision — each mapped below)

- **R1 seller-payout invariant unchanged:** seller net = payout base (item +
  flat shipping) exactly as before the fee. The fee never touches seller net.
  Proven by a test: the transfer amount for the same order is identical with
  `buyer_protection_fee_cents = 0` and with the fee present.
- **Single charge, never two:** the fee rides the same Checkout Session /
  PaymentIntent as the item and shipping lines — never a second charge.
- **Scope — card-native Stripe orders only:** the fee is computed and persisted
  only on `payment_mode = 'stripe'` orders (v1 Checkout is card-only:
  `allowed_payment_method_types: ["card"]`). Off-platform orders carry no fee.
- **Single source of truth:** the 2% and €0.40 constants and the fee function
  live in exactly one module (`src/fees.ts`). No surface (tool copy, docs,
  line-item metadata) restates the amounts; everything renders from it.

## Design

### Fee computation (`src/fees.ts`, new)

```ts
BUYER_PROTECTION_RATE_BPS = 200;      // 2% of the fee base, basis points
BUYER_PROTECTION_FIXED_CENTS = 40;    // €0.40 flat
BUYER_PROTECTION_LINE_NAME = "Buyer protection";

buyerProtectionFeeCents(baseCents)    // = round(base × 200 / 10 000) + 40
buyerProtectionBaseCents(order)       // = price + shipping + label line
```

Integer cents end-to-end; `Math.round` on the proportional part is round-half-up
for the always-positive base — the cent-rounding the board approved. The fee
base is **what the buyer pays for item + shipping**: flat shipping when stored,
otherwise the quote-mode label line (quote mode stores `shipping_price_cents`
0 and presents the label as the Shipping line — THI-1625 §3). Both shipping
forms are "shipping" in the board formula; the checkout total (item + shipping
+ fee) stays the buyer's full spend in either mode.

### Storage (`db/schema.sql`, additive)

```sql
ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_protection_fee_cents
  INTEGER NOT NULL DEFAULT 0 CHECK (buyer_protection_fee_cents >= 0);
```

Written **once, at order creation** (same transaction as the Checkout mint, in
the stripe branch of `createOrder`, next to the `checkout_session_id` write).
`0` means "no fee line": every off-platform order, and every order created
before the fee shipped (their charges were minted without the line — the stored
0 keeps webhook amount checks and refunds exact for in-flight rows). Reading
the stored value (never recomputing downstream) is what keeps the charge,
validation, and refund math consistent for the whole life of an order even if
the constants later change.

### Charge composition (`src/stripe.ts`)

- `createCheckoutSession` takes `buyerProtectionFeeCents` in its input and
  appends exactly one line item — `product_data.name: "Buyer protection"` —
  when it is > 0, and sets `buyer_protection_fee_cents` on the Session and
  PaymentIntent metadata (mirrors the `label_quote_amount_cents` pattern, §3).
- `chargeTotalCents(order)` gains `+ (order.buyer_protection_fee_cents ?? 0)`.
  One helper everywhere a charge total is asserted or taken — webhook F5
  acceptance, payout presentment/settlement checks, refunds — so all three can
  never drift.
- `payoutBaseCents` is **untouched** (item + flat shipping). `sellerNetTransfer`
  transfers the gross base: same-currency settlement pays `gross` exactly as
  before (byte-identical transfer params modulo the source charge's amount);
  FX settlement pays the same pro-rata share of `gross` — the denominator
  (`chargeTotalCents`) now includes the fee, so the seller's share of the
  actually-settled funds is unchanged. Stripe processing fees on the whole
  charge (fee line included) stay platform-covered per THI-2130 — the fee pool
  now funds them, which is exactly the funded-by design of THI-1782.

### Refunds

`refundCents` derives from `chargeTotalCents`, so refunds return the full
charge including the fee line — "buyers are always refunded in full" stays
true, and the platform keeps the unreturned Stripe refund processing fee
(~1.65% + €0.25), which the THI-1782 model funds through this fee. Label-line
settlement logic is untouched.

### Order creation flow (`src/order-flow.ts`)

In the stripe branch, after quote resolution: compute the fee once via
`src/fees.ts`, persist it with the `checkout_session_id` update, pass it into
`createCheckoutSession`. One computation, one persistence — the session line
renders exactly the stored value, and the webhook F5 amount check
(`session.amount_total === chargeTotalCents(row)`) is the belt-and-braces that
rejects any drift at payment time.

## Data model changes

Only the additive column above. No backfill: pre-fee rows keep 0 (their real
charges carry no fee line). No destructive step; the column is never dropped.

## API / MCP tool changes

- `create_order`, `get_order`, `my_orders` order payloads gain
  **`buyer_protection_fee_cents`** (additive; allowlist-extended on purpose) and
  **`total_price_cents` now includes the fee** — the field's documented meaning
  ("what the buyer pays") stays true; agents budgeting against it remain
  correct. Existing integrations reading `total_price_cents` see the fee built
  in; anything needing the old base can subtract the explicit new field.
- `chat.ts` mirrors the same two fields (chat surface stays in lockstep with
  the MCP allowlist, per its own comment contract).
- No tool signatures change; no new tools. Tool copy names the field, never the
  amounts (single-source invariant).

## Migration plan

Expand-only: the `ADD COLUMN IF NOT EXISTS` rides the normal `db:migrate`
(schema.sql is idempotent, applied at deploy). Deploy-time behavior for
in-flight orders: pending checkouts minted pre-deploy carry no fee line and
their rows carry 0 — they validate and refund exactly as before. New orders
from the first post-deploy mint carry the fee. No dual-write, no backfill, no
cutover step.

## Test plan

1. **Unit (`tests/buyer-protection-fee.test.ts`):** constants source; rounding
   table (0 → 40; 10000 → 240; 12345 → 287; half-cent 5075 → 142); base
   covers flat, quote, pickup shapes.
2. **R1 invariant:** `sellerNetTransfer`/`createTransferForOrder` on the same
   order with fee 0 vs fee 250 → byte-identical transfer amount (`gross`),
   against a charge whose `amount` equals the respective `chargeTotalCents`.
   FX settlement: derived amount identical with and without the fee.
3. **Checkout shape:** exactly one fee line, correct amount, metadata present;
   no fee line when the stored fee is 0; **exactly one** `sessions.create` call
   per order (single charge by construction; idempotency key `checkout:{id}`
   unchanged).
4. **Integration:** stripe-mode `createOrder` persists the fee and renders the
   line; off-platform order leaves the column 0; webhook F5 accepts
   `base + fee` and rejects a base-only amount; full refund returns base + fee.
5. **Surfaces:** order payload exposes `buyer_protection_fee_cents`;
   `total_price_cents` = base + fee; allowlist pin updated.
6. **Drift:** `orders.mdx` / `llms.txt` claims revised in the same PR; existing
   surface-pinning tests updated where they assert charge composition.
7. **Suite green + typecheck + build.** Test-mode E2E against the real Stripe
   test account (exactly one charge; `amount = item + shipping + fee`) rides
   the standard paid-flow E2E runbook on the VPS deployment (THI-2448/THI-2450
   pattern) with DevOps before the live-key flip — the repo suite fakes the
   Stripe client and cannot prove provider-side behavior.

## Rollout + rollback

- **Rollout:** merge → deploy applies the additive column → fee lines appear on
  new checkouts immediately. Nothing reads the column for orders that predate
  it. Checkout copy shows the line before payment (Stripe-hosted line item),
  receipts include it (Stripe line item).
- **Rollback:** revert the deploy; column is inert (values persist but nothing
  computes or validates against the fee — pre-revert orders keep their stored
  fee and their real charges match `chargeTotalCents`, so a revert must ship
  before any *new* order mints a fee line it would then not validate — the
  same window discipline as every charge-shape change; worst case in-flight
  fee orders fail F5 closed, never over-payout).
- **Blast radius:** npm/self-host installs get the fee constants active only
  when Stripe is configured (off-platform deployments unaffected);
  registry-listed MCP consumers see two additive output fields; live sessions
  unaffected (no auth/tool-surface shape change).

## Docs updated in the same change

- `docs-site/guides/orders.mdx` — the "Thingery takes no commission" claim
  (flagged in THI-1625 completion, 28 Nov) revised: card orders carry the
  buyer-protection fee line; sellers still receive the full item + shipping
  payout; off-platform stays fee-free; collect-and-hold phrasing kept.
- `public/llms.txt` — "Thingery itself takes no cut" corrected to the fee-line
  reality; no new claims beyond the fee line; "buyers are always refunded in
  full" kept true.
- `CHANGELOG.md` — consumer-facing entry under Unreleased.

## Open questions (non-blocking, tracked elsewhere)

- VAT treatment of the fee → THI-1781 legal brief (platform service revenue).
- Mandatory wording for the intermediary terms → THI-1913 (amount final).
- Live-mode fee-schedule glance (30 s) → rides THI-358 live-key flip.
- Monthly governance tracker (refund/dispute rates, ≥3× stressed coverage,
  contest-only-≥€40 rule) → operational policy, folded into the tracker cadence.

## PR-sized breakdown

Single PR (one purpose — the fee end-to-end): schema column + `src/fees.ts` +
charge/payout/refund wiring + order flow + tool/chat surfaces + docs/llms +
tests. Protected paths touched: `db/schema.sql`, `src/tools.ts` — per THI-36
this ships with Security review + CEO sign-off stated on the PR (spec = this
document; CEO acceptance = THI-1784 rev 2 `a123166a`).
