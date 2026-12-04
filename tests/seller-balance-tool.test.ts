// THI-2294 SB-8 — get_seller_balance MCP tool (seller-balance spec §S8):
// the read-only balance snapshot surface. Flag-conditional registration
// (manual-payouts deployments only — flag-off keeps a byte-identical tool
// list, O5), shared snapshot with GET /api/payouts/balance (SB-3), 30/hour
// per-seller limiter with the same fail-closed posture as get_payout_setup.
// Stripe client faked (setStripeForTests) — no network; DB-backed (skips
// without Postgres). Board decision (standing, §S8): the tool is the READ
// side only — no money-moving capability exists on the MCP surface
// (tests/no-transfer-tool.test.ts is the tripwire).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sellerBalanceLimiter, setStripeForTests } from "../src/stripe.js";
import { registerTools } from "../src/tools.js";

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

type Handler = (arg: any, opts: any) => unknown;

/** Stripe fake recording every call; canned responses overridable per test.
 *  The snapshot reads balance + payouts.list + accounts.retrieve. */
function fakeStripe(overrides: Record<string, Handler> = {}) {
  const calls: Array<{ method: string; arg: unknown; opts: unknown }> = [];
  const base: Record<string, Handler> = {
    "accounts.retrieve": () => ({
      id: "acct_snap", type: "none", country: "EE", capabilities: {},
      created: Math.floor(Date.now() / 1000) - 86400 * 10, // 10 days old
    }),
    "balance.retrieve": () => ({
      available: [{ amount: 4200, currency: "eur" }],
      pending: [{ amount: 700, currency: "eur" }, { amount: 100, currency: "usd" }],
    }),
    "payouts.list": () => ({
      data: [
        { id: "po_2", amount: 500, currency: "eur", status: "paid", arrival_date: 1735689600, created: Math.floor(Date.now() / 1000) - 86400 * 3 },
        { id: "po_1", amount: 1200, currency: "eur", status: "in_transit", arrival_date: 1735776000, created: Math.floor(Date.now() / 1000) - 86400 },
      ],
    }),
    ...overrides,
  };
  const rec = (method: string, handler: Handler) => (arg: unknown, opts?: unknown) => {
    calls.push({ method, arg, opts });
    return handler(arg, opts);
  };
  const client = {
    accounts: { retrieve: rec("accounts.retrieve", base["accounts.retrieve"]) },
    balance: { retrieve: rec("balance.retrieve", base["balance.retrieve"]) },
    payouts: { list: rec("payouts.list", base["payouts.list"]) },
  } as unknown as Stripe;
  const of = (m: string) => calls.filter((c) => c.method === m);
  return { client, calls, of };
}

afterEach(() => {
  setStripeForTests(null); // reset singleton; env decides next
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.SELLER_MANUAL_PAYOUTS; // default off for every test
  sellerBalanceLimiter.reset(); // leave the shared bucket clean
});

interface Captured {
  config: { description?: string; annotations?: { readOnlyHint?: boolean } };
  handler: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }>;
}

/** Fresh registration capture under the current env — registration is where
 *  the flag decision lands, so each test registers explicitly. */
function capture(sellerId: string | null): Map<string, Captured> {
  const registered = new Map<string, Captured>();
  registerTools(
    {
      registerTool(name: string, config: Captured["config"], handler: never) {
        registered.set(name, { config, handler });
      },
    } as never,
    sellerId
      ? { seller: { id: sellerId, display_name: "sb8" }, credential: "session" }
      : { seller: null },
  );
  return registered;
}

const callTool = async (registered: Map<string, Captured>, name: string) => {
  const result = await registered.get(name)!.handler({});
  return {
    isError: result.isError === true,
    body: result.content?.[0]?.text ? JSON.parse(result.content[0].text) : null,
  };
};

// Pure registration posture — no DB, no Stripe.
describe("get_seller_balance registration (SB-8, spec §S8)", () => {
  it("flag off: not registered — byte-identical tool list (O5)", () => {
    delete process.env.SELLER_MANUAL_PAYOUTS;
    expect(capture("11111111-1111-4111-8111-111111111111").has("get_seller_balance")).toBe(false);
    expect(capture(null).has("get_seller_balance")).toBe(false);
  });

  it("flag on: registered for anonymous too (parity with get_payout_setup), readOnlyHint true", () => {
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    const registered = capture("11111111-1111-4111-8111-111111111111");
    expect(registered.has("get_seller_balance")).toBe(true);
    expect(registered.get("get_seller_balance")!.config.annotations?.readOnlyHint).toBe(true);
    const description = registered.get("get_seller_balance")!.config.description ?? "";
    expect(description).toMatch(/whole-balance/);
    expect(description).toMatch(/agents cannot move money/);
    expect(description).toMatch(/no transfer tool/);
    expect(description).toMatch(/manual_payout_minimum_eur/);
    expect(capture(null).has("get_seller_balance")).toBe(true);
  });

  it("flag on, anonymous call: unauthorized", async () => {
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    process.env.STRIPE_SECRET_KEY = "sk_test_sb8";
    const { isError, body } = await callTool(capture(null), "get_seller_balance");
    expect(isError).toBe(true);
    expect(body.code).toBe("unauthorized");
  });
});

