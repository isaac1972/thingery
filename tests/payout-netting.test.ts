// Payout — the platform covers the Stripe processing fee (THI-2130; spec
// docs/specs/platform-covered-stripe-fees.md; supersedes the THI-374
// seller-borne netting; THI-375 hardenings R1 amount-invariant + R2
// succeeded-charge check preserved verbatim).
// DB-free: sellerNetTransfer/createTransferForOrder only touch the Stripe
// client, faked here via plain objects.

import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { createTransferForOrder, sellerNetTransfer } from "../src/stripe.js";

/** An expanded PaymentIntent as sellerNetTransfer expects it. */
function piWith(fee: number, opts: { amount?: number; currency?: string; chargeStatus?: string; noBt?: boolean; chargeAsString?: boolean; btStatus?: string } = {}) {
  return {
    latest_charge: opts.chargeAsString
      ? "ch_1" // unexpanded string — must fail closed
      : {
          id: "ch_1",
          status: opts.chargeStatus ?? "succeeded",
          balance_transaction: opts.noBt ? null : { id: "txn_1", amount: opts.amount ?? 10500, currency: opts.currency ?? "eur", fee, status: opts.btStatus ?? "available" },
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

  it("throws payout_charge_mismatch on currency mismatch — refuses cross-currency settlement", async () => {
    await expect(sellerNetTransfer(order, stripeReturning(piWith(182, { currency: "chf" })))).rejects.toThrow(
      /payout_charge_mismatch/,
    );
  });

  it("throws payout_charge_mismatch when bt.amount ≠ order charge (THI-375 R1: wrong base, never transfer)", async () => {
    await expect(sellerNetTransfer(order, stripeReturning(piWith(182, { amount: 10000 })))).rejects.toThrow(
      /payout_charge_mismatch: balance transaction 10000 eur ≠ charge 10500 eur/,
    );
  });

  it("throws when the payout base is below 1 cent (degenerate micro-price)", async () => {
    await expect(
      sellerNetTransfer({ ...order, price_cents: 0, shipping_price_cents: 0 }, stripeReturning(piWith(182, { amount: 0 }))),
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
