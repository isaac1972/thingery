// Stripe client module + get_payout_setup tool tests (spec THI-3 §6; PR-3).
// The Stripe SDK client is faked (setStripeForTests) — no network. The
// tool-registration surface (unauthorized for anonymous callers, F7 set
// membership) is additionally enforced by tests/protected-tools.test.ts.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type Stripe from "stripe";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import {
  getOrCreateStripeAccount,
  PayoutSetupCountryNotSupportedError,
  ensureTransferable,
  chargeTotalCents,
  payoutBaseCents,
  payoutSetupLimiter,
  setStripeForTests,
  createCheckoutSession,
  createOnboardingLink,
  PayoutScheduleNotManualError,
  PayoutHostedLinkDisabledError,
} from "../src/stripe.js";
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

/** Records every Stripe call the module makes; returns canned objects.
 *  THI-1681: account creation + links are on the v2 surface
 *  (stripe.v2.core.*) — v1 accounts.create is gone from this module; the
 *  v1-shaped accounts.retrieve stays (works for v1 AND v2 ids) and defaults
 *  to a v2-account view (type "none"), overridable per test. */
function fakeStripe(): { client: Stripe; calls: Array<{ method: string; arg: unknown; opts: unknown }> } {
  const calls: Array<{ method: string; arg: unknown; opts: unknown }> = [];
  const rec = (method: string) => (arg: unknown, opts?: unknown) => {
    calls.push({ method, arg, opts });
    if (method === "v2.core.accounts.create") return { id: `acct_${calls.length}` };
    if (method === "v2.core.accountLinks.create") return { url: `https://onboard.test/${calls.length}` };
    if (method === "accounts.retrieve") return { id: "acct_r", type: "none", country: "EE", capabilities: {} };
    // SB-1: canned confirmed-manual response — the module must verify the
    // RESPONSE interval, so a non-manual return would throw instead.
    if (method === "balanceSettings.update") return { payments: { payouts: { schedule: { interval: "manual" } } } };
    if (method === "checkout.sessions.create") return { id: "cs_test_1", url: "https://pay.test/cs1" };
    return {};
  };
  const client = {
    accounts: { retrieve: rec("accounts.retrieve") },
    v2: {
      core: {
        accounts: { create: rec("v2.core.accounts.create"), update: rec("v2.core.accounts.update") },
        accountLinks: { create: rec("v2.core.accountLinks.create") },
      },
    },
    checkout: { sessions: { create: rec("checkout.sessions.create"), expire: rec("checkout.sessions.expire") } },
    transfers: { create: rec("transfers.create") },
    refunds: { create: rec("refunds.create") },
    balanceSettings: { update: rec("balanceSettings.update") },
  } as unknown as Stripe;
  return { client, calls };
}

afterEach(() => {
  setStripeForTests(null); // reset singleton; env decides next
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.SELLER_MANUAL_PAYOUTS; // SB-1 flag: default off for every test
});

describe("charge/payout money helpers (rev 3 §11.4 + buyer-paid-shipping §3)", () => {
  it("flat orders: buyer charge and payout base are both price + shipping", () => {
    expect(chargeTotalCents({ price_cents: 10000, shipping_price_cents: 500 })).toBe(10500);
    expect(payoutBaseCents({ price_cents: 10000, shipping_price_cents: 500 })).toBe(10500);
    expect(chargeTotalCents({ price_cents: 10000, shipping_price_cents: 0 })).toBe(10000);
  });

  it("quote-mode orders: the label line joins the charge, never the payout base", () => {
    const order = {
      price_cents: 10000,
      shipping_price_cents: 0, // stored 0 in quote mode (§3)
      label_quote: { amount_cents: 733 },
    };
    expect(chargeTotalCents(order)).toBe(10733);
    expect(payoutBaseCents(order)).toBe(10000);
  });

  it("a null/absent label_quote (pre-feature and flat orders) adds nothing", () => {
    expect(chargeTotalCents({ price_cents: 10000, shipping_price_cents: 500, label_quote: null })).toBe(10500);
    expect(chargeTotalCents({ price_cents: 10000, shipping_price_cents: 500, label_quote: undefined })).toBe(10500);
  });
});

