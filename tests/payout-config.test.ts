// THI-2294 SB-1: SELLER_MANUAL_PAYOUTS flag + holding-limit payout config +
// F5 boot-time validation (dimensional per RA6, THI-2343). Pure — no DB, no
// network; orderFlowConfig()/payoutConfig() read process.env, snapshot-
// restored per test (same pattern as stripe-config.test.ts).

import { afterEach, describe, expect, it } from "vitest";
import {
  orderFlowConfig,
  payoutConfig,
  payoutConfigViolations,
  STRIPE_PAYOUT_PERIOD_DAYS,
  STRIPE_PAYOUT_PERIOD_DEFAULT_DAYS,
} from "../src/config.js";

const NAMES = [
  "SELLER_MANUAL_PAYOUTS",
  "SELLER_COUNTRY_ALLOWLIST",
  "CARD_ONLY_MODE",
  "PAYOUT_HOLDING_LIMIT_DAYS",
  "PAYOUT_AUTO_TRANSFER_DAYS",
  "PAYOUT_LIMIT_WARN_DAYS",
  "PAYOUT_BANK_CHANGE_HOLD_HOURS",
  "PAYOUT_REAUTH_WINDOW_MINUTES",
  "PAYOUT_MANUAL_MIN_EUR",
  "PAYOUT_SETTLE_BUFFER_DAYS",
  "PAYOUT_ESCALATION_DAYS",
] as const;

const saved = new Map<string, string | undefined>();

afterEach(() => {
  for (const n of NAMES) {
    const v = saved.get(n);
    if (v === undefined) delete process.env[n];
    else process.env[n] = v;
  }
  saved.clear();
});

/** Sets envs for one test and snapshot-restores them after. */
function setEnv(name: string, value: string | undefined): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("SELLER_MANUAL_PAYOUTS flag (spec §S10, O5 — the CARD_ONLY_MODE pattern)", () => {
  it("default is OFF in code", () => {
    setEnv("SELLER_MANUAL_PAYOUTS", undefined);
    expect(orderFlowConfig().sellerManualPayouts).toBe(false);
    // Inert payout defaults under the flag-off posture.
    expect(orderFlowConfig().payout.sweepEnabled).toBe(false);
    expect(orderFlowConfig().payout.violations).toEqual([]);
  });

  it("accepts 1/true case-insensitively, rejects anything else (F1: empty = unset)", () => {
    setEnv("SELLER_MANUAL_PAYOUTS", "TRUE");
    expect(orderFlowConfig().sellerManualPayouts).toBe(true);
    setEnv("SELLER_MANUAL_PAYOUTS", "true");
    expect(orderFlowConfig().sellerManualPayouts).toBe(true);
    setEnv("SELLER_MANUAL_PAYOUTS", "1");
    expect(orderFlowConfig().sellerManualPayouts).toBe(true);
    setEnv("SELLER_MANUAL_PAYOUTS", "yes");
    expect(orderFlowConfig().sellerManualPayouts).toBe(false);
    setEnv("SELLER_MANUAL_PAYOUTS", "0");
    expect(orderFlowConfig().sellerManualPayouts).toBe(false);
    setEnv("SELLER_MANUAL_PAYOUTS", "");
    expect(orderFlowConfig().sellerManualPayouts).toBe(false);
    setEnv("SELLER_MANUAL_PAYOUTS", undefined);
    expect(orderFlowConfig().sellerManualPayouts).toBe(false);
  });

  it("flag off: payout config is INERT — garbage PAYOUT_* env neither throws nor activates anything (byte-identical, O5)", () => {
    setEnv("SELLER_MANUAL_PAYOUTS", undefined);
    setEnv("PAYOUT_MANUAL_MIN_EUR", "-5");
    setEnv("PAYOUT_AUTO_TRANSFER_DAYS", "banana");
    const cfg = orderFlowConfig(); // must NOT throw under the flag
    expect(cfg.sellerManualPayouts).toBe(false);
    expect(cfg.payout.sweepEnabled).toBe(false);
    expect(cfg.payout.manualMinEur).toBe(0);
    expect(cfg.payout.violations).toEqual([]);
  });
});

