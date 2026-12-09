// Stripe client module (spec THI-3 rev 2 §6 + rev 3 §11.1/§11.4; PR-3).
//
// Separate charges and transfers with Express connected accounts (§6.1):
// the buyer pays the platform account via Checkout; funds sit in the
// platform balance until release; the platform then transfers to the
// seller's Express account. application_fee_amount is always 0 — Thingery
// never charges the users who create liquidity (any fee change is the
// human's call, never introduced here). The Stripe processing fee on the
// buyer's charge is covered by the PLATFORM (owner decision 2026-11-30,
// THI-2130; spec docs/specs/platform-covered-stripe-fees.md; ADR 0003
// amendment 2 — supersedes the 2026-10-27 THI-374 seller-borne netting):
// the seller receives the full payout base and the absorbed fee is funded
// by the buyer-protection fee pool (THI-1782).
//
// Money-path idempotency (THI-8 F3): every transfers.create uses the Stripe
// idempotency key `payout:{order_id}` and every refunds.create uses
// `refund:{order_id}` — a crash between the Stripe call and the DB commit
// can never produce a second transfer or refund. Callers that reach a
// release/refund decision on an order that already carries a transfer_id /
// refund_id must RECONCILE, not recreate (retrieve* helpers below).
//
// The client is null when Stripe is unconfigured (config.ts kill switch) —
// callers translate that into `payments_not_configured`.

import Stripe from "stripe";
import { pool } from "./db.js";
import type { ItemRow } from "./db.js";
import { orderFlowConfig } from "./config.js";
import { ISO3166_ALPHA2, normalizeCountryCode } from "./iso3166.js";
import { planOperatorAlert } from "./notify/operator.js";
import { RateLimiter } from "./rate-limit.js";
import { BUYER_PROTECTION_LINE_NAME } from "./fees.js";

/** Per-seller mint throttle for get_payout_setup (THI-875, residual finding
 *  from the THI-871 security review): every call mints a single-use Stripe
 *  onboarding link — a provider-side API call with per-call cost. The web
 *  client bounds presses per tab, but nothing client-side bounds a scripted
 *  session looping the tool, so the mint itself is capped server-side:
 *  10 mints/hour per seller (THI-112/THI-144 bucket convention, same shape
 *  as extractionSellerLimiter in extraction.ts — one shared exported bucket,
 *  keyed `seller:{id}`). Enforced in the get_payout_setup handler AFTER the
 *  kill-switch check, so unconfigured deployments keep returning the stable
 *  `payments_not_configured` error and never consume the bucket; over-limit
 *  reads fail closed with the `rate_limited` code the web client already
 *  renders, and log a `rate_limit` security event ("/mcp", THI-112 H4.2). */
export const payoutSetupLimiter = new RateLimiter(10, 60 * 60_000);

/** THI-2294 SB-8 (seller-balance spec §S8): the get_seller_balance MCP tool's
 *  read budget — 30/hour per seller, real Stripe reads behind it (balance +
 *  payouts + account per call). Same fail-closed posture as the setup
 *  limiter: kill-switch check first (unconfigured deployments never consume
 *  the bucket), over-limit reads fail closed with `rate_limited` and log a
 *  `rate_limit` security event. Distinct bucket from the REST balance read
 *  (routes.ts) — each surface carries its own budget, the established
 *  per-surface pattern. */
export const sellerBalanceLimiter = new RateLimiter(30, 60 * 60_000);

/** A6 (THI-1624): explicit API-version pin — the SDK's typed version, written
 *  as a literal `satisfies Stripe.LatestApiVersion`. A literal (NOT the SDK's
 *  silent default or the API_VERSION static) is the point: bumping the stripe
 *  npm package moves the typed version, so this line FAILS THE BUILD until
 *  the pin is re-confirmed deliberately (§5.3: an SDK upgrade is a deliberate
 *  act — bump the pin, re-check the §5.3 webhook event list against the new
 *  spec version, re-run the test-mode rehearsal). Exported for the CI guard
 *  test asserting pin == installed SDK version. */
export const STRIPE_API_VERSION = "2026-11-18.endive" satisfies Stripe.LatestApiVersion;

let client: Stripe | null | undefined;

/** Singleton Stripe client; null when STRIPE_SECRET_KEY is unset (kill switch). */
export function getStripe(): Stripe | null {
  if (client !== undefined) return client;
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) {
    client = null;
    return client;
  }
  client = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
  return client;
}

/** Test seam: inject a fake client (or reset to re-read the environment). */
export function setStripeForTests(fake: Stripe | null): void {
  client = fake;
}

/** The buyer's charge total (spec buyer-paid-shipping §3; D3 fee
 *  docs/specs/buyer-protection-fee.md) — what Stripe must have taken for this
 *  order: item + flat shipping (0 in quote mode, where the label line replaces
 *  it) + the label-quote line when one exists + the stored buyer-protection fee
 *  line (0 on off_platform and pre-fee orders). One helper everywhere a charge
 *  total is asserted or taken (webhook F5 acceptance, payout presentment and
 *  settlement checks, refunds) so all of them can never drift. Integer cents
 *  end-to-end; the fee is the STORED row value (src/fees.ts computes it once,
 *  at creation), never a recompute. */
export function chargeTotalCents(order: {
  price_cents: number;
  shipping_price_cents: number;
  label_quote?: { amount_cents: number } | null;
  buyer_protection_fee_cents?: number | null;
}): number {
  return (
    order.price_cents +
    order.shipping_price_cents +
    (order.label_quote?.amount_cents ?? 0) +
    (order.buyer_protection_fee_cents ?? 0)
  );
}

/** The seller's payout base (§3/§4): item + flat shipping. The label line is
 *  the buyer's money spent on their label — it is never transferable to the
 *  seller, so it is excluded here by construction (in quote mode
 *  shipping_price_cents is stored 0). */
export function payoutBaseCents(order: { price_cents: number; shipping_price_cents: number }): number {
  return order.price_cents + order.shipping_price_cents;
}

// ---------------------------------------------------------------------------
// Checkout Sessions (§6.2)

export interface CheckoutSessionInput {
  orderId: string;
  item: Pick<ItemRow, "title" | "currency" | "price_cents">;
  shippingPriceCents: number; // orders snapshot; 0 → no shipping line (flat)
  labelQuoteAmountCents?: number; // quote-mode label line (§3); 0/undefined → none
  /** D3 buyer-protection fee line (docs/specs/buyer-protection-fee.md): the
   *  caller computes it ONCE via src/fees.ts and persists the same value on
   *  the order row — this session renders exactly the stored amount as ONE
   *  extra line inside THIS charge (never a second charge). 0 → no fee line
   *  (off_platform never reaches here; 0 keeps pre-fee replay byte-identical). */
  buyerProtectionFeeCents: number;
  expiresAt: Date; // payment deadline
  baseUrl: string;
}

