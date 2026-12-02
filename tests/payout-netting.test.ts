// Payout — the platform covers the Stripe processing fee (THI-2130; spec
// docs/specs/platform-covered-stripe-fees.md; supersedes the THI-374
// seller-borne netting; THI-375 hardenings R1 amount-invariant + R2
// succeeded-charge check preserved, restated in the presentment currency) and
// settles cross-currency charges in the balance transaction's settlement
// currency (THI-2470; spec docs/specs/fx-settlement-payouts.md).
// DB-free: sellerNetTransfer/createTransferForOrder only touch the Stripe
// client, faked here via plain objects.

import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { createTransferForOrder, sellerNetTransfer } from "../src/stripe.js";

/** An expanded PaymentIntent as sellerNetTransfer expects it. chargeAmount/
 *  chargeCurrency model the PRESENTMENT side (charge.amount/charge.currency);
 *  `amount`/`currency` stay the balance transaction's settlement side. */
function piWith(
  fee: number,
  opts: {
    amount?: number;
    currency?: string;
    chargeAmount?: number;
    chargeCurrency?: string;
    chargeStatus?: string;
    noBt?: boolean;
    chargeAsString?: boolean;
    btStatus?: string;
  } = {},
) {
  const chargeAmount = opts.chargeAmount ?? opts.amount ?? 10500;
  const chargeCurrency = opts.chargeCurrency ?? "eur";
  return {
    latest_charge: opts.chargeAsString
      ? "ch_1" // unexpanded string — must fail closed
      : {
          id: "ch_1",
          status: opts.chargeStatus ?? "succeeded",
          amount: chargeAmount,
          currency: chargeCurrency,
          balance_transaction: opts.noBt
            ? null
            : { id: "txn_1", amount: opts.amount ?? chargeAmount, currency: opts.currency ?? chargeCurrency, fee, status: opts.btStatus ?? "available" },
        },
  };
}

const order = {
  id: "o1",
  payment_intent_id: "pi_1",
  price_cents: 10000,
  shipping_price_cents: 500,
  currency: "EUR",
};

function stripeReturning(pi: unknown): Stripe {
  return {
    paymentIntents: { retrieve: async () => pi },
    transfers: { create: async (a: { amount: number }) => ({ id: "tr_1", amount: a.amount }) },
  } as unknown as Stripe;
}

