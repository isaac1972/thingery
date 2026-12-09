// THI-2294 SB-6 — holding-limit auto-transfer sweep (spec §S4): O2 oldest-
// first ordering under the run cap, the whole-balance trigger ignoring any
// manual minimum, the F6 warning arm + 24h re-arm, the RA4 bank_change_hold
// classification, the N3 hold-expiry immediate pass, the N3/RA5 escalation
// ladder (T−7d / T−72h / T−24h both ways), the O3 failure matrix, F5
// fail-closed gating, and the payout.paid webhook notification. Stripe
// client faked (injected) — no network; DB-backed (skips without Postgres).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import crypto from "node:crypto";
import type Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBalanceSweep, type SweepAccountState } from "../src/balance-sweep.js";
import { processStripeEvent } from "../src/webhooks-stripe.js";
import { orderFlowConfig, type OrderFlowConfig } from "../src/config.js";
import type { PoolClient } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => {});
    return false;
  }
}

const available = await dbAvailable();

/** Fixed clock: 2026-12-15 12:00 UTC. All ages/buckets derive from it. */
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const DAY = new Date(NOW).toISOString().slice(0, 10);
const HOUR_BUCKET = new Date(NOW).toISOString().slice(0, 13);
const daysAgoSec = (d: number) => Math.floor((NOW - d * 86400_000) / 1000);
const hoursFromNowMs = (h: number) => NOW + h * 3600_000;

interface AccountSpec {
  /** Seconds-ago of the most recent settled payout (the dwell anchor). */
  paidPayoutDaysAgo?: number;
  /** Fallback lazy anchor: oldest balance transaction (seconds ago). */
  oldestTxDaysAgo?: number;
  createdDaysAgo?: number;
  bankCount?: number;
  pastDue?: string[];
  fraudFlag?: boolean;
  payoutsEnabled?: boolean;
  available?: Array<{ currency: string; amount: number }>;
}

type Handler = (arg: any, opts: any) => unknown;

/** Stripe fake with per-account canned facts; records every call. */
function sweepFake(accounts: Record<string, AccountSpec> = {}) {
  const calls: Array<{ method: string; arg: unknown; opts: unknown }> = [];
  const rec = (method: string, handler: Handler) => (arg: unknown, opts?: unknown) => {
    calls.push({ method, arg, opts });
    return handler(arg, opts);
  };
  const acct = (arg: any) => accounts[typeof arg === "string" ? arg : arg?.id] ?? {};
  const base: Record<string, Handler> = {
    // Repo convention: accounts are retrieved by id in platform context (no
    // stripeAccount option). Unknown accounts (sellers left by other test
    // files in the shared DB) read as brand-new + empty — they sort LAST by
    // anchor and process as nothing_to_transfer, never interfering.
    "accounts.retrieve": (arg: unknown) => {
      const s = acct(arg);
      return {
        id: (arg as { id?: string })?.id,
        type: "none",
        country: "EE",
        created: daysAgoSec(s.createdDaysAgo ?? 0),
        payouts_enabled: s.payoutsEnabled ?? true,
        requirements: { past_due: s.pastDue ?? [] },
        external_accounts: { data: Array.from({ length: s.bankCount ?? 1 }, (_, i) => ({ id: `ba_${i}` })) },
        metadata: s.fraudFlag ? { payout_fraud_hold: "1" } : {},
      };
    },
    "balance.retrieve": (_arg: unknown, opts: unknown) => {
      const id = (opts as { stripeAccount?: string })?.stripeAccount;
      const s = accounts[id];
      // Unknown accounts (shared-DB leftovers) stay empty; known accounts
      // default to a €50 available balance unless the test overrides it.
      if (!s) return { available: [], pending: [] };
      return { available: s.available ?? [{ currency: "eur", amount: 5000 }], pending: [] };
    },
    // Single-item final page: the sweep reads the last entry as the oldest.
    "balanceTransactions.list": (_arg: unknown, opts: unknown) => {
      const s = acct({ id: (opts as { stripeAccount?: string })?.stripeAccount });
      if (s.oldestTxDaysAgo === undefined) return { data: [], has_more: false };
      return { data: [{ id: `bt_${opts && (opts as { stripeAccount?: string }).stripeAccount}`, created: daysAgoSec(s.oldestTxDaysAgo) }], has_more: false };
    },
    "payouts.list": (_arg: unknown, opts: unknown) => {
      const s = acct({ id: (opts as { stripeAccount?: string })?.stripeAccount });
      return s.paidPayoutDaysAgo !== undefined
        ? { data: [{ id: `po_paid_${(opts as { stripeAccount?: string }).stripeAccount}`, created: daysAgoSec(s.paidPayoutDaysAgo) }] }
        : { data: [] };
    },
    "payouts.create": (arg: any) => ({ id: `po_${calls.length}`, amount: arg.amount, currency: arg.currency, status: "pending" }),
    "balanceSettings.update": () => ({ payments: { payouts: { schedule: { interval: "manual" } } } }),
  };
  const client = {
    accounts: { retrieve: rec("accounts.retrieve", base["accounts.retrieve"]) },
    balance: { retrieve: rec("balance.retrieve", base["balance.retrieve"]) },
    balanceTransactions: { list: rec("balanceTransactions.list", base["balanceTransactions.list"]) },
    payouts: {
      create: rec("payouts.create", base["payouts.create"]),
      list: rec("payouts.list", base["payouts.list"]),
    },
    balanceSettings: { update: rec("balanceSettings.update", base["balanceSettings.update"]) },
  } as unknown as Stripe;
  const of = (m: string) => calls.filter((c) => c.method === m);
  return { client, calls, of };
}