describe.skipIf(!available)("get_seller_balance (DB)", () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = new pg.Client({ connectionString });
    await client.connect();
    await client.query(readFileSync(schemaPath, "utf8"));
    await client.query("TRUNCATE order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
  });
  afterAll(async () => {
    await client.end();
  });

  async function mkSeller(opts: { account?: string | null } = {}): Promise<string> {
    const r = await client.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email, stripe_account_id, stripe_onboarded_at)
       VALUES ('thg_sb8_' || floor(random()*1e9)::text, 'sb8', 'sb8-' || gen_random_uuid() || '@t.dev', $1, $2)
       RETURNING id`,
      [opts.account === undefined ? "acct_snap" : opts.account, opts.account === undefined ? new Date() : null],
    );
    return r.rows[0].id;
  }

  it("returns the shared snapshot: balances, payouts, §S4 estimate, config values, balance page, whole-balance note", async () => {
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    process.env.STRIPE_SECRET_KEY = "sk_test_sb8";
    const sellerId = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const registered = capture(sellerId);
    const { isError, body } = await callTool(registered, "get_seller_balance");
    expect(isError).toBe(false);
    // Balances merged per currency, minor-unit cents preserved.
    expect(body.stripe_account_id).toBe("acct_snap");
    expect(body.balances).toContainEqual({ currency: "eur", available: 4200, pending: 700 });
    expect(body.balances).toContainEqual({ currency: "usd", available: 0, pending: 100 });
    // Last payouts (id, amount, currency, status, arrival).
    expect(body.payouts).toHaveLength(2);
    expect(body.payouts[0]).toMatchObject({ id: "po_2", amount: 500, currency: "eur", status: "paid", arrival_date: 1735689600 });
    // §S4 estimate: anchor = latest paid payout (3 days ago); 75-day auto
    // transfer → ~72 days; holding limit + minimum from deployment config.
    expect(body.days_until_auto_transfer).toBe(72);
    expect(body.holding_limit_days).toBe(90);
    expect(body.auto_transfer_days).toBe(75);
    expect(body.manual_payout_minimum_eur).toBe(0); // off at launch (§S5)
    const base = (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
    expect(body.balance_url).toBe(`${base}/account/balance`);
    // The note carries the standing board decision's phrasing.
    expect(body.note).toMatch(/entire available balance/);
    expect(body.note).toMatch(/balance page/);
    expect(body.note).toMatch(/Agents cannot move money/);
    // Read-only: exactly the three snapshot reads, no writes of any kind.
    expect(fake.of("balance.retrieve")).toHaveLength(1);
    expect(fake.of("payouts.list")).toHaveLength(1);
    expect(fake.of("accounts.retrieve")).toHaveLength(1);
    expect(fake.calls.filter((c) => /payouts\.create|transfers\.create|payouts\.update|balanceSettings/.test(c.method))).toHaveLength(0);
  });

  it("no connected account → payout_account_not_ready (points at get_payout_setup)", async () => {
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    process.env.STRIPE_SECRET_KEY = "sk_test_sb8";
    const sellerId = await mkSeller({ account: null });
    setStripeForTests(fakeStripe().client);
    const { isError, body } = await callTool(capture(sellerId), "get_seller_balance");
    expect(isError).toBe(true);
    expect(body.code).toBe("payout_account_not_ready");
    expect(body.error ?? body.message ?? JSON.stringify(body)).toMatch(/get_payout_setup/);
  });

  it("payments unconfigured → payments_not_configured and the limiter bucket is NOT consumed", async () => {
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    delete process.env.STRIPE_SECRET_KEY;
    const sellerId = await mkSeller();
    const { isError, body } = await callTool(capture(sellerId), "get_seller_balance");
    expect(isError).toBe(true);
    expect(body.code).toBe("payments_not_configured");
    // Kill switch precedes the bucket: a full 30/hour budget remains.
    for (let i = 0; i < 30; i++) expect(sellerBalanceLimiter.allow(`seller:${sellerId}`)).toBe(true);
    expect(sellerBalanceLimiter.allow(`seller:${sellerId}`)).toBe(false);
  });

  it("rate-limited at 30 reads/hour per seller, fails closed with rate_limited (§S8)", async () => {
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    process.env.STRIPE_SECRET_KEY = "sk_test_sb8";
    const sellerId = await mkSeller();
    setStripeForTests(fakeStripe().client);
    for (let i = 0; i < 30; i++) expect(sellerBalanceLimiter.allow(`seller:${sellerId}`)).toBe(true);
    const { isError, body } = await callTool(capture(sellerId), "get_seller_balance");
    expect(isError).toBe(true);
    expect(body.code).toBe("rate_limited");
    expect(JSON.stringify(body)).toMatch(/30 per hour/);
  });
});