describe("payout config defaults (spec §S4)", () => {
  it("flag-on parser with no env: documented defaults, sweep enabled, no violations", () => {
    const cfg = payoutConfig();
    expect(cfg).toMatchObject({
      holdingLimitDays: 90,
      autoTransferDays: 75,
      limitWarnDays: 82,
      bankChangeHoldHours: 72,
      reauthWindowMinutes: 15,
      manualMinEur: 0, // owner decision 2026-12-01 16:41 — no minimum at launch
      settleBufferDays: 2,
      escalationDays: 7,
      sweepEnabled: true,
      violations: [],
    });
  });

  it("explicit values parse (integers; decimals for the EUR minimum)", () => {
    setEnv("PAYOUT_HOLDING_LIMIT_DAYS", "60");
    setEnv("PAYOUT_AUTO_TRANSFER_DAYS", "40");
    setEnv("PAYOUT_LIMIT_WARN_DAYS", "50");
    setEnv("PAYOUT_BANK_CHANGE_HOLD_HOURS", "48");
    setEnv("PAYOUT_REAUTH_WINDOW_MINUTES", "30");
    setEnv("PAYOUT_MANUAL_MIN_EUR", "12.50");
    setEnv("PAYOUT_SETTLE_BUFFER_DAYS", "3");
    setEnv("PAYOUT_ESCALATION_DAYS", "5");
    expect(payoutConfig()).toMatchObject({
      holdingLimitDays: 60,
      autoTransferDays: 40,
      limitWarnDays: 50,
      bankChangeHoldHours: 48,
      reauthWindowMinutes: 30,
      manualMinEur: 12.5,
      settleBufferDays: 3,
      escalationDays: 5,
      sweepEnabled: true,
    });
  });

  it("malformed day values fall back to the documented default (envInt rule)", () => {
    setEnv("PAYOUT_AUTO_TRANSFER_DAYS", "abc");
    expect(payoutConfig().autoTransferDays).toBe(75);
    expect(payoutConfig().sweepEnabled).toBe(true);
  });
});