describe("sellerNetTransfer (THI-2130)", () => {
  it("returns the FULL gross base — the platform absorbs the fee (fee > 0)", async () => {
    const payout = await sellerNetTransfer(order, stripeReturning(piWith(182)));
    expect(payout.amountCents).toBe(10500);
    expect(payout.currency).toBe("eur");
    expect(payout.sourceChargeId).toBe("ch_1");
  });

  it("fee 0 → full gross (identical)", async () => {
    const payout = await sellerNetTransfer(order, stripeReturning(piWith(0)));
    expect(payout.amountCents).toBe(10500);
  });

  it("clamps nothing, nets nothing — a pathological negative fee still pays the full base", async () => {
    const payout = await sellerNetTransfer(order, stripeReturning(piWith(-50)));
    expect(payout.amountCents).toBe(10500);
  });

  it("throws payout_netting_unavailable when the balance transaction is missing (fail closed, never a blind transfer)", async () => {
    await expect(sellerNetTransfer(order, stripeReturning(piWith(182, { noBt: true })))).rejects.toThrow(
      /payout_netting_unavailable: no balance transaction/,
    );
  });

  it("throws when latest_charge is an unexpanded string (R2 belt-and-braces)", async () => {
    await expect(sellerNetTransfer(order, stripeReturning(piWith(182, { chargeAsString: true })))).rejects.toThrow(
      /payout_netting_unavailable: no succeeded charge/,
    );
  });

  it("throws when the latest charge is not succeeded (THI-375 R2)", async () => {
    await expect(sellerNetTransfer(order, stripeReturning(piWith(182, { chargeStatus: "capturing" })))).rejects.toThrow(
      /payout_netting_unavailable: no succeeded charge/,
    );
  });

  it("throws payout_charge_mismatch when the CHARGE is not the order's currency (presentment mismatch, THI-2470)", async () => {
    await expect(
      sellerNetTransfer(order, stripeReturning(piWith(182, { chargeCurrency: "usd" }))),
    ).rejects.toThrow(/payout_charge_mismatch: charge \d+ usd ≠ charge total 10500 eur/);
  });

  it("throws payout_charge_mismatch on a partial capture (charge.amount ≠ order charge total, THI-375 R1)", async () => {
    await expect(
      sellerNetTransfer(order, stripeReturning(piWith(182, { chargeAmount: 10000 }))),
    ).rejects.toThrow(/payout_charge_mismatch: charge 10000 eur ≠ charge total 10500 eur/);
  });

  it("throws payout_charge_mismatch when a same-currency BT is not the order's charge (THI-375 R1 verbatim)", async () => {
    await expect(
      sellerNetTransfer(order, stripeReturning(piWith(182, { amount: 10000, chargeAmount: 10500 }))),
    ).rejects.toThrow(/payout_charge_mismatch: balance transaction 10000 eur ≠ charge 10500 eur/);
  });

  it("accepts FX settlement (THI-2470): GBP charge, eur BT — prod-TEST mirror of order f516f309", async () => {
    const gbpOrder = { ...order, currency: "GBP", price_cents: 1500, shipping_price_cents: 399 };
    const payout = await sellerNetTransfer(
      gbpOrder,
      stripeReturning(piWith(0, { amount: 2277, currency: "eur", chargeAmount: 1899, chargeCurrency: "gbp" })),
    );
    expect(payout).toEqual({ amountCents: 2277, currency: "eur", sourceChargeId: "ch_1" });
  });

  it("FX settlement converts the payout base pro-rata and bounds it by the settled BT (label line excluded)", async () => {
    // Quote-mode shape: gross 10000 (price only), charge total 10500 (price +
    // label). Settled BT 12495 eur → base share = round(10000×12495/10500) =
    // 11900 ≤ 12495 — never over-draws the settled charge.
    const gbpOrder = { ...order, currency: "GBP", shipping_price_cents: 0, label_quote: { amount_cents: 500 } };
    const payout = await sellerNetTransfer(
      gbpOrder,
      stripeReturning(piWith(0, { amount: 12495, currency: "eur", chargeAmount: 10500, chargeCurrency: "gbp" })),
    );
    expect(payout.amountCents).toBe(11900);
    expect(payout.currency).toBe("eur");
  });

  it("FX settlement rounding is deterministic (half-up, sub-unit residue stays on the platform balance)", async () => {
    const gbpOrder = { ...order, currency: "GBP", price_cents: 1000, shipping_price_cents: 0, label_quote: { amount_cents: 2000 } };
    const payout = await sellerNetTransfer(
      gbpOrder,
      stripeReturning(piWith(0, { amount: 4901, currency: "eur", chargeAmount: 3000, chargeCurrency: "gbp" })),
    );
    expect(payout.amountCents).toBe(1634); // round(1000×4901/3000) = round(1633.67)
  });

  it("FX settlement fails closed on a degenerate settled amount (no zero transfer)", async () => {
    const gbpOrder = { ...order, currency: "GBP", price_cents: 1500, shipping_price_cents: 399 };
    await expect(
      sellerNetTransfer(gbpOrder, stripeReturning(piWith(0, { amount: 0, currency: "eur", chargeAmount: 1899, chargeCurrency: "gbp" }))),
    ).rejects.toThrow(/payout_netting_unavailable: settlement transfer 0 eur out of range/);
  });

  it("throws when the payout base is below 1 cent (degenerate micro-price)", async () => {
    await expect(
      sellerNetTransfer(
        { ...order, price_cents: 0, shipping_price_cents: 0 },
        stripeReturning(piWith(182, { amount: 0, chargeAmount: 0 })),
      ),
    ).rejects.toThrow(/payout_netting_unavailable: payout base 0c/);
  });

  it("throws inconsistent_state without a payment intent — prevents a blind transfer", async () => {
    await expect(sellerNetTransfer({ ...order, payment_intent_id: null }, stripeReturning(piWith(182)))).rejects.toThrow(
      /inconsistent_state: paid order missing payment intent/,
    );
  });
});

