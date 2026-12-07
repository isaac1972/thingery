// Buyer-facing order flow (spec THI-3 rev 2 §2/§4.1/§4.2 + rev 3 §11.2) —
// PR-4: create_order, get_order, cancel_order. State changes go through the
// PR-2 transition core (src/orders.ts): the only direct write here is the
// order's own creation (#1), which reserves the item with the same
// conditional-UPDATE protocol (WHERE status='active' — 0 rows means a racing
// buyer won, never a double reservation; the partial unique index
// one_live_order_per_item backs it up).
//
// Money never moves here except refunds on stripe-mode cancellation (#8/#11),
// which use the PR-3 Stripe module's refund:{order_id} idempotency key and
// RECONCILE-don't-recreate on replay (THI-8 F3). The F2 paid-check refuses
// to cancel a paid-but-webhook-pending order instead of stranding money.

import { partyDisplayName } from "./display-names.js";
import { pool } from "./db.js";
import type { OrderRow, OrderStatus } from "./orders.js";
import { applyTransition, IllegalTransitionError, settleNothingDueRefund } from "./orders.js";
import { orderFlowConfig, type OrderFlowConfig } from "./config.js";
import { buyerProtectionBaseCents as buyerProtectionBase, buyerProtectionFeeCents as buyerProtectionFee } from "./fees.js";
import { RateLimiter } from "./rate-limit.js";
import { logSecurityEvent } from "./security-events.js";
import { AddressSuggestedError, verifyOrderAddress, type ShippingVerificationRecord } from "./address-verification.js";
import {
  getSellerDefaultOrigin,
  resolveShippingQuote,
  type ShippingQuoteOutcome, listingParcel } from "./shipping-quotes.js";
import {
  createCheckoutSession,
  createRefundForOrder,
  expireCheckoutSession,
  getCheckoutPaymentStatus,
  getStripe,
} from "./stripe.js";

export class OrderFlowError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "OrderFlowError";
  }
}

/** Validated by the tool layer's zod schema (F16); unknown keys rejected there. */
export interface ShippingAddress {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  postal_code: string;
  country: string;
}

export type {
  ShippingVerificationRecord,
  OrderVerificationOutcome,
} from "./address-verification.js";

export type OrderView = OrderRow & {
  item_title: string;
  payment_url: string | null;
  /** Party names as the counterparty may see them; only single-order reads carry them. */
  buyer_display_name?: string;
  seller_display_name?: string;
};

export interface CreateOrderInput {
  buyerId: string;
  itemId: string;
  shippingAddress?: ShippingAddress;
  paymentMode?: "stripe" | "off_platform";
  /** Buyer's choice after a correction was offered (PR3 wires it into
   *  create_order's input). Only "keep_original" exists today. */
  verificationChoice?: "keep_original";
}

/** payments configured deployment-wide AND seller payout-ready (§11.2). */
export async function sellerPayoutReady(
  sellerId: string,
  db: Pick<typeof pool, "query"> = pool,
): Promise<boolean> {
  const { rows } = await db.query<{ ready: boolean }>(
    "SELECT (stripe_account_id IS NOT NULL AND stripe_onboarded_at IS NOT NULL) AS ready FROM sellers WHERE id = $1",
    [sellerId],
  );
  return rows[0]?.ready === true;
}

/** THI-1625 B-1: payout-gate details for create_order — readiness plus the
 *  connected account's payout country (D4 allowlist input; NULL for legacy
 *  accounts until Stripe delivers their next account event). Kept separate
 *  from sellerPayoutReady (chat/sellers call that one) so its contract is
 *  untouched. */
interface SellerPayoutGate {
  ready: boolean;
  country: string | null;
}

export async function sellerPayoutGate(
  sellerId: string,
  db: Pick<typeof pool, "query"> = pool,
): Promise<SellerPayoutGate> {
  const { rows } = await db.query<{ ready: boolean; country: string | null }>(
    "SELECT (stripe_account_id IS NOT NULL AND stripe_onboarded_at IS NOT NULL) AS ready, stripe_account_country AS country FROM sellers WHERE id = $1",
    [sellerId],
  );
  return { ready: rows[0]?.ready === true, country: rows[0]?.country ?? null };
}

/** THI-1625 B-2 (thi1611 spec §B2): why card payment cannot happen for a
 *  listing under CARD_ONLY_MODE. One source of truth for every surface —
 *  create_order refusals, get_item flags, publish warnings,
 *  get_payout_setup, and the chat order preview — so a preview can never
 *  contradict an execute (THI-1788 advisory). Fixed precedence:
 *  payments_not_configured → seller_not_payout_ready →
 *  seller_country_not_allowed (D4) → free_item_not_orderable (D5). */
export type CardOnlyBlockReason =
  | "payments_not_configured"
  | "seller_not_payout_ready"
  | "seller_country_not_allowed";

