// Payout — the platform covers the Stripe processing fee (THI-2130; spec
// docs/specs/platform-covered-stripe-fees.md; supersedes the THI-374
// seller-borne netting; THI-375 hardenings R1 amount-invariant + R2
// succeeded-charge check preserved verbatim) plus the A1
// settlement-currency transfer (spec THI-2467 §7 rev e48920e3; Security
// review THI-2471 APPROVE; probe THI-2473): same-currency payouts are
// byte-identical to the pre-A1 baseline, FX settlement pays a deterministic
// derived amount in the settlement currency.
// DB-free: sellerNetTransfer/createTransferForOrder only touch the Stripe
// client, faked here via plain objects.

import type Stripe from "stripe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTransferForOrder, sellerNetTransfer } from "../src/stripe.js";

/** An expanded PaymentIntent as sellerNetTransfer expects it.
 *
 *  Defaults mirror the pre-A1 EUR baseline: charge presented 10500 eur,
 *  balance transaction 10500 eur (fee absorbed by the platform), bt.source
 *  ABSENT — N3 skips the structural binding check when the field is absent,
 *  so only the tests that exercise it set btSource explicitly. `amount` /
 *  `currency` shape the SETTLEMENT (balance transaction); `chargeAmount` /
 *  `chargeCurrency` shape the PRESENTMENT (charge). */