export async function createCheckoutSession(
  input: CheckoutSessionInput,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<Stripe.Checkout.Session> {
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
    {
      quantity: 1,
      price_data: {
        currency: input.item.currency.toLowerCase(),
        unit_amount: input.item.price_cents,
        product_data: { name: input.item.title.slice(0, 200) },
      },
    },
  ];
  if (input.shippingPriceCents > 0) {
    lineItems.push({
      quantity: 1,
      price_data: {
        currency: input.item.currency.toLowerCase(),
        unit_amount: input.shippingPriceCents,
        product_data: { name: "Shipping" },
      },
    });
  }
  // Quote mode (§3): the buyer pays the quoted label amount as its own
  // "Shipping" line — the flat amount is never added on top (the caller
  // stores shipping_price_cents 0 for these orders, so the branch above
  // stays silent). amount_cents is integer cents straight off the row
  // snapshot; the EUR-only selection upstream guarantees the currency matches.
  if (input.labelQuoteAmountCents && input.labelQuoteAmountCents > 0) {
    lineItems.push({
      quantity: 1,
      price_data: {
        currency: input.item.currency.toLowerCase(),
        unit_amount: input.labelQuoteAmountCents,
        product_data: { name: "Shipping" },
      },
    });
  }
  // D3 buyer-protection fee (spec docs/specs/buyer-protection-fee.md): ONE extra line inside this same
  // charge — a second charge would add another Stripe fixed fee and read
  // hostile at checkout. The line name renders from the single constants
 // source (src/fees.ts); the amount is the value the caller persisted on
  // the order row, so webhook validation (chargeTotalCents) and refunds
  // derive from the same figure with no recomputation.
  if (input.buyerProtectionFeeCents > 0) {
    lineItems.push({
      quantity: 1,
      price_data: {
        currency: input.item.currency.toLowerCase(),
        unit_amount: input.buyerProtectionFeeCents,
        product_data: { name: BUYER_PROTECTION_LINE_NAME },
      },
    });
  }
  // Metadata (§3): the split is reconstructible from Stripe's side during
  // reconciliation — label_quote_amount_cents rides on both the Session and
  // the PaymentIntent (decimal string, Stripe metadata values are strings).
  // Same pattern for the fee line (D3 reconciliation + drift auditing).
  const metadata: Record<string, string> = { order_id: input.orderId };
  if (input.labelQuoteAmountCents && input.labelQuoteAmountCents > 0) {
    metadata.label_quote_amount_cents = String(input.labelQuoteAmountCents);
  }
  if (input.buyerProtectionFeeCents > 0) {
    metadata.buyer_protection_fee_cents = String(input.buyerProtectionFeeCents);
  }
  return stripe.checkout.sessions.create(
    {
      mode: "payment",
      line_items: lineItems,
      // Card only in v1: async EU methods can complete Checkout in
      // `processing`, which must never flip an order to sold (F5). SDK v23
      // spells the restriction `allowed_payment_method_types`.
      allowed_payment_method_types: ["card"],
      client_reference_id: input.orderId,
      metadata: { ...metadata },
      payment_intent_data: { metadata: { ...metadata } },
      expires_at: Math.floor(input.expiresAt.getTime() / 1000),
      success_url: `${input.baseUrl}/order/${input.orderId}`,
      cancel_url: `${input.baseUrl}/order/${input.orderId}?canceled=1`,
    },
    { idempotencyKey: `checkout:${input.orderId}` },
  );
}

