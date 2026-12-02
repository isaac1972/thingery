// THI-2294 seller-balance SB-2 (spec rev 6 §S1): payout-security notices and
// guards. Covers:
//   - schema: the three additive seller columns (payout_hold_until,
//     prev_email, last_credential_auth_at) exist;
//   - RA1: last_credential_auth_at written ONLY by the password path
//     (authenticatePassword) — api-key/session paths never stamp;
//   - N4/RA1/RC3: changeAccountEmail guards (step-up window, 24h rate limit,
//     invalid/taken) + both-address security notices + prev_email swap;
//   - requirements chase (deduped opalert + seller email, deadline vs
//     items-hash keys, flag-off inert);
//   - bank-change notice + 72h hold (replacement, first-ever RC1 exemption
//     at zero balance, hold-on-nonzero, rollback+reprocess never extends);
//   - connected-account email change notice + opalert;
//   - F3 flip gate: manual assert, one repair attempt, fail-closed
//     schedule_not_manual opalert, v2 path gated too.
// Postgres-backed; Stripe calls are fakes with call counters.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setStripeForTests } from "../src/stripe.js";
import { pool } from "../src/db.js";
import { processStripeEvent, processStripeV2Notification } from "../src/webhooks-stripe.js";
import { authenticatePassword, changeAccountEmail, sellerFromApiKey, newApiKey, hashPassword } from "../src/auth.js";
import { diffExternalAccounts, fingerprintOf, requirementsAlertKey } from "../src/notify/seller-security.js";
import { emailAllowedByPrefs, parseNotificationPrefs } from "../src/notify/prefs.js";
import type { OrderFlowConfig } from "../src/config.js";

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
let n = 0;

/** Manual-payouts flag ON (the only mode with new behavior — O5). */
function flaggedCfg(payout?: Partial<{ bankChangeHoldHours: number; reauthWindowMinutes: number }>): OrderFlowConfig {
  return {
    sellerManualPayouts: true,
    payout: {
      bankChangeHoldHours: payout?.bankChangeHoldHours ?? 72,
      reauthWindowMinutes: payout?.reauthWindowMinutes ?? 15,
    },
  } as unknown as OrderFlowConfig;
}

function event(
  type: string,
  object: Record<string, unknown>,
  opts?: { id?: string; previous?: Record<string, unknown> },
): Stripe.Event {
  const data: Record<string, unknown> = { object: { object: type.split(".")[0], ...object } };
  if (opts?.previous !== undefined) data.previous_attributes = opts.previous;
  return {
    id: opts?.id ?? `evt_${Math.random().toString(36).slice(2, 12)}`,
    type,
    livemode: false,
    api_version: null,
    created: 1,
    object: "event",
    data,
    request: null,
    pending_webhooks: 0,
  } as unknown as Stripe.Event;
}

interface SecurityStripeOpts {
  balanceAvailable?: number;
  retrieveInterval?: string | null;
  updateInterval?: string | null;
}
/** Fake Stripe for the flip gate + RC1 balance read, with call counters. */
function fakeSecurityStripe(opts?: SecurityStripeOpts): { fake: Stripe; calls: { retrieve: number; update: number; balance: number } } {
  const calls = { retrieve: 0, update: 0, balance: 0 };
  const fake = {
    balanceSettings: {
      retrieve: async () => {
        calls.retrieve++;
        return { payments: { payouts: { schedule: { interval: opts?.retrieveInterval ?? "manual" } } } };
      },
      update: async () => {
        calls.update++;
        return { payments: { payouts: { schedule: { interval: opts?.updateInterval ?? "manual" } } } };
      },
    },
    balance: {
      retrieve: async () => {
        calls.balance++;
        return { object: "balance", available: [{ amount: opts?.balanceAvailable ?? 0, currency: "eur" }], pending: [] };
      },
    },
  } as unknown as Stripe;
  return { fake, calls };
}

