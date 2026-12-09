// THI-2662 (THI-2659 F2) — the payout fraud-hold choke point in
// src/stripe.ts: the RA5 ops withhold (metadata.payout_fraud_hold,
// docs/deploy-vps.md §5.7) is enforced inside createWholeBalancePayout on a
// fresh, uncached read, BEFORE any balance read or payouts.create — every
// whole-balance path (manual endpoint, holding-limit sweep) crosses this one
// function, so the check holds by construction (Complete Mediation).
// Stripe client faked — no network, no DB (createWholeBalancePayout touches
// neither directly). Regression spec §7.1: these cases FAIL against old
// code, where a flagged account's whole-balance payout proceeded.

import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import {
  createWholeBalancePayout,
  fraudFlagFromMetadata,
  PayoutFraudHoldError,
} from "../src/stripe.js";

type Handler = (arg: any, opts: any) => unknown;

function fakeStripe(overrides: Record<string, Handler> = {}) {
  const calls: Array<{ method: string; arg: unknown; opts: unknown }> = [];
  const base: Record<string, Handler> = {
    "accounts.retrieve": () => ({
      id: "acct_gate", type: "none", country: "EE", capabilities: {}, metadata: {},
    }),
    "balanceSettings.update": () => ({ payments: { payouts: { schedule: { interval: "manual" } } } }),
    "balance.retrieve": () => ({ available: [{ amount: 5000, currency: "eur" }], pending: [] }),
    "payouts.create": (arg: any) => ({
      id: `po_${calls.length}`, amount: arg.amount, currency: arg.currency, status: "paid", arrival_date: null,
    }),
    ...overrides,
  };
  const rec = (method: string, handler: Handler) => (arg: unknown, opts?: unknown) => {
    calls.push({ method, arg, opts });
    return handler(arg, opts);
  };
  const client = {
    accounts: { retrieve: rec("accounts.retrieve", base["accounts.retrieve"]) },
    balanceSettings: { update: rec("balanceSettings.update", base["balanceSettings.update"]) },
    balance: { retrieve: rec("balance.retrieve", base["balance.retrieve"]) },
    payouts: { create: rec("payouts.create", base["payouts.create"]) },
  } as unknown as Stripe;
  const of = (m: string) => calls.filter((c) => c.method === m);
  return { client, of };
}

/** Account with the given connected-account metadata on every read. */
function flaggedStripe(metadata: Record<string, string> | undefined, extra: Record<string, Handler> = {}) {
  return fakeStripe({
    "accounts.retrieve": () => ({ id: "acct_gate", type: "none", country: "EE", capabilities: {}, metadata }),
    ...extra,
  });
}

describe("fraudFlagFromMetadata (canonical parser, THI-2662)", () => {
  it("\"1\" and \"true\" are ON; everything else — unset/\"0\"/\"false\"/garbage — is OFF", () => {
    expect(fraudFlagFromMetadata({ payout_fraud_hold: "1" })).toBe(true);
    expect(fraudFlagFromMetadata({ payout_fraud_hold: "true" })).toBe(true);
    expect(fraudFlagFromMetadata({ payout_fraud_hold: "0" })).toBe(false);
    expect(fraudFlagFromMetadata({ payout_fraud_hold: "false" })).toBe(false);
    expect(fraudFlagFromMetadata({ payout_fraud_hold: "" })).toBe(false);
    expect(fraudFlagFromMetadata({ payout_fraud_hold: "TRUE" })).toBe(false); // case-sensitive
    expect(fraudFlagFromMetadata({})).toBe(false);
    expect(fraudFlagFromMetadata(undefined)).toBe(false);
    expect(fraudFlagFromMetadata(null)).toBe(false);
  });
});

describe("createWholeBalancePayout fraud-hold gate (THI-2662)", () => {
  it("flagged account → PayoutFraudHoldError; no balance read, no payout (gate precedes both)", async () => {
    for (const metadata of [{ payout_fraud_hold: "1" }, { payout_fraud_hold: "true" }]) {
      const fake = flaggedStripe(metadata);
      await expect(
        createWholeBalancePayout("acct_gate", { keyFamily: "payout:auto" }, fake.client),
      ).rejects.toBeInstanceOf(PayoutFraudHoldError);
      expect(fake.of("payouts.create")).toHaveLength(0); // money never moved
      expect(fake.of("balance.retrieve")).toHaveLength(0); // gate precedes the balance read
    }
  });

  it("flag unset/\"0\"/\"false\" → payout proceeds (no false positive)", async () => {
    for (const metadata of [undefined, { payout_fraud_hold: "0" }, { payout_fraud_hold: "false" }]) {
      const fake = flaggedStripe(metadata);
      const result = await createWholeBalancePayout("acct_gate", { keyFamily: "payout:auto" }, fake.client);
      expect(result.payouts).toHaveLength(1);
      expect(fake.of("payouts.create")).toHaveLength(1);
    }
  });

  it("gate read failure → the error propagates, no payout create (fail closed)", async () => {
    const fake = fakeStripe({
      "accounts.retrieve": () => { throw new Error("stripe unavailable"); },
    });
    await expect(
      createWholeBalancePayout("acct_gate", { keyFamily: "payout:auto" }, fake.client),
    ).rejects.toThrow("stripe unavailable");
    expect(fake.of("payouts.create")).toHaveLength(0);
    expect(fake.of("balance.retrieve")).toHaveLength(0);
  });

  it("single-flight chain: a flag set between two serialized calls blocks the queued second call (re-read)", async () => {
    let flagged = false;
    let reads = 0;
    const fake = fakeStripe({
      "accounts.retrieve": () => ({
        id: "acct_gate", type: "none", country: "EE", capabilities: {},
        metadata: flagged ? { payout_fraud_hold: "1" } : {},
      }),
      "balance.retrieve": () => {
        reads++;
        if (reads === 1) { flagged = true; } // ops sets the flag mid-flight
        return { available: reads === 1 ? [{ amount: 5000, currency: "eur" }] : [], pending: [] };
      },
    });
    // Call 1 pays; call 2 chains behind it inside the same single-flight key
    // and must re-read the flag (a gate hoisted OUTSIDE the single-flight
    // callback would pass call 2 on call 1's stale verdict — Security Q3).
    const first = await createWholeBalancePayout("acct_gate", { keyFamily: "payout:auto" }, fake.client);
    expect(first.payouts).toHaveLength(1);
    await expect(
      createWholeBalancePayout("acct_gate", { keyFamily: "payout:auto" }, fake.client),
    ).rejects.toBeInstanceOf(PayoutFraudHoldError);
    expect(fake.of("payouts.create")).toHaveLength(1); // exactly one payout ever
  });
});