/** Pre-payment cancel (§2.3 #3): expire the session server-side, best-effort. */
export async function expireCheckoutSession(
  sessionId: string,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<void> {
  await stripe.checkout.sessions.expire(sessionId).catch(() => undefined);
}

/** Paid-check (THI-8 F2): the authority cancel paths consult before cancelling. */
export async function getCheckoutPaymentStatus(
  sessionId: string,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<"paid" | "unpaid" | "processing" | "unknown"> {
  const session = await stripe.checkout.sessions
    .retrieve(sessionId)
    .catch(() => null);
  const status = session?.payment_status as string | undefined;
  if (status === "paid" || status === "unpaid" || status === "processing") return status;
  return "unknown";
}

// ---------------------------------------------------------------------------
// Money movement (§6.4) — idempotency keys + reconcile-don't-recreate

/** Shape every payout call site passes (all three pass the full OrderRow). */
export interface PayoutOrder {
  id: string;
  payment_intent_id: string | null;
  price_cents: number;
  shipping_price_cents: number;
  currency: string;
  label_quote?: { amount_cents: number } | null;
  /** D3 stored fee — present on full row callers; chargeTotalCents adds it to
   *  the expected charge amount. The PAYOUT base (gross) never includes it. */
  buyer_protection_fee_cents?: number | null;
}

/** Refund-settle shape: the label line and its two settlement states are
 * row-only (spec §6) — label_purchase is an orders JSONB column, and the
 * own-label refund persists line_refund_id on label_quote. */
export interface RefundOrder {
  id: string;
  price_cents: number;
  shipping_price_cents: number;
  label_quote?: { amount_cents: number; line_refund_id?: string } | null;
  label_purchase?: Record<string, unknown> | null;
  /** D3 stored fee — the buyer gets it back on refunds (full-charge refund);
   *  0/absent on off_platform and pre-fee orders. */
  buyer_protection_fee_cents?: number | null;
}

/**
 * Seller payout = the FULL gross base (item + shipping), transferred in the
 * charge's SETTLEMENT currency (A1). The Stripe processing fee on the
 * buyer's charge is covered by the platform (owner decision 2026-11-30,
 * THI-2130; spec docs/specs/platform-covered-stripe-fees.md; ADR 0003
 * amendment 2 — supersedes the THI-374 seller-borne netting). The balance
 * transaction is still read and invariant-checked: it is the settlement
 * source of truth proving that the transfer's source_transaction (A5) is
 * bound to THIS order's charge, and it is fixed once the charge settles, so
 * repeated attempts under the same payout:{order_id} idempotency key carry
 * identical params (F3 stays sound; drift can only produce an
 * idempotency_error, never a second or different transfer).
 *
 * A1 money model (spec THI-2467 §7 rev e48920e3; probe THI-2473): Stripe
 * settles the buyer's card presentment against the platform balance in the
 * settlement currency, which need not equal the order currency — probe-confirmed
 * live behaviour: a presentment-currency source_transaction transfer is
 * rejected 400, while transferring the settled balance-transaction amount in
 * the settlement currency succeeds. So:
 *
 * - Same-currency settlement (bt.currency = order currency, today the
 *   universal path): the seller receives payoutBaseCents unchanged and the
 *   transfer params are byte-identical to the pre-A1 snapshot (THI-2471 F2).
 * - FX settlement (bt.currency ≠ order currency): the seller receives a
 *   deterministic derived amount — round(gross × bt.amount / charge total),
 *   the pro-rata share of what the charge actually settled for in the
 *   settlement currency. Inputs are fixed once the charge settles, so the
 *   derived amount is deterministic and idempotent replays carry identical
 *   params. This is a deliberate deviation from "seller receives
 *   payoutBaseCents" under FX settlement, limited to the F3-evidence scope:
 *   P1-proven for GBP→EUR at current rates; other pairs rely on the same
 *   fail-closed retry + rule-7 alerting — never generalized (THI-2471 F3).
 *
 * Fails closed on ANY unknown — missing payment intent, non-succeeded or
 * unexpanded charge, presentment currency/amount mismatch, a balance
 * transaction structurally bound to another charge, a same-currency amount
 * mismatch, a settlement amount below 1 cent, or a base below 1 cent — so
 * the order stays payout_pending for the sweep retry + rule-7 alert (§6.6).
 * It never guesses: transferring against an unverified charge would
 * silently move money on the wrong base (Security review THI-375:
 * fail-securely).
 */
export interface SellerNetTransfer {
  amountCents: number;
  /** The SETTLEMENT currency of the transfer (A1): the balance transaction's
   *  currency — the order currency under same-currency settlement, the FX
   *  settlement currency Stripe actually credited under FX settlement. */
  currency: string;
  /** The PaymentIntent's latest succeeded charge (A5) — passed as the
   *  transfer's source_transaction so the payout is tied to that charge's
   *  funds rather than the platform's available balance. */
  sourceChargeId: string;
}

export async function sellerNetTransfer(order: PayoutOrder, stripe: Stripe): Promise<SellerNetTransfer> {
  if (!order.payment_intent_id) throw new Error("inconsistent_state: paid order missing payment intent");
  const pi = await stripe.paymentIntents.retrieve(order.payment_intent_id, {
    expand: ["latest_charge.balance_transaction"],
  });
  // THI-375 R2: the expanded latest_charge must be an object in a succeeded
  // state — anything else fails closed with a precise reason instead of a
  // confusing "missing balance transaction".
  const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  if (!charge || charge.status !== "succeeded") {
    throw new Error(`payout_netting_unavailable: no succeeded charge on ${order.payment_intent_id}`);
  }
  const bt = typeof charge.balance_transaction === "object" ? charge.balance_transaction : null;
  if (!bt) throw new Error(`payout_netting_unavailable: no balance transaction on charge ${charge.id}`);
  const gross = payoutBaseCents(order);
  const chargeTotal = chargeTotalCents(order);
  const presentment = order.currency.toLowerCase();
  // A1 presentment exactness (spec THI-2467 §7 step 5): the charge must be
  // this order's currency for this order's full total (item + shipping + the
  // quote-mode label line + the stored D3 buyer-protection fee line). A
  // dashboard manipulation or partial capture would
  // silently skew the derived FX amount, so it fails closed before any
  // settlement math. (This generalizes the THI-375 R1 invariant from the
  // balance transaction to the charge itself — the balance transaction check
  // moves to the settlement step below.)
  if (charge.currency !== presentment || charge.amount !== chargeTotal) {
    throw new Error(
      `payout_charge_mismatch: charge ${charge.id} presented ${charge.amount} ${charge.currency} ≠ order total ${chargeTotal} ${presentment}`,
    );
  }
  // A1 structural settlement binding (spec §7 step 6; THI-2471 note N3,
  // probe THI-2473 confirmed `source` present-and-matching): the balance
  // transaction must NAME this charge as its source. A string source bound
  // to another charge fails closed — that transaction settles someone
  // else's charge and cannot prove the A5 source_transaction binding. An
  // absent/null source skips the check (the SDK may omit or untype the
  // field; presentment + settlement checks above still hold). The local
  // `typeof … === "string"` narrow is deliberate — it also covers null
  // without a non-null assertion.
  if (typeof bt.source === "string" && bt.source !== charge.id) {
    throw new Error(
      `payout_charge_mismatch: balance transaction ${bt.id} is bound to source ${bt.source}, not this charge ${charge.id}`,
    );
  }
  // A1 settlement amount (spec §7 step 7).
  let amount: number;
  if (bt.currency === presentment) {
    // Same-currency settlement: the balance transaction must BE the charge
    // (THI-375 R1 invariant; the error message stays byte-identical to the
    // pre-A1 wording — N2 parser stability) and the seller receives the
    // FULL gross base, exactly as before THI-2479 (THI-2130: no fee share,
    // no netting; the platform absorbs bt.fee, funded by the
    // buyer-protection fee pool, THI-1782).
    if (bt.amount !== chargeTotal) {
      throw new Error(
        `payout_charge_mismatch: balance transaction ${bt.amount} ${bt.currency} ≠ charge ${chargeTotal} ${presentment}`,
      );
    }
    amount = gross;
  } else {
    // FX settlement: the charge was presented in the order currency but
    // settled for the platform balance in bt.currency. The seller receives
    // the pro-rata settlement share, rounded half-up to whole cents —
    // integer-exact well below 2^53 (all inputs are integer cents bounded
    // by the charge). A sub-cent settlement (bt.amount 0 — F1) or a
    // degenerate round-to-0 (F5) fails closed: transferring 0 would be
    // rejected by Stripe anyway and a guessed minimum could move money on
    // the wrong base.
    if (bt.amount < 1) {
      throw new Error(
        `payout_netting_unavailable: settlement balance transaction ${bt.amount} ${bt.currency} on charge ${charge.id}`,
      );
    }
    amount = Math.round((gross * bt.amount) / chargeTotal);
    if (amount < 1) {
      throw new Error(
        `payout_netting_unavailable: settlement balance transaction ${bt.amount} ${bt.currency} on charge ${charge.id}`,
      );
    }
    // N2: the FX path is the only one that logs — one structured line for
    // the payout-verification runbook (docs/deploy-vps.md §5.3).
    console.log(
      `[payout] order ${order.id}: FX settlement accepted bt=${bt.amount} ${bt.currency} derived=${amount} for charge=${charge.amount} ${charge.currency} (presentment verified exact)`,
    );
  }
  // THI-2130/THI-1013: a payout base below 1 cent has nothing to move.
  if (gross < 1) throw new Error(`payout_netting_unavailable: payout base ${gross}c`);
  return { amountCents: amount, currency: bt.currency, sourceChargeId: charge.id };
}

/** B1-sibling (Security review THI-1013): a legal zero payout base — a
 * free item with no flat shipping. Nothing is due to the seller, so no
 * transfer exists or will ever exist (Stripe rejects amount-0 transfers);
 * `id` is null because there is nothing to reconcile at Stripe. Callers
 * settle the order via the `transfer_paid` transition (the sweep's rule-4
 * convergence point) instead of waiting for a webhook that cannot come. */
export interface ZeroBasePayout {
  zeroBase: true;
  id: null;
}

export type OrderTransfer = Stripe.Transfer | ZeroBasePayout;

/** THI-1681: check the destination account's transfer capability before
 *  moving money. The v1-view `capabilities.transfers` field serves BOTH
 *  legacy v1 accounts and v2 recipient accounts (sandbox-verified: a v2
 *  account with stripe_balance.stripe_transfers restricted reports
 *  `transfers: "inactive"` on GET /v1/accounts/:id). Active → ok; explicitly
 *  not-active → throw (callers already treat a failed transfer create the
 *  same way — the order sits in payout_pending and the sweep retries); a
 *  missing capabilities block (older v1 shapes) defers to Stripe's own
 *  rejection rather than guessing. If the retrieve itself fails, defer to
 *  Stripe: this guard sharpens the error and moves it earlier, it is not
 *  the enforcement boundary — transfers.create rejects unready accounts
 *  server-side, and callers handle that rejection identically. */
export async function ensureTransferable(accountId: string, stripe: Stripe = getStripe() ?? undefined!): Promise<void> {
  let acct: Stripe.Account | null = null;
  try {
    acct = await stripe.accounts.retrieve(accountId);
  } catch {
    return; // retrieve unavailable/failed → Stripe enforces at transfers.create
  }
  const transfers = acct?.capabilities?.transfers;
  if (transfers === undefined || transfers === "active") return;
  throw new Error(
    `payout_account_not_ready: ${accountId} transfer capability is ${transfers} — seller must complete payout onboarding`,
  );
}

export async function createTransferForOrder(
  order: PayoutOrder,
  destination: string,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<OrderTransfer> {
  // B1-sibling (THI-1013): base 0 (free listing) is schema-legal and
  // quote-mode-eligible. The old fail-closed throw (net < 1) wedged such
  // orders in payout_pending forever — no transfer could ever satisfy it.
  // Nothing to net or transfer: settle as an explicit zero-base outcome.
  // The balance-transaction read is skipped: with no funds moving, a
  // charge mismatch has nothing to corrupt (R1 guards transfers only).
  if (payoutBaseCents(order) <= 0) return { zeroBase: true, id: null };
  // THI-1681: net first, then the capability check, then move money — a
  // netting failure must surface before an onboarding-gap failure so the
  // operator sees the money-math problem, not the seller's KYC state.
  const { amountCents, currency, sourceChargeId } = await sellerNetTransfer(order, stripe);
  await ensureTransferable(destination, stripe);
  // application_fee_amount is omitted → 0: the platform takes no cut (§6.1).
  // The Stripe processing fee is covered by the platform (THI-2130; ADR 0003
  // amendment 2) — the seller receives the full base; the absorbed fee is
  // funded by the buyer-protection fee pool (THI-1782).
  return stripe.transfers.create(
    {
      amount: amountCents,
      // A1 (spec THI-2467 §7 step 9): the transfer moves in the SETTLEMENT
      // currency the source charge's balance transaction credits. Under
      // same-currency settlement that equals order.currency.toLowerCase()
      // byte-for-byte (the pre-A1 snapshot); under FX settlement it is
      // bt.currency — a presentment-currency source_transaction transfer is
      // rejected by Stripe (probe THI-2473: 400).
      currency,
      destination,
      // A5 (spec docs/specs/thi1611-payments-card-only.md §A5): tie the
      // transfer to the buyer's charge instead of the platform's available
      // balance. Per Stripe (SDK v23 TransferCreateParams.source_transaction):
      // funds transfer before they are added to the available balance — the
      // transfer lands immediately and its funds become spendable by the
      // seller when the source charge settles, instead of failing with
      // balance_insufficient while card funds are still pending. The amount
      // is bounded by the payout base: amount = gross ≤ charge total.
      source_transaction: sourceChargeId,
    },
    { idempotencyKey: `payout:${order.id}` },
  );
}

// ---------------------------------------------------------------------------
// Settle-aware refunds (buyer-paid shipping §6) — one helper, every site

/** The buyer's label line, if the order is in quote mode. */
export function labelLineCents(order: Pick<RefundOrder, "label_quote">): number {
  return order.label_quote?.amount_cents ?? 0;
}

/** A platform label was bought for this order (label_purchase present) — the
 * line was procured with the buyer's money and is retained against it. */
export function lineRetained(order: Pick<RefundOrder, "label_purchase">): boolean {
  return order.label_purchase != null;
}

/** The own-label partial refund (`labelrefund:{order_id}`) already fired —
 * the line is back with the buyer; a full refund must not repeat it. */
export function lineRefunded(order: Pick<RefundOrder, "label_quote">): boolean {
  return order.label_quote?.line_refund_id != null;
}

/** Per-site refund policy for the label line when a platform label was
 * bought (retained): `exclude_label` — the buyer bears the bought label
 * (cancel, stale-sale, never-shipped, admin default); `include_label` — the
 * deployment bears its own procurement (carrier failure with a platform
 * label, and sites that can only run before any purchase). */
export type LabelLinePolicy = "exclude_label" | "include_label";

/**
 * Settle-aware refund amount (§6):
 *
 *   chargeTotalCents
 *   − (lineRetained AND policy excludes ? labelLineCents : 0)
 *   − (lineRefunded ? labelLineCents : 0)
 *
 * The two deductions are structurally exclusive; should a future feature
 * ever stack them, this over-deducts (refunds too little — alertable via the
 * C1 operator alert) and the clamp keeps it within [0, charge].
 */
export function refundCents(order: RefundOrder, policy: LabelLinePolicy): number {
  const total = chargeTotalCents(order);
  let amount = total;
  if (lineRetained(order) && policy === "exclude_label") amount -= labelLineCents(order);
  if (lineRefunded(order)) amount -= labelLineCents(order);
  return Math.max(0, Math.min(amount, total));
}

/**
 * C1 carry-forward (THI-988): the stacked state `label_purchase ∧
 * label_quote.line_refund_id` is structurally impossible (the own-label
 * refund fires only while no label was bought), but if it ever appears the
 * refund helper over-deducts — refunds too little. Make the alert concrete:
 * console.error floor + a deduped operator alert (opalert:{ref}), never
 * breaking the refund path over the alert itself.
 */
async function alertLabelRefundStackIfPresent(order: RefundOrder): Promise<void> {
  if (!(lineRetained(order) && lineRefunded(order))) return;
  const line = labelLineCents(order);
  console.error(
    `[refund] C1 stacked state on order ${order.id}: label_purchase ∧ line_refund_id both set (line ${line}c) — ` +
      `refundCents will over-deduct; operator reconciliation needed`,
  );
  await planOperatorAlert({
    kind: "label_refund_stack",
    ref: `label_stack:${order.id}`,
    subject: `Order ${order.id}: label line both retained and refunded`,
    payload: { order_id: order.id, label_line_cents: line },
  }).catch(() => undefined); // the console.error floor already fired
}

/** B1 (Security review THI-1013): the legal zero-remainder refund outcome.
 * Stripe rejects `amount: 0` with invalid_request_error, so no refund object
 * can exist for a nothing-due remainder; the transition still fires. `id`
 * carries the own-label line refund when that already returned the buyer's
 * label money (keeping refund_id-based reconcile guards sound), else null —
 * replaying the site recomputes the same outcome with no Stripe call, so a
 * null id stays idempotent. */
export interface NothingDueRefund {
  nothingDue: true;
  id: string | null;
}

export type OrderRefund = Stripe.Refund | NothingDueRefund;

/** B1 (THI-1013): narrow the refund union — Stripe.Refund carries no
 * `nothingDue` marker, so this is the one safe discriminator. */
export function isNothingDueRefund(refund: OrderRefund): refund is NothingDueRefund {
  return (refund as NothingDueRefund).nothingDue === true;
}

export async function createRefundForOrder(
  order: RefundOrder,
  paymentIntentId: string,
  stripe: Stripe = getStripe() ?? undefined!,
  labelLinePolicy: LabelLinePolicy = "exclude_label",
): Promise<OrderRefund> {
  await alertLabelRefundStackIfPresent(order);
  // Settle-aware amount (§6): identical to chargeTotalCents in every state
  // where no label was bought (flat mode, quote mode before purchase, and
  // the pre-payment sites); the label line leaves the refund only when a
  // platform label was bought under an excluding policy, or when
  // the own-label partial refund already returned it.
  const amount = refundCents(order, labelLinePolicy);
  // B1 (THI-1013): a zero remainder is legal — a free item whose charge is
  // the label line only (bought, excluding policy), the C1 clamp bottoming
  // out, or a fully line-refunded zero-price charge. Stripe would reject
  // amount 0 (invalid_request_error), which wedged the transition at every
  // refund site. Nothing is due: settle without a Stripe call, surfacing
  // the line refund id when the own-label refund already paid the buyer.
  if (amount <= 0) {
    const lineRefundId = order.label_quote?.line_refund_id ?? null;
    console.error(
      `[refund] order ${order.id}: refund remainder ${amount}c — nothing due` +
        (lineRefundId ? `; settled by own-label line refund ${lineRefundId}` : "; no Stripe refund created"),
    );
    return { nothingDue: true, id: lineRefundId };
  }
  return stripe.refunds.create(
    { payment_intent: paymentIntentId, amount },
    { idempotencyKey: `refund:${order.id}` },
  );
}

/** Reconcile path (F3): retrieve instead of recreating. */
export async function retrieveTransfer(
  transferId: string,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<Stripe.Transfer | null> {
  return stripe.transfers.retrieve(transferId).catch(() => null);
}

export async function retrieveRefund(
  refundId: string,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<Stripe.Refund | null> {
  return stripe.refunds.retrieve(refundId).catch(() => null);
}

// ---------------------------------------------------------------------------
// Seller payout onboarding (§6.3; rev 3 OQ3: asked, not mandatory;
// THI-1681: creation + onboarding links moved to the Accounts v2 API —
// THI-571: Stripe rejects v1 `accounts.create` on this account, so the v1
// path is dead for NEW accounts. Legacy v1 account ids (none exist in prod
// or test as of 2026-11-26: sellers.stripe_account_id is NULL on all 54
// sellers) stay readable: the v1 GET /v1/accounts/:id works on v2 ids too
// (verified in sandbox), so retrieve/reconcile paths are version-agnostic.

export interface PayoutSetup {
  stripeAccountId: string;
  onboardedAt: Date | null;
}

/** v2 recipient accounts require a contact email (sandbox-verified 400
 *  invalid_fields when absent). Sellers created through signup always have
 *  one; API-key-seeded sellers may not — the tool surfaces this as a
 *  recoverable `email_required` error, never a generic 500. */
export class PayoutSetupEmailRequiredError extends Error {
  constructor() {
    super("payout setup requires an account email (Stripe contact_email)");
    this.name = "PayoutSetupEmailRequiredError";
  }
}

/** THI-2294 SB-1 (seller-balance spec §S1): the manual payout schedule could
 *  not be set/confirmed on a flag-on (SELLER_MANUAL_PAYOUTS) account. The
 *  account is treated as NOT activation-ready — the activation/session
 *  surfaces refuse until the schedule is confirmed manual (SB-2's flip gate
 *  and SB-3's endpoints re-assert). Fail closed: money must never sit on a
 *  Stripe-default (auto-sweeping) schedule under manual-payouts mode. */
export class PayoutScheduleNotManualError extends Error {
  constructor(
    readonly stripeAccountId: string,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(`payout schedule not confirmed manual for ${stripeAccountId}: ${detail}`, options);
    this.name = "PayoutScheduleNotManualError";
  }
}

/** THI-2662 (THI-2659 F2): a whole-balance payout was refused by the
 *  choke-point gate because the RA5 ops fraud withhold —
 *  `metadata.payout_fraud_hold` on the connected account
 *  (docs/deploy-vps.md §5.7) — is active. The gate runs inside
 *  createWholeBalancePayout BEFORE any balance read or payouts.create, so
 *  this error can never describe a partial state. Refusal mapping happens
 *  at the caller: the manual endpoint maps it to a deliberately neutral
 *  409 `payout_hold_active` (+ `payout_fraud_hold_block` security event);
 *  the sweep classifies it as its withhold path (hold extension + alert).
 *  Never surface the flag or its cause to the seller. */
export class PayoutFraudHoldError extends Error {
  constructor(readonly stripeAccountId: string) {
    super(`payout withheld: ops fraud hold active for ${stripeAccountId}`);
    this.name = "PayoutFraudHoldError";
  }
}

/** Canonical parser for the RA5 ops fraud indicator (docs/deploy-vps.md
 *  §5.7, THI-2662): ops sets `metadata.payout_fraud_hold` to exactly "1"
 *  ("true" accepted for safety) during the T−72h out-of-band verification.
 *  ONE parser, one truthiness rule — balance-sweep.ts imports this instead
 *  of keeping a local copy. Case-sensitive allowlist: unset/"0"/"false"/
 *  anything else is OFF. */
export function fraudFlagFromMetadata(metadata: Record<string, string> | undefined | null): boolean {
  return ["1", "true"].includes(String(metadata?.payout_fraud_hold ?? ""));
}

/** Decision-time fraud re-check (THI-2662 — THI-2659 F2): one fresh,
 *  uncached accounts.retrieve immediately before money movement — the same
 *  freshness standard the sweep's F1 fix set. Fail closed: a failed
 *  retrieve propagates and no payout create has run. */
async function freshFraudFlag(accountId: string, stripe: Stripe): Promise<boolean> {
  const account = await stripe.accounts.retrieve(accountId);
  return fraudFlagFromMetadata(account.metadata);
}

/** Set the payout schedule to manual via /v1/balance_settings (probe-accepted
 *  for `dashboard: none`; seller-balance spec §S1, SB-1). Confirms the
 *  RESPONSE reads interval=manual — an accepted-but-unapplied call must
 *  never pass. Throws PayoutScheduleNotManualError on failure: the account
 *  is not activation-ready, never a silently auto-sweeping balance. */
export async function setManualPayoutSchedule(
  accountId: string,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<void> {
  let settings: Stripe.BalanceSettings;
  try {
    settings = await stripe.balanceSettings.update(
      { payments: { payouts: { schedule: { interval: "manual" } } } },
      { stripeAccount: accountId },
    );
  } catch (e) {
    throw new PayoutScheduleNotManualError(
      accountId,
      `balance_settings update failed: ${(e as Error).message}`,
      { cause: e },
    );
  }
  const interval = settings.payments?.payouts?.schedule?.interval;
  if (interval !== "manual") {
    throw new PayoutScheduleNotManualError(
      accountId,
      `schedule interval reads ${JSON.stringify(interval ?? null)} after update`,
    );
  }
}

/** Thrown before an account is created for a seller with no saved address:
 *  the account's country decides which identity and bank details Stripe asks
 *  for, so it is never guessed. Surfaced as `country_required`. */
export class PayoutSetupCountryRequiredError extends Error {
  constructor() {
    super("payout setup requires the seller's country (no saved address, none chosen)");
    this.name = "PayoutSetupCountryRequiredError";
  }
}

export class PayoutSetupCountryNotSupportedError extends Error {
  constructor() {
    super("chosen payout country is not supported on this deployment");
    this.name = "PayoutSetupCountryNotSupportedError";
  }
}

/** The countries a seller can pick for a payout account: the deployment's
 *  SELLER_COUNTRY_ALLOWLIST, or every ISO code when none is set (Stripe then
 *  has the last word). */
export function payoutCountries(): string[] {
  return [...(orderFlowConfig().sellerCountryAllowlist ?? ISO3166_ALPHA2)].sort();
}

/** A saved address wins over the seller's pick; a pick must be supported. */
async function resolvePayoutCountry(sellerId: string, chosen: string | undefined): Promise<string | null> {
  const saved = await payoutCountryFor(sellerId);
  if (saved || !chosen) return saved;
  const country = normalizeCountryCode(chosen);
  if (!payoutCountries().includes(country)) throw new PayoutSetupCountryNotSupportedError();
  return country;
}

/** The seller's payout country for account creation: their most relevant
 *  address country (default first, then most recently used), or null.
 *  Prefill only — Stripe's hosted onboarding collects
 *  the authoritative identity; identity.country remains editable via
 *  accounts.update until onboarding completes (sandbox-verified).
 *  Caller supplies the seller's id; NULL when the seller has no address. */
async function payoutCountryFor(sellerId: string): Promise<string | null> {
  const r = await pool.query<{ country: string | null }>(
    `SELECT (SELECT a.country FROM account_addresses a WHERE a.account_id = $1
             ORDER BY a.is_default DESC, a.last_used_at DESC NULLS LAST, a.created_at DESC
             LIMIT 1) AS country`,
    [sellerId],
  );
  return r.rows[0]?.country ?? null;
}

/** Keep an existing account's identity.country aligned with the seller's
 *  current address country while onboarding has NOT completed (transfers
 *  capability not active — the same v1-view field serves v2 recipient
 *  accounts, sandbox-verified). Only v2 accounts (v1-view `type: "none"`)
 *  are updated; legacy v1 accounts are left untouched, and any failure is
 *  swallowed — a stale prefill must never break link minting. */
async function syncPayoutCountry(
  accountId: string,
  sellerId: string,
  stripe: Stripe,
  chosen?: string,
): Promise<void> {
  // Outside the try: an unsupported pick is the caller's error, not a stale prefill.
  const country = await resolvePayoutCountry(sellerId, chosen);
  if (!country) return;
  try {
    const acct = await stripe.accounts.retrieve(accountId);
    if (acct.type !== "none") return; // legacy v1 account — hands off
    const active = acct.capabilities?.transfers === "active";
    if (active) return;
    if ((acct.country ?? "").toUpperCase() === country.toUpperCase()) return;
    await stripe.v2.core.accounts.update(accountId, { identity: { country } });
  } catch {
    // Prefill-only best effort: never fail payout setup over it.
  }
}

/**
 * The seller's connected-account id, creating a v2 recipient account once
 * (THI-1681: Accounts v2 — marketplace recipient configuration, transfers
 * only, NO merchant/card-payments; Express dashboard; platform collects
 * fees and bears losses — the one Dashboard-acknowledged combination Stripe
 * allows for recipient+stripe_transfers, docs.stripe.com/connect/marketplace/tasks/create).
 * Concurrent calls can briefly create two accounts; the UPDATE…WHERE NULL
 * arbitration keeps exactly one stored — the loser account stays unused in
 * Stripe (harmless; cleaned up by the seller's own Stripe dashboard).
 * Throws PayoutSetupEmailRequiredError when the seller has no email (v2
 * requires contact_email), PayoutSetupCountryRequiredError when neither a
 * saved address nor `chosenCountry` names a country.
 */
export async function getOrCreateStripeAccount(
  sellerId: string,
  stripe: Stripe = getStripe() ?? undefined!,
  chosenCountry?: string,
): Promise<string> {
  const existing = await pool.query<{ stripe_account_id: string | null }>(
    "SELECT stripe_account_id FROM sellers WHERE id = $1",
    [sellerId],
  );
  const current = existing.rows[0]?.stripe_account_id;
  if (current) {
    await syncPayoutCountry(current, sellerId, stripe, chosenCountry);
    return current;
  }

  const owner = await pool.query<{ email: string | null }>(
    "SELECT email FROM sellers WHERE id = $1",
    [sellerId],
  );
  const email = owner.rows[0]?.email ?? null;
  if (!email) throw new PayoutSetupEmailRequiredError();

  // THI-1678 (parent decision 2026-11-26): v2 account creation carries the
  // seller's country (v1 sent none and Stripe defaulted it to the platform's
  // Estonia), and it is never defaulted. include keeps identity + recipient state in the create response
  // so the arbitration loser is fully described in logs.
  // THI-2294 SB-1 (seller-balance spec §S1/§S10): under the deployment flag
  // new accounts are `dashboard: "none"` — no Stripe login, ever; Thingery
  // collects requirements on its own page. The v2 recipient shape is
  // otherwise identical to the express one (country prefill, contact_email,
  // seller metadata, platform-collected fees/losses,
  // stripe_balance.stripe_transfers — the probe-accepted shape). Flag off ⇒
  // byte-identical params (O5: the code default never flips).
  const manualPayouts = orderFlowConfig().sellerManualPayouts;
  const country = await resolvePayoutCountry(sellerId, chosenCountry);
  if (!country) throw new PayoutSetupCountryRequiredError();
  const account = await stripe.v2.core.accounts.create({
    dashboard: manualPayouts ? "none" : "express",
    identity: { country },
    contact_email: email,
    metadata: { seller_id: sellerId },
    defaults: { responsibilities: { fees_collector: "application", losses_collector: "application" } },
    configuration: {
      recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
    },
    include: ["configuration.recipient", "identity"],
  });
  const won = await pool.query(
    "UPDATE sellers SET stripe_account_id = $2 WHERE id = $1 AND stripe_account_id IS NULL",
    [sellerId, account.id],
  );
  if (won.rowCount === 1) {
    if (manualPayouts) {
      // §S1, load-bearing: without a manual schedule Stripe's default
      // schedule could sweep the balance on its own timing — the
      // whole-balance/holding-limit model (§S4/S5) has no substrate. The id
      // is stored FIRST (no orphan-account churn on retry) and a failure
      // throws the explicit not-activation-ready error — fail closed.
      await setManualPayoutSchedule(account.id, stripe);
    }
    return account.id;
  }
  const reread = await pool.query<{ stripe_account_id: string | null }>(
    "SELECT stripe_account_id FROM sellers WHERE id = $1",
    [sellerId],
  );
  return reread.rows[0]?.stripe_account_id ?? account.id;
}

/** THI-2294 F2 (seller-balance spec §S2/§S8, rev 6): Stripe ACCEPTS hosted
 *  onboarding links for `dashboard: none` accounts (THI-2293 spike evidence),
 *  so "dead" is enforced here, fail closed — on a SELLER_MANUAL_PAYOUTS
 *  deployment no Stripe-hosted flow may ever exist (board decision 1: the
 *  platform owns requirement collection on its own activation page). The
 *  mint throws this explicit error and fires a deduped operator alert
 *  (opalert:payout_hosted_link_disabled:{account_id}); callers surface it as
 *  a machine-readable failure, never a hosted URL. Flag off ⇒ byte-identical
 *  behaviour (O5). */
export class PayoutHostedLinkDisabledError extends Error {
  constructor(readonly stripeAccountId: string) {
    super(
      `payout hosted onboarding link disabled for ${stripeAccountId} — SELLER_MANUAL_PAYOUTS deployment; use the Thingery activation page`,
    );
    this.name = "PayoutHostedLinkDisabledError";
  }
}

/** Stripe-hosted onboarding link (Accounts v2 account_links, §6.3 + THI-1681).
 *  Single-use, HTTPS-only URLs (even in sandbox); refresh/return both land on
 *  the payout-setup page, which re-calls get_payout_setup for a fresh link.
 *  THI-2294 F2: refused outright on flag-on deployments — see
 *  PayoutHostedLinkDisabledError. */
export async function createOnboardingLink(
  stripeAccountId: string,
  baseUrl: string,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<Stripe.V2.Core.AccountLink> {
  if (orderFlowConfig().sellerManualPayouts) {
    console.error(
      `[payouts] hosted onboarding link refused for ${stripeAccountId} — SELLER_MANUAL_PAYOUTS deployment (THI-2294 F2)`,
    );
    // The console.error floor already fired; the alert must never break the
    // refusal path itself (same posture as alertLabelRefundStackIfPresent).
    await planOperatorAlert({
      kind: "payout_hosted_link_disabled",
      ref: `payout_hosted_link_disabled:${stripeAccountId}`,
      subject: "Hosted onboarding link mint attempted on a manual-payouts deployment",
      payload: { stripe_account_id: stripeAccountId },
    }).catch(() => undefined);
    throw new PayoutHostedLinkDisabledError(stripeAccountId);
  }
  return stripe.v2.core.accountLinks.create({
    account: stripeAccountId,
    use_case: {
      type: "account_onboarding",
      account_onboarding: {
        refresh_url: `${baseUrl}/order/payout-setup`,
        return_url: `${baseUrl}/order/payout-setup`,
      },
    },
  });
}

/** Payout readiness snapshot for tool responses (onboarded_at set by PR-6). */
export async function getPayoutSetup(sellerId: string): Promise<PayoutSetup | null> {
  const r = await pool.query<{ stripe_account_id: string | null; stripe_onboarded_at: Date | null }>(
    "SELECT stripe_account_id, stripe_onboarded_at FROM sellers WHERE id = $1",
    [sellerId],
  );
  const row = r.rows[0];
  if (!row?.stripe_account_id) return null;
  return { stripeAccountId: row.stripe_account_id, onboardedAt: row.stripe_onboarded_at };
}

/** payments_not_configured guard shared by every stripe-mode surface. */
export function stripeConfigured(): boolean {
  return orderFlowConfig().stripePaymentsEnabled;
}

// ---------------------------------------------------------------------------
// THI-2294 SB-3 — seller-balance payout REST support (spec §S2/§S3/§S5/§S8/§S9).
// Three pieces live here so routes.ts stays thin and the balance snapshot can
// be shared with SB-8's get_seller_balance MCP tool:
//   1. createAccountSession — v2 account-session mint with the RA2 fixed
//      component-set allowlist (activation / read-only balance sets).
//   2. createWholeBalancePayout — server-derived whole-balance payouts with
//      per-account single-flight, hour-bucket idempotency keys and the
//      stale-amount retry-once rule (O1).
//   3. getSellerBalanceSnapshot — the balance page / tool payload.

/** The `disable_stripe_user_authentication` feature is REQUIRED and identical
 *  on every minted component — probe-accepted for `dashboard: none` accounts
 *  and refused for express ones (THI-2293 spike evidence). */
const CONNECT_COMPONENT_FEATURES = { disable_stripe_user_authentication: true };

/** RA2 activation set (§S2): requirement collection, Stripe notices, and the
 *  account-management component (bank/contact review). MINTABLE ONLY through
 *  the RA1-gated path — bank-detail editing demands fresh credential auth. */
const ACTIVATION_COMPONENTS = {
  account_onboarding: { enabled: true, features: { ...CONNECT_COMPONENT_FEATURES } },
  notification_banner: { enabled: true, features: { ...CONNECT_COMPONENT_FEATURES } },
  account_management: { enabled: true, features: { ...CONNECT_COMPONENT_FEATURES } },
};

/** RA2 read-only set (§S5): balances + payouts list with payout CREATION
 *  disabled — `standard_payouts` must match on both components (spike:
 *  "true on balances AND payouts (must match)"); false on both = list/read
 *  only, so the embedded component can never create a payout that bypasses
 *  the whole-balance endpoint. This set is UNGATED and, by construction,
 *  never contains `account_management` (RA2 back door: the allowlist below
 *  simply has no entry for it). */
const BALANCE_COMPONENTS = {
  balances: { enabled: true, features: { standard_payouts: false, ...CONNECT_COMPONENT_FEATURES } },
  payouts: { enabled: true, features: { standard_payouts: false, ...CONNECT_COMPONENT_FEATURES } },
};

/** The fixed allowlist of mintable component sets (RA2). Callers name a SET,
 *  never raw components — the endpoint cannot express any other shape. */
export type AccountSessionSet = "activation" | "balance";

const COMPONENT_SETS: Record<AccountSessionSet, Record<string, unknown>> = {
  activation: ACTIVATION_COMPONENTS,
  balance: BALANCE_COMPONENTS,
};

export interface AccountSessionSecret {
  clientSecret: string;
  stripeAccountId: string;
}

/** Mints a v2 account session for the connected account with the given fixed
 *  component set (probe-accepted shape, THI-2293: POST /v2/core/account_sessions,
 *  JSON body — the v2 API is not yet a typed resource in stripe-node 23, so
 *  this rides the SDK's raw request; the client pins the same API version the
 *  probe validated, 2026-09-30.endive). Asserts the manual payout schedule
 *  first (§S2 — get-or-create + assert + mint; fail closed via
 *  PayoutScheduleNotManualError when the schedule cannot be confirmed).
 *  NOTE: the RA1 re-auth gate lives at the endpoint layer (routes.ts) — it
 *  reads sellers.last_credential_auth_at, not Stripe. */
export async function createAccountSession(
  accountId: string,
  set: AccountSessionSet,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<AccountSessionSecret> {
  await setManualPayoutSchedule(accountId, stripe);
  const session = (await stripe.rawRequest("post", "/v2/core/account_sessions", {
    account: accountId,
    components: COMPONENT_SETS[set],
  })) as { client_secret?: string };
  if (!session?.client_secret) {
    throw new Error(`account session mint returned no client_secret for ${accountId}`);
  }
  return { clientSecret: session.client_secret, stripeAccountId: accountId };
}

/** Stale-amount conflict (§S3/O1): the balance moved between the read and the
 *  payout create (a concurrent inbound transfer can only shrink the
 *  transferable amount — Stripe rejects above-aggregate-available creates by
 *  contract). After the single retry the endpoint surfaces this as
 *  `payout_balance_conflict`. */
export class PayoutBalanceConflictError extends Error {
  constructor(readonly currency: string) {
    super(`payout amount went stale for ${currency} after the retry`);
    this.name = "PayoutBalanceConflictError";
  }
}

/** Stripe's rejection text for creates above the aggregate available balance
 *  (docs.stripe.com/connect/manual-payouts) and the probe's observed "insufficient
 *  funds" refusal. Matched case-insensitively against the error message; only
 *  these rejections trigger the re-read + retry-once, everything else rethrows. */
function isInsufficientBalanceRejection(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const msg = (e as { type?: string; message?: string });
  if (msg.type !== undefined && msg.type !== "invalid_request_error") return false;
  return /insufficient|available balance|aggregate available/i.test(msg.message ?? "");
}

/** UTC hour bucket for the idempotency key families (§S5): a double-click
 *  inside the hour with an unchanged balance replays the same payout; a
 *  balance change yields a fresh key. `YYYY-MM-DDTHH` — always UTC. */
function utcHourBucket(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 13);
}

/** Per-account+currency single-flight (§S3): two concurrent whole-balance
 *  requests must never run two balance-read→create cycles against the same
 *  account — the second waits for the first to settle, then re-reads the
 *  balance itself. Single-instance posture, same as RateLimiter. */
const payoutSingleFlight = new Map<string, Promise<unknown>>();

async function withSingleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = payoutSingleFlight.get(key) ?? Promise.resolve();
  // Chain behind the previous run regardless of its outcome; the stored
  // promise swallows errors so the chain never rejects.
  const result = prev.then(fn, fn);
  const stored = result.catch(() => undefined);
  payoutSingleFlight.set(key, stored);
  // Drop the finished chain so the map cannot grow without bound — only if
  // no newer run has already chained behind this one.
  void stored.finally(() => {
    if (payoutSingleFlight.get(key) === stored) payoutSingleFlight.delete(key);
  });
  return result;
}

export interface CreatedPayoutSummary {
  id: string;
  amount: number;
  currency: string;
  status: string;
  arrival_date: number | null;
}

export interface WholeBalanceResult {
  payouts: CreatedPayoutSummary[];
  /** Money that landed mid-flight, left for the next action (§S3 — no loop). */
  residual: Array<{ currency: string; available: number }>;
}

export interface WholeBalanceOptions {
  /** Key family: `payout:whole` (seller-initiated, §S5) or `payout:auto`
   *  (holding-limit sweep, §S4/SB-6). */
  keyFamily: "payout:whole" | "payout:auto";
  /** Manual minimum in EUR cents — gates WHETHER a transfer runs (never how
   *  much; §S5). Applied to EUR balances only (single-currency marketplace;
   *  other currencies always transfer). 0 = off (launch default). */
  manualMinEurCents?: number;
  nowMs?: number;
}

/** Currency code → lowercase ISO key used in Stripe balance objects. */
function normCurrency(c: string): string {
  return c.toLowerCase();
}

/** Reads the connected account's per-currency available balance. */
async function readAvailableBalance(
  accountId: string,
  stripe: Stripe,
): Promise<Array<{ currency: string; available: number }>> {
  const balance = await stripe.balance.retrieve({}, { stripeAccount: accountId });
  return (balance.available ?? []).map((b) => ({
    currency: normCurrency(b.currency),
    available: b.amount,
  }));
}

/** Creates whole-balance payouts for the account: one payout per currency
 *  with available amount > 0, each carrying EXACTLY the read available amount
 *  as the API-required explicit `amount` (O1 — the amount is server-derived
 *  and can never be client-shaped). Serialized per account by the
 *  single-flight gate; re-asserts the manual schedule per call (§S5), then
 *  runs the fraud-hold choke-point gate on a fresh flag read (THI-2662 —
 *  every whole-balance path crosses this one function, so the RA5 ops
 *  withhold is enforced by construction). Refusal mapping happens at the
 *  caller: PayoutScheduleNotManualError → `payout_schedule_not_manual`,
 *  PayoutFraudHoldError → `payout_hold_active` (neutral; endpoint) or the
 *  sweep's withhold classification, PayoutBalanceConflictError →
 *  `payout_balance_conflict`. */
export async function createWholeBalancePayout(
  accountId: string,
  options: WholeBalanceOptions,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<WholeBalanceResult> {
  return withSingleFlight(`payout:${accountId}`, async () => {
    // §S5: manual schedule re-asserted per request — a schedule drift back to
    // automatic must stop money movement here, not at Stripe's next sweep.
    await setManualPayoutSchedule(accountId, stripe);

    // THI-2662 (THI-2659 F2): decision-time fraud re-check on a fresh,
    // uncached read — inside the single-flight so a queued second call
    // re-reads the flag after the first settles. Fail closed: a failed read
    // throws here, before any balance read or payouts.create.
    if (await freshFraudFlag(accountId, stripe)) {
      throw new PayoutFraudHoldError(accountId);
    }

    const minEurCents = options.manualMinEurCents ?? 0;
    let available = await readAvailableBalance(accountId, stripe);
    const created: CreatedPayoutSummary[] = [];

    for (const entry of available) {
      if (entry.available <= 0) continue;
      // §S5 (owner decision 2026-12-01 16:41): the minimum gates whether the
      // transfer runs at all, never how much moves. EUR-denominated config vs
      // EUR balances only; 0 = off at launch so any positive balance moves.
      if (entry.currency === "eur" && minEurCents > 0 && entry.available < minEurCents) {
        throw new PayoutBelowMinimumError(minEurCents / 100);
      }
      const amount = entry.available;
      const key = `${options.keyFamily}:${accountId}:${entry.currency}:${amount}:${utcHourBucket(options.nowMs)}`;
      try {
        created.push(await createOnePayout(accountId, entry.currency, amount, key, stripe));
      } catch (e) {
        if (!isInsufficientBalanceRejection(e)) throw e;
        // Stale amount (O1): money landed between read and create. Re-read
        // and retry ONCE with a fresh amount + key; a second conflict is
        // surfaced as payout_balance_conflict (never an overdraw — Stripe
        // rejects above-aggregate-available creates by contract).
        const fresh = (await readAvailableBalance(accountId, stripe)).find(
          (b) => b.currency === entry.currency,
        );
        if (!fresh || fresh.available <= 0) {
          // The balance vanished entirely — nothing left to move for this
          // currency; skip it (the residual read below reports the truth).
          continue;
        }
        const retryKey = `${options.keyFamily}:${accountId}:${entry.currency}:${fresh.available}:${utcHourBucket(options.nowMs)}`;
        try {
          created.push(await createOnePayout(accountId, entry.currency, fresh.available, retryKey, stripe));
        } catch (e2) {
          if (isInsufficientBalanceRejection(e2)) throw new PayoutBalanceConflictError(entry.currency);
          throw e2;
        }
      }
    }
    if (created.length === 0) throw new NothingToTransferError();
    // §S3: report any residual (money that landed mid-flight) — no loop.
    const residual = (await readAvailableBalance(accountId, stripe)).filter((b) => b.available > 0);
    return { payouts: created, residual };
  });
}

/** One payout create: explicit amount + family idempotency key. Summaries
 *  are derived from the create response (never a second read per payout). */
async function createOnePayout(
  accountId: string,
  currency: string,
  amount: number,
  idempotencyKey: string,
  stripe: Stripe,
): Promise<CreatedPayoutSummary> {
  const payout = await stripe.payouts.create(
    { amount, currency, metadata: { source: "thingery_whole_balance" } },
    { idempotencyKey, stripeAccount: accountId },
  );
  return {
    id: payout.id,
    amount: payout.amount,
    currency: normCurrency(payout.currency),
    status: payout.status,
    arrival_date: payout.arrival_date ?? null,
  };
}

/** §S5 refusal: no currency had a positive available balance. */
export class NothingToTransferError extends Error {
  constructor() {
    super("no positive available balance to transfer");
    this.name = "NothingToTransferError";
  }
}

/** §S5 refusal: a configured manual minimum (> 0) blocks the transfer; the
 *  minimum is echoed so the UI can explain the threshold. */
export class PayoutBelowMinimumError extends Error {
  constructor(readonly minimumEur: number) {
    super(`available balance is below the configured manual minimum of EUR ${minimumEur}`);
    this.name = "PayoutBelowMinimumError";
  }
}

// ---------------------------------------------------------------------------
// Shared balance snapshot (§S8): GET /api/payouts/balance (SB-3) and the
// get_seller_balance MCP tool (SB-8) render this exact shape.

export interface BalanceSnapshot {
  stripe_account_id: string;
  balances: Array<{ currency: string; available: number; pending: number }>;
  /** Last few payouts (id, amount, currency, status, arrival date). */
  payouts: CreatedPayoutSummary[];
  /** §S4 anchor estimate: days until the automatic holding-limit transfer
 *  (null while no anchor exists — no paid payout and no account date). */
  days_until_auto_transfer: number | null;
  holding_limit_days: number;
  auto_transfer_days: number;
  manual_payout_minimum_eur: number;
  balance_url: string;
}

/** The seller's whole-balance snapshot. Returns null when the seller has no
 *  connected account (callers map that to payout_account_not_ready).
 *  `webBaseUrl` is the deployment origin (PUBLIC_BASE_URL) — the balance
 *  page link the UI/tools surface. */
export async function getSellerBalanceSnapshot(
  sellerId: string,
  webBaseUrl: string,
  stripe: Stripe = getStripe() ?? undefined!,
): Promise<BalanceSnapshot | null> {
  const { rows } = await pool.query<{ stripe_account_id: string | null }>(
    "SELECT stripe_account_id FROM sellers WHERE id = $1",
    [sellerId],
  );
  const accountId = rows[0]?.stripe_account_id;
  if (!accountId) return null;

  const cfg = orderFlowConfig().payout;
  const [balance, payouts, account] = await Promise.all([
    stripe.balance.retrieve({}, { stripeAccount: accountId }),
    stripe.payouts.list({ limit: 5 }, { stripeAccount: accountId }),
    // Promise.resolve: the SDK returns promises, but a sync fake (test
    // convention in this repo) must not explode on the .catch.
    Promise.resolve(stripe.accounts.retrieve(accountId)).catch(() => null),
  ]);

  // Merge per-currency available/pending (available and pending lists can
  // cover different currency subsets).
  const byCurrency = new Map<string, { currency: string; available: number; pending: number }>();
  for (const b of balance.available ?? []) {
    byCurrency.set(normCurrency(b.currency), { currency: normCurrency(b.currency), available: b.amount, pending: 0 });
  }
  for (const p of balance.pending ?? []) {
    const key = normCurrency(p.currency);
    const entry = byCurrency.get(key) ?? { currency: key, available: 0, pending: 0 };
    entry.pending += p.amount;
    byCurrency.set(key, entry);
  }

  // §S4 dwell anchor estimate: the most recent SETTLED (paid) payout emptied
  // the balance at its creation — money present since then is at risk of the
  // holding limit. Without one, the account's creation date is the fallback;
  // SB-6's sweep refines the lazy earliest-transaction anchor — the estimate
  // here is advisory copy, not the enforcement clock.
  const paidPayouts = [...payouts.data].filter((p) => p.status === "paid");
  const latestPaidCreatedS = paidPayouts[0]?.created ?? null;
  const anchorS =
    latestPaidCreatedS ?? (account && "created" in account ? (account as { created?: number }).created ?? null : null);
  const daysUntil =
    anchorS !== null
      ? Math.max(0, cfg.autoTransferDays - Math.floor((Date.now() / 1000 - anchorS) / 86400))
      : null;

  return {
    stripe_account_id: accountId,
    balances: [...byCurrency.values()],
    payouts: payouts.data.map((p) => ({
      id: p.id,
      amount: p.amount,
      currency: normCurrency(p.currency),
      status: p.status,
      arrival_date: p.arrival_date ?? null,
    })),
    days_until_auto_transfer: daysUntil,
    holding_limit_days: cfg.holdingLimitDays,
    auto_transfer_days: cfg.autoTransferDays,
    manual_payout_minimum_eur: cfg.manualMinEur,
    balance_url: `${webBaseUrl.replace(/\/$/, "")}/account/balance`,
  };
}
