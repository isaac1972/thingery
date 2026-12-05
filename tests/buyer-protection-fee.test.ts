// D3 buyer-protection fee (board decision 2026-12-05, THI-1784 rev 2,
// request_confirmation a123166a; spec docs/specs/buyer-protection-fee.md).
//
// Covers the four board invariants at unit level:
//  R-constants — 2% and €0.40 live in exactly one module; the fee function is
//                the only calculator (round_to_cent(2% × base) + €0.40).
//  R1 payout   — seller net = payout base is byte-identical with fee 0 and
//                with the fee present (fee never touches seller net), both
//                same-currency and FX settlement.
//  R-single    — one fee line inside the SAME checkout charge, never a second
//                charge; charge-total reads (webhook validation, payout
//                presentment, refunds) all derive from chargeTotalCents with
//                the stored fee, so they cannot drift apart.
//  R-scope     — off_platform / fee-0 orders produce no fee line anywhere.
//
// DB-free: src/fees.ts + src/stripe.ts money math, Stripe client faked with
// plain objects (payout-netting.test.ts pattern).

import type Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import {
  BUYER_PROTECTION_FIXED_CENTS,
  BUYER_PROTECTION_LINE_NAME,
  BUYER_PROTECTION_RATE_BPS,
  buyerProtectionBaseCents,
  buyerProtectionFeeCents,
} from "../src/fees.js";
import {
  chargeTotalCents,
  createCheckoutSession,
  createTransferForOrder,
  payoutBaseCents,
  sellerNetTransfer,
} from "../src/stripe.js";

// ---------------------------------------------------------------- constants

describe("fee constants — single source of truth", () => {
  it("pins the board-approved amounts (THI-1784 rev 2: 2% + €0.40)", () => {
    expect(BUYER_PROTECTION_RATE_BPS).toBe(200);
    expect(BUYER_PROTECTION_FIXED_CENTS).toBe(40);
    expect(BUYER_PROTECTION_LINE_NAME).toBe("Buyer protection");
  });

  it("computes round_to_cent(2% × base) + €0.40 — rounding table", () => {
    expect(buyerProtectionFeeCents(0)).toBe(40); // fixed floor
    expect(buyerProtectionFeeCents(1)).toBe(40); // 0.02 rounds to 0
    expect(buyerProtectionFeeCents(10000)).toBe(240); // €100 → 2.00 + 0.40
    expect(buyerProtectionFeeCents(10500)).toBe(250); // €105 → 2.10 + 0.40
    expect(buyerProtectionFeeCents(12345)).toBe(287); // €123.45 → 2.469 → 2.47
    expect(buyerProtectionFeeCents(5075)).toBe(142); // half-cent: 1.015 → 1.02 (round half up)
    expect(buyerProtectionFeeCents(733)).toBe(55); // quote-only shipping shape
  });

  it("fee base = item + shipping across flat / quote / pickup shapes", () => {
    expect(buyerProtectionBaseCents({ price_cents: 10000, shipping_price_cents: 500 })).toBe(10500);
    expect(buyerProtectionBaseCents({ price_cents: 10000, shipping_price_cents: 0, label_quote: { amount_cents: 733 } }))
      .toBe(10733); // quote mode: label line IS the shipping spend
    expect(buyerProtectionBaseCents({ price_cents: 12000, shipping_price_cents: 0 })).toBe(12000); // pickup
  });
});

// ------------------------------------------------------------- charge totals

describe("chargeTotalCents — one helper for every charge-total read", () => {
  const base = { price_cents: 10000, shipping_price_cents: 500 };

  it("fee-0 orders (off_platform, pre-fee) total exactly as before", () => {
    expect(chargeTotalCents({ ...base })).toBe(10500);
    expect(chargeTotalCents({ ...base, buyer_protection_fee_cents: 0 })).toBe(10500);
  });

  it("the stored fee rides the same total (item + shipping + fee)", () => {
    expect(chargeTotalCents({ ...base, buyer_protection_fee_cents: 250 })).toBe(10750);
  });

  it("quote-mode label line + fee", () => {
    expect(chargeTotalCents({
      price_cents: 10000, shipping_price_cents: 0,
      label_quote: { amount_cents: 733 }, buyer_protection_fee_cents: 255,
    })).toBe(10988);
  });

  it("payout base is untouched by the fee (R1, static side)", () => {
    expect(payoutBaseCents({ price_cents: 10000, shipping_price_cents: 500 })).toBe(10500);
    expect(payoutBaseCents({ price_cents: 10000, shipping_price_cents: 500, buyer_protection_fee_cents: 250 } as never))
      .toBe(10500);
  });
});

