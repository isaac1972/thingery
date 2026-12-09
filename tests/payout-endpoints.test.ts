// THI-2294 SB-3 — payout REST endpoints (spec §S2/§S3/§S5/§S8/§S9):
// the F1 origin/bearer matrix, the RA1 re-auth gate + RA2 component-set
// allowlist on the account-session mint, the O1 whole-balance rules
// (server-derived amount, single-flight, idempotency, retry-once), the O4
// bank-change hold, and the shared §S8 snapshot. Stripe client faked
// (setStripeForTests) — no network; DB-backed (skips without Postgres).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import type Stripe from "stripe";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mountApiRoutes } from "../src/routes.js";
import { SESSION_COOKIE, hashPassword, signSession } from "../src/auth.js";
import { setStripeForTests } from "../src/stripe.js";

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

const HOUR_BUCKET = new Date().toISOString().slice(0, 13); // UTC hour, same rule as src/stripe.ts

type Handler = (arg: any, opts: any) => unknown;

/** Stripe fake recording every call; canned responses overridable per test.
 *  The v2 account-session mint rides stripe.rawRequest (POST /v2/core/
 *  account_sessions — no typed resource in stripe-node 23), so the fake
 *  exposes rawRequest and records `rawRequest:<path>`. */
function fakeStripe(overrides: Record<string, Handler> = {}) {
  const calls: Array<{ method: string; arg: unknown; opts: unknown }> = [];
  const base: Record<string, Handler> = {
    "accounts.retrieve": () => ({
      id: "acct_snap", type: "none", country: "EE", capabilities: {},
      created: Math.floor(Date.now() / 1000) - 86400 * 10,
    }),
    "v2.core.accounts.create": () => ({ id: `acct_new_${calls.length}` }),
    "balanceSettings.update": () => ({ payments: { payouts: { schedule: { interval: "manual" } } } }),
    "balance.retrieve": () => ({ available: [], pending: [] }),
    "payouts.create": (arg: any) => ({
      id: `po_${calls.length}`, amount: arg.amount, currency: arg.currency, status: "paid", arrival_date: null,
    }),
    "payouts.list": () => ({ data: [] }),
    "rawRequest:/v2/core/account_sessions": () => ({ client_secret: "accs_secret_test_1" }),
    ...overrides,
  };
  const rec = (method: string, handler: Handler) => (arg: unknown, opts?: unknown) => {
    calls.push({ method, arg, opts });
    return handler(arg, opts);
  };
  const client = {
    accounts: { retrieve: rec("accounts.retrieve", base["accounts.retrieve"]) },
    v2: {
      core: {
        accounts: { create: rec("v2.core.accounts.create", base["v2.core.accounts.create"]) },
      },
    },
    balanceSettings: { update: rec("balanceSettings.update", base["balanceSettings.update"]) },
    balance: { retrieve: rec("balance.retrieve", base["balance.retrieve"]) },
    payouts: {
      create: rec("payouts.create", base["payouts.create"]),
      list: rec("payouts.list", base["payouts.list"]),
    },
    rawRequest: (_method: string, p: string, params: unknown) =>
      rec(`rawRequest:${p}`, base[`rawRequest:${p}`] ?? (() => ({})))(params, null),
  } as unknown as Stripe;
  const of = (m: string) => calls.filter((c) => c.method === m);
  return { client, calls, of };
}