interface SellerRow { id: string; accountId: string }

describe.skipIf(!available)("SB-6 holding-limit sweep", () => {
  let db: pg.Client;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    "SELLER_MANUAL_PAYOUTS", "STRIPE_SECRET_KEY", "OPERATOR_ALERT_EMAIL",
    "PAYOUT_HOLDING_LIMIT_DAYS", "PAYOUT_AUTO_TRANSFER_DAYS", "PAYOUT_LIMIT_WARN_DAYS",
    "PAYOUT_BANK_CHANGE_HOLD_HOURS", "PAYOUT_ESCALATION_DAYS", "PAYOUT_MANUAL_MIN_EUR",
  ];

  async function mkSeller(opts: { hold?: Date | null; email?: string } = {}): Promise<SellerRow> {
    const tag = crypto.randomBytes(5).toString("hex");
    const accountId = `acct_sweep_${tag}`;
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, stripe_account_id, stripe_onboarded_at, payout_hold_until)
       VALUES ($1, 'x', 'SB6 Seller', $2, now(), $3) RETURNING id`,
      [opts.email ?? `sb6-${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`, accountId, opts.hold ?? null],
    );
    return { id: r.rows[0].id, accountId };
  }

  const outboxRows = (dedupeLike: string) =>
    db.query<{ dedupe_key: string; template: string; subject: string }>(
      "SELECT dedupe_key, template, subject FROM email_outbox WHERE dedupe_key LIKE $1 ORDER BY dedupe_key",
      [dedupeLike],
    );
  const notifRows = (eventType: string) =>
    db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM notifications WHERE event_type = $1 ORDER BY created_at, id",
      [eventType],
    );
  const holdOf = (sellerId: string) =>
    db.query<{ payout_hold_until: Date | null }>("SELECT payout_hold_until FROM sellers WHERE id = $1", [sellerId])
      .then((r) => r.rows[0]?.payout_hold_until ?? null);
  const classificationOf = (states: SweepAccountState[], accountId: string) =>
    states.find((s) => s.accountId === accountId)?.classification;

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    process.env.SELLER_MANUAL_PAYOUTS = "true";
    process.env.STRIPE_SECRET_KEY = "sk_test_sb6";
    process.env.OPERATOR_ALERT_EMAIL = "ops-sb6@example.test";
    process.env.PAYOUT_HOLDING_LIMIT_DAYS = "90";
    process.env.PAYOUT_AUTO_TRANSFER_DAYS = "75";
    process.env.PAYOUT_LIMIT_WARN_DAYS = "82";
    process.env.PAYOUT_ESCALATION_DAYS = "7";
    delete process.env.PAYOUT_MANUAL_MIN_EUR;
  });

  afterAll(async () => {
    await db.end().catch(() => {});
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("flag off → inert no-op (O5), no Stripe calls", async () => {
    delete process.env.SELLER_MANUAL_PAYOUTS;
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80, available: [{ currency: "eur", amount: 5000 }] } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(states).toEqual([]);
    expect(fake.calls).toEqual([]);
    process.env.SELLER_MANUAL_PAYOUTS = "true";
  });

  it("F5 boot-validation violation → sweep stays off, no Stripe calls", async () => {
    process.env.PAYOUT_AUTO_TRANSFER_DAYS = "100"; // ≥ HOLDING 90 → violation
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80 } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(states).toEqual([]);
    expect(fake.calls).toEqual([]);
    process.env.PAYOUT_AUTO_TRANSFER_DAYS = "75";
  });

  it("O2: oldest anchors first under the run cap; remainder deferred + backlog alert", async () => {
    const old1 = await mkSeller();
    const old2 = await mkSeller();
    const young = await mkSeller();
    const fake = sweepFake({
      [old1.accountId]: { paidPayoutDaysAgo: 80 },
      [old2.accountId]: { paidPayoutDaysAgo: 79 },
      [young.accountId]: { paidPayoutDaysAgo: 40 },
    });
    const states = await runBalanceSweep({ now: NOW, cap: 2, stripe: fake.client });
    expect(fake.of("payouts.create").map((c) => (c.opts as { stripeAccount: string }).stripeAccount)).toEqual([
      old1.accountId, old2.accountId,
    ]);
    expect(classificationOf(states, old1.accountId)).toBe("paid");
    expect(classificationOf(states, old2.accountId)).toBe("paid");
    expect(states.find((s) => s.accountId === young.accountId)).toBeUndefined(); // deferred, not processed
    const backlog = await outboxRows(`opalert:balance_sweep_backlog:${DAY}`);
    expect(backlog.rows.length).toBe(1);
  });

  it("trigger pays the WHOLE balance ignoring the manual minimum; `payout:auto` key family", async () => {
    process.env.PAYOUT_MANUAL_MIN_EUR = "50";
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80, available: [{ currency: "eur", amount: 5000 }] } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("paid");
    const create = fake.of("payouts.create")[0];
    expect(create.arg).toMatchObject({ amount: 5000, currency: "eur" }); // whole balance, not the 50 EUR minimum
    expect((create.opts as { idempotencyKey: string }).idempotencyKey).toBe(
      `payout:auto:${s.accountId}:eur:5000:${HOUR_BUCKET}`,
    );
    expect((create.opts as { stripeAccount: string }).stripeAccount).toBe(s.accountId);
    delete process.env.PAYOUT_MANUAL_MIN_EUR;
  });

  it("seller auto-transfer notification is at-most-once per hour; payout idempotency-safe re-run", async () => {
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80, available: [{ currency: "eur", amount: 7000 }] } });
    await runBalanceSweep({ now: NOW, stripe: fake.client });
    await runBalanceSweep({ now: NOW, stripe: fake.client }); // same hour, same anchor
    const notifs = await notifRows("seller.payout_auto_transfer");
    const mine = notifs.rows.filter((r) => r.dedupe_key === `payout_auto_transfer:${s.accountId}:${HOUR_BUCKET}`);
    expect(mine.length).toBe(1);
    const mail = await db.query<{ subject: string }>(
      "SELECT subject FROM email_outbox WHERE template = 'seller.payout_auto_transfer.v1'",
    );
    expect(mail.rows.some((r) => r.subject.includes("sent to your bank"))).toBe(true);
  });

  it("lazy dwell anchor: no paid payout → earliest balance transaction", async () => {
    const s = await mkSeller();
    const fake = sweepFake({
      [s.accountId]: { oldestTxDaysAgo: 30, available: [{ currency: "eur", amount: 100 }] },
    });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(fake.of("balanceTransactions.list").filter((c) => (c.opts as { stripeAccount?: string })?.stripeAccount === s.accountId).length).toBe(1); // probed once (anchor discovery)
    expect(classificationOf(states, s.accountId)).toBe("below_trigger"); // 30d < 75d trigger
    expect(states.find((x) => x.accountId === s.accountId)?.dwellAnchorAgeDays).toBeCloseTo(30, 0);
    expect(fake.of("payouts.create").length).toBe(0);
  });

  it("F6 warning arm: no_bank balance at ≥ warn age → holding_limit alert, 24h re-arm, chase email", async () => {
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 83, bankCount: 0 } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("no_bank");
    expect(fake.of("payouts.create").filter((c) => (c.opts as { stripeAccount?: string })?.stripeAccount === s.accountId).length).toBe(0);
    const alerts = await outboxRows(`opalert:holding_limit:${s.accountId}:${DAY}`);
    expect(alerts.rows.length).toBe(1);
    expect(alerts.rows[0].template).toBe("operator.holding_limit.v1");
    const chase = await notifRows("seller.payout_add_bank");
    expect(chase.rows.some((r) => r.dedupe_key.startsWith(`payout_add_bank:${s.accountId}:`))).toBe(true);
    // Same-day re-run → no duplicate (F6 re-arm is per 24h bucket).
    await runBalanceSweep({ now: NOW + 3600_000, stripe: fake.client });
    expect((await outboxRows(`opalert:holding_limit:${s.accountId}:${DAY}`)).rows.length).toBe(1);
    // Next day → re-armed.
    const nextDay = NOW + 26 * 3600_000;
    const nextDayKey = new Date(nextDay).toISOString().slice(0, 10);
    await runBalanceSweep({ now: nextDay, stripe: fake.client });
    expect((await outboxRows(`opalert:holding_limit:${s.accountId}:${nextDayKey}`)).rows.length).toBe(1);
  });

  it("past-due requirements → skip, holding_limit arm; §S1 chase owns the seller notice", async () => {
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 83, pastDue: ["individual.tax_id"] } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("requirements_past_due");
    expect(fake.of("payouts.create").filter((c) => (c.opts as { stripeAccount?: string })?.stripeAccount === s.accountId).length).toBe(0);
    expect((await outboxRows(`opalert:holding_limit:${s.accountId}:${DAY}`)).rows.length).toBe(1);
  });

  it("RA4: hold-active account below trigger → bank_change_hold, zero alerts, zero payouts", async () => {
    const s = await mkSeller({ hold: new Date(hoursFromNowMs(48)) });
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 40 } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("bank_change_hold");
    expect(fake.of("payouts.create").filter((c) => (c.opts as { stripeAccount?: string })?.stripeAccount === s.accountId).length).toBe(0);
    expect((await outboxRows(`opalert:holding_limit:${s.accountId}:%`)).rows.length).toBe(0);
    expect((await outboxRows(`opalert:deadline_risk:${s.accountId}:%`)).rows.length).toBe(0);
  });

  it("trigger + bank-change hold → defer to expiry and arm the N3 immediate pass", async () => {
    const s = await mkSeller({ hold: new Date(hoursFromNowMs(10)) });
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80 } });
    const passes: Array<{ sellerId: string; delayMs: number }> = [];
    const states = await runBalanceSweep({
      now: NOW,
      stripe: fake.client,
      scheduleHoldExpiryPass: (sellerId, delayMs) => passes.push({ sellerId, delayMs }),
    });
    expect(classificationOf(states, s.accountId)).toBe("bank_change_hold");
    expect(fake.of("payouts.create").length).toBe(0);
    expect(passes).toEqual([{ sellerId: s.id, delayMs: expect.any(Number) }]);
    expect(passes[0].delayMs).toBeGreaterThanOrEqual(10 * 3600_000);
    expect(passes[0].delayMs).toBeLessThanOrEqual(10 * 3600_000 + 120_000);
    // Expiry pass (hold lapsed): pays without waiting for the daily run (N3).
    const expiryFake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80, available: [{ currency: "eur", amount: 3000 }] } });
    const expiryStates = await runBalanceSweep({ now: hoursFromNowMs(11), sellerFilter: s.id, stripe: expiryFake.client });
    expect(classificationOf(expiryStates, s.accountId)).toBe("paid");
    expect(expiryFake.of("payouts.create").length).toBe(1);
  });

  it("N3 tier 1 (T−7d): hold-active near deadline → deadline_risk, no payout, no holding_limit page", async () => {
    const s = await mkSeller({ hold: new Date(hoursFromNowMs(72)) });
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 84.5 } }); // daysToLimit 5.5
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("bank_change_hold");
    expect(states.find((x) => x.accountId === s.accountId)?.deadlineTier).toBe(1);
    expect((await outboxRows(`opalert:deadline_risk:${s.accountId}:${DAY}`)).rows.length).toBe(1);
    expect((await outboxRows(`opalert:deadline_escalation:${s.accountId}:%`)).rows.length).toBe(0);
    expect((await outboxRows(`opalert:holding_limit:${s.accountId}:%`)).rows.length).toBe(0); // RA4: never paged as stuck
    expect(fake.of("payouts.create").length).toBe(0);
  });

  it("N3 tier 2 (T−72h): escalation alert + second seller email; still no payout before T−24h", async () => {
    const s = await mkSeller({ hold: new Date(hoursFromNowMs(72)) });
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 87.5 } }); // daysToLimit 2.5
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(states.find((x) => x.accountId === s.accountId)?.deadlineTier).toBe(2);
    expect((await outboxRows(`opalert:deadline_risk:${s.accountId}:${DAY}`)).rows.length).toBe(1);
    expect((await outboxRows(`opalert:deadline_escalation:${s.accountId}:${DAY}`)).rows.length).toBe(1);
    const esc = await notifRows("seller.payout_escalation");
    expect(esc.rows.some((r) => r.dedupe_key.startsWith(`payout_escalation:${s.accountId}:`))).toBe(true);
    expect(fake.of("payouts.create").length).toBe(0);
  });

  it("RA5 T−24h, no fraud indicator → override releases the payout despite the hold (audited)", async () => {
    const s = await mkSeller({ hold: new Date(hoursFromNowMs(72)) });
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 89.5, bankCount: 1, available: [{ currency: "eur", amount: 9000 }] } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("released_under_override");
    expect(fake.of("payouts.create").length).toBe(1);
    const audit = await outboxRows(`opalert:holding_override:${s.accountId}:${DAY}`);
    expect(audit.rows.length).toBe(1);
    const payload = await db.query<{ payload: { lines: string[] } }>(
      "SELECT payload FROM email_outbox WHERE dedupe_key = $1",
      [`opalert:holding_override:${s.accountId}:${DAY}`],
    );
    expect(payload.rows[0].payload.lines.join(" ")).toMatch(/Actor: balance-sweep RA5 deterministic rule/);
    // Seller told their balance was sent automatically.
    const notifs = await notifRows("seller.payout_auto_transfer");
    expect(notifs.rows.some((r) => r.dedupe_key.startsWith(`payout_auto_transfer:${s.accountId}:`))).toBe(true);
  });

  it("RA5 T−24h with fraud indicator → withheld, hold extended, NEVER pays; recovery is automatic", async () => {
    const s = await mkSeller({ hold: new Date(hoursFromNowMs(72)) });
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 89.5, bankCount: 1, fraudFlag: true, available: [{ currency: "eur", amount: 9000 }] } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("withheld_fraud");
    expect(fake.of("payouts.create").length).toBe(0);
    expect((await outboxRows(`opalert:deadline_withhold:${s.accountId}:${DAY}`)).rows.length).toBe(1);
    const extended = await holdOf(s.id);
    expect(extended!.getTime()).toBeGreaterThanOrEqual(NOW + 7 * 86400_000);
    // Every withholding run re-extends: still never pays past the Stripe period.
    const later = await runBalanceSweep({ now: NOW + 8 * 86400_000, sellerFilter: s.id, stripe: fake.client });
    expect(classificationOf(later, s.accountId)).toBe("withheld_fraud");
    expect(fake.of("payouts.create").length).toBe(0);
    // Fraud flag cleared (ops verified) → automatic recovery pays. The
    // extended hold is still active, so the payout goes out through the
    // audited RA5 override (no indicator → pay despite hold) — money moves,
    // which is the point: never silently stuck past the Stripe period.
    const recovered = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 89.5, bankCount: 1, available: [{ currency: "eur", amount: 9000 }] } });
    const paid = await runBalanceSweep({ now: NOW + 9 * 86400_000, sellerFilter: s.id, stripe: recovered.client });
    expect(classificationOf(paid, s.accountId)).toBe("released_under_override");
    expect(recovered.of("payouts.create").length).toBe(1);
    expect((await outboxRows(`opalert:holding_override:${s.accountId}:${new Date(NOW + 9 * 86400_000).toISOString().slice(0, 10)}`)).rows.length).toBe(1);
  });

  // F1 (Security review THI-2659): the ordering-phase fraud read is cached;
  // a flag landing mid-run must still stop every payout path.
  it("F1 regression: fraud flag raised mid-run (after ordering cache) stops the regular trigger payout", async () => {
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80, available: [{ currency: "eur", amount: 9000 }] } });
    // Ordering phase issues ONE own accounts.retrieve call here (the dwell
    // anchor comes from payouts.list, so only the cached-facts read hits
    // accounts.retrieve) and sees a clean account. The flag lands on the
    // second own call — the decision-time re-check.
    // Hermetic stub (review F1-a): count only THIS seller's retrieves;
    // shared-DB leftovers retrieve with other ids and must not shift the
    // counter, or the regression green-lights a reintroduced F1.
    let ownRetrieves = 0;
    const inner = (fake.client.accounts.retrieve as any).bind(fake.client.accounts);
    (fake.client.accounts as any).retrieve = async (arg: unknown, opts?: unknown) => {
      const res = await inner(arg, opts);
      if (arg === s.accountId) ownRetrieves += 1;
      (res as { metadata: Record<string, string> }).metadata =
        arg === s.accountId && ownRetrieves >= 2 ? { payout_fraud_hold: "1" } : {};
      return res;
    };
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("withheld_fraud");
    expect(fake.of("payouts.create").length).toBe(0); // never paid on stale facts
    expect((await outboxRows(`opalert:deadline_withhold:${s.accountId}:${DAY}`)).rows.length).toBe(1);
    expect((await holdOf(s.id))!.getTime()).toBeGreaterThanOrEqual(NOW + 7 * 86400_000);
  });

  it("F1 regression: fraud flag raised mid-run stops even the T−24h override", async () => {
    const s = await mkSeller({ hold: new Date(hoursFromNowMs(72)) });
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 89.5, bankCount: 1, available: [{ currency: "eur", amount: 9000 }] } });
    // Hermetic stub (review F1-a): count only THIS seller's retrieves;
    // shared-DB leftovers must not shift the counter.
    let ownRetrieves = 0;
    const inner = (fake.client.accounts.retrieve as any).bind(fake.client.accounts);
    (fake.client.accounts as any).retrieve = async (arg: unknown, opts?: unknown) => {
      const res = await inner(arg, opts);
      if (arg === s.accountId) ownRetrieves += 1;
      (res as { metadata: Record<string, string> }).metadata =
        arg === s.accountId && ownRetrieves >= 2 ? { payout_fraud_hold: "1" } : {};
      return res;
    };
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("withheld_fraud"); // NOT released_under_override
    expect(fake.of("payouts.create").length).toBe(0);
    expect((await outboxRows(`opalert:holding_override:${s.accountId}:%`)).rows.length).toBe(0);
    expect((await outboxRows(`opalert:deadline_withhold:${s.accountId}:${DAY}`)).rows.length).toBe(1);
  });

  // THI-2662 PR-B (Security THI-3466 finding + carried PR-B gap): the
  // choke-point gate inside createWholeBalancePayout re-reads the flag on
  // its own fresh retrieve. A flag landing BETWEEN the sweep's decision-time
  // re-check and that gate read throws PayoutFraudHoldError AFTER the sweep
  // already classified the account as clean — it must be handled as the RA5
  // withhold (hold extension + deadline_withhold alert) at BOTH catch sites
  // (regular trigger path, T−24h override path), not parked as sweep_error
  // until the next daily run.
  it("choke-point race, regular trigger: flag lands at the gate read → withheld_fraud now, never sweep_error", async () => {
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80, available: [{ currency: "eur", amount: 9000 }] } });
    // Own retrieve sequence for this seller: (1) ordering-phase cached
    // facts — clean; (2) the sweep's decision-time re-check — clean; (3) the
    // gate's fresh read inside createWholeBalancePayout — flag present.
    let ownRetrieves = 0;
    const inner = (fake.client.accounts.retrieve as any).bind(fake.client.accounts);
    (fake.client.accounts as any).retrieve = async (arg: unknown, opts?: unknown) => {
      const res = await inner(arg, opts);
      if (arg === s.accountId) ownRetrieves += 1;
      (res as { metadata: Record<string, string> }).metadata =
        arg === s.accountId && ownRetrieves >= 3 ? { payout_fraud_hold: "1" } : {};
      return res;
    };
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    const st = states.find((x) => x.accountId === s.accountId);
    expect(st?.classification).toBe("withheld_fraud"); // NOT sweep_error
    expect(st?.detail).toMatch(/payout gate/);
    expect(fake.of("payouts.create").length).toBe(0); // gate refused before any money moved
    expect((await outboxRows(`opalert:deadline_withhold:${s.accountId}:${DAY}`)).rows.length).toBe(1);
    expect((await holdOf(s.id))!.getTime()).toBeGreaterThanOrEqual(NOW + 7 * 86400_000);
  });

  it("choke-point race, T−24h override: flag lands at the gate read → withheld_fraud, override audit absent", async () => {
    const s = await mkSeller({ hold: new Date(hoursFromNowMs(72)) });
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 89.5, bankCount: 1, available: [{ currency: "eur", amount: 9000 }] } });
    // Same three-call sequence: ordering facts, T−24h decision-time
    // re-check (clean), then the gate read inside the override's
    // payWholeBalance — flag present → PayoutFraudHoldError reaches the
    // OUTER per-account catch (the override path has no inner try).
    let ownRetrieves = 0;
    const inner = (fake.client.accounts.retrieve as any).bind(fake.client.accounts);
    (fake.client.accounts as any).retrieve = async (arg: unknown, opts?: unknown) => {
      const res = await inner(arg, opts);
      if (arg === s.accountId) ownRetrieves += 1;
      (res as { metadata: Record<string, string> }).metadata =
        arg === s.accountId && ownRetrieves >= 3 ? { payout_fraud_hold: "1" } : {};
      return res;
    };
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    const st = states.find((x) => x.accountId === s.accountId);
    expect(st?.classification).toBe("withheld_fraud"); // NOT released_under_override, NOT sweep_error
    expect(st?.detail).toMatch(/payout gate/);
    expect(fake.of("payouts.create").length).toBe(0);
    expect((await outboxRows(`opalert:holding_override:${s.accountId}:%`)).rows.length).toBe(0);
    expect((await outboxRows(`opalert:deadline_withhold:${s.accountId}:${DAY}`)).rows.length).toBe(1);
    expect((await holdOf(s.id))!.getTime()).toBeGreaterThanOrEqual(NOW + 7 * 86400_000);
  });

  it("nothing to transfer → skip silently (no alert, no payout)", async () => {
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 80, available: [] } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("nothing_to_transfer");
    expect(fake.of("payouts.create").length).toBe(0);
    expect((await outboxRows(`opalert:holding_limit:${s.accountId}:%`)).rows.length).toBe(0);
  });

  it("below trigger with money → no alerts at all", async () => {
    const s = await mkSeller();
    const fake = sweepFake({ [s.accountId]: { paidPayoutDaysAgo: 40, available: [{ currency: "eur", amount: 500 }] } });
    const states = await runBalanceSweep({ now: NOW, stripe: fake.client });
    expect(classificationOf(states, s.accountId)).toBe("below_trigger");
    expect(fake.of("payouts.create").length).toBe(0);
    expect((await outboxRows(`opalert:holding_limit:${s.accountId}:%`)).rows.length).toBe(0);
    expect((await outboxRows(`opalert:deadline_risk:${s.accountId}:%`)).rows.length).toBe(0);
  });

  // --- payout.paid webhook (SB-6 §S4) --------------------------------------

  it("payout.paid → seller 'bank transfer completed' notification, deduped per payout, flag-gated", async () => {
    const s = await mkSeller();
    const cfg: OrderFlowConfig = orderFlowConfig();
    const event = {
      id: `evt_paid_${s.accountId}`,
      type: "payout.paid",
      livemode: false,
      account: s.accountId,
      data: { object: { object: "payout", id: `po_paid_evt_${s.accountId}`, amount: 5000, currency: "eur", status: "paid" } },
    } as unknown as Stripe.Event;
    await processStripeEvent(event, db as unknown as PoolClient, cfg);
    const notifs = await notifRows("seller.payout_bank_paid");
    const mine = notifs.rows.filter((r) => r.dedupe_key === `payout_paid:po_paid_evt_${s.accountId}`);
    expect(mine.length).toBe(1);
    // Redelivery → dedupe key keeps it at-most-once per payout.
    await processStripeEvent(event, db as unknown as PoolClient, cfg);
    expect((await notifRows("seller.payout_bank_paid")).rows.filter((r) => r.dedupe_key === `payout_paid:po_paid_evt_${s.accountId}`).length).toBe(1);
    // Flag off → no notification (O5 byte-identical handling).
    delete process.env.SELLER_MANUAL_PAYOUTS;
    const other = await mkSeller();
    await processStripeEvent(
      { ...event, id: `evt_paid_${other.accountId}`, account: other.accountId, data: { object: { object: "payout", id: `po_paid_evt_${other.accountId}`, amount: 1, currency: "eur" } } } as unknown as Stripe.Event,
      db as unknown as PoolClient,
      orderFlowConfig(),
    );
    expect((await notifRows("seller.payout_bank_paid")).rows.some((r) => r.dedupe_key === `payout_paid:po_paid_evt_${other.accountId}`)).toBe(false);
    process.env.SELLER_MANUAL_PAYOUTS = "true";
  });
});