// --------------------------------------------------------- checkout session

/** Capturing fake: records every checkout.sessions.create call (params +
 *  idempotency key) and returns a minimal session. */
function fakeCheckout(): { client: Stripe; calls: Array<{ arg: Record<string, unknown>; opts?: { idempotencyKey?: string } }> } {
  const calls: Array<{ arg: Record<string, unknown>; opts?: { idempotencyKey?: string } }> = [];
  const client = {
    checkout: {
      sessions: {
        create: async (arg: Record<string, unknown>, opts?: { idempotencyKey?: string }) => {
          calls.push({ arg, opts });
          return { id: `cs_${calls.length}`, url: "https://pay.test/x" };
        },
      },
    },
  } as unknown as Stripe;
  return { client, calls };
}

const sessionBase = {
  orderId: "ord-1",
  item: { title: "Lamp", currency: "EUR", price_cents: 10000 },
  shippingPriceCents: 500,
  expiresAt: new Date("2026-01-02T03:04:05Z"),
  baseUrl: "https://thingery.dev",
};

describe("createCheckoutSession — one fee line inside the same charge", () => {
  it("adds exactly one 'Buyer protection' line + metadata on stripe orders", async () => {
    const { client, calls } = fakeCheckout();
    await createCheckoutSession({ ...sessionBase, buyerProtectionFeeCents: 250 }, client);
    expect(calls).toHaveLength(1); // single charge by construction
    const params = calls[0].arg as {
      line_items: Array<{ quantity: number; price_data: { unit_amount: number; currency: string; product_data: { name: string } } }>;
      metadata: Record<string, string>;
      payment_intent_data: { metadata: Record<string, string> };
    };
    expect(params.line_items.map((l) => l.price_data.product_data.name)).toEqual(["Lamp", "Shipping", BUYER_PROTECTION_LINE_NAME]);
    expect(params.line_items[2].price_data.unit_amount).toBe(250);
    expect(params.line_items[2].price_data.currency).toBe("eur");
    expect(params.line_items[2].quantity).toBe(1);
    // line total = item + shipping + fee
    expect(params.line_items.reduce((a, l) => a + l.price_data.unit_amount * l.quantity, 0)).toBe(10750);
    // metadata on session AND payment intent (reconciliation, §3 pattern)
    expect(params.metadata.buyer_protection_fee_cents).toBe("250");
    expect(params.payment_intent_data.metadata.buyer_protection_fee_cents).toBe("250");
  });

  it("fee-0 → no fee line, no fee metadata (off_platform/pre-fee replay stays byte-identical)", async () => {
    const { client, calls } = fakeCheckout();
    await createCheckoutSession({ ...sessionBase, buyerProtectionFeeCents: 0 }, client);
    const params = calls[0].arg as { line_items: Array<{ price_data: { product_data: { name: string } } }>; metadata: Record<string, string> };
    expect(params.line_items.map((l) => l.price_data.product_data.name)).toEqual(["Lamp", "Shipping"]);
    expect(params.metadata.buyer_protection_fee_cents).toBeUndefined();
    expect(calls[0].opts?.idempotencyKey).toMatch(/checkout:ord-1/);
  });
});

// ------------------------------------------------------------ R1: payout leg

/** Expanded-PaymentIntent fake shaped for sellerNetTransfer (payout-netting
 *  pattern): charge presentment and bt settlement given explicitly. */