/** Every card-only blocker incl. the item-price one (D5). */
export type CardOnlyOrderabilityReason = CardOnlyBlockReason | "free_item_not_orderable";

/** Payments-side blocker only (price-independent): lets get_payout_setup
 *  explain the seller's own payout gap without knowing any item price. */
export function cardOnlyPaymentsBlocker(
  cfg: Pick<OrderFlowConfig, "stripePaymentsEnabled" | "sellerCountryAllowlist">,
  input: { payoutReady: boolean; country: string | null },
): CardOnlyBlockReason | null {
  if (!cfg.stripePaymentsEnabled) return "payments_not_configured";
  if (!input.payoutReady) return "seller_not_payout_ready";
  if (
    cfg.sellerCountryAllowlist !== null &&
    (input.country === null || !cfg.sellerCountryAllowlist.has(input.country.trim().toUpperCase()))
  ) {
    return "seller_country_not_allowed";
  }
  return null;
}

export interface CardOnlyOrderability {
  orderable: boolean;
  /** First blocker in fixed precedence; null iff orderable. */
  reason: CardOnlyOrderabilityReason | null;
  /** Card payment possible for this listing at all (false for price-0:
   *  a card cannot apply — D5). */
  paymentAvailable: boolean;
}

export function cardOnlyOrderability(
  cfg: Pick<OrderFlowConfig, "stripePaymentsEnabled" | "sellerCountryAllowlist">,
  input: { priceCents: number; payoutReady: boolean; country: string | null },
): CardOnlyOrderability {
  const paymentsBlocker = cardOnlyPaymentsBlocker(cfg, input);
  if (paymentsBlocker) {
    return { orderable: false, reason: paymentsBlocker, paymentAvailable: false };
  }
  if (input.priceCents === 0) {
    return { orderable: false, reason: "free_item_not_orderable", paymentAvailable: false };
  }
  return { orderable: true, reason: null, paymentAvailable: true };
}

// Quote-path rate limit (spec docs/specs/order-create-rate-limit.md): every
// create_order call costs a live carrier shipment creation (the buyer-paid
// quote probe) plus a Stripe Checkout session, and the quote outcome is a
// validity oracle for carrier-side address/point validation — so the entry
// point gets a per-account brake, same token-bucket as the sibling limiters
// (ordermsg 20/h, quote_shipping 20/h; this path is strictly more expensive).
// In-memory and per process (single-instance v1 posture, src/rate-limit.ts);
// the cap is a constant, not env — the review names no knob.
export const ORDER_CREATE_PER_BUYER_PER_HOUR = 10;
export const orderCreateLimiter = new RateLimiter(ORDER_CREATE_PER_BUYER_PER_HOUR, 60 * 60_000);