// THI-2294 SB-7 (seller-balance spec §S8): the get_payout_setup description is
// selected at registration from the deployment's SELLER_MANUAL_PAYOUTS flag —
// each deployment serves the text that is TRUE for its mode, no aspirational
// copy at any commit (O5/§S7). Pure registration test — no DB, no Stripe.
describe("get_payout_setup description — flag-selected (SB-7, spec §S8)", () => {
  function grab(): string {
    const cap = new Map<string, { description?: string }>();
    registerTools(
      { registerTool: (name: string, c: { description?: string }) => void cap.set(name, c) } as never,
      { seller: null } as never,
    );
    return cap.get("get_payout_setup")?.description ?? "";
  }

  it("default (flag off): Stripe-hosted onboarding wording, byte-identical to today", () => {
    delete process.env.SELLER_MANUAL_PAYOUTS;
    const d = grab();
    expect(d).toMatch(/Stripe Express onboarding URL/);
    expect(d).toMatch(/single-use/);
    expect(d).not.toMatch(/activation_url/);
    expect(d).not.toMatch(/balance_url/);
  });

  it("flag on: activation + balance page wording; no agent money movement; no single-use-link semantics", () => {
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    const d = grab();
    expect(d).toMatch(/activation_url/);
    expect(d).toMatch(/balance_url/);
    expect(d).toMatch(/whole-balance only/);
    expect(d).toMatch(/no transfer tool/);
    expect(d).toMatch(/agents cannot move money/);
    expect(d).not.toMatch(/single-use/);
    expect(d).not.toMatch(/Stripe Express onboarding URL/);
  });
});