async function seedSeller(p?: {
  email?: string;
  password?: string;
  stripeAccountId?: string | null;
  prevEmail?: string | null;
  lastAuth?: Date | null;
}): Promise<{ id: string; email: string }> {
  const email = p?.email ?? `sec${n}@t.dev`;
  const rows = await db.query<{ id: string; email: string }>(
    `INSERT INTO sellers (display_name, email, password_hash, stripe_account_id, prev_email, last_credential_auth_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, email`,
    [
      `sec${n}`,
      email,
      p?.password === undefined ? null : hashPassword(p.password),
      p?.stripeAccountId === undefined ? null : p.stripeAccountId,
      p?.prevEmail ?? null,
      p?.lastAuth === undefined ? null : p.lastAuth,
    ],
  );
  return rows.rows[0];
}

function bankList(ids: string[]): Record<string, unknown> {
  return { object: "list", data: ids.map((id) => ({ id, object: "bank_account", fingerprint: `fp_${id}` })) };
}

let db: pg.Client;

describe.skipIf(!available)("seller security (THI-2294 SB-2)", () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, email_outbox, notifications RESTART IDENTITY CASCADE");
    delete process.env.STRIPE_SECRET_KEY;
    // Operator alerts are log-only without OPERATOR_ALERT_EMAIL (by design,
    // notify-operator.test.ts invariant) — the webhook tests below assert the
    // deduped opalert rows, so point the alert mailbox at a test address.
    process.env.OPERATOR_ALERT_EMAIL = "ops@test.dev";
    setStripeForTests(fakeSecurityStripe().fake);
  });
  afterEach(() => {
    setStripeForTests(null);
    delete process.env.OPERATOR_ALERT_EMAIL;
  });

  // --- schema ---------------------------------------------------------------

  it("the three additive seller columns exist, all nullable, no backfill", async () => {
    const cols = await db.query<{ column_name: string; is_nullable: string; column_default: string | null }>(
      `SELECT column_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'sellers' AND column_name IN ('payout_hold_until','prev_email','last_credential_auth_at')`,
    );
    expect(cols.rows.map((r) => r.column_name).sort()).toEqual(["last_credential_auth_at", "payout_hold_until", "prev_email"]);
    for (const r of cols.rows) {
      expect(r.is_nullable).toBe("YES");
      expect(r.column_default).toBeNull();
    }
    const nonNull = await db.query<{ c: string }>("SELECT count(*)::text AS c FROM sellers WHERE payout_hold_until IS NOT NULL OR prev_email IS NOT NULL OR last_credential_auth_at IS NOT NULL");
    expect(nonNull.rows[0].c).toBe("0");
  });

  // --- RA1: the stamp lives only on the password path ------------------------

  it("authenticatePassword stamps last_credential_auth_at on success; wrong password never does", async () => {
    n += 1;
    const s = await seedSeller({ password: "correct horse battery" });
    const before = await db.query<{ t: Date | null }>("SELECT last_credential_auth_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(before.rows[0].t).toBeNull();

    const wrong = await authenticatePassword(s.email, "wrong password");
    expect(wrong).toBeNull();
    const afterWrong = await db.query<{ t: Date | null }>("SELECT last_credential_auth_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(afterWrong.rows[0].t).toBeNull();

    const ok = await authenticatePassword(s.email, "correct horse battery");
    expect(ok?.id).toBe(s.id);
    const after = await db.query<{ t: Date | null }>("SELECT last_credential_auth_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(after.rows[0].t).not.toBeNull();
  });

  it("token-validation paths never stamp: api-key auth leaves last_credential_auth_at NULL (RA1)", async () => {
    const key = newApiKey();
    // Seed directly with the hashed key — sellerFromApiKey is the token path.
    const crypto = await import("node:crypto");
    const hash = crypto.createHash("sha256").update(key).digest("hex");
    n += 1;
    const s = await seedSeller();
    await db.query("UPDATE sellers SET api_key_hash = $2 WHERE id = $1", [s.id, hash]);
    expect(await sellerFromApiKey(key)).not.toBeNull();
    const t = await db.query<{ t: Date | null }>("SELECT last_credential_auth_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(t.rows[0].t).toBeNull();
  });

  // --- N4/RA1/RC3: changeAccountEmail ---------------------------------------

  it("changeAccountEmail: happy path swaps email→prev_email and writes security notices to BOTH addresses", async () => {
    n += 1;
    const s = await seedSeller({ password: "pw", lastAuth: new Date(Date.now() - 60_000) }); // fresh proof
    const out = await changeAccountEmail({ sellerId: s.id, newEmail: `new${n}@t.dev` });
    expect(out.status).toBe("changed");
    const row = await db.query<{ email: string; prev_email: string }>("SELECT email, prev_email FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].email).toBe(`new${n}@t.dev`);
    expect(row.rows[0].prev_email).toBe(s.email);
    const mails = await db.query<{ to_email: string; template: string; payload: Record<string, unknown> }>(
      "SELECT to_email, template, payload FROM email_outbox ORDER BY to_email",
    );
    expect(mails.rows.map((r) => r.to_email).sort()).toEqual([s.email, `new${n}@t.dev`].sort());
    for (const r of mails.rows) {
      expect(r.template).toBe("security.email_change.v1");
      expect(r.payload).toMatchObject({ from_email: s.email, to_email: `new${n}@t.dev` });
    }
  });

  it("changeAccountEmail: stale password proof → reauth_required (RA1), nothing written", async () => {
    n += 1;
    const s = await seedSeller({ lastAuth: new Date(Date.now() - 30 * 60_000) }); // 30m > 15m window
    const out = await changeAccountEmail({ sellerId: s.id, newEmail: `new${n}@t.dev` });
    expect(out.status).toBe("reauth_required");
    const row = await db.query<{ email: string; prev_email: string | null }>("SELECT email, prev_email FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].email).toBe(s.email);
    expect(row.rows[0].prev_email).toBeNull();
    const mails = await db.query("SELECT count(*)::int AS c FROM email_outbox");
    expect(mails.rows[0].c).toBe(0);
  });

  it("changeAccountEmail: second change within 24h → rate_limited (RC3); after 24h it succeeds", async () => {
    n += 1;
    const s = await seedSeller({ lastAuth: new Date() });
    expect((await changeAccountEmail({ sellerId: s.id, newEmail: `a${n}@t.dev` })).status).toBe("changed");
    expect((await changeAccountEmail({ sellerId: s.id, newEmail: `b${n}@t.dev` })).status).toBe("email_change_rate_limited");
    const row = await db.query<{ email: string }>("SELECT email FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].email).toBe(`a${n}@t.dev`); // refused change wrote nothing
    const later = new Date(Date.now() + 25 * 3_600_000);
    // Fresh re-auth window at that later moment.
    await db.query("UPDATE sellers SET last_credential_auth_at = $2 WHERE id = $1", [s.id, later]);
    expect((await changeAccountEmail({ sellerId: s.id, newEmail: `c${n}@t.dev`, now: later })).status).toBe("changed");
  });

  it("changeAccountEmail: invalid (unknown seller / same address) and email_taken are refused", async () => {
    n += 1;
    const s = await seedSeller({ lastAuth: new Date() });
    expect((await changeAccountEmail({ sellerId: s.id, newEmail: s.email })).status).toBe("invalid");
    expect((await changeAccountEmail({ sellerId: "00000000-0000-0000-0000-000000000000", newEmail: `x${n}@t.dev` })).status).toBe("invalid");
    const other = await seedSeller({ email: `taken${n}@t.dev`, lastAuth: new Date() });
    expect((await changeAccountEmail({ sellerId: s.id, newEmail: other.email })).status).toBe("email_taken");
  });

  // --- pure helpers ----------------------------------------------------------

  it("requirementsAlertKey: deadline wins when present; items-hash otherwise; stable across shuffles", () => {
    expect(requirementsAlertKey("acct_1", { current_deadline: 1234 } as never)).toBe("requirements:acct_1:1234");
    const a = requirementsAlertKey("acct_1", { currently_due: ["individual.id_number", "external_account.bank_account"] });
    const b = requirementsAlertKey("acct_1", { currently_pending: ["external_account.bank_account", "individual.id_number"] } as never);
    expect(a).toBe(b); // sorted union of due+pending → same hash
    expect(a).toMatch(/^requirements:acct_1:[0-9a-f]{16}$/);
  });

  it("diffExternalAccounts: no previous_attributes → unchanged; equal lists → unchanged; add/replace detected", () => {
    expect(diffExternalAccounts(undefined, bankList(["ba_1"])).changed).toBe(false);
    expect(diffExternalAccounts(bankList(["ba_1"]), bankList(["ba_1"])).changed).toBe(false);
    const add = diffExternalAccounts(bankList([]), bankList(["ba_2"]));
    expect(add).toMatchObject({ changed: true, prevCount: 0, added: [{ id: "ba_2" }], removed: [] });
    const replace = diffExternalAccounts(bankList(["ba_1"]), bankList(["ba_2"]));
    expect(replace).toMatchObject({ changed: true, prevCount: 1, added: [{ id: "ba_2" }], removed: [{ id: "ba_1" }] });
    expect(replace.added[0].fingerprint).toBe("fp_ba_2");
  });

  it("the requirements chase rides the locked money class — cannot be opted out", () => {
    expect(emailAllowedByPrefs(parseNotificationPrefs({ transactional_orders: "none" }), "seller.payout_requirements.v1")).toBe(true);
  });

  // --- webhook: requirements chase -------------------------------------------

  it("account.updated with requirements due → opalert + seller email; deduped on a re-derived identical ask", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_req_${n}` });
    const ev = event("account.updated", {
      id: `acct_req_${n}`,
      capabilities: { transfers: "pending" },
      requirements: { currently_due: ["individual.id_number"], current_deadline: 1900000000 },
    });
    await processStripeEvent(ev, db, flaggedCfg());
    const alerts = await db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM email_outbox WHERE dedupe_key LIKE 'opalert:requirements:%'",
    );
    expect(alerts.rows.map((r) => r.dedupe_key)).toEqual([`opalert:requirements:acct_req_${n}:1900000000`]);
    const notices = await db.query<{ dedupe_key: string; template: string }>(
      "SELECT dedupe_key, template FROM email_outbox WHERE template = 'seller.payout_requirements.v1'",
    );
    expect(notices.rows).toHaveLength(1);
    const inapp = await db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM notifications WHERE event_type = 'seller.payout_requirements'",
    );
    expect(inapp.rows).toHaveLength(1);

    // Same ask on a later event (different event id) → deduped, no second rows.
    const ev2 = event("account.updated", {
      id: `acct_req_${n}`,
      capabilities: { transfers: "pending" },
      requirements: { currently_due: ["individual.id_number"], current_deadline: 1900000000 },
    });
    await processStripeEvent(ev2, db, flaggedCfg());
    const alerts2 = await db.query<{ c: string }>("SELECT count(*)::text AS c FROM email_outbox WHERE dedupe_key LIKE 'opalert:requirements:%'");
    expect(alerts2.rows[0].c).toBe("1");
  });

  it("requirements without a deadline dedupe on the items hash (deadline-or-items-hash key)", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_reqh_${n}` });
    const req = { currently_due: ["individual.id_number"], currently_pending: ["external_account.bank_account"] };
    await processStripeEvent(event("account.updated", { id: `acct_reqh_${n}`, requirements: req }), db, flaggedCfg());
    const alerts = await db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM email_outbox WHERE dedupe_key LIKE 'opalert:requirements:%'",
    );
    expect(alerts.rows[0].dedupe_key).toBe(
      `opalert:requirements:acct_reqh_${n}:${fingerprintOf(["external_account.bank_account", "individual.id_number"].join(","))}`,
    );
  });

  it("empty requirements fire nothing; flag-off deployments stay byte-identical (O5)", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_clean_${n}` });
    await processStripeEvent(
      event("account.updated", { id: `acct_clean_${n}`, requirements: { currently_due: [] } }),
      db,
      flaggedCfg(),
    );
    await processStripeEvent(
      event("account.updated", {
        id: `acct_clean_${n}`,
        requirements: { currently_due: ["individual.id_number"] },
      }),
      db,
      { sellerManualPayouts: false } as unknown as OrderFlowConfig,
    );
    const mails = await db.query("SELECT count(*)::int AS c FROM email_outbox");
    expect(mails.rows[0].c).toBe(0);
  });

  // --- webhook: bank change + 72h hold ---------------------------------------

  it("bank replacement → hold until +72h, security notices to both addresses, deduped opalert with the bank fingerprint", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_bank_${n}`, prevEmail: `prev${n}@t.dev` });
    const before = Date.now();
    await processStripeEvent(
      event(
        "account.updated",
        { id: `acct_bank_${n}`, external_accounts: bankList(["ba_new"]) },
        { previous: { external_accounts: bankList(["ba_old"]) } },
      ),
      db,
      flaggedCfg(),
    );
    const row = await db.query<{ t: Date }>("SELECT payout_hold_until AS t FROM sellers WHERE id = $1", [s.id]);
    const hold = row.rows[0].t.getTime();
    expect(hold).toBeGreaterThanOrEqual(before + 71.9 * 3_600_000);
    expect(hold).toBeLessThanOrEqual(Date.now() + 72.1 * 3_600_000);
    const mails = await db.query<{ to_email: string; template: string; payload: Record<string, unknown> }>(
      "SELECT to_email, template, payload FROM email_outbox WHERE template = 'security.bank_change.v1'",
    );
    expect(mails.rows.map((r) => r.to_email).sort()).toEqual([s.email, `prev${n}@t.dev`].sort());
    expect(mails.rows[0].payload.hold_until_iso).toBeTruthy();
    const alerts = await db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM email_outbox WHERE dedupe_key LIKE 'opalert:bank_change:%'",
    );
    expect(alerts.rows).toEqual([{ dedupe_key: `opalert:bank_change:acct_bank_${n}:fp_ba_new` }]);
  });

  it("events without external_accounts in previous_attributes write no hold and no notice (RA4: only non-empty diffs)", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_nb_${n}` });
    await processStripeEvent(
      event("account.updated", { id: `acct_nb_${n}`, external_accounts: bankList(["ba_1"]) }), // no previous_attributes
      db,
      flaggedCfg(),
    );
    await processStripeEvent(
      event(
        "account.updated",
        { id: `acct_nb_${n}`, external_accounts: bankList(["ba_1"]) },
        { previous: { capabilities: { transfers: "pending" } } }, // banks untouched
      ),
      db,
      flaggedCfg(),
    );
    const row = await db.query<{ t: Date | null }>("SELECT payout_hold_until AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].t).toBeNull();
    const mails = await db.query("SELECT count(*)::int AS c FROM email_outbox");
    expect(mails.rows[0].c).toBe(0);
  });

  it("RC1: first-ever addition with a zero balance is hold-exempt; the same addition with a balance holds", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_first_${n}` });
    const { fake, calls } = fakeSecurityStripe({ balanceAvailable: 0 });
    setStripeForTests(fake);
    await processStripeEvent(
      event(
        "account.updated",
        { id: `acct_first_${n}`, external_accounts: bankList(["ba_first"]) },
        { previous: { external_accounts: bankList([]) } },
      ),
      db,
      flaggedCfg(),
    );
    expect(calls.balance).toBe(1);
    const row = await db.query<{ t: Date | null }>("SELECT payout_hold_until AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].t).toBeNull();
    // Notice + opalert still fired (F4: every bank change notifies). This
    // seller has no prev_email → one address, one security row.
    const mails = await db.query<{ c: string }>("SELECT count(*)::text AS c FROM email_outbox WHERE template = 'security.bank_change.v1'");
    expect(mails.rows[0].c).toBe("1");
    const alerts = await db.query<{ c: string }>("SELECT count(*)::text AS c FROM email_outbox WHERE dedupe_key LIKE 'opalert:bank_change:%'");
    expect(alerts.rows[0].c).toBe("1");

    // Same shape, but the balance is non-zero → holds like any mutation (RC1).
    n += 1;
    const s2 = await seedSeller({ stripeAccountId: `acct_first2_${n}` });
    const { fake: fake2, calls: calls2 } = fakeSecurityStripe({ balanceAvailable: 5000 });
    setStripeForTests(fake2);
    await processStripeEvent(
      event(
        "account.updated",
        { id: `acct_first2_${n}`, external_accounts: bankList(["ba_first2"]) },
        { previous: { external_accounts: bankList([]) } },
      ),
      db,
      flaggedCfg(),
    );
    expect(calls2.balance).toBe(1);
    const row2 = await db.query<{ t: Date | null }>("SELECT payout_hold_until AS t FROM sellers WHERE id = $1", [s2.id]);
    expect(row2.rows[0].t).not.toBeNull();
  });

  it("RA4: a failed attempt rolls the hold back; the rule-6 reprocess sets it once (never extends)", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_r4_${n}` });
    const ev = event(
      "account.updated",
      { id: `acct_r4_${n}`, external_accounts: bankList(["ba_r4"]) },
      { previous: { external_accounts: bankList(["ba_r0"]) } },
    );
    // Attempt 1: the balance read explodes AFTER nothing (replacement — no RC1 read)... instead fail via a broken notify DB write is hard; use a Stripe-less path: patch diff path by making getStripe absent? Replacement holds don't call Stripe — simulate the transaction failing via a failing trigger-free route: temporarily break the security rows insert by dropping the table is destructive. Simplest honest test: run attempt 1 against a rolled-back transaction client.
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await processStripeEvent(ev, tx, flaggedCfg());
      await tx.query("ROLLBACK");
    } finally {
      tx.release();
    }
    const row = await db.query<{ t: Date | null; c: string }>(
      "SELECT payout_hold_until AS t, (SELECT count(*)::text FROM email_outbox)::text AS c FROM sellers WHERE id = $1",
      [s.id],
    );
    expect(row.rows[0].t).toBeNull(); // rollback took the hold AND the notices with it
    expect(row.rows[0].c).toBe("0");
    // Attempt 2 (the reprocess) applies the hold exactly once.
    await processStripeEvent(ev, db, flaggedCfg());
    const row2 = await db.query<{ t: Date }>("SELECT payout_hold_until AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row2.rows[0].t).not.toBeNull();
    const holds = await db.query<{ c: string }>("SELECT count(*)::text AS c FROM email_outbox WHERE dedupe_key LIKE 'opalert:bank_change:%'");
    expect(holds.rows[0].c).toBe("1");
  });

  it("flag-off bank diffs write nothing (O5)", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_off_${n}` });
    await processStripeEvent(
      event(
        "account.updated",
        { id: `acct_off_${n}`, external_accounts: bankList(["ba_off"]) },
        { previous: { external_accounts: bankList(["ba_off0"]) } },
      ),
      db,
      { sellerManualPayouts: false } as unknown as OrderFlowConfig,
    );
    const row = await db.query<{ t: Date | null }>("SELECT payout_hold_until AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].t).toBeNull();
    const mails = await db.query("SELECT count(*)::int AS c FROM email_outbox");
    expect(mails.rows[0].c).toBe(0);
  });

  // --- webhook: connected-account email change -------------------------------

  it("connected-account email change → notices + deduped opalert keyed by the new address fingerprint (RA3)", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_eml_${n}`, prevEmail: `prev${n}@t.dev` });
    await processStripeEvent(
      event(
        "account.updated",
        { id: `acct_eml_${n}`, email: `newcontact${n}@stripe.test` },
        { previous: { email: "oldcontact@stripe.test" } },
      ),
      db,
      flaggedCfg(),
    );
    const fp = fingerprintOf(`newcontact${n}@stripe.test`);
    const alerts = await db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM email_outbox WHERE dedupe_key LIKE 'opalert:account_email_change:%'",
    );
    expect(alerts.rows).toEqual([{ dedupe_key: `opalert:account_email_change:acct_eml_${n}:${fp}` }]);
    const mails = await db.query<{ to_email: string; template: string }>(
      "SELECT to_email, template FROM email_outbox WHERE template = 'security.account_email_change.v1' ORDER BY to_email",
    );
    expect(mails.rows.map((r) => r.to_email).sort()).toEqual([s.email, `prev${n}@t.dev`].sort());
  });

  // --- F3 flip gate ----------------------------------------------------------

  it("F3: transfers active with a manual schedule flips without a repair write", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_flip_${n}` });
    const { fake, calls } = fakeSecurityStripe({ retrieveInterval: "manual" });
    setStripeForTests(fake);
    await processStripeEvent(
      event("account.updated", { id: `acct_flip_${n}`, capabilities: { transfers: "active" } }),
      db,
      flaggedCfg(),
    );
    expect(calls.retrieve).toBe(1);
    expect(calls.update).toBe(0);
    const row = await db.query<{ t: Date | null }>("SELECT stripe_onboarded_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].t).not.toBeNull();
  });

  it("F3: schedule not manual → exactly one repair attempt, then the flip lands", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_rep_${n}` });
    const { fake, calls } = fakeSecurityStripe({ retrieveInterval: "daily", updateInterval: "manual" });
    setStripeForTests(fake);
    await processStripeEvent(
      event("account.updated", { id: `acct_rep_${n}`, capabilities: { transfers: "active" } }),
      db,
      flaggedCfg(),
    );
    expect(calls.retrieve).toBe(1);
    expect(calls.update).toBe(1); // the ONE repair attempt
    const row = await db.query<{ t: Date | null }>("SELECT stripe_onboarded_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].t).not.toBeNull();
  });

  it("F3: repair fails → account NOT payout-ready (no flip) + deduped schedule_not_manual opalert", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_stuck_${n}` });
    const { fake, calls } = fakeSecurityStripe({ retrieveInterval: "daily", updateInterval: "weekly" });
    setStripeForTests(fake);
    await processStripeEvent(
      event("account.updated", { id: `acct_stuck_${n}`, capabilities: { transfers: "active" } }),
      db,
      flaggedCfg(),
    );
    expect(calls.update).toBe(1); // one attempt, never a loop
    const row = await db.query<{ t: Date | null }>("SELECT stripe_onboarded_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].t).toBeNull();
    const alerts = await db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM email_outbox WHERE dedupe_key LIKE 'opalert:schedule_not_manual:%'",
    );
    expect(alerts.rows).toEqual([{ dedupe_key: `opalert:schedule_not_manual:acct_stuck_${n}` }]);
  });

  it("F3: flag-off flips with no balance_settings calls at all (O5 byte-identical)", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_offflip_${n}` });
    const { fake, calls } = fakeSecurityStripe({ retrieveInterval: "daily" });
    setStripeForTests(fake);
    await processStripeEvent(
      event("account.updated", { id: `acct_offflip_${n}`, capabilities: { transfers: "active" } }),
      db,
      { sellerManualPayouts: false } as unknown as OrderFlowConfig,
    );
    expect(calls.retrieve).toBe(0);
    expect(calls.update).toBe(0);
    const row = await db.query<{ t: Date | null }>("SELECT stripe_onboarded_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].t).not.toBeNull();
  });

  it("F3 gates the v2 capability path too (shared flip writer)", async () => {
    n += 1;
    const s = await seedSeller({ stripeAccountId: `acct_v2gate_${n}` });
    const { fake, calls } = fakeSecurityStripe({ retrieveInterval: "daily", updateInterval: "weekly" });
    setStripeForTests(fake);
    const notif = {
      type: "v2.core.account[configuration.recipient].capability_status_updated",
      fetchRelatedObject: async () => ({
        id: `acct_v2gate_${n}`,
        country: "EE",
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: "active" } } } } },
      }),
    } as unknown as Stripe.V2.Core.EventNotification;
    await processStripeV2Notification(notif, db, flaggedCfg());
    expect(calls.update).toBe(1);
    const row = await db.query<{ t: Date | null }>("SELECT stripe_onboarded_at AS t FROM sellers WHERE id = $1", [s.id]);
    expect(row.rows[0].t).toBeNull(); // failed repair → no flip
    const alerts = await db.query<{ c: string }>("SELECT count(*)::text AS c FROM email_outbox WHERE dedupe_key LIKE 'opalert:schedule_not_manual:%'");
    expect(alerts.rows[0].c).toBe("1");
  });
});