describe("createTransferForOrder (THI-2130)", () => {
  it("transfers the full gross under the payout:{order_id} idempotency key, tied to the buyer's charge (A5)", async () => {
    const calls: Array<{ amount: number; currency: string; destination: string; source_transaction?: string; key: string }> = [];
    const stripe = {
      paymentIntents: { retrieve: async () => piWith(182) },
      transfers: {
        create: async (a: { amount: number; currency: string; destination: string; source_transaction?: string }, o: { idempotencyKey: string }) => {
          calls.push({ ...a, key: o.idempotencyKey });
          return { id: "tr_gross" };
        },
      },
    } as unknown as Stripe;
    const transfer = await createTransferForOrder(order, "acct_seller", stripe);
    expect(transfer.id).toBe("tr_gross");
    expect(calls).toEqual([{ amount: 10500, currency: "eur", destination: "acct_seller", source_transaction: "ch_1", key: "payout:o1" }]);
  });

  it("transfers the FX-converted base in the SETTLEMENT currency (THI-2470): GBP order → eur transfer", async () => {
    const calls: Array<{ amount: number; currency: string; source_transaction?: string }> = [];
    const stripe = {
      paymentIntents: {
        retrieve: async () => piWith(0, { amount: 2277, currency: "eur", chargeAmount: 1899, chargeCurrency: "gbp" }),
      },
      transfers: {
        create: async (a: { amount: number; currency: string; source_transaction?: string }) => {
          calls.push(a);
          return { id: "tr_fx" };
        },
      },
    } as unknown as Stripe;
    const transfer = await createTransferForOrder(
      { ...order, currency: "GBP", price_cents: 1500, shipping_price_cents: 399 },
      "acct_seller",
      stripe,
    );
    expect(transfer.id).toBe("tr_fx");
    expect(calls).toEqual([{ amount: 2277, currency: "eur", destination: "acct_seller", source_transaction: "ch_1" }]);
  });

  it("A5 (THI-1611): transfer still lands while the charge's funds are pending — source_transaction carries the availability", async () => {
    // Charge succeeded but its balance transaction is not yet available
    // (card funds pending, payout schedule): exactly the state that failed
    // with balance_insufficient before A5. With source_transaction the
    // transfer is created immediately; the seller's payout simply follows
    // the source charge's availability (Stripe-documented behaviour, SDK
    // TransferCreateParams.source_transaction). Unit-level proof of (a);
    // the full test-mode trade rides the THI-571 rehearsal.
    let params: { source_transaction?: string; amount?: number } | undefined;
    const stripe = {
      paymentIntents: { retrieve: async () => piWith(182, { btStatus: "pending" }) },
      transfers: {
        create: async (a: { source_transaction?: string; amount?: number }) => {
          params = a;
          return { id: "tr_pending" };
        },
      },
    } as unknown as Stripe;
    const transfer = await createTransferForOrder(order, "acct_seller", stripe);
    expect(transfer.id).toBe("tr_pending");
    expect(params).toMatchObject({ amount: 10500, source_transaction: "ch_1" });
  });

  it("propagates the fail-closed error — no transfer is attempted when the charge is unverifiable", async () => {
    let transferCalled = false;
    const stripe = {
      paymentIntents: { retrieve: async () => piWith(182, { noBt: true }) },
      transfers: { create: async () => { transferCalled = true; return { id: "tr_bad" }; } },
    } as unknown as Stripe;
    await expect(createTransferForOrder(order, "acct_seller", stripe)).rejects.toThrow(/payout_netting_unavailable/);
    expect(transferCalled).toBe(false);
  });
});