describe("F5 boot validation — RA6 dimensional fix (each predicate in its own unit)", () => {
  it("RA6 regression: a large-but-legal PAYOUT_MANUAL_MIN_EUR (numerically >= AUTO days) boots with the sweep ENABLED", () => {
    setEnv("PAYOUT_MANUAL_MIN_EUR", "100"); // >= PAYOUT_AUTO_TRANSFER_DAYS (75): the rev-5 EUR-vs-days trap
    const cfg = payoutConfig();
    expect(cfg.manualMinEur).toBe(100);
    expect(cfg.violations).toEqual([]);
    expect(cfg.sweepEnabled).toBe(true);
  });

  it("RA6 regression: a negative PAYOUT_MANUAL_MIN_EUR fails boot (its own unit, at parse time)", () => {
    setEnv("PAYOUT_MANUAL_MIN_EUR", "-5");
    expect(() => payoutConfig()).toThrow(/PAYOUT_MANUAL_MIN_EUR/);
    // …and through the boot path (orderFlowConfig throws → the process fails to start).
    setEnv("SELLER_MANUAL_PAYOUTS", "1");
    expect(() => orderFlowConfig()).toThrow(/PAYOUT_MANUAL_MIN_EUR/);
  });

  it("RA6: non-numeric garbage minimum fails boot too", () => {
    setEnv("PAYOUT_MANUAL_MIN_EUR", "abc");
    expect(() => payoutConfig()).toThrow(/PAYOUT_MANUAL_MIN_EUR/);
  });

  it("day chain AUTO < WARN < HOLDING validated separately: a violated chain disables the sweep", () => {
    // HOLDING=120/WARN=90/AUTO=95 breaks ONLY the chain; the US allowlist keeps
    // the country bound satisfied (120 ≤ 730) and 95 ≤ 120 − 3 − 2 keeps the
    // early-trigger invariant green — exactly one predicate fires.
    setEnv("PAYOUT_HOLDING_LIMIT_DAYS", "120");
    setEnv("PAYOUT_LIMIT_WARN_DAYS", "90");
    setEnv("PAYOUT_AUTO_TRANSFER_DAYS", "95");
    const cfg = payoutConfig(process.env, new Set(["US"]));
    expect(cfg.violations).toHaveLength(1);
    expect(cfg.violations[0]).toMatch(/day chain/i);
    expect(cfg.sweepEnabled).toBe(false);
  });

  it("a large-but-legal minimum does NOT pollute the day-chain violations (dimensional separation)", () => {
    setEnv("PAYOUT_MANUAL_MIN_EUR", "100"); // EUR; numerically >= AUTO days — must stay out of the day chain
    setEnv("PAYOUT_HOLDING_LIMIT_DAYS", "120");
    setEnv("PAYOUT_LIMIT_WARN_DAYS", "90");
    setEnv("PAYOUT_AUTO_TRANSFER_DAYS", "95"); // days: genuinely out of chain
    const cfg = payoutConfig(process.env, new Set(["US"]));
    expect(cfg.violations).toHaveLength(1);
    expect(cfg.violations[0]).toMatch(/day chain/i);
    expect(cfg.violations[0]).not.toMatch(/MIN_EUR/);
    expect(cfg.sweepEnabled).toBe(false);
  });

  it("country bound: holding limit past the shortest allowlisted country period disables the sweep (TH=10d)", () => {
    expect(STRIPE_PAYOUT_PERIOD_DAYS.TH).toBe(10);
    expect(STRIPE_PAYOUT_PERIOD_DAYS.US).toBe(730);
    const cfg = payoutConfig(process.env, new Set(["TH"])); // default holding 90 > TH's 10-day period
    expect(cfg.violations).toHaveLength(1);
    expect(cfg.violations[0]).toMatch(/shortest Stripe manual-payout period/);
    expect(cfg.sweepEnabled).toBe(false);
  });

  it("country bound: US-only allowlist with the 90-day default is LEGAL and keeps the sweep enabled", () => {
    const cfg = payoutConfig(process.env, new Set(["US"])); // 90 <= 730 — a compliant config must NOT be disabled
    expect(cfg.violations).toEqual([]);
    expect(cfg.sweepEnabled).toBe(true);
  });

  it("country bound: a tightened holding limit inside the TH period passes every predicate", () => {
    setEnv("PAYOUT_HOLDING_LIMIT_DAYS", "10");
    setEnv("PAYOUT_AUTO_TRANSFER_DAYS", "5");
    setEnv("PAYOUT_LIMIT_WARN_DAYS", "8"); // early-trigger: 5 <= 10 − 3 − 2 = 5
    const cfg = payoutConfig(process.env, new Set(["TH"]));
    expect(cfg.violations).toEqual([]);
    expect(cfg.sweepEnabled).toBe(true);
  });

  it("no allowlist: the 90-day documented default bounds the holding limit", () => {
    setEnv("PAYOUT_HOLDING_LIMIT_DAYS", "120");
    const cfg = payoutConfig();
    expect(cfg.violations).toHaveLength(1);
    expect(cfg.violations[0]).toMatch(/manual-payout period/);
    expect(cfg.sweepEnabled).toBe(false);
  });

  it("early-trigger invariant (N3): AUTO <= HOLDING − hold/24 − buffer; boundary is inclusive", () => {
    // Defaults: 75 <= 90 − 3 − 2 = 85 — covered by the defaults test above.
    setEnv("PAYOUT_HOLDING_LIMIT_DAYS", "80");
    setEnv("PAYOUT_LIMIT_WARN_DAYS", "79"); // keeps the day chain green (76 < 79 < 80)
    setEnv("PAYOUT_AUTO_TRANSFER_DAYS", "76"); // 76 > 80 − 3 − 2 = 75
    const cfg = payoutConfig();
    expect(cfg.violations).toHaveLength(1);
    expect(cfg.violations[0]).toMatch(/early-trigger invariant/i);
    expect(cfg.sweepEnabled).toBe(false);
    setEnv("PAYOUT_AUTO_TRANSFER_DAYS", "75"); // 75 <= 75 — exactly fits
    expect(payoutConfig().sweepEnabled).toBe(true);
  });

  it("pure predicate helper agrees with the parser (allowlist countries, shortest wins)", () => {
    const base = { holdingLimitDays: 90, autoTransferDays: 75, limitWarnDays: 82, bankChangeHoldHours: 72, settleBufferDays: 2 };
    expect(payoutConfigViolations(base, new Set(["EE", "DE", "US"]))).toEqual([]); // shortest is 90 — 90 <= 90
    expect(payoutConfigViolations(base, new Set(["EE", "TH"]))).toHaveLength(1);
    expect(payoutConfigViolations(base, null)).toEqual([]);
    expect(STRIPE_PAYOUT_PERIOD_DEFAULT_DAYS).toBe(90);
  });
});