export async function createOrder(
  input: CreateOrderInput,
  // Test seam: same injectable-default pattern as sendOrderMessage; callers
  // in production pass nothing and share the module-global bucket.
  limiter: RateLimiter = orderCreateLimiter,
): Promise<{ order: OrderView; paymentUrl: string | null }> {
  // First thing, before any I/O: a rejected call spends no DB read, no
  // reservation, no provider shipment, no checkout session. Fail-closed
  // over-count (the fulfillment quota precedent): a call that later fails
  // validation (not_found / self_order / item_unavailable) has still spent
  // its slot — never under-counting. Key is the resolved account id, so the
  // MCP buyer token and the chat tool-loop share one bucket per identity;
  // unauthenticated callers are refused at the tool/auth layer and never
  // reach this function.
  if (!limiter.allow(`createorder:acct:${input.buyerId}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/mcp" }, { sellerId: input.buyerId });
    throw new OrderFlowError(
      "rate_limited",
      `Order creation limit reached (${ORDER_CREATE_PER_BUYER_PER_HOUR} per hour per account). Try again later.`,
    );
  }
  const cfg = orderFlowConfig();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const item = await db.query(
      "SELECT id, seller_id, title, price_cents, shipping_price_cents, currency, shipping_tier, weight_grams, dimensions_mm FROM items WHERE id = $1",
      [input.itemId],
    );
    const row = item.rows[0];
    // THI-3122 PR 4 (spec §3.1, fail-closed): a listing our availability
    // engine has hidden (verify/delisted — sold at the source shop, or under
    // first-signal verification) is not orderable, exactly like a deleted
    // one: "Item not found.", before any reservation or payment step, with no
    // reason leak. items.status stays untouched (availability is a side
    // table), so this check is what keeps a stale cached id from buying an
    // already-sold item; it re-rows inside the same transaction as the
    // reservation, so a relist landing mid-order races the fence, not the
    // sale.
    const availability = await db.query<{ hidden: string | null }>(
      `SELECT a.status AS hidden FROM item_availability a
        WHERE a.item_id = $1 AND a.status IN ('verify','delisted')`,
      [input.itemId],
    );
    if (
      !row ||
      availability.rows[0]?.hidden != null ||
      (await db.query("SELECT status FROM items WHERE id = $1", [input.itemId])).rows[0].status === "deleted"
    ) {
      throw new OrderFlowError("not_found", "Item not found.");
    }
    if (row.seller_id === input.buyerId) {
      throw new OrderFlowError("self_order", "Sellers cannot order their own item.");
    }

    // F8 — abuse caps before reserving anything.
    const pending = await db.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM orders WHERE buyer_id = $1 AND status = 'pending'",
      [input.buyerId],
    );
    if (pending.rows[0].n >= cfg.maxPendingOrdersPerBuyer) {
      throw new OrderFlowError(
        "too_many_pending_orders",
        `You already have ${pending.rows[0].n} pending orders (cap ${cfg.maxPendingOrdersPerBuyer}). Pay or cancel one first.`,
      );
    }
    const cooldown = await db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM orders
       WHERE item_id = $1 AND buyer_id = $2 AND status = 'cancelled'
         AND updated_at > now() - ($3 || ' minutes')::interval`,
      [input.itemId, input.buyerId, String(cfg.reorderCooldownMinutes)],
    );
    if (cooldown.rows[0].n > 0) {
      throw new OrderFlowError(
        "reorder_cooldown",
        `You cancelled an order on this item less than ${cfg.reorderCooldownMinutes} minutes ago; please wait before reordering.`,
      );
    }

    // Payment mode resolution (§11.2): default stripe when available, else
    // off_platform; an explicit 'stripe' where unavailable is an error.
    //
    // THI-1625 B-1 (card-only mode, thi1611 spec §B2): with CARD_ONLY_MODE
    // on, this deployment never creates a NEW off_platform order — an
    // explicit request is refused (off_platform_disabled), the fallback is
    // stripe-only, and every refusal names a machine-readable reason
    // (payments_not_configured / seller_not_payout_ready /
    // seller_country_not_allowed / free_item_not_orderable). Price-0 items
    // are refused outright (D5: a card cannot apply). Existing off_platform
    // orders are untouched — the gate is at creation only. Flag off ⇒
    // byte-for-byte today's behavior (self-hosters keep off-platform mode).
    const payout = await sellerPayoutGate(row.seller_id, db);
    // B-2: the same predicate that powers every orderability surface drives
    // the refusals here — preview and execute can never disagree.
    const cardOnly = cfg.cardOnlyMode
      ? cardOnlyOrderability(cfg, {
          priceCents: row.price_cents,
          payoutReady: payout.ready,
          country: payout.country,
        })
      : null;
    const paymentsAvailable = cardOnly
      ? cardOnly.paymentAvailable
      : cfg.stripePaymentsEnabled && payout.ready;
    const mode = input.paymentMode ?? (paymentsAvailable ? "stripe" : "off_platform");
    if (cardOnly) {
      if (row.price_cents === 0) {
        throw new OrderFlowError(
          "free_item_not_orderable",
          "Free items cannot be ordered with card payment on this deployment.",
        );
      }
      if (input.paymentMode === "off_platform") {
        throw new OrderFlowError(
          "off_platform_disabled",
          "This deployment accepts card payment only for new orders; payment_mode 'off_platform' is disabled.",
        );
      }
      if (!cardOnly.orderable) {
        throw new OrderFlowError(
          cardOnly.reason!,
          cardOnly.reason === "payments_not_configured"
            ? "Stripe payments are not configured on this deployment; nothing is orderable."
            : cardOnly.reason === "seller_not_payout_ready"
              ? "The seller has not completed payout onboarding; this item is not orderable yet."
              : "The seller's payout country is not enabled for card orders on this deployment.",
        );
      }
    } else if (mode === "stripe" && !paymentsAvailable) {
      throw new OrderFlowError(
        cfg.stripePaymentsEnabled ? "seller_not_payout_ready" : "payments_not_configured",
        cfg.stripePaymentsEnabled
          ? "The seller has not completed payout onboarding; order with payment_mode 'off_platform'."
          : "Stripe payments are not configured on this deployment; order with payment_mode 'off_platform'.",
      );
    }

    // Fulfillment: local-tier items are pickup-only; everything else ships
    // and requires an address (validated at the tool boundary, F16).
    const fulfillment = row.shipping_tier === "local" ? "pickup" : "shipping";
    if (fulfillment === "shipping" && !input.shippingAddress) {
      throw new OrderFlowError("shipping_address_required", "This item ships — provide shipping_address (name, line1, city, postal_code, country).");
    }

    // Order-time address verification (docs/specs/order-address-verification.md):
    // one advisory Sendcloud address validation BEFORE the reservation, inside this
    // transaction. An offered correction throws AddressSuggestedError — the
    // catch below rolls back having touched NOTHING (no reservation, no order
    // row, no payment clock), so the item stays buyable. Any provider problem
    // resolves to not_checked and the order proceeds exactly as before the
    // rollout. address_id orders (saved addresses, THI-910) never hit this
    // gate: the input does not exist yet, and that rollout will copy the
    // saved address's stored verification instead of re-checking.
    let shippingVerification: ShippingVerificationRecord | null = null;
    if (fulfillment === "shipping" && input.shippingAddress) {
      const outcome = await verifyOrderAddress({
        accountId: input.buyerId,
        address: input.shippingAddress,
        ...(input.verificationChoice !== undefined ? { choice: input.verificationChoice } : {}),
      });
      if (outcome.kind === "suggested") {
        throw new AddressSuggestedError({
          status: "suggested",
          suggestion: outcome.suggestion,
          checked_at: outcome.checkedAt,
        });
      }
      shippingVerification = outcome.kind === "record" ? outcome.record : null;
    }

    // #1 create_order: conditional reservation — 0 rows = racing buyer won.
    const reserved = await db.query(
      "UPDATE items SET status = 'reserved', updated_at = now() WHERE id = $1 AND status = 'active'",
      [input.itemId],
    );
    if (reserved.rowCount !== 1) {
      throw new OrderFlowError("item_unavailable", "Item is no longer available (just reserved, sold, or removed).");
    }

    const deadline = new Date(Date.now() + cfg.paymentDeadlineHours * 3600_000);
    let paymentUrl: string | null = null;
    let order: OrderRow | undefined;
    try {
      const inserted = await db.query<OrderRow>(
        `INSERT INTO orders (item_id, seller_id, buyer_id, status, payment_mode, price_cents,
           shipping_price_cents, currency, fulfillment, shipping_address, payment_deadline,
           shipping_verification)
         VALUES ($1, $2, $3, 'pending', $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb) RETURNING *`,
        [
          input.itemId, row.seller_id, input.buyerId, mode, row.price_cents,
          fulfillment === "pickup" ? 0 : row.shipping_price_cents, row.currency,
          fulfillment, JSON.stringify(input.shippingAddress ?? {}), deadline,
          shippingVerification === null ? null : JSON.stringify(shippingVerification),
        ],
      );
      order = inserted.rows[0];
    } catch (err) {
      // one_live_order_per_item partial unique index: a racing writer got
      // here first despite the reservation (belt and braces).
      if ((err as { code?: string }).code === "23505") {
        throw new OrderFlowError("item_unavailable", "Item is no longer available.");
      }
      throw err;
    }
    await db.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_type, actor_id, reason)
       VALUES ($1, 'transition', NULL, 'pending', 'buyer', $2, 'create_order')`,
      [order.id, input.buyerId],
    );

    // Buyer-paid shipping quote (spec §1–§2): decided once, here, inside the
    // same transaction that created the order — the same
    // external-call-in-transaction precedent as the Stripe call below.
    // Quoting can never fail an order: every unmet condition (and, by the
    // caller's own catch, even a code bug) lands the order in flat mode with
    // a named reason. Events carry amounts and reasons only — never address
    // data (§1, PII minimization).
    let labelQuoteAmountCents = 0;
    if (mode === "stripe" && fulfillment === "shipping") {
      const sellerOrigin = await getSellerDefaultOrigin(row.seller_id);
      let outcome: ShippingQuoteOutcome;
      try {
        outcome = await resolveShippingQuote({
          paymentMode: mode,
          fulfillment,
          orderCurrency: row.currency,
          ...listingParcel(row),
          buyerAddress: (input.shippingAddress ?? {}) as Record<string, unknown>,
          sellerOrigin,
          easypostEnabled: cfg.shippingEnabled,
          labelMaxCostCents: cfg.labelMaxCostCents,
          quoteTimeoutMs: cfg.shippingQuoteTimeoutMs,
        });
      } catch (e) {
        // resolveShippingQuote contains every provider outcome; this catch is
        // defense in depth — an exceptional bug still cannot fail the order.
        console.error(`[order ${order.id}] shipping quote threw unexpectedly — flat fallback: ${(e as Error).message}`);
        outcome = { mode: "flat", reason: "quote_failed" };
      }
      if (outcome.mode === "label_quote") {
        // §3: quote mode supersedes the flat amount — it is not charged, not
        // in the payout base, and the charge/refund helpers read the split
        // straight off the row afterwards.
        await db.query(
          "UPDATE orders SET label_quote = $2::jsonb, shipping_price_cents = 0 WHERE id = $1",
          [order.id, JSON.stringify(outcome.quote)],
        );
        order = { ...order, label_quote: outcome.quote, shipping_price_cents: 0 };
        labelQuoteAmountCents = outcome.quote.amount_cents;
        await db.query(
          `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
           VALUES ($1, 'label_quote_created', 'system', NULL, 'buyer_paid_quote', $2::jsonb)`,
          [order.id, JSON.stringify({ carrier: outcome.quote.carrier, amount_cents: outcome.quote.amount_cents })],
        );
      } else {
        await db.query(
          `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
           VALUES ($1, 'label_quote_fallback', 'system', NULL, $2, $3::jsonb)`,
          [order.id, outcome.reason, JSON.stringify({ reason: outcome.reason })],
        );
      }
    }

    if (mode === "stripe") {
      const stripe = getStripe();
      if (!stripe) throw new OrderFlowError("payments_not_configured", "Stripe payments are not configured on this deployment.");
      // D3 buyer-protection fee (spec docs/specs/buyer-protection-fee.md): computed ONCE here via the
      // single-source constants module, persisted on the row in the same
      // statement that records the checkout session, and rendered by the
      // session as ONE extra line inside THIS charge. Quote mode: the base is
      // item + label line (the buyer's item+shipping spend — shipping_price_
      // cents is stored 0 there). Off_platform never reaches this branch and
      // keeps the column default 0. R1: the payout base below is untouched —
      // the fee never reaches seller net.
      const buyerProtectionFeeCents = buyerProtectionFee(buyerProtectionBase(order));
      const session = await createCheckoutSession(
        {
          orderId: order.id,
          item: { title: row.title, currency: row.currency, price_cents: row.price_cents },
          shippingPriceCents: order.shipping_price_cents,
          labelQuoteAmountCents: labelQuoteAmountCents,
          buyerProtectionFeeCents,
          expiresAt: deadline,
          baseUrl: (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, ""),
        },
        stripe,
      );
      await db.query(
        "UPDATE orders SET checkout_session_id = $2, buyer_protection_fee_cents = $3 WHERE id = $1",
        [order.id, session.id, buyerProtectionFeeCents],
      );
      order = { ...order, checkout_session_id: session.id, buyer_protection_fee_cents: buyerProtectionFeeCents };
      paymentUrl = session.url;
    }

    await db.query("COMMIT");
    return { order: { ...order, item_title: row.title, payment_url: paymentUrl }, paymentUrl };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}

/** Buyer or seller only — outsiders get not_found (no existence leak). */
export async function getOrderView(orderId: string, viewerId: string): Promise<OrderView | null> {
  // The emails are mask input only and are dropped before the view is built.
  const { rows } = await pool.query<
    OrderRow & { item_title: string; buyer_name: string; buyer_email: string | null; seller_name: string; seller_email: string | null }
  >(
    `SELECT o.*, i.title AS item_title,
            b.display_name AS buyer_name, b.email AS buyer_email,
            s.display_name AS seller_name, s.email AS seller_email
     FROM orders o
     JOIN items i ON i.id = o.item_id
     JOIN sellers b ON b.id = o.buyer_id
     JOIN sellers s ON s.id = o.seller_id
     WHERE o.id = $1 AND (o.buyer_id = $2 OR o.seller_id = $2)`,
    [orderId, viewerId],
  );
  if (!rows[0]) return null;
  const { buyer_name, buyer_email, seller_name, seller_email, ...order } = rows[0];

  let paymentUrl: string | null = null;
  if (order.status === "pending" && order.payment_mode === "stripe" && order.checkout_session_id) {
    const stripe = getStripe();
    if (stripe) {
      const session = await stripe.checkout.sessions.retrieve(order.checkout_session_id).catch(() => null);
      paymentUrl = session?.url ?? null;
    }
  }
  return {
    ...order,
    payment_url: paymentUrl,
    buyer_display_name: partyDisplayName(buyer_name, buyer_email),
    seller_display_name: partyDisplayName(seller_name, seller_email),
  };
}

/** Checkout-session URL lookup for the order capability page (spec
 *  docs/specs/order-page-pay-step.md, THI-1605). READ-ONLY reuse of the exact
 *  retrieval getOrderView performs for get_order's payment_url — no minting,
 *  no transitions, no rails change: the session pays the order once and
 *  Stripe itself enforces that. The caller (orderReturnPage) has already
 *  resolved the order by its UUID capability, the same trust that grants
 *  status visibility, so no viewer check happens here. Null for anything not
 *  a retrievable live session: null/empty id, Stripe kill switch, retrieve
 *  error, or an expired session (url is null past expiry) — the page renders
 *  today's status-only body in every one of those cases. */
export async function getPayableCheckoutUrl(sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null;
  const stripe = getStripe();
  if (!stripe) return null;
  const session = await stripe.checkout.sessions.retrieve(sessionId).catch(() => null);
  return session?.url ?? null;
}

export const ORDER_ROLES = ["buyer", "seller", "both"] as const;
export type OrderRole = (typeof ORDER_ROLES)[number];

export const MAX_ORDER_LIST_LIMIT = 100;

const ROLE_PREDICATES: Record<OrderRole, string> = {
  buyer: "o.buyer_id = $1",
  seller: "o.seller_id = $1",
  both: "(o.buyer_id = $1 OR o.seller_id = $1)",
};

export type OrderListEntry = Pick<
  OrderRow,
  | "id" | "item_id" | "buyer_id" | "status" | "payment_mode" | "price_cents" | "shipping_price_cents" | "currency"
  | "fulfillment" | "carrier" | "tracking_code" | "label_url" | "label_quote" | "payment_deadline" | "dispute_deadline"
  | "status_changed_at" | "created_at" | "updated_at" | "shipping_verification"
  | "buyer_protection_fee_cents"
> & { item_title: string };

/**
 * The account's orders, newest first. Columns are listed explicitly so the
 * shipping address and payment-processor references never leave the database
 * on a bulk read. The cursor is the last order id of the previous page: its
 * (created_at, id) is immutable, so a page boundary survives new orders and
 * status changes, and looking it up party-scoped means another account's order
 * id cannot be used to probe that order's position. buyer_id rides for the
 * shipping_verification visibility rule (buyer-owned list entries may carry
 * the kept suggestion; seller-owned ones never do).
 */
export async function listOrdersForAccount(params: {
  accountId: string;
  role: OrderRole;
  status?: OrderStatus;
  limit: number;
  cursor?: string;
}): Promise<{ orders: OrderListEntry[]; nextCursor: string | null }> {
  const { accountId, role, status = null, cursor = null } = params;
  const limit = Math.min(Math.max(params.limit, 1), MAX_ORDER_LIST_LIMIT);
  const { rows } = await pool.query<OrderListEntry>(
    `SELECT o.id, o.item_id, o.buyer_id, o.status, o.payment_mode, o.price_cents, o.shipping_price_cents, o.currency,
            o.fulfillment, o.carrier, o.tracking_code, o.label_url, o.label_quote, o.payment_deadline, o.dispute_deadline,
            o.status_changed_at, o.created_at, o.updated_at, o.shipping_verification, o.buyer_protection_fee_cents, i.title AS item_title
     FROM orders o JOIN items i ON i.id = o.item_id
     WHERE ${ROLE_PREDICATES[role]}
       AND ($2::text IS NULL OR o.status = $2)
       AND ($3::uuid IS NULL OR (o.created_at, o.id) < (
         SELECT c.created_at, c.id FROM orders c
         WHERE c.id = $3 AND (c.buyer_id = $1 OR c.seller_id = $1)
       ))
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT $4`,
    // One extra row reveals whether another page exists.
    [accountId, status, cursor, limit + 1],
  );
  if (rows.length === 0 && cursor && !(await isOrderParty(cursor, accountId))) {
    throw new OrderFlowError("invalid_cursor", "Unknown cursor — pass next_cursor from a previous my_orders result.");
  }
  const orders = rows.slice(0, limit);
  return { orders, nextCursor: rows.length > limit ? orders[orders.length - 1].id : null };
}

async function isOrderParty(orderId: string, accountId: string): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT 1 FROM orders WHERE id = $1 AND (buyer_id = $2 OR seller_id = $2)",
    [orderId, accountId],
  );
  return rows.length > 0;
}

// sold: paid (#2) or payment confirmed (#24), so the seller must ship now.
// label_issued: tracking is recorded but no carrier has scanned the parcel
// (#10 is carrier-only), so a relabel or a #23 tracking correction can still
// need the address. Every other state is either before payment, in carrier
// custody, frozen by a dispute or finished. A won chargeback (#22r) restores
// sold/label_issued, which re-enables disclosure through this same check.
const SELLER_SHIPPING_ADDRESS_STATUSES: readonly OrderStatus[] = ["sold", "label_issued"];

/**
 * The one place shipping_address may be released to a counterparty: the
 * order's own seller, on a shipped order, only while there is something to
 * ship and, off-platform, only after the buyer agreed for this order.
 * Returns null otherwise.
 */
export function shippingAddressForSeller(
  order: Pick<OrderRow, "seller_id" | "status" | "fulfillment" | "shipping_address" | "payment_mode" | "shipping_address_shared_at">,
  viewerId: string,
): OrderRow["shipping_address"] | null {
  if (order.seller_id !== viewerId) return null;
  if (order.fulfillment !== "shipping") return null;
  if (!SELLER_SHIPPING_ADDRESS_STATUSES.includes(order.status)) return null;
  if (needsBuyerAddressConsent(order) && !order.shipping_address_shared_at) return null;
  return order.shipping_address;
}

/** What a buyer-paid label will be bought with: the parcel and the seller's own address, both as
 *  stored on the quote. Seller only, while the label can still be bought. The quote's sender email
 *  and the buyer's destination are never part of it. */
export function labelBasisForSeller(
  order: Pick<OrderRow, "seller_id" | "status" | "label_quote">,
  viewerId: string,
) {
  if (order.seller_id !== viewerId || order.status !== "sold" || !order.label_quote) return null;
  const { origin, weight_grams, dimensions_mm } = order.label_quote;
  return {
    from_address: {
      name: origin.name,
      line1: origin.line1,
      ...(origin.line2 ? { line2: origin.line2 } : {}),
      city: origin.city,
      postal_code: origin.postal_code,
      country: origin.country,
    },
    weight_grams,
    dimensions_mm,
  };
}

// Stripe verifies payment before an order reaches sold. Off-platform, sold only
// records the seller's own claim (#24), so it cannot be what releases the address.
function needsBuyerAddressConsent(order: Pick<OrderRow, "payment_mode">): boolean {
  return order.payment_mode !== "stripe";
}

/** shipping_verification serialized for one viewer (spec §5a property-level
 *  authorization). status + checked_at are verification metadata — both
 *  parties, every result. The kept suggestion is the buyer's own data:
 *  buyer-side always; seller-side only under the exact address-release rule
 *  (shippingAddressForSeller), and never on list surfaces (my_orders carries
 *  metadata only — no order state, no consent state, no new disclosure
 *  channel). null = not_checked, omit the field. */
type VerificationMeta = {
  status: ShippingVerificationRecord["status"];
  checked_at: string;
  /** Provider-prefixed reason code (unverified only) — additive, value-free;
   *  the tools.ts description stays true: status and checked_at, plus the
   *  reason code when there is one. */
  reason?: string;
};
export function shippingVerificationFor(
  order: Pick<OrderRow, "buyer_id" | "shipping_verification">,
  viewerId: string,
  surface: "list",
): ShippingVerificationRecord | VerificationMeta | null;
export function shippingVerificationFor(
  order: Pick<
    OrderRow,
    | "buyer_id" | "shipping_verification" | "seller_id" | "status" | "fulfillment"
    | "shipping_address" | "payment_mode" | "shipping_address_shared_at"
  >,
  viewerId: string,
  surface: "order",
): ShippingVerificationRecord | VerificationMeta | null;
export function shippingVerificationFor(
  order:
    | Pick<OrderRow, "buyer_id" | "shipping_verification">
    | Pick<
        OrderRow,
        | "buyer_id" | "shipping_verification" | "seller_id" | "status" | "fulfillment"
        | "shipping_address" | "payment_mode" | "shipping_address_shared_at"
      >,
  viewerId: string,
  surface: "list" | "order",
): ShippingVerificationRecord | VerificationMeta | null {
  const record = order.shipping_verification;
  if (!record) return null;
  const meta: VerificationMeta = {
    status: record.status,
    checked_at: record.checked_at,
    ...(record.status === "unverified" && record.reason !== undefined ? { reason: record.reason } : {}),
  };
  if (order.buyer_id === viewerId) return record;
  if (surface === "list") return meta;
  return shippingAddressForSeller(order as Parameters<typeof shippingAddressForSeller>[0], viewerId) ? record : meta;
}

export type ShippingAddressConsent =
  | { status: "granted"; granted_at: Date }
  | { status: "awaiting_buyer"; next_step: string };

const AWAITING_CONSENT_NEXT_STEP = {
  buyer:
    "The seller has marked this order paid but cannot see your address. Ask the buyer whether to share it; " +
    "call share_shipping_address only if they agree.",
  seller:
    "The buyer has not agreed to share their address yet. It appears in shipping_address once they do; " +
    "you cannot grant this yourself.",
};

/**
 * What an order party is told about address consent. Null when consent does
 * not apply: Stripe-mode and pickup orders, and states where it cannot lead to
 * a release. Never carries the address itself.
 */
export function shippingAddressConsent(
  order: Pick<OrderRow, "seller_id" | "buyer_id" | "status" | "fulfillment" | "payment_mode" | "shipping_address_shared_at">,
  viewerId: string,
): ShippingAddressConsent | null {
  if (viewerId !== order.seller_id && viewerId !== order.buyer_id) return null;
  if (order.fulfillment !== "shipping" || !needsBuyerAddressConsent(order)) return null;
  if (order.shipping_address_shared_at) return { status: "granted", granted_at: order.shipping_address_shared_at };
  if (!SELLER_SHIPPING_ADDRESS_STATUSES.includes(order.status)) return null;
  return {
    status: "awaiting_buyer",
    next_step: AWAITING_CONSENT_NEXT_STEP[viewerId === order.buyer_id ? "buyer" : "seller"],
  };
}

function consentClosedError(status: OrderStatus): OrderFlowError {
  return new OrderFlowError(
    "invalid_state",
    `This order is ${status}. The address can be shared only once the seller has confirmed payment and ` +
      "before the parcel is with the carrier (sold or label_issued).",
  );
}

/**
 * Records the buyer's agreement to show the seller this order's address.
 * Not offered in `pending`: agreeing after the seller's payment claim is what
 * lets the buyer check that claim first. Replaying it is a no-op.
 */
export async function shareShippingAddress(orderId: string, buyerId: string): Promise<OrderRow> {
  const buyerOrder = async () =>
    (await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1 AND buyer_id = $2", [orderId, buyerId])).rows[0];

  const order = await buyerOrder();
  if (!order) throw new OrderFlowError("not_found", "Order not found.");
  if (!needsBuyerAddressConsent(order)) {
    throw new OrderFlowError("not_applicable", "Stripe-mode orders need no address consent: payment is verified.");
  }
  if (order.fulfillment !== "shipping") {
    throw new OrderFlowError("not_applicable", "Pickup orders have no shipping address to share.");
  }
  if (order.shipping_address_shared_at) return order;
  if (!SELLER_SHIPPING_ADDRESS_STATUSES.includes(order.status)) throw consentClosedError(order.status);

  // One statement, so consent and its audit row cannot diverge. The WHERE
  // repeats the status check because a racing transition can land after the
  // read above; IS NULL keeps a concurrent replay to a single event.
  await pool.query(
    `WITH shared AS (
       UPDATE orders SET shipping_address_shared_at = now()
       WHERE id = $1 AND buyer_id = $2 AND status = ANY($3::text[]) AND shipping_address_shared_at IS NULL
       RETURNING id, buyer_id
     )
     INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason)
     SELECT id, 'shipping_address_shared', 'buyer', buyer_id::text, 'share_shipping_address' FROM shared`,
    [orderId, buyerId, SELLER_SHIPPING_ADDRESS_STATUSES],
  );

  const current = await buyerOrder();
  if (!current) throw new OrderFlowError("not_found", "Order not found.");
  if (!current.shipping_address_shared_at) throw consentClosedError(current.status);
  return current;
}

export async function cancelOrder(orderId: string, actorId: string, reason?: string): Promise<OrderRow> {
  const { rows } = await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order || (order.buyer_id !== actorId && order.seller_id !== actorId)) {
    throw new OrderFlowError("not_found", "Order not found.");
  }
  const actorType = actorId === order.buyer_id ? "buyer" : "seller";

  if (order.status === "pending" && order.payment_mode === "stripe") {
    // F2 paid-check: never cancel a paid-but-webhook-pending order.
    if (!order.checkout_session_id) return applyTransition({ orderId, trigger: "cancel_order", actor: { type: actorType, id: actorId }, reason });
    const status = await getCheckoutPaymentStatus(order.checkout_session_id);
    if (status === "paid" || status === "processing" || status === "unknown") {
      await pool.query(
        `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
         VALUES ($1, 'unexpected_payment', 'system', NULL, 'cancel refused: checkout session paid/unclear', $2::jsonb)`,
        [orderId, JSON.stringify({ payment_status: status })],
      );
      throw new OrderFlowError(
        "order_already_paid",
        "Payment already went through (webhook catching up). Let it settle; after delivery you can open_dispute if needed.",
      );
    }
    await expireCheckoutSession(order.checkout_session_id); // best-effort
  }

  if ((order.status === "sold" || order.status === "label_issued") && order.payment_mode === "stripe") {
    // #8/#11 — refund first under refund:{order_id} idempotency (F3), then
    // transition; a replayed cancel retrieves the same refund instead of
    // creating a second one. refund_confirmed (#21) lands via the PR-6 webhook.
    if (!order.payment_intent_id) {
      throw new OrderFlowError("inconsistent_state", "Paid order missing payment intent; refusing to refund blindly.");
    }
    const stripe = getStripe();
    if (!stripe) throw new OrderFlowError("payments_not_configured", "Stripe payments are not configured on this deployment.");
    // §6 cancel policy: a platform label bought for this order is the
    // buyer's (procured with their money) — the line stays out of the
    // refund; with no label bought the full charge goes back.
    const refund = await createRefundForOrder(order, order.payment_intent_id, stripe, "exclude_label");
    // B1 (THI-1013): a zero remainder (free item + bought label, the C1
    // clamp) settles with no refund_id — the cancel transition still fires,
    // and the unwind completes inline (no charge.refunded webhook can come
    // for a refund that was never created).
    const next = await applyTransition({
      orderId, trigger: "cancel_order", actor: { type: actorType, id: actorId }, reason,
      ...(refund.id ? { sets: { refund_id: refund.id } } : {}),
    });
    return (await settleNothingDueRefund(next, refund)) ?? next;
  }

  // #3 / #8b / #11b — off_platform twins and stripe pre-payment cancel.
  try {
    return await applyTransition({ orderId, trigger: "cancel_order", actor: { type: actorType, id: actorId }, reason });
  } catch (err) {
    if (err instanceof IllegalTransitionError) {
      throw new OrderFlowError("invalid_transition", err.message);
    }
    throw err;
  }
}