function piWith(fee: number, opts: {
  amount?: number;          // bt.amount — settlement
  currency?: string;        // bt.currency — settlement
  chargeStatus?: string;
  noBt?: boolean;
  chargeAsString?: boolean;
  btStatus?: string;
  chargeAmount?: number;    // charge.amount — presentment
  chargeCurrency?: string;  // charge.currency — presentment
  btSource?: string | null; // bt.source — structural settlement binding (N3)
} = {}) {
  const bt: Record<string, unknown> = {
    id: "txn_1",
    amount: opts.amount ?? 10500,
    currency: opts.currency ?? "eur",
    fee,
    status: opts.btStatus ?? "available",
  };
  if (opts.btSource !== undefined) bt.source = opts.btSource;
  return {
    latest_charge: opts.chargeAsString
      ? "ch_1" // unexpanded string — must fail closed
      : {
          id: "ch_1",
          status: opts.chargeStatus ?? "succeeded",
          amount: opts.chargeAmount ?? 10500,
          currency: opts.chargeCurrency ?? "eur",
          balance_transaction: opts.noBt ? null : bt,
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

/** The probe THI-2473 P1 shape: a GBP-presented order (£18.99, no label)
 *  whose charge settles at 2277 (€22.77) on the platform balance. gross =
 *  chargeTotal = 1899, so the derived FX amount is exactly bt.amount. */
const gbpOrder = { ...order, price_cents: 1899, shipping_price_cents: 0, currency: "GBP" };
const gbpFxPi = (fee = 88) =>
  piWith(fee, { amount: 2277, currency: "eur", chargeAmount: 1899, chargeCurrency: "gbp", btSource: "ch_1" });

function stripeReturning(pi: unknown): Stripe {
  return {
    paymentIntents: { retrieve: async () => pi },
    transfers: { create: async (a: { amount: number }) => ({ id: "tr_1", amount: a.amount }) },
  } as unknown as Stripe;
}

/** A Stripe fake that records every transfers.create call verbatim. */
function stripeCapturingTransfers(pi: unknown) {
  const calls: Array<{ amount: number; currency: string; destination: string; source_transaction?: string; key: string }> = [];
  const stripe = {
    paymentIntents: { retrieve: async () => pi },
    transfers: {
      create: async (a: { amount: number; currency: string; destination: string; source_transaction?: string }, o: { idempotencyKey: string }) => {
        calls.push({ ...a, key: o.idempotencyKey });
        return { id: "tr_1" };
      },
    },
  } as unknown as Stripe;
  return { calls, stripe };
}

afterEach(() => vi.restoreAllMocks());

describe("sellerNetTransfer (THI-2130 EUR baseline — byte-stable under A1)", () => {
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

  it("EUR order with bt.amount ≠ charge total → payout_charge_mismatch, message byte-identical to pre-A1 (N2)", async () => {
    await expect(sellerNetTransfer(order, stripeReturning(piWith(182, { amount: 10000 })))).rejects.toThrow(
      /payout_charge_mismatch: balance transaction 10000 eur ≠ charge 10500 eur/,
    );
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

describe("sellerNetTransfer A1 — presentment exactness, N3 binding, FX derivation (THI-2479)", () => {
  it("probe P1 shape: GBP order + EUR settlement 2277 → derived amount, settlement currency (probe THI-2473)", async () => {
    const payout = await sellerNetTransfer(gbpOrder, stripeReturning(gbpFxPi()));
    // gross = chargeTotal = 1899 → derived = round(1899 × 2277 / 1899) = 2277
    expect(payout.amountCents).toBe(2277);
    expect(payout.currency).toBe("eur");
    expect(payout.sourceChargeId).toBe("ch_1");
  });

  it("presentment currency mismatch (charge.currency ≠ order currency) → payout_charge_mismatch before any settlement math", async () => {
    const pi = piWith(182, { chargeCurrency: "usd" });
    await expect(sellerNetTransfer(order, stripeReturning(pi))).rejects.toThrow(
      /payout_charge_mismatch: charge ch_1 presented 10500 usd ≠ order total 10500 eur/,
    );
  });

  it("GBP order + EUR bt but charge.amount ≠ chargeTotal → payout_charge_mismatch before any settlement math", async () => {
    const pi = piWith(88, { amount: 2277, currency: "eur", chargeAmount: 1898, chargeCurrency: "gbp", btSource: "ch_1" });
    await expect(sellerNetTransfer(gbpOrder, stripeReturning(pi))).rejects.toThrow(
      /payout_charge_mismatch: charge ch_1 presented 1898 gbp ≠ order total 1899 gbp/,
    );
  });

  it("GBP order + bt but charge.currency ≠ order currency → payout_charge_mismatch (step 5)", async () => {
    const pi = piWith(88, { amount: 2277, currency: "eur", chargeAmount: 1899, chargeCurrency: "eur", btSource: "ch_1" });
    await expect(sellerNetTransfer(gbpOrder, stripeReturning(pi))).rejects.toThrow(
      /payout_charge_mismatch: charge ch_1 presented 1899 eur ≠ order total 1899 gbp/,
    );
  });

  it("N3: bt.source bound to another charge → payout_charge_mismatch naming the binding", async () => {
    const pi = piWith(182, { btSource: "ch_other" });
    await expect(sellerNetTransfer(order, stripeReturning(pi))).rejects.toThrow(
      /payout_charge_mismatch: balance transaction txn_1 is bound to source ch_other, not this charge ch_1/,
    );
  });

  it("N3: matching bt.source passes through both the same-currency and the FX path", async () => {
    const same = await sellerNetTransfer(order, stripeReturning(piWith(182, { btSource: "ch_1" })));
    expect(same.amountCents).toBe(10500);
    const fx = await sellerNetTransfer(gbpOrder, stripeReturning(gbpFxPi()));
    expect(fx.amountCents).toBe(2277);
  });

  it("N3: bt.source absent → NO throw when the presentment binding holds", async () => {
    const payout = await sellerNetTransfer(order, stripeReturning(piWith(182))); // default: no bt.source
    expect(payout.amountCents).toBe(10500);
  });

  it("N3: bt.source null → NO throw (typeof null ≠ string)", async () => {
    const payout = await sellerNetTransfer(order, stripeReturning(piWith(182, { btSource: null })));
    expect(payout.amountCents).toBe(10500);
  });

  it("F1: FX settlement with bt.amount = 0 → payout_netting_unavailable (never a 0/guessed transfer)", async () => {
    const pi = piWith(0, { amount: 0, currency: "eur", chargeAmount: 1899, chargeCurrency: "gbp", btSource: "ch_1" });
    await expect(sellerNetTransfer(gbpOrder, stripeReturning(pi))).rejects.toThrow(
      /payout_netting_unavailable: settlement balance transaction 0 eur on charge ch_1/,
    );
  });

  it("F5: gross ≪ charge total with a tiny settlement → derived rounds to 0 → payout_netting_unavailable (pinned)", async () => {
    // £0.01 payout base against a £99.98 order whose label line dominates
    // the charge; €3.00 settlement → round(1 × 300 / 9999) = 0 → fail closed.
    const tiny = { ...gbpOrder, price_cents: 1, label_quote: { amount_cents: 9998 } };
    const pi = piWith(88, { amount: 300, currency: "eur", chargeAmount: 9999, chargeCurrency: "gbp", btSource: "ch_1" });
    await expect(sellerNetTransfer(tiny, stripeReturning(pi))).rejects.toThrow(
      /payout_netting_unavailable: settlement balance transaction 300 eur on charge ch_1/,
    );
  });

  it("derived property: for gross ≤ charge total, derived ≤ bt.amount (and exact at gross = charge total)", async () => {
    // Deterministic table + exhaustive small-grid sweep — the derivation is
    // monotone in gross and bounded by the settled amount.
    const cases: Array<[number, number, number]> = [
      // [gross, chargeTotal, bt.amount]
      [1899, 1899, 2277], // probe P1: derived = bt.amount
      [10500, 10500, 12345],
      [1, 9999, 300], // F5 shape → 0 at the guard level
      [12000, 12733, 14201], // quote-mode: label line in the total, not the base
      [9999, 10000, 2], // heavy FX haircut
      [5000, 10000, 9999],
    ];
    for (const [gross, total, btAmount] of cases) {
      const derived = Math.round((gross * btAmount) / total);
      expect(derived).toBeLessThanOrEqual(btAmount);
      expect(derived).toBe(Math.round((gross / total) * btAmount)); // sanity vs float form
    }
    for (let gross = 1; gross <= 40; gross++) {
      for (let total = gross; total <= 41; total++) {
        for (const btAmount of [1, 7, 223, 5000]) {
          expect(Math.round((gross * btAmount) / total)).toBeLessThanOrEqual(btAmount);
        }
      }
    }
  });
});

describe("createTransferForOrder (THI-2130 EUR baseline + THI-2479 A1)", () => {
  it("EUR baseline snapshot: transfers the full gross under payout:{order_id}, tied to the buyer's charge — byte-equality with the pinned pre-A1 params (THI-2471 F2)", async () => {
    const { calls, stripe } = stripeCapturingTransfers(piWith(182, { btSource: "ch_1" }));
    const transfer = await createTransferForOrder(order, "acct_seller", stripe);
    expect(transfer.id).toBe("tr_1");
    // Pinned origin/main a0524c0d snapshot — same-currency params must stay
    // byte-identical (replay stability, THI-2471 §3):
    //   { amount: payoutBaseCents, currency: order.currency.toLowerCase(),
    //     destination, source_transaction: charge.id }, idempotencyKey payout:{order.id}
    expect(calls).toEqual([
      { amount: 10500, currency: "eur", destination: "acct_seller", source_transaction: "ch_1", key: "payout:o1" },
    ]);
  });

  it("EUR baseline emits no FX log line (N2: only the FX path logs)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await createTransferForOrder(order, "acct_seller", stripeReturning(piWith(182, { btSource: "ch_1" })));
    expect(log).not.toHaveBeenCalled();
  });

  it("probe P1 shape: GBP order transfers the derived EUR amount with the settlement currency, FX log line emitted", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { calls, stripe } = stripeCapturingTransfers(gbpFxPi());
    const transfer = await createTransferForOrder(gbpOrder, "acct_seller", stripe);
    expect(transfer.id).toBe("tr_1");
    expect(calls).toEqual([
      { amount: 2277, currency: "eur", destination: "acct_seller", source_transaction: "ch_1", key: "payout:o1" },
    ]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      `[payout] order o1: FX settlement accepted bt=2277 eur derived=2277 for charge=1899 gbp (presentment verified exact)`,
    );
  });

  it("A5 (THI-1611): transfer still lands while the charge's funds are pending — source_transaction carries the availability", async () => {
    // Charge succeeded but its balance transaction is not yet available
    // (card funds pending, payout schedule): exactly the state that failed
    // with balance_insufficient before A5. With source_transaction the
    // transfer is created immediately; the seller's payout simply follows
    // the source charge's availability (Stripe-documented behaviour, SDK
    // TransferCreateParams.source_transaction).
    let params: { source_transaction?: string; amount?: number } | undefined;
    const stripe = {
      paymentIntents: { retrieve: async () => piWith(182, { btStatus: "pending", btSource: "ch_1" }) },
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

  it("F1 end-to-end: bt.amount = 0 under FX settlement throws payout_netting_unavailable and never calls transfers.create", async () => {
    let transferCalled = false;
    const stripe = {
      paymentIntents: { retrieve: async () => piWith(0, { amount: 0, currency: "eur", chargeAmount: 1899, chargeCurrency: "gbp", btSource: "ch_1" }) },
      transfers: { create: async () => { transferCalled = true; return { id: "tr_bad" }; } },
    } as unknown as Stripe;
    await expect(createTransferForOrder(gbpOrder, "acct_seller", stripe)).rejects.toThrow(/payout_netting_unavailable/);
    expect(transferCalled).toBe(false);
  });

  it("zero payout base (THI-1013) → ZeroBasePayout; netting is never invoked (no PI read, no Stripe call)", async () => {
    let retrieveCalled = false;
    const stripe = {
      paymentIntents: { retrieve: async () => { retrieveCalled = true; return piWith(0); } },
      transfers: { create: async () => { throw new Error("must not be called"); } },
    } as unknown as Stripe;
    const free = { ...order, price_cents: 0, shipping_price_cents: 0 };
    const transfer = await createTransferForOrder(free, "acct_seller", stripe);
    expect(transfer).toEqual({ zeroBase: true, id: null });
    expect(retrieveCalled).toBe(false);
  });
});