describe.skipIf(!available)("get_payout_setup (DB)", () => {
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

  const saveAddress = (accountId: string, country = "EE") =>
    client.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'Seller', 'Street 1', 'City', '10111', $2, true)`,
      [accountId, country],
    );

  const registered = new Map<string, { config: { description?: string }; handler: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }> }>();
  let sellerId = "";

  beforeAll(async () => {
    await client.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_p1', 'p1', 'p1@t.dev')",
    );
    sellerId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE email = 'p1@t.dev'")).rows[0].id;
    await saveAddress(sellerId);
    registerTools(
      {
        registerTool(name: string, config: { description?: string }, handler: never) {
          registered.set(name, { config, handler });
        },
      } as never,
      { seller: { id: sellerId, display_name: "p1" } },
    );
  });

  const callTool = async (name: string) => {
    const result = await registered.get(name)!.handler({});
    return {
      isError: result.isError === true,
      body: result.content?.[0]?.text ? JSON.parse(result.content[0].text) : null,
    };
  };

  it("refuses anonymous callers (F7 surface — protected-tools.test.ts enforces the set)", async () => {
    const anon = new Map<string, { handler: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }> }>();
    registerTools(
      { registerTool: (name: string, _c: unknown, handler: never) => anon.set(name, { handler }) } as never,
      { seller: null },
    );
    const r = await anon.get("get_payout_setup")!.handler({});
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content![0].text!).code).toBe("unauthorized");
  });

  it("kill switch: no STRIPE_SECRET_KEY → payments_not_configured, no Stripe call", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    setStripeForTests(null);
    const { isError, body } = await callTool("get_payout_setup");
    expect(isError).toBe(true);
    expect(body.code).toBe("payments_not_configured");
    expect(body.error).toMatch(/off-platform/);
  });

  it("configured: creates the v2 recipient account once (with country + contact email) and returns the onboarding URL", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const { isError, body } = await callTool("get_payout_setup");
    expect(isError).toBe(false);
    expect(body.onboarding_url).toMatch(/^https:\/\/onboard\.test\//);
    expect(body.onboarded).toBe(false);
    expect(body.stripe_account_id).toBe("acct_1");
    const stored = await client.query<{ stripe_account_id: string }>(
      "SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId],
    );
    expect(stored.rows[0].stripe_account_id).toBe("acct_1");
    // THI-1681: v2 recipient shape — transfers-only capability, Express
    // dashboard, platform collects fees AND bears losses, seller's country
    // taken from p1's saved address, Stripe contact
    // email from the account.
    const create = fake.calls.find((c) => c.method === "v2.core.accounts.create")!;
    expect(create.arg).toMatchObject({
      dashboard: "express",
      identity: { country: "EE" },
      contact_email: "p1@t.dev",
      defaults: { responsibilities: { fees_collector: "application", losses_collector: "application" } },
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
    });
    expect(fake.calls.filter((c) => c.method === "accounts.create")).toHaveLength(0); // v1 create is gone
    // Second call reuses the stored account — exactly one v2 create.
    await callTool("get_payout_setup");
    expect(fake.calls.filter((c) => c.method === "v2.core.accounts.create")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "v2.core.accountLinks.create")).toHaveLength(2);
  });

  it("THI-1681: seller with no email → email_required, no account created", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name) VALUES ('thg_noemail', 'noemail')");
    const noEmailId = (
      await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_noemail'")
    ).rows[0].id;
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const ctx = new Map<string, { handler: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }> }>();
    registerTools(
      { registerTool: (name: string, _c: unknown, handler: never) => ctx.set(name, { handler }) } as never,
      { seller: { id: noEmailId, display_name: "noemail" } } as never,
    );
    const r = await ctx.get("get_payout_setup")!.handler({});
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content![0].text!);
    expect(body.code).toBe("email_required");
    expect(fake.calls.filter((c) => c.method === "v2.core.accounts.create")).toHaveLength(0);
  });

  it("seller with no saved address → country_required, no account created or guessed", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_nocountry', 'nocountry', 'nocountry@t.dev')");
    const noCountryId = (
      await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_nocountry'")
    ).rows[0].id;
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const tools = new Map<string, { handler: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }> }>();
    registerTools(
      { registerTool: (name: string, _c: unknown, handler: never) => tools.set(name, { handler }) } as never,
      { seller: { id: noCountryId, display_name: "nocountry" } } as never,
    );
    const r = await tools.get("get_payout_setup")!.handler({});
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content![0].text!);
    expect(body.code).toBe("country_required");
    expect(body.error).toMatch(/with country/);
    expect(fake.calls.filter((c) => c.method === "v2.core.accounts.create")).toHaveLength(0);
    const stored = await client.query<{ stripe_account_id: string | null }>(
      "SELECT stripe_account_id FROM sellers WHERE id = $1", [noCountryId],
    );
    expect(stored.rows[0].stripe_account_id).toBeNull();
  });

  it("chosen country creates the account when no address is saved; unsupported pick creates nothing", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_pick', 'pick', 'pick@t.dev')");
    const pickId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_pick'")).rows[0].id;
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    await expect(getOrCreateStripeAccount(pickId, fake.client, "ZZ")).rejects.toThrow(PayoutSetupCountryNotSupportedError);
    expect(fake.calls.filter((c) => c.method === "v2.core.accounts.create")).toHaveLength(0);
    await getOrCreateStripeAccount(pickId, fake.client, " it ");
    const create = fake.calls.find((c) => c.method === "v2.core.accounts.create")!;
    expect((create.arg as { identity: { country: string } }).identity.country).toBe("IT");
  });

  it("a saved address wins over the chosen country", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_both', 'both', 'both@t.dev')");
    const bothId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_both'")).rows[0].id;
    await saveAddress(bothId, "DE");
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    await getOrCreateStripeAccount(bothId, fake.client, "IT");
    const create = fake.calls.find((c) => c.method === "v2.core.accounts.create")!;
    expect((create.arg as { identity: { country: string } }).identity.country).toBe("DE");
  });

  it("THI-1681: seller's address country prefills the v2 account (default address first)", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_de', 'de', 'de@t.dev')");
    const deId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_de'")).rows[0].id;
    await client.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'DE Seller', 'Street 1', 'Berlin', '10115', 'DE', true),
              ($1, 'Old', 'DE Seller', 'Street 2', 'Wien', '1010', 'AT', false)`,
      [deId],
    );
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    await getOrCreateStripeAccount(deId, fake.client);
    const create = fake.calls.find((c) => c.method === "v2.core.accounts.create")!;
    expect((create.arg as { identity: { country: string } }).identity.country).toBe("DE");
  });

  // --- THI-2294 SB-1: SELLER_MANUAL_PAYOUTS flag → dashboard:none + manual schedule ---

  it("SB-1 flag off (default): creation byte-identical — express dashboard, NO balance_settings call", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_sb1off', 'sb1off', 'sb1off@t.dev')");
    const offId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_sb1off'")).rows[0].id;
    await saveAddress(offId);
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const id = await getOrCreateStripeAccount(offId, fake.client);
    expect(id).toBe("acct_1");
    expect(fake.calls.find((c) => c.method === "v2.core.accounts.create")!.arg).toMatchObject({ dashboard: "express" });
    expect(fake.calls.filter((c) => c.method === "balanceSettings.update")).toHaveLength(0);
  });

  it("SB-1 flag on: creates dashboard:none with the probe-accepted v2 shape and sets the manual payout schedule", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_sb1on', 'sb1on', 'sb1on@t.dev')");
    const onId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_sb1on'")).rows[0].id;
    await saveAddress(onId);
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const id = await getOrCreateStripeAccount(onId, fake.client);
    expect(id).toBe("acct_1");
    // Same probe-accepted recipient shape, only the dashboard differs.
    expect(fake.calls.find((c) => c.method === "v2.core.accounts.create")!.arg).toMatchObject({
      dashboard: "none",
      identity: { country: "EE" },
      contact_email: "sb1on@t.dev",
      metadata: { seller_id: onId },
      defaults: { responsibilities: { fees_collector: "application", losses_collector: "application" } },
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
    });
    // Schedule set IMMEDIATELY after creation, on the connected account.
    const upd = fake.calls.find((c) => c.method === "balanceSettings.update")!;
    expect(upd.arg).toEqual({ payments: { payouts: { schedule: { interval: "manual" } } } });
    expect(upd.opts).toEqual({ stripeAccount: "acct_1" });
    // Second call reuses the stored account — one create, one schedule set
    // (creation-time only; SB-2/SB-3 own the re-assertion surfaces).
    await getOrCreateStripeAccount(onId, fake.client);
    expect(fake.calls.filter((c) => c.method === "v2.core.accounts.create")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "balanceSettings.update")).toHaveLength(1);
  });

  it("SB-1 flag on: balance_settings failure → PayoutScheduleNotManualError (fail closed); id stored, retry reuses it", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_sb1fail', 'sb1fail', 'sb1fail@t.dev')");
    const failId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_sb1fail'")).rows[0].id;
    await saveAddress(failId);
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    fake.client.balanceSettings!.update = (async () => {
      throw new Error("balance_settings unavailable");
    }) as never;
    await expect(getOrCreateStripeAccount(failId, fake.client)).rejects.toThrow(PayoutScheduleNotManualError);
    // The id IS stored (no orphan-account churn on retry); the caller treats
    // the account as NOT activation-ready until the schedule is confirmed.
    const stored = await client.query<{ stripe_account_id: string }>(
      "SELECT stripe_account_id FROM sellers WHERE id = $1", [failId],
    );
    expect(stored.rows[0].stripe_account_id).toBe("acct_1");
    // Retry returns the stored id — exactly one v2 create (no duplicates).
    const id = await getOrCreateStripeAccount(failId, fake.client);
    expect(id).toBe("acct_1");
    expect(fake.calls.filter((c) => c.method === "v2.core.accounts.create")).toHaveLength(1);
  });

  it("SB-1 flag on: an accepted-but-unapplied schedule response (interval not manual) refuses too", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_sb1drift', 'sb1drift', 'sb1drift@t.dev')");
    const driftId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_sb1drift'")).rows[0].id;
    await saveAddress(driftId);
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    fake.client.balanceSettings!.update = (async () => ({
      payments: { payouts: { schedule: { interval: "daily" } } },
    })) as never;
    await expect(getOrCreateStripeAccount(driftId, fake.client)).rejects.toThrow(PayoutScheduleNotManualError);
  });

  it("THI-1681: stored account pre-onboarding re-syncs identity.country to the seller's address country; onboarded/legacy accounts untouched", async () => {
    await client.query("INSERT INTO sellers (api_key_hash, display_name, email, stripe_account_id) VALUES ('thg_sync', 'sync', 'sync@t.dev', 'acct_v2_sync')");
    const syncId = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = 'thg_sync'")).rows[0].id;
    await client.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'S', 'Street 1', 'Paris', '75001', 'FR', true)`,
      [syncId],
    );
    const fake = fakeStripe();
    // v2 account, not yet onboarded, created with stale EE prefill.
    fake.client.accounts.retrieve = (async () => ({ id: "acct_v2_sync", type: "none", country: "EE", capabilities: { transfers: "inactive" } })) as never;
    await getOrCreateStripeAccount(syncId, fake.client as Stripe);
    const upd = fake.calls.find((c) => c.method === "v2.core.accounts.update");
    expect(upd).toBeTruthy();
    expect(upd!.arg).toBe("acct_v2_sync");
    expect((upd!.opts as { identity: { country: string } }).identity.country).toBe("FR");

    // Onboarded (transfers active): no update.
    const fake2 = fakeStripe();
    fake2.client.accounts.retrieve = (async () => ({ id: "acct_v2_sync", type: "none", country: "EE", capabilities: { transfers: "active" } })) as never;
    await getOrCreateStripeAccount(syncId, fake2.client as Stripe);
    expect(fake2.calls.filter((c) => c.method === "v2.core.accounts.update")).toHaveLength(0);

    // Legacy v1 account: never touched.
    const fake3 = fakeStripe();
    fake3.client.accounts.retrieve = (async () => ({ id: "acct_v1_old", type: "express", country: "EE", capabilities: { transfers: "inactive" } })) as never;
    await getOrCreateStripeAccount(syncId, fake3.client as Stripe);
    expect(fake3.calls.filter((c) => c.method === "v2.core.accounts.update")).toHaveLength(0);
  });

  it("THI-1681: ensureTransferable — active/unknown pass, explicitly restricted throws before transfers.create", async () => {
    const mk = (caps: unknown) => {
      const fake = fakeStripe();
      fake.client.accounts.retrieve = (async () => ({ id: "acct_x", capabilities: caps })) as never;
      return fake;
    };
    await expect(ensureTransferable("acct_x", mk({ transfers: "active" }).client as Stripe)).resolves.toBeUndefined();
    // Older v1 shapes without a capabilities block defer to Stripe's rejection.
    await expect(ensureTransferable("acct_x", mk(undefined).client as Stripe)).resolves.toBeUndefined();
    const blocked = mk({ transfers: "inactive" });
    await expect(ensureTransferable("acct_x", blocked.client as Stripe)).rejects.toThrow(/payout_account_not_ready/);
    // The guard throws BEFORE any money moves.
    expect(blocked.calls.filter((c) => c.method === "transfers.create")).toHaveLength(0);
  });

  // THI-875 (residual from the THI-871 security review): get_payout_setup
  // mints a single-use Stripe onboarding link on every call — a provider-side
  // API call. A scripted session looping the tool must hit a server-side cap,
  // not just the web client's per-tab guard. Red-check: against unthrottled
  // code the 11th call succeeds (isError false, a fresh mint) and both
  // assertions below fail.
  it("mint throttle: 11th link within the hour → rate_limited, no mint, per-seller bucket", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    payoutSetupLimiter.reset();
    try {
      for (let i = 0; i < 10; i++) {
        const { isError } = await callTool("get_payout_setup");
        expect(isError).toBe(false);
      }
      expect(fake.calls.filter((c) => c.method === "v2.core.accountLinks.create")).toHaveLength(10);
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const { isError, body } = await callTool("get_payout_setup");
        expect(isError).toBe(true);
        expect(body.code).toBe("rate_limited");
        expect(body.error).toMatch(/10 per hour/);
        // The rejected call mints nothing — the provider-side call is the
        // abuse surface being capped.
        expect(fake.calls.filter((c) => c.method === "v2.core.accountLinks.create")).toHaveLength(10);
        // THI-112 H4.2: the 429 is a security event on the MCP surface.
        const events = logSpy.mock.calls
          .map((args) => String(args[0]))
          .filter((s) => s.startsWith('{"ts":'))
          .map((s) => JSON.parse(s))
          .filter((o: { type?: string }) => o.type === "rate_limit");
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ route: "/mcp", sellerId });
        // Per-seller key (not global): a second seller still mints while p1
        // is throttled.
        await client.query(
          "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('thg_p2', 'p2', 'p2@t.dev')",
        );
        const p2Id = (await client.query<{ id: string }>("SELECT id FROM sellers WHERE email = 'p2@t.dev'")).rows[0].id;
        await saveAddress(p2Id);
        const second = new Map<string, { handler: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }> }>();
        registerTools(
          { registerTool: (name: string, _c: unknown, handler: never) => second.set(name, { handler }) } as never,
          { seller: { id: p2Id, display_name: "p2" } },
        );
        const r = await second.get("get_payout_setup")!.handler({});
        expect(r.isError).not.toBe(true);
        expect(JSON.parse(r.content![0].text!).onboarding_url).toMatch(/^https:\/\/onboard\.test\//);
        // p2 minted its own account + link; p1's mint count is unchanged.
        expect(fake.calls.filter((c) => c.method === "v2.core.accountLinks.create")).toHaveLength(11);
      } finally {
        logSpy.mockRestore();
      }
    } finally {
      payoutSetupLimiter.reset(); // leave the shared bucket clean
    }
  });

  it("getOrCreateStripeAccount arbitration: a stored id wins over a new account", async () => {
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const id = await getOrCreateStripeAccount(sellerId, fake.client);
    expect(id).toBe("acct_1"); // stored earlier, not the fake's acct_2
    expect(fake.calls.filter((c) => c.method === "v2.core.accounts.create")).toHaveLength(0);
  });

  // --- THI-2294 SB-7: flag-aware get_payout_setup (activation page replaces the hosted link) ---

  it("SB-7 flag on: returns the activation + balance page URLs — never a hosted link, no mint", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    payoutSetupLimiter.reset();
    try {
      const { isError, body } = await callTool("get_payout_setup");
      expect(isError).toBe(false);
      const base = (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
      expect(body.activation_url).toBe(`${base}/order/payout-setup`);
      expect(body.balance_url).toBe(`${base}/account/balance`);
      expect(body.onboarding_url).toBeUndefined();
      expect(body.onboarded).toBe(false); // p1's acct_1 has stripe_onboarded_at NULL
      expect(body.stripe_account_id).toBe("acct_1");
      expect(body.note).toMatch(/balance/);
      expect(body.note).not.toMatch(/single-use/);
      // No hosted link minted — decision 1: no Stripe-hosted flows on a
      // manual-payouts deployment (F2's guard is the seatbelt, this the contract).
      expect(fake.calls.filter((c) => c.method === "v2.core.accountLinks.create")).toHaveLength(0);
    } finally {
      payoutSetupLimiter.reset(); // leave the shared bucket clean
    }
  });

  it("SB-7 F2 guard: createOnboardingLink refuses on a flag-on deployment + deduped opalert; flag off still mints", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    process.env.OPERATOR_ALERT_EMAIL = "ops@t.dev";
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    try {
      await expect(createOnboardingLink("acct_none_f2", "http://localhost:3000", fake.client)).rejects.toThrow(
        PayoutHostedLinkDisabledError,
      );
      expect(fake.calls.filter((c) => c.method === "v2.core.accountLinks.create")).toHaveLength(0);
      // Deduped operator alert: at-most-once per account across re-runs.
      await createOnboardingLink("acct_none_f2", "http://localhost:3000", fake.client).catch(() => undefined);
      const alerts = await client.query<{ dedupe_key: string }>(
        "SELECT dedupe_key FROM email_outbox WHERE dedupe_key = $1",
        ["opalert:payout_hosted_link_disabled:acct_none_f2"],
      );
      expect(alerts.rows).toHaveLength(1);
      // Flag off ⇒ byte-identical hosted-link mint (O5).
      delete process.env.SELLER_MANUAL_PAYOUTS;
      const link = await createOnboardingLink("acct_none_f2", "http://localhost:3000", fake.client);
      expect(link.url).toMatch(/^https:\/\/onboard\.test\//);
    } finally {
      delete process.env.OPERATOR_ALERT_EMAIL;
      await client.query("DELETE FROM email_outbox WHERE dedupe_key = $1", [
        "opalert:payout_hosted_link_disabled:acct_none_f2",
      ]);
    }
  });
});

describe.skipIf(!available)("createCheckoutSession (DB-independent, §6.2 + §11.4)", () => {
  it("adds the explicit Shipping line item only when shipping_price_cents > 0", async () => {
    const fake = fakeStripe();
    const base = {
      orderId: "ord-1",
      item: { title: "Nike Air Max 90", currency: "EUR", price_cents: 10000 },
      expiresAt: new Date("2026-01-02T03:04:05Z"),
      baseUrl: "https://thingery.dev",
    };
    const withShipping = await createCheckoutSession({ ...base, shippingPriceCents: 500 }, fake.client);
    expect(withShipping).toBeTruthy();
    const call = fake.calls.find((c) => c.method === "checkout.sessions.create")!;
    const params = call.arg as { line_items: Array<{ price_data: { unit_amount: number; product_data: { name: string } } }>; metadata: Record<string, string>; payment_method_types: string[] };
    expect(params.line_items).toHaveLength(2);
    expect(params.line_items.map((l) => l.price_data.product_data.name)).toEqual(["Nike Air Max 90", "Shipping"]);
    expect(params.line_items[1].price_data.unit_amount).toBe(500);
    expect(params.metadata.order_id).toBe("ord-1");
    expect(params.allowed_payment_method_types).toEqual(["card"]); // sync card only (F5)

    const pickup = await createCheckoutSession({ ...base, shippingPriceCents: 0 }, fake.client);
    expect(pickup).toBeTruthy();
    const pickupCall = fake.calls.filter((c) => c.method === "checkout.sessions.create")[1];
    expect((pickupCall.arg as { line_items: unknown[] }).line_items).toHaveLength(1);
  });
});