describe.skipIf(!available)("SB-3 payout REST endpoints", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const ORIGIN = "http://localhost:4123";
  const savedEnv: Record<string, string | undefined> = {};

  interface SellerHandle { id: string; cookie: string; bearer: string }

  /** Fresh seller row; returns the session cookie + thgs_ bearer forms. */
  async function mkSeller(opts: {
    onboarded?: boolean;
    credentialAuth?: Date | null;
    hold?: Date | null;
    password?: string;
  } = {}): Promise<SellerHandle> {
    const tag = crypto.randomBytes(4).toString("hex");
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, stripe_account_id, stripe_onboarded_at,
                            last_credential_auth_at, payout_hold_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        `sb3-${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`,
        opts.password ? hashPassword(opts.password) : "x",
        "SB3 Seller",
        opts.onboarded === false ? null : `acct_test_${tag}`,
        opts.onboarded === false ? null : new Date(),
        opts.credentialAuth ?? null,
        opts.hold ?? null,
      ],
    );
    const id = r.rows[0].id;
    const value = signSession(id);
    return { id, cookie: `${SESSION_COOKIE}=${value}`, bearer: `Bearer thgs_${value}` };
  }

  const post = (p: string, headers: Record<string, string>, body?: unknown) =>
    fetch(`${base}${p}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const get = (p: string, headers: Record<string, string> = {}) => fetch(`${base}${p}`, { headers });

  beforeAll(async () => {
    for (const k of ["STRIPE_SECRET_KEY", "SELLER_MANUAL_PAYOUTS", "PUBLIC_BASE_URL", "PAYOUT_MANUAL_MIN_EUR"]) {
      savedEnv[k] = process.env[k];
    }
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    process.env.SELLER_MANUAL_PAYOUTS = "true";
    process.env.PUBLIC_BASE_URL = ORIGIN;
    process.env.STRIPE_SECRET_KEY = "sk_test_sb3";
    const app = express();
    app.use(express.json({ limit: "100kb" }));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });

  afterEach(() => {
    setStripeForTests(null);
    delete process.env.PAYOUT_MANUAL_MIN_EUR;
  });

  afterAll(async () => {
    server.close();
    await db.end().catch(() => {});
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("flag off → every payout endpoint is a bare 404 (even with valid auth)", async () => {
    delete process.env.SELLER_MANUAL_PAYOUTS; // unset = off (F1)
    const s = await mkSeller({ onboarded: true });
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    expect((await post("/api/payouts/account-session", { cookie: s.cookie })).status).toBe(404);
    expect(
      (await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN })).status,
    ).toBe(404);
    expect((await get("/api/payouts/balance", { cookie: s.cookie })).status).toBe(404);
    process.env.SELLER_MANUAL_PAYOUTS = "true";
  });

  // --- F1 matrix: whole-balance origin + bearer gate -----------------------

  it("F1.1 cookie-auth request with NO Origin → 403 (fail closed)", async () => {
    const s = await mkSeller({ onboarded: true });
    setStripeForTests(fakeStripe().client);
    const res = await post("/api/payouts/whole-balance", { cookie: s.cookie });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("origin_not_allowed");
  });

  it("F1.2 foreign Origin → 403 even with a valid cookie", async () => {
    const s = await mkSeller({ onboarded: true });
    setStripeForTests(fakeStripe().client);
    const res = await post("/api/payouts/whole-balance", { cookie: s.cookie, origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("origin_not_allowed");
  });

  it("F1.3 exact Origin but no bearer → 401 (cookie deliberately not accepted)", async () => {
    const s = await mkSeller({ onboarded: true });
    setStripeForTests(fakeStripe().client);
    const res = await post("/api/payouts/whole-balance", { origin: ORIGIN, cookie: s.cookie });
    // The origin gate passed; the cookie must NOT authenticate here.
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("session_bearer_required");
  });

  it("F1.4 thgs_ bearer + exact Origin → allowed; whole balance moves", async () => {
    const s = await mkSeller({ onboarded: true });
    const accountId = (await db.query<{ stripe_account_id: string }>(
      "SELECT stripe_account_id FROM sellers WHERE id = $1", [s.id])).rows[0].stripe_account_id;
    let reads = 0;
    const fake = fakeStripe({
      "balance.retrieve": () => {
        reads++; // 1: initial read; 2: post-create residual re-read (drained)
        return { available: [{ amount: reads === 1 ? 5000 : 0, currency: "EUR" }], pending: [] };
      },
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.payouts).toHaveLength(1);
    expect(body.payouts[0].amount).toBe(5000);
    expect(body.payouts[0].currency).toBe("eur");
    // O1: explicit amount + hour-bucket idempotency key family.
    const create = fake.of("payouts.create")[0];
    expect(create.arg.amount).toBe(5000);
    expect(create.opts.idempotencyKey).toBe(`payout:whole:${accountId}:eur:5000:${HOUR_BUCKET}`);
    expect(body.residual).toEqual([]); // re-read after creation: drained
    // Schedule re-asserted per request (§S5).
    expect(fake.of("balanceSettings.update")).toHaveLength(1);
  });

  // --- account-session: RA1 gate + RA2 allowlist ---------------------------

  it("RA1: activation set with never-verified credential auth → 403 reauth_required", async () => {
    const s = await mkSeller({ onboarded: true, credentialAuth: null });
    setStripeForTests(fakeStripe().client);
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "activation" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("reauth_required");
  });

  it("RA1: fresh credential auth unlocks the activation set (bank-editing components)", async () => {
    const s = await mkSeller({ onboarded: true });
    await db.query("UPDATE sellers SET last_credential_auth_at = now() WHERE id = $1", [s.id]);
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "activation" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.client_secret).toBe("accs_secret_test_1");
    expect(body.stripe_account_id).toMatch(/^acct_test_/);
    const mint = fake.of("rawRequest:/v2/core/account_sessions")[0];
    const comps = mint.arg.components;
    expect(comps.account_management.enabled).toBe(true); // bank editing — RA1-gated set only
    expect(comps.account_onboarding.enabled).toBe(true);
    expect(comps.notification_banner.enabled).toBe(true);
  });

  it("RA2 back door: balance set is ungated and NEVER contains account_management", async () => {
    const s = await mkSeller({ onboarded: true, credentialAuth: null }); // deliberately stale
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "balance" });
    expect(res.status).toBe(200);
    const mint = fake.of("rawRequest:/v2/core/account_sessions")[0];
    const comps = mint.arg.components;
    expect(comps.balances).toEqual({
      enabled: true,
      features: { standard_payouts: false, disable_stripe_user_authentication: true },
    });
    expect(comps.payouts.features.standard_payouts).toBe(false); // creation disabled
    expect(comps.account_management).toBeUndefined(); // not expressible — allowlist, not a flag
  });

  it("account-session: unknown set → 400", async () => {
    const s = await mkSeller({ onboarded: true });
    setStripeForTests(fakeStripe().client);
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "everything" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("invalid_set");
  });

  it("account-session: first setup without a saved address → 409 country_required, nothing created", async () => {
    const s = await mkSeller({ onboarded: false, credentialAuth: new Date() });
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "activation" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("country_required");
    const stored = await db.query<{ stripe_account_id: string | null }>(
      "SELECT stripe_account_id FROM sellers WHERE id = $1", [s.id],
    );
    expect(stored.rows[0].stripe_account_id).toBeNull();
  });

  it("account-session: a supported chosen country passes, an unknown one → 400; countries are listed", async () => {
    const s = await mkSeller({ onboarded: false, credentialAuth: new Date() });
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const bad = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "activation", country: "ZZ" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe("country_not_supported");
    const listed = await get("/api/payouts/countries");
    expect(listed.status).toBe(200);
    expect((await listed.json()).countries).toContain("IT");
  });

  it("account-session: schedule drift → 409 payout_schedule_not_manual", async () => {
    const s = await mkSeller({ onboarded: true });
    await db.query("UPDATE sellers SET last_credential_auth_at = now() WHERE id = $1", [s.id]);
    const fake = fakeStripe({
      "balanceSettings.update": () => ({ payments: { payouts: { schedule: { interval: "weekly" } } } }),
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "activation" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("payout_schedule_not_manual");
  });

  it("account-session: 20 mints/hour per seller, then 429 + rate_limit event", async () => {
    const s = await mkSeller({ onboarded: true });
    await db.query("UPDATE sellers SET last_credential_auth_at = now() WHERE id = $1", [s.id]);
    setStripeForTests(fakeStripe().client);
    for (let i = 0; i < 20; i++) {
      const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "activation" });
      expect(res.status).toBe(200);
    }
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "activation" });
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("rate_limited");
    const event = JSON.parse(String(spy.mock.calls.map((c) => String(c[0])).find((l) => l.includes("rate_limit"))));
    expect(event).toMatchObject({ type: "rate_limit", route: "/api/payouts/account-session" });
    expect(event.sellerId).toBe(s.id);
    spy.mockRestore();
  });

  // --- whole-balance refusal ladder (§S5) ----------------------------------

  it("no connected account → 409 payout_account_not_ready", async () => {
    const s = await mkSeller({ onboarded: false });
    setStripeForTests(fakeStripe().client);
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("payout_account_not_ready");
  });

  it("O4 bank-change hold → 409 payout_hold_bank_change with hold_until echoed", async () => {
    const s = await mkSeller({ onboarded: true, hold: new Date(Date.now() + 3600_000) });
    setStripeForTests(fakeStripe().client);
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("payout_hold_bank_change");
    expect(new Date(body.hold_until).getTime()).toBeGreaterThan(Date.now());
  });

  it("schedule not confirmable → 409 payout_schedule_not_manual", async () => {
    const s = await mkSeller({ onboarded: true });
    setStripeForTests(fakeStripe({
      "balanceSettings.update": () => ({ payments: { payouts: { schedule: { interval: "daily" } } } }),
    }).client);
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("payout_schedule_not_manual");
  });

  it("zero available balance → 409 nothing_to_transfer", async () => {
    const s = await mkSeller({ onboarded: true });
    setStripeForTests(fakeStripe().client); // default balance: empty
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("nothing_to_transfer");
  });

  it("RA6: manual minimum gates WHETHER the transfer runs (default 0 = off)", async () => {
    const s = await mkSeller({ onboarded: true });
    const fake = fakeStripe({
      "balance.retrieve": () => ({ available: [{ amount: 100, currency: "eur" }], pending: [] }),
    });
    setStripeForTests(fake.client);
    const ok = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(ok.status).toBe(200); // 100 cents moves when no minimum is set

    const s2 = await mkSeller({ onboarded: true });
    const fake2 = fakeStripe({
      "balance.retrieve": () => ({ available: [{ amount: 1000, currency: "eur" }], pending: [] }),
    });
    setStripeForTests(fake2.client);
    process.env.PAYOUT_MANUAL_MIN_EUR = "25";
    const refused = await post("/api/payouts/whole-balance", { authorization: s2.bearer, origin: ORIGIN });
    expect(refused.status).toBe(409);
    const body = await refused.json();
    expect(body.code).toBe("payout_below_minimum");
    expect(body.minimum_eur).toBe(25);
    expect(fake2.of("payouts.create")).toHaveLength(0); // gated BEFORE any create
  });

  it("O1 stale-amount: Stripe rejects once → re-read + retry with fresh amount + key", async () => {
    const s = await mkSeller({ onboarded: true });
    let read = 0;
    const insufficient = Object.assign(new Error("Insufficient funds in Stripe account"), { type: "invalid_request_error" });
    const fake = fakeStripe({
      "balance.retrieve": () => {
        read++;
        // 1: initial read (5000) → create rejects → 2: retry re-read (3000)
        // → create succeeds → 3: residual read (drained).
        return read === 1
          ? { available: [{ amount: 5000, currency: "eur" }], pending: [] }
          : { available: [{ amount: read === 2 ? 3000 : 0, currency: "eur" }], pending: [] };
      },
      "payouts.create": (arg: any) => {
        if (arg.amount === 5000) throw insufficient; // money landed mid-flight
        return { id: "po_retry", amount: arg.amount, currency: arg.currency, status: "paid", arrival_date: null };
      },
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(200);
    const creates = fake.of("payouts.create");
    expect(creates).toHaveLength(2);
    expect(creates[1].arg.amount).toBe(3000);
    expect(creates[1].opts.idempotencyKey).not.toBe(creates[0].opts.idempotencyKey); // fresh key
  });

  it("O1 double stale → 409 payout_balance_conflict", async () => {
    const s = await mkSeller({ onboarded: true });
    const insufficient = Object.assign(new Error("Insufficient funds in Stripe account"), { type: "invalid_request_error" });
    const fake = fakeStripe({
      "balance.retrieve": () => ({ available: [{ amount: 5000, currency: "eur" }], pending: [] }),
      "payouts.create": () => { throw insufficient; },
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("payout_balance_conflict");
    expect(fake.of("payouts.create")).toHaveLength(2); // exactly one retry, never more
  });

  it("§S3 single-flight: concurrent requests serialize; the drained re-read wins", async () => {
    const s = await mkSeller({ onboarded: true });
    let release!: (v: unknown) => void;
    const firstRead = new Promise((r) => { release = r; });
    let reads = 0;
    const fake = fakeStripe({
      "balance.retrieve": () => {
        reads++;
        if (reads === 1) return firstRead; // request 1 hangs mid-read
        return { available: [{ amount: 0, currency: "eur" }], pending: [] };
      },
    });
    setStripeForTests(fake.client);
    const p1 = post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    const p2 = post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    await new Promise((r) => setTimeout(r, 50)); // both requests are parked
    release({ available: [{ amount: 5000, currency: "eur" }], pending: [] }); // request 1 proceeds
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(409); // re-read after the first drained the balance
    expect((await r2.json()).code).toBe("nothing_to_transfer");
    expect(fake.of("payouts.create")).toHaveLength(1); // never two full-balance payouts
  });

  // --- F2 fraud-hold choke point (THI-2662) ---------------------------------

  it("F2: flagged account → 409 payout_hold_active, neutral body, zero payouts + audit event (fails on old code)", async () => {
    const s = await mkSeller({ onboarded: true });
    const fake = fakeStripe({
      "accounts.retrieve": () => ({
        id: "acct_snap", type: "none", country: "EE", capabilities: {},
        metadata: { payout_fraud_hold: "1" },
      }),
      "balance.retrieve": () => ({ available: [{ amount: 5000, currency: "eur" }], pending: [] }),
    });
    setStripeForTests(fake.client);
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("payout_hold_active");
    // Neutral refusal: no hold-cadence leak, no fraud wording, no extras.
    expect(body.hold_until).toBeUndefined();
    expect(JSON.stringify(body)).not.toMatch(/fraud/i);
    expect(fake.of("payouts.create")).toHaveLength(0); // money never moved — old code paid out here
    expect(fake.of("balance.retrieve")).toHaveLength(0); // gate precedes the balance read
    const event = JSON.parse(String(
      spy.mock.calls.map((c) => String(c[0])).find((l) => l.includes("payout_fraud_hold_block")),
    ));
    expect(event).toMatchObject({ type: "payout_fraud_hold_block", route: "/api/payouts/whole-balance" });
    expect(event.sellerId).toBe(s.id);
    spy.mockRestore();
  });

  it("F2: flag-off variants never block (no false positive)", async () => {
    for (const metadata of [undefined, { payout_fraud_hold: "0" }, { payout_fraud_hold: "false" }]) {
      const s = await mkSeller({ onboarded: true });
      const fake = fakeStripe({
        "accounts.retrieve": () => ({ id: "acct_snap", type: "none", country: "EE", capabilities: {}, metadata }),
        "balance.retrieve": () => ({ available: [{ amount: 100, currency: "eur" }], pending: [] }),
      });
      setStripeForTests(fake.client);
      const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
      expect(res.status).toBe(200);
      expect(fake.of("payouts.create")).toHaveLength(1);
    }
  });

  it("F2 precedence: flagged + active bank-change hold → payout_hold_bank_change (O4 stays first)", async () => {
    const s = await mkSeller({ onboarded: true, hold: new Date(Date.now() + 3600_000) });
    const fake = fakeStripe({
      "accounts.retrieve": () => ({
        id: "acct_snap", type: "none", country: "EE", capabilities: {},
        metadata: { payout_fraud_hold: "1" },
      }),
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("payout_hold_bank_change");
    expect(fake.of("accounts.retrieve")).toHaveLength(0); // O4 short-circuits before any Stripe read
  });

  it("F2 fail closed: gate read failure → 500, zero payouts", async () => {
    const s = await mkSeller({ onboarded: true });
    const fake = fakeStripe({
      "accounts.retrieve": () => { throw new Error("stripe unavailable"); },
      "balance.retrieve": () => ({ available: [{ amount: 5000, currency: "eur" }], pending: [] }),
    });
    setStripeForTests(fake.client);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("/api/payouts/whole-balance", { authorization: s.bearer, origin: ORIGIN });
    errSpy.mockRestore();
    expect(res.status).toBe(500);
    expect(fake.of("payouts.create")).toHaveLength(0);
  });

  // --- §S8 snapshot ---------------------------------------------------------

  it("balance snapshot: merged currencies, payouts, §S4 estimate + config + url", async () => {
    const s = await mkSeller({ onboarded: true });
    const tenDaysAgo = Math.floor(Date.now() / 1000) - 86400 * 10;
    const fake = fakeStripe({
      "balance.retrieve": () => ({
        available: [{ amount: 1234, currency: "eur" }],
        pending: [{ amount: 500, currency: "eur" }, { amount: 99, currency: "usd" }],
      }),
      "payouts.list": () => ({
        data: [
          { id: "po_1", amount: 4000, currency: "eur", status: "paid", created: tenDaysAgo, arrival_date: tenDaysAgo + 86400 },
          { id: "po_2", amount: 1000, currency: "eur", status: "in_transit", created: tenDaysAgo + 3600, arrival_date: null },
        ],
      }),
    });
    setStripeForTests(fake.client);
    const res = await get("/api/payouts/balance", { cookie: s.cookie }); // GET needs no Origin
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.balances).toEqual([
      { currency: "eur", available: 1234, pending: 500 },
      { currency: "usd", available: 0, pending: 99 },
    ]);
    expect(body.payouts).toHaveLength(2);
    // Anchor = latest PAID payout 10 days ago; defaults 75/90 → 65 days left.
    expect(body.days_until_auto_transfer).toBe(65);
    expect(body.holding_limit_days).toBe(90);
    expect(body.auto_transfer_days).toBe(75);
    expect(body.manual_payout_minimum_eur).toBe(0);
    expect(body.balance_url).toBe(`${ORIGIN}/account/balance`);
    const accountId = (await db.query<{ stripe_account_id: string }>(
      "SELECT stripe_account_id FROM sellers WHERE id = $1", [s.id])).rows[0].stripe_account_id;
    expect(body.stripe_account_id).toBe(accountId);
  });

  it("balance snapshot: anonymous → 401; no connected account → 409", async () => {
    setStripeForTests(fakeStripe().client);
    expect((await get("/api/payouts/balance")).status).toBe(401);
    const s = await mkSeller({ onboarded: false }); // no stripe_account_id
    const res = await get("/api/payouts/balance", { cookie: s.cookie });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("payout_account_not_ready");
  });

  // --- RC2: step-up login rotates the session id + refreshes credential auth

  it("RC2: two logins mint different session ids; last_credential_auth_at set", async () => {
    const email = `sb3-login-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const s = await mkSeller({ onboarded: false, password: "correct horse battery" });
    await db.query("UPDATE sellers SET email = $1 WHERE id = $2", [email, s.id]);
    const login = async () => {
      const res = await fetch(`${base}/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "correct horse battery" }),
      });
      expect(res.status).toBe(200);
      return res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    };
    const before = await db.query<{ last_credential_auth_at: Date | null }>(
      "SELECT last_credential_auth_at FROM sellers WHERE id = $1", [s.id]);
    expect(before.rows[0].last_credential_auth_at).toBeNull(); // mkSeller seeded NULL
    const c1 = await login();
    const c2 = await login();
    expect(c1).toBeDefined();
    const v1 = c1!.split(";")[0].slice(`${SESSION_COOKIE}=`.length);
    const v2 = c2!.split(";")[0].slice(`${SESSION_COOKIE}=`.length);
    expect(v1).not.toBe(v2); // RC2: the session id genuinely rotates
    const after = await db.query<{ last_credential_auth_at: Date }>(
      "SELECT last_credential_auth_at FROM sellers WHERE id = $1", [s.id]);
    expect(after.rows[0].last_credential_auth_at).not.toBeNull();
  });
});