function piWith(opts: { chargeAmount: number; btAmount: number; btCurrency?: string; chargeCurrency?: string }) {
  return {
    latest_charge: {
      id: "ch_1",
      status: "succeeded",
      amount: opts.chargeAmount,
      currency: opts.chargeCurrency ?? "eur",
      balance_transaction: { id: "txn_1", amount: opts.btAmount, currency: opts.btCurrency ?? "eur", fee: 182, status: "available", source: "ch_1" },
    },
  };
}
function stripeReturning(pi: unknown): Stripe {
  return {
    paymentIntents: { retrieve: async () => pi },
    transfers: { create: async (a: { amount: number }) => ({ id: "tr_1", amount: a.amount }) },
  } as unknown as Stripe;
}

const payoutOrder = {
  id: "o1",
  payment_intent_id: "pi_1",
  price_cents: 10000,
  shipping_price_cents: 500,
  currency: "EUR",
};

describe("R1 invariant — the fee never touches seller net", () => {
  it("same-currency: transfer amount identical with fee 0 vs fee 250", async () => {
    const withoutFee = await sellerNetTransfer(payoutOrder, stripeReturning(piWith({ chargeAmount: 10500, btAmount: 10500 })));
    const withFee = await sellerNetTransfer(
      { ...payoutOrder, buyer_protection_fee_cents: 250 },
      stripeReturning(piWith({ chargeAmount: 10750, btAmount: 10750 })),
    );
    expect(withoutFee.amountCents).toBe(10500); // gross base
    expect(withFee.amountCents).toBe(10500); // SAME gross base — fee excluded
    expect(withoutFee.currency).toBe(withFee.currency);
  });

  it("createTransferForOrder params carry the full gross base with the fee present", async () => {
    const created: Array<{ amount: number; currency: string }> = [];
    const stripe = {
      paymentIntents: { retrieve: async () => piWith({ chargeAmount: 10750, btAmount: 10750 }) },
      transfers: {
        create: async (a: { amount: number; currency: string }) => {
          created.push(a);
          return { id: "tr_1" };
        },
      },
    } as unknown as Stripe;
    await createTransferForOrder({ ...payoutOrder, buyer_protection_fee_cents: 250 }, "acct_1", stripe);
    expect(created).toHaveLength(1);
    expect(created[0].amount).toBe(10500); // item + shipping, fee never included
    expect(created[0].currency).toBe("eur");
  });

  it("FX settlement: derived pro-rata share with the fee present (denominator adapts)", async () => {
    // Charge presented 10750 eur, settled 2205 gbp on the platform balance
    // (probe THI-2473 direction inverted for a synthetic pair). The seller's
    // share is round(gross × bt / chargeTotal) — with the fee in the
    // denominator the item+shipping share is preserved as closely as integer
    // cents allow; the fee's pro-rata share funds the pool (THI-1782).
    const withFee = await sellerNetTransfer(
      { ...payoutOrder, buyer_protection_fee_cents: 250 },
      stripeReturning(piWith({ chargeAmount: 10750, btAmount: 2205, btCurrency: "gbp" })),
    );
    // round(10500 × 2205 / 10750) = 2154
    expect(withFee.amountCents).toBe(2154);
    expect(withFee.currency).toBe("gbp");
    // Without the fee the same settlement pays the full gross (denominator = gross):
    const withoutFee = await sellerNetTransfer(payoutOrder, stripeReturning(piWith({ chargeAmount: 10500, btAmount: 2205, btCurrency: "gbp" })));
    expect(withoutFee.amountCents).toBe(2205);
    // The fee's pro-rata share ≈ 51¢ stays out of the payout.
    expect(withoutFee.amountCents - withFee.amountCents).toBeGreaterThanOrEqual(50);
    expect(withoutFee.amountCents - withFee.amountCents).toBeLessThanOrEqual(51); // 250 × 2205/10750 ≈ 51.3
  });

  it("fails closed when the charge omits the fee line (base-only amount ≠ stored total)", async () => {
    await expect(
      sellerNetTransfer({ ...payoutOrder, buyer_protection_fee_cents: 250 }, stripeReturning(piWith({ chargeAmount: 10500, btAmount: 10500 }))),
    ).rejects.toThrow(/payout_charge_mismatch/);
  });
});
