// Fulfillment + dispute tools (spec THI-3 rev 2 §4.2/§5.2 + rev 3 §11.2; PR-5).
// DB-backed; Stripe faked via setStripeForTests, EasyPost via a fetch stub.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type Stripe from "stripe";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setStripeForTests } from "../src/stripe.js";
import { applyTransition, IllegalTransitionError } from "../src/orders.js";
import { createOrder, shareShippingAddress } from "../src/order-flow.js";
import { OrderFlowError, confirmPayment, confirmReceipt, openDispute, recordTracking, releaseFunds, buyShippingLabel, MAX_LABELS_PER_SELLER_PER_DAY } from "../src/fulfillment.js";
import { runSweeps, MAX_TRACKER_REGISTRATION_ATTEMPTS } from "../src/orders-sweep.js";
import { registerTools } from "../src/tools.js";
import { pool } from "../src/db.js";
import { processStripeEvent } from "../src/webhooks-stripe.js";
import { orderFlowConfig } from "../src/config.js";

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

const n0 = Math.random().toString(36).slice(2, 8);
let csSeq = 0; // module-level: every fakeStripe() instance must mint unique session ids
function fakeStripe(transferImpl?: () => Promise<unknown>): { client: Stripe; calls: string[] } {
  const calls: string[] = [];
  const client = {
    checkout: { sessions: { create: async () => ({ id: `cs_${n0}_${++csSeq}`, url: `https://pay.test/${n0}/${csSeq}` }) } },
    paymentIntents: {
      retrieve: async () => ({
        // THI-2130 payout read: expanded PI → succeeded charge → balance
        // the fee (THI-2130). Test orders are 10000 + 500 = 10500 gross (eur);
        // fee 182 → the seller receives the full 10500; the platform absorbs
        // D3: createOrder-minted rows also store the buyer-protection fee
        // (250 = 2% × 10500 + 40), so the charge presents 10750 — the payout
        // base stays 10500 (R1: the fee never touches seller net).
        latest_charge: {
          id: "ch_net",
          status: "succeeded",
          // A1 presentment exactness (THI-2479): the charge must carry the
          // order's currency for its full total (10750 = 10000 + 500 + 250 fee).
          amount: 10750,
          currency: "eur",
          balance_transaction: { amount: 10750, currency: "eur", fee: 182 },
        },
      }),
    },
    charges: {
      // THI-1660: lostDisputeRefundId reads the auto-refund id off the charge.
      retrieve: async () => ({ id: "ch_lost", refunds: { data: [{ id: "re_lost" }] } }),
    },
    transfers: {
      create: async (a: unknown, o: unknown) => {
        calls.push(`transfers.create:${(o as { idempotencyKey: string }).idempotencyKey}:${(a as { amount: number }).amount}`);
        if (transferImpl) return transferImpl();
        // Real-Transfer shape incl. settlement actuals (THI-2479): the
        // release write persists transfer.amount/currency.
        return { id: `tr_${n0}`, amount: (a as { amount: number }).amount, currency: "eur" };
      },
      // THI-1660 seam: the reversal core reconciles via retrieve, then
      // createReversal under the §6.6 per-order idempotency key.
      retrieve: async (id: string) => {
        calls.push(`transfers.retrieve:${id}`);
        return { id, amount_reversed: 0 };
      },
      createReversal: async (id: string, _a: unknown, o: unknown) => {
        calls.push(`createReversal:${(o as { idempotencyKey: string }).idempotencyKey}:${id}`);
        return { id: `trr_${n0}`, amount: 10500 };
      },
    },
  } as unknown as Stripe;
  return { client, calls };
}

describe.skipIf(!available)("fulfillment tools (DB)", () => {
  let db: pg.Client;
  let n = 0;
  let sellerId = "";
  let buyerId = "";

  const accountBy = async (email: string) =>
    (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [email])).rows[0].id;

  /** Seeds seller+buyer+buyer-ordered item; returns the created order. */
  // Tool-capture harness (same pattern as tests/wanted-tools.test.ts) for
  // contract tests that exercise the registered MCP handlers directly.
  type Handler = (args: Record<string, unknown>) => Promise<unknown>;
  interface Captured {
    config: { description?: string; inputSchema: z.ZodRawShape };
    handler: Handler;
  }
  function captureTools(seller: { id: string } | null): Map<string, Captured> {
    const tools = new Map<string, Captured>();
    registerTools(
      { registerTool(name: string, config: Captured["config"], handler: Handler) { tools.set(name, { config, handler }); } },
      { seller: seller as never },
    );
    return tools;
  }
  async function call(tools: Map<string, Captured>, name: string, args: Record<string, unknown> = {}) {
    const result = (await tools.get(name)!.handler(args)) as { isError?: boolean; content: { text: string }[] };
    return { isError: result.isError === true, body: JSON.parse(result.content[0].text) as Record<string, any> };
  }

  async function seedOrder(opts: { tier?: "standard" | "local"; mode?: "stripe" | "off_platform"; onboarded?: boolean } = {}) {
    n += 1;
    const s = `fs${n}`, b = `fb${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    sellerId = await accountBy(`${s}@t.dev`);
    buyerId = await accountBy(`${b}@t.dev`);
    if (opts.onboarded) {
      process.env.STRIPE_SECRET_KEY = "sk_test_k1";
      await db.query("UPDATE sellers SET stripe_account_id = 'acct_s', stripe_onboarded_at = now() WHERE id = $1", [sellerId]);
      // getStripe() singleton may already be cached null from beforeEach —
      // checkout creation inside createOrder needs a client now.
      setStripeForTests(fakeStripe().client);
    }
    const item = await db.query<{ id: string }>(
      "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier) VALUES ($1,$2,10000,500,$3) RETURNING id",
      [sellerId, `Item ${n}`, opts.tier ?? "parcel"],
    );
    const { order } = await createOrder({
      buyerId,
      itemId: item.rows[0].id,
      ...(opts.tier === "local" ? {} : { shippingAddress: { name: "B", line1: "1 St", city: "C", postal_code: "00", country: "IT" } }),
      ...(opts.mode ? { paymentMode: opts.mode } : {}),
    });
    return order as { id: string; item_id: string; payment_mode: string; fulfillment: string };
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, seller_label_quota RESTART IDENTITY CASCADE");
    delete process.env.EASYPOST_API_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.LABEL_MAX_COST_CENTS;
    delete process.env.LABEL_DAILY_BUDGET_CENTS;
    delete process.env.SHIPPING_SENDER_EMAIL;
    delete process.env.SHIPPING_SENDER_PHONE;
    delete process.env.SHIPPING_PROVIDER;
    delete process.env.SHIPPO_API_KEY;
    // Most label tests cover the operator-funded path, which is opt-in.
    process.env.LABEL_ALLOW_OPERATOR_FUNDED = "true";
    setStripeForTests(null);
  });
  afterEach(() => {
    setStripeForTests(null);
  });

  it("record_tracking: sold → label_issued (degraded mode, no tracker)", async () => {
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId, "cash");
    const result = await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "JD0001" });
    expect(result.order.status).toBe("label_issued");
    expect(result.order.carrier).toBe("DHL");
    expect(result.order.tracking_code).toBe("JD0001");
    expect(result.trackerRegistered).toBe(false);
    expect(result.order.tracker_id).toBeNull();
  });

  it("record_tracking registers an EasyPost tracker and stores tracker_id (F4)", async () => {
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ id: "trk_123" }) })) as typeof fetch;
    try {
      const result = await recordTracking(order.id, sellerId, { carrier: "DPD", trackingCode: "DPD9" });
      expect(result.trackerRegistered).toBe(true);
      expect(result.order.tracker_id).toBe("trk_123");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("tracker registration failure is non-fatal: order advances, failure event-logged", async () => {
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 500 })) as typeof fetch;
    try {
      const result = await recordTracking(order.id, sellerId, { carrier: "UPS", trackingCode: "1Z9" });
      expect(result.order.status).toBe("label_issued");
      expect(result.order.tracker_id).toBeNull();
      expect(result.note).toContain("retry");
      const evt = await db.query("SELECT event_type FROM order_events WHERE order_id = $1 AND event_type = 'tracker_registration_failed'", [order.id]);
      expect(evt.rowCount).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("#23 correction replaces tracking — and the stale tracker_id (F4 hazard)", async () => {
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    let seq = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { seq += 1; return { ok: true, json: async () => ({ id: `trk_${seq}` }) }; }) as typeof fetch;
    try {
      await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "OLD1" });
      const corrected = await recordTracking(order.id, sellerId, { carrier: "GLS", trackingCode: "NEW2" });
      expect(corrected.order.status).toBe("label_issued"); // no state change
      expect(corrected.order.tracking_code).toBe("NEW2");
      expect(corrected.order.tracker_id).toBe("trk_2"); // replaced, not COALESCEd
      const evt = await db.query("SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'tracking_corrected'", [order.id]);
      expect(evt.rows[0].c).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("record_tracking refuses pickup orders (fulfillment_mismatch)", async () => {
    const order = await seedOrder({ tier: "local" });
    await confirmPayment(order.id, sellerId);
    const err = await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "X" }).catch((e: unknown) => e as OrderFlowError);
    expect((err as OrderFlowError).code).toBe("fulfillment_mismatch");
  });

  it("confirm_payment: off_platform pending → sold; stripe order and non-party seller rejected", async () => {
    const order = await seedOrder();
    const done = await confirmPayment(order.id, sellerId, "cash");
    expect(done.status).toBe("sold");
    const item = await db.query<{ status: string }>("SELECT status FROM items WHERE id = $1", [order.item_id]);
    expect(item.rows[0].status).toBe("sold");

    const stripeOrder = await seedOrder({ mode: "stripe", onboarded: true });
    const stripeErr = await confirmPayment(stripeOrder.id, sellerId).catch((e: unknown) => e as OrderFlowError);
    expect((stripeErr as OrderFlowError).code).toBe("invalid_transition");

    await seedOrder(); // another seller's order
    const other = await db.query<{ id: string }>("SELECT id FROM sellers LIMIT 1");
    const outsider = await db.query<{ id: string }>("SELECT o.id FROM orders o WHERE o.seller_id <> $1 LIMIT 1", [other.rows[0].id]);
    const wrong = await confirmPayment(outsider.rows[0].id, other.rows[0].id).catch((e: unknown) => e as OrderFlowError);
    expect((wrong as OrderFlowError).code).toBe("not_found");
  });

  it("pickup happy path: confirm_receipt sold → delivered, dispute window opens", async () => {
    const order = await seedOrder({ tier: "local" });
    await confirmPayment(order.id, sellerId);
    const delivered = await confirmReceipt(order.id, buyerId);
    expect(delivered.status).toBe("delivered");
    expect(delivered.dispute_deadline).not.toBeNull();
    const hours = (new Date(delivered.dispute_deadline!).getTime() - Date.now()) / 3600_000;
    expect(hours).toBeGreaterThan(47);
    expect(hours).toBeLessThan(49);
  });

  it("confirm_receipt guards: not before shipping; works from in_transit (#13); outsiders not_found", async () => {
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    const early = await confirmReceipt(order.id, buyerId).catch((e: unknown) => e as OrderFlowError);
    expect((early as OrderFlowError).code).toBe("fulfillment_mismatch");

    await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "T1" });
    await applyTransition({ orderId: order.id, trigger: "carrier_update", actor: { type: "carrier", id: "evt" } });
    const delivered = await confirmReceipt(order.id, buyerId); // #13 early confirm
    expect(delivered.status).toBe("delivered");

    const outsider = await confirmReceipt(order.id, sellerId).catch((e: unknown) => e as OrderFlowError); // seller is not the buyer
    expect((outsider as OrderFlowError).code).toBe("not_found");
  });

  // -----------------------------------------------------------------------
  // #6c (THI-2908 F1, Security THI-2921 condition C2 merge-gate tests):
  // buyer confirm_receipt from label_issued → delivered. Mirror of #13 —
  // same 48h window, both payment modes, payout math unchanged, no bespoke
  // path (confirmReceipt's existing sold+shipping refusal still gates).
  // -----------------------------------------------------------------------

  it("#6c: confirm_receipt from label_issued → delivered, 48h window (stripe)", async () => {
    const order = await seedOrder({ mode: "stripe", onboarded: true });
    await applyTransition({ orderId: order.id, trigger: "stripe_payment", actor: { type: "stripe", id: "evt" }, sets: { payment_intent_id: `pi_${n}` } });
    await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "T6A" });
    const delivered = await confirmReceipt(order.id, buyerId);
    expect(delivered.status).toBe("delivered");
    expect(delivered.dispute_deadline).not.toBeNull();
    const hours = (new Date(delivered.dispute_deadline!).getTime() - Date.now()) / 3600_000;
    expect(hours).toBeGreaterThan(47);
    expect(hours).toBeLessThan(49);
  });

  it("#6c: confirm_receipt from label_issued → delivered, 48h window (off_platform)", async () => {
    const order = await seedOrder({ mode: "off_platform" });
    await confirmPayment(order.id, sellerId, "cash");
    await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "T6B" });
    const delivered = await confirmReceipt(order.id, buyerId);
    expect(delivered.status).toBe("delivered");
    expect(delivered.dispute_deadline).not.toBeNull();
    const hours = (new Date(delivered.dispute_deadline!).getTime() - Date.now()) / 3600_000;
    expect(hours).toBeGreaterThan(47);
    expect(hours).toBeLessThan(49);
  });

  it("#6c guards: sold+shipping still refused (fulfillment_mismatch); carrier event after the confirm is an illegal loser", async () => {
    const order = await seedOrder({ mode: "stripe", onboarded: true });
    await applyTransition({ orderId: order.id, trigger: "stripe_payment", actor: { type: "stripe", id: "evt" }, sets: { payment_intent_id: `pi_${n}` } });
    const early = await confirmReceipt(order.id, buyerId).catch((e: unknown) => e as OrderFlowError);
    expect((early as OrderFlowError).code).toBe("fulfillment_mismatch"); // preserved verbatim

    await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "T6C" });
    await confirmReceipt(order.id, buyerId); // #6c → delivered
    // A carrier_update that lost the race to the buyer's #6c confirm is an
    // illegal loser: delivered has no carrier_update exit, the CAS refuses.
    const loser = await applyTransition({ orderId: order.id, trigger: "carrier_update", actor: { type: "carrier", id: "evt_late" } }).catch((e: unknown) => e);
    expect(loser).toBeInstanceOf(IllegalTransitionError);
    const status = await db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [order.id]);
    expect(status.rows[0].status).toBe("delivered");
  });

  it("#6c payout math: quote-mode delivered → price-only transfer; flat-mode → price+shipping", async () => {
    // Quote mode (§3): shipping_price_cents stored 0 at create, the label line
    // lives in label_quote. The fake charge carries the buyer's real total
    // (10000 item + 500 label line = 10500); the seller's transfer must be
    // price-only (10000) — the label line is the buyer's money, never the
    // seller's (payoutBaseCents excludes it by construction).
    const quote = await seedOrder({ mode: "stripe", onboarded: true });
    const { client, calls } = fakeStripe();
    setStripeForTests(client);
    await applyTransition({ orderId: quote.id, trigger: "stripe_payment", actor: { type: "stripe", id: "evt" }, sets: { payment_intent_id: `pi_${n}` } });
    await db.query("UPDATE orders SET shipping_price_cents = 0, label_quote = $2::jsonb WHERE id = $1", [
      quote.id,
      JSON.stringify({ shipment_id: "shp_6c", rate_id: "rate_6c", carrier: "DHLExpress", service: "ExpressWorldwide", amount_cents: 500, currency: "EUR" }),
    ]);
    await recordTracking(quote.id, sellerId, { carrier: "DHL", trackingCode: "T6D" });
    await confirmReceipt(quote.id, buyerId); // #6c → delivered
    const r1 = await releaseFunds(quote.id, buyerId);
    expect(r1.order.status).toBe("payout_pending");
    expect(calls).toEqual([`transfers.create:payout:${quote.id}:10000`]);

    // Flat mode: shipping_price_cents stays 500 → payout = price + shipping.
    setStripeForTests(null);
    const flat = await seedOrder({ mode: "stripe", onboarded: true });
    const flatFake = fakeStripe();
    setStripeForTests(flatFake.client);
    await applyTransition({ orderId: flat.id, trigger: "stripe_payment", actor: { type: "stripe", id: "evt" }, sets: { payment_intent_id: `pi_${n}` } });
    await recordTracking(flat.id, sellerId, { carrier: "DHL", trackingCode: "T6E" });
    await confirmReceipt(flat.id, buyerId); // #6c → delivered
    const r2 = await releaseFunds(flat.id, buyerId);
    expect(r2.order.status).toBe("payout_pending");
    expect(flatFake.calls).toEqual([`transfers.create:payout:${flat.id}:10500`]);
  });

  it("open_dispute: within window → disputed; after window → dispute_window_closed", async () => {
    const order = await seedOrder({ tier: "local" });
    await confirmPayment(order.id, sellerId);
    await confirmReceipt(order.id, buyerId);
    const disputed = await openDispute(order.id, buyerId, "item is a different model");
    expect(disputed.status).toBe("disputed");

    const order2 = await seedOrder({ tier: "local" });
    await confirmPayment(order2.id, sellerId);
    await confirmReceipt(order2.id, buyerId);
    await db.query("UPDATE orders SET dispute_deadline = now() - interval '1 hour' WHERE id = $1", [order2.id]);
    const late = await openDispute(order2.id, buyerId, "too late").catch((e: unknown) => e as OrderFlowError);
    expect((late as OrderFlowError).code).toBe("dispute_window_closed");
  });

  it("release_funds off_platform: delivered → completed", async () => {
    const order = await seedOrder({ tier: "local" });
    await confirmPayment(order.id, sellerId);
    await confirmReceipt(order.id, buyerId);
    const result = await releaseFunds(order.id, buyerId);
    expect(result.order.status).toBe("completed");
  });

  it("release_funds stripe: delivered → payout_pending + transfer under payout:{order_id}, transfer_id stored", async () => {
    const order = await seedOrder({ mode: "stripe", onboarded: true });
    const { client, calls } = fakeStripe();
    setStripeForTests(client);
    await applyTransition({ orderId: order.id, trigger: "stripe_payment", actor: { type: "stripe", id: "evt" }, sets: { payment_intent_id: "pi_1" } });
    await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "T9" });
    await applyTransition({ orderId: order.id, trigger: "carrier_update", actor: { type: "carrier", id: "evt" } });
    await applyTransition({ orderId: order.id, trigger: "carrier_update", actor: { type: "carrier", id: "evt2" } }); // delivered
    const result = await releaseFunds(order.id, buyerId);
    expect(result.order.status).toBe("payout_pending");
    expect(result.order.transfer_id).toBe(`tr_${n0}`);
    expect(calls).toEqual([`transfers.create:payout:${order.id}:10500`]); // full gross — the platform covers the fee (THI-2130)
    // A1 settlement actuals (THI-2479): the release write persists what the
    // transfer really moved — the gross base in the settlement currency
    // (BIGINT reads back as text via node-postgres).
    const stored = await db.query("SELECT payout_amount_cents, payout_currency FROM orders WHERE id = $1", [order.id]);
    expect(stored.rows[0].payout_amount_cents).toBe("10500");
    expect(stored.rows[0].payout_currency).toBe("eur");
  });

  it("release_funds stripe: transfer failure keeps payout_pending, logs payout_attempt_failed", async () => {
    const order = await seedOrder({ mode: "stripe", onboarded: true });
    const { client } = fakeStripe(async () => {
      throw new Error("stripe down");
    });
    setStripeForTests(client);
    await applyTransition({ orderId: order.id, trigger: "stripe_payment", actor: { type: "stripe", id: "evt" }, sets: { payment_intent_id: "pi_1" } });
    await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "T9" });
    await applyTransition({ orderId: order.id, trigger: "carrier_update", actor: { type: "carrier", id: "evt" } });
    await applyTransition({ orderId: order.id, trigger: "carrier_update", actor: { type: "carrier", id: "evt2" } });
    const result = await releaseFunds(order.id, buyerId);
    expect(result.order.status).toBe("payout_pending");
    expect(result.note).toContain("retried automatically");
    const evt = await db.query("SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'payout_attempt_failed'", [order.id]);
    expect(evt.rows[0].c).toBe(1);
  });

  // --- THI-1660 (security review THI-1650): deterministic race arm ---------

  /** Deliver a charge.dispute.closed(lost) verdict through the real handler
   *  (processStripeEvent — the same dispatch the webhook uses) on its own
   *  connection, mid-flight of release_funds' transfer. */
  async function deliverLostVerdict(orderId: string, paymentIntentId: string) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await processStripeEvent(
        {
          id: `evt_lost_${Math.random().toString(36).slice(2, 10)}`,
          type: "charge.dispute.closed",
          livemode: false,
          data: {
            object: {
              object: "dispute",
              id: `dp_${Math.random().toString(36).slice(2, 10)}`,
              payment_intent: paymentIntentId,
              status: "lost",
              charge: "ch_lost",
            },
          },
        } as unknown as Stripe.Event,
        client,
        orderFlowConfig(),
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  it("THI-1660 (c): release_funds transfer racing a lost verdict — write guarded, reversal recorded, row surfaced refunded", async () => {
    const order = await seedOrder({ mode: "stripe", onboarded: true });
    await applyTransition({ orderId: order.id, trigger: "stripe_payment", actor: { type: "stripe", id: "evt" }, sets: { payment_intent_id: "pi_c_race" } });
    await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "T10" });
    await applyTransition({ orderId: order.id, trigger: "carrier_update", actor: { type: "carrier", id: "evt" } });
    await applyTransition({ orderId: order.id, trigger: "carrier_update", actor: { type: "carrier", id: "evt2" } }); // delivered
    const { client, calls } = fakeStripe(async () => {
      // The lost verdict lands while the transfer is in flight: after #17
      // moved the order to payout_pending, before the transfer_id write.
      await deliverLostVerdict(order.id, "pi_c_race");
      return { id: "tr_c_race" };
    });
    setStripeForTests(client);
    const result = await releaseFunds(order.id, buyerId);
    expect(result.order.status).toBe("refunded"); // verdict won the interleaving
    expect(result.order.transfer_id).toBeNull(); // guarded write refused
    expect(result.note).toContain("lost chargeback");
    expect(calls).toContain(`createReversal:reversal:${order.id}:tr_c_race`); // immediate reversal, per-order idempotency key
    const ev = await db.query("SELECT event_type FROM order_events WHERE dedupe_key = $1", [`reversal:${order.id}:reversed`]);
    expect(ev.rows.length).toBe(1); // durable record via the reversal core — never an unrecorded transfer
    expect(ev.rows[0].event_type).toBe("transfer_reversal");
    const rev = await db.query("SELECT reversal->>'status' AS s FROM orders WHERE id = $1", [order.id]);
    expect(rev.rows[0].s).toBe("reversed");
  });

  // -------------------------------------------------------------------------
  // buy_shipping_label (#5b — spec docs/specs/label-purchase.md, THI-568 PR-B)
  // -------------------------------------------------------------------------

  const FROM_ADDR = { name: "Seller", line1: "Corso Buenos Aires 2", city: "Milan", postalCode: "20122", country: "IT" };
  const RATE_DHL_EUR = { id: "rate_dhl_eur", carrier: "DHLExpress", service: "ExpressWorldwide", rate: "9.90", currency: "EUR" };
  const RATE_USPS_EUR = { id: "rate_usps_eur", carrier: "USPS", service: "Priority", rate: "12.30", currency: "EUR" };
  // THI-2459: GBP rates are what GB→GB lanes actually quote (THI-2439) — the
  // Shippo-test-purchasable carriers (Hermes UK, DPD UK) are GBP-only.
  const RATE_HERMES_GBP = { id: "rate_hermes_gbp", carrier: "Hermes", service: "ParcelShopDropoff", rate: "2.85", currency: "GBP" };

  /** EasyPost fetch stub: quotes `rates` on /v2/shipments, buys on /buy.
   *  `onBuy` runs inside the /buy handler — the hook for the cancel race.
   *  `bodies` captures each /v2/shipments POST body so tests can assert the
   *  exact wire address fields (THI-953 regression hook).
   *  `failBuyFor` makes the /buy of a given shipment id fail with a 422 —
   *  the quote-mode "paid rate no longer purchasable" path (§5.3). */
  function easypostFetch(rates: Array<Record<string, unknown>>, opts: { onBuy?: () => Promise<void>; shipId?: string; failBuyFor?: string } = {}) {
    const shipId = opts.shipId ?? `shp_${Math.random().toString(36).slice(2, 8)}`;
    const calls: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push(`${init?.method ?? "GET"} ${u}`);
      if (u.endsWith("/v2/shipments") && init?.method === "POST") {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: shipId, rates }), { status: 200 });
      }
      if (/\/v2\/shipments\/([^/]+)\/buy$/.test(u)) {
        const buying = u.split("/").slice(-2, -1)[0];
        if (opts.failBuyFor === buying) {
          return new Response(JSON.stringify({ error: { message: "rate is no longer purchasable", code: "RATE_UNAVAILABLE" } }), { status: 422 });
        }
        if (opts.onBuy) await opts.onBuy();
        return new Response(
          JSON.stringify({
            id: shipId,
            selected_rate: rates.find((r) => (r as { id: string }).id === JSON.parse(String(init?.body)).rate.id) ?? rates[0],
            postage_label: { label_url: "https://easypost.test/labels/l1.pdf" },
            tracker: { id: "trk_lp1" },
            tracking_code: "LP0001",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: "unexpected call", code: "UNEXPECTED" } }), { status: 404 });
    }) as typeof fetch;
    return { fetch, calls, bodies, shipId, buyCalls: () => calls.filter((c) => c.endsWith("/buy")).length };
  }

  function spyLog() {
    return vi.spyOn(console, "log").mockImplementation(() => {});
  }

  function securityLines(spy: ReturnType<typeof spyLog>, type: string): Record<string, unknown>[] {
    return spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(`"type":"${type}"`)).map((l) => JSON.parse(l));
  }

  /** Seeds a sold order + EasyPost key + fetch stub; returns what tests need. */
  async function seedSoldOrderWithLabels(rates: Array<Record<string, unknown>> = [RATE_DHL_EUR, RATE_USPS_EUR], opts: { onBuy?: () => Promise<void>; mode?: "stripe" | "off_platform"; item?: { weightGrams?: number; dimensionsMm?: string }; consent?: boolean } = {}) {
    const order = await seedOrder({ mode: opts.mode, ...(opts.mode === "stripe" ? { onboarded: true } : {}) });
    if (opts.mode === "stripe") {
      await applyTransition({ orderId: order.id, trigger: "stripe_payment", actor: { type: "stripe" }, sets: { payment_intent_id: "pi_lp" } });
    } else {
      await confirmPayment(order.id, sellerId);
      // Off_platform buyers must consent before the seller can see the address
      // (spec §1) — granted by default here; the consent test opts out.
      if (opts.consent !== false) await shareShippingAddress(order.id, buyerId);
    }
    if (opts.item?.weightGrams || opts.item?.dimensionsMm) {
      await db.query("UPDATE items SET weight_grams = $2, dimensions_mm = $3 WHERE id = $1", [
        order.item_id, opts.item?.weightGrams ?? null, opts.item?.dimensionsMm ?? null,
      ]);
    }
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const ep = easypostFetch(rates, { onBuy: opts.onBuy });
    const realFetch = globalThis.fetch;
    globalThis.fetch = ep.fetch;
    return { order, ep, restore: () => { globalThis.fetch = realFetch; } };
  }

  const BUY_INPUT = { fromAddress: FROM_ADDR, weightGrams: 800 };

  /** Shippo stub (THI-1827): quotes on POST /shipments, buys via
   *  GET /rates/{id} + POST /transactions. `bodies` captures each POST body.
   *  `txResponses` queues transaction outcomes in order: "error" = HTTP-level
   *  422 (ShippoError → ProviderError), "statusError" = HTTP 200 with
   *  transaction status ERROR — a synchronous refusal, nothing bought
   *  (ProviderError, code transaction_error, THI-1756 → §5.3 re-quote),
   *  "success" = bought label. */
  function shippoFetchStub(rate: Record<string, unknown>, opts: { shipId?: string; txResponses?: Array<"error" | "statusError" | "success"> } = {}) {
    const shipId = opts.shipId ?? `shp_${Math.random().toString(36).slice(2, 8)}`;
    const txQueue = [...(opts.txResponses ?? ["success"])];
    const calls: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${u}`);
      if (u.endsWith("/shipments") && method === "POST") {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ object_id: shipId, status: "SUCCESS", rates: [rate] }), { status: 200 });
      }
      if (/\/rates\/[^/]+$/.test(u) && method === "GET") {
        return new Response(JSON.stringify(rate), { status: 200 });
      }
      if (u.endsWith("/transactions") && method === "POST") {
        const outcome = txQueue.length > 0 ? txQueue.shift() : "success";
        if (outcome === "statusError") {
          // THI-1756: the request itself succeeded (HTTP 200); the transaction
          // records a synchronous refusal — nothing was bought.
          return new Response(
            JSON.stringify({ object_id: "tx_err", status: "ERROR", error: { message: "purchase refused", code: "purchase_refused" } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify(
            outcome === "error"
              ? { error: { message: "rate is no longer purchasable", code: "rate_unavailable" } } // HTTP-level → ShippoError (ProviderError) → §5.3 re-quote
              : { object_id: "tx_ok", status: "SUCCESS", label_url: "https://shippo.test/labels/l1.pdf", tracking_number: "LP0001" },
          ),
          { status: outcome === "error" ? 422 : 200 },
        );
      }
      throw new Error(`shippo stub: unhandled ${method} ${u}`);
    }) as typeof fetch;
    return { shipId, calls, bodies, fetch };
  }

  const SHIPPO_EUR_RATE = { object_id: "rate_eur_1", provider: "USPS", servicelevel: { name: "Priority" }, amount: "7.20", currency: "EUR" };

  function withShippoProvider(rate: Record<string, unknown> = SHIPPO_EUR_RATE, opts: { txResponses?: Array<"error" | "statusError" | "success"> } = {}) {
    process.env.SHIPPING_PROVIDER = "shippo";
    process.env.SHIPPO_API_KEY = "shippo_test_KEY";
    const stub = shippoFetchStub(rate, opts);
    const realFetch = globalThis.fetch;
    globalThis.fetch = stub.fetch;
    return {
      stub,
      restore: () => {
        globalThis.fetch = realFetch;
        delete process.env.SHIPPING_PROVIDER;
        delete process.env.SHIPPO_API_KEY;
      },
    };
  }

  it("buy_shipping_label: sold → label_issued with persisted tracker + label snapshot (stripe address visible from sold)", async () => {
    const { order, ep, restore } = await seedSoldOrderWithLabels(undefined, { mode: "stripe" });
    try {
      const result = await buyShippingLabel(order.id, sellerId, BUY_INPUT);
      expect(result.order.status).toBe("label_issued");
      expect(result.order.carrier).toBe("DHLExpress"); // cheapest of the two
      expect(result.order.tracking_code).toBe("LP0001");
      expect(result.order.tracker_id).toBe("trk_lp1");
      expect(result.order.label_url).toBe("https://easypost.test/labels/l1.pdf");
      expect(result.label.cost).toBe("EUR 9.90");
      const snap = result.order.label_purchase as Record<string, unknown>;
      expect(snap.shipment_id).toBe(ep.shipId);
      expect(snap.rate_id).toBe("rate_dhl_eur");
      expect(snap.cost_cents).toBe(990);
      expect(snap.currency).toBe("EUR");
      expect(String(snap.bought_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const quota = await db.query<{ used: number }>("SELECT used FROM seller_label_quota WHERE seller_id = $1", [sellerId]);
      expect(quota.rows[0].used).toBe(1);
      const evt = await db.query("SELECT to_status FROM order_events WHERE order_id = $1 AND event_type = 'transition' AND to_status = 'label_issued'", [order.id]);
      expect(evt.rows[0].to_status).toBe("label_issued");
      expect(ep.buyCalls()).toBe(1);
    } finally {
      restore();
    }
  });

  it("parcel defaults come from the listing (weight_grams + dimensions_mm) when the input omits them", async () => {
    const { order, restore } = await seedSoldOrderWithLabels(undefined, { item: { weightGrams: 800, dimensionsMm: "300x200x150" } });
    try {
      const result = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR });
      expect(result.order.status).toBe("label_issued");
    } finally {
      restore();
    }
  });

  it("sender info (THI-1827): legacy path — verified seller email + env-default phone ride on the Shippo from_address", async () => {
    const { order, restore } = await seedSoldOrderWithLabels(undefined, { mode: "stripe" });
    // Seeds create sellers with an email but no verification timestamp.
    await db.query("UPDATE sellers SET email_verified_at = now() WHERE id = $1", [sellerId]);
    process.env.SHIPPING_SENDER_PHONE = "+39 02 9999";
    const sp = withShippoProvider();
    try {
      const result = await buyShippingLabel(order.id, sellerId, BUY_INPUT);
      expect(result.order.status).toBe("label_issued");
      const body = sp.stub.bodies[0] as { address_from: Record<string, unknown> };
      const seller = await db.query<{ email: string }>("SELECT email FROM sellers WHERE id = $1", [sellerId]);
      expect(body.address_from.email).toBe(seller.rows[0].email); // the seller's verified account email
      expect(body.address_from.phone).toBe("+39 02 9999"); // the deployment default
    } finally {
      sp.restore();
      restore();
    }
  });

  it("sender info (THI-1827): unverified seller email is never sent — env defaults fill only what they can", async () => {
    const { order, restore } = await seedSoldOrderWithLabels(undefined, { mode: "stripe" });
    process.env.SHIPPING_SENDER_PHONE = "+39 02 9999";
    const sp = withShippoProvider();
    try {
      await buyShippingLabel(order.id, sellerId, BUY_INPUT);
      const body = sp.stub.bodies[0] as { address_from: Record<string, unknown> };
      expect(body.address_from).not.toHaveProperty("email"); // seeded email exists but is unverified
      expect(body.address_from.phone).toBe("+39 02 9999");
    } finally {
      sp.restore();
      restore();
    }
  });

  it("no usable weight → weight_required (listing has none, input has none)", async () => {
    const { order, ep, restore } = await seedSoldOrderWithLabels();
    try {
      const err = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR }).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("weight_required");
      expect(ep.calls).toHaveLength(0); // nothing quoted
    } finally {
      restore();
    }
  });

  it("by default sells no label the buyer did not pay for: refused before any provider call", async () => {
    delete process.env.LABEL_ALLOW_OPERATOR_FUNDED;
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    await shareShippingAddress(order.id, buyerId);
    const providerFetch = vi.fn();
    vi.stubGlobal("fetch", providerFetch);
    try {
      const err = await buyShippingLabel(order.id, sellerId, {
        fromAddress: { name: "S", line1: "2 St", city: "C", postalCode: "00", country: "IT" },
        weightGrams: 500,
      }).catch((e: unknown) => e);
      expect((err as OrderFlowError).code).toBe("label_not_paid_by_buyer");
      expect(providerFetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("degraded mode (no EASYPOST_API_KEY): easypost_not_configured, order stays sold, quota untouched", async () => {
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    await shareShippingAddress(order.id, buyerId);
    const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
    expect((err as OrderFlowError).code).toBe("easypost_not_configured");
    const still = await db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [order.id]);
    expect(still.rows[0].status).toBe("sold");
    const quota = await db.query("SELECT count(*)::int AS c FROM seller_label_quota");
    expect(quota.rows[0].c).toBe(0);
  });

  it("off_platform without consent: error names share_shipping_address; after consent the purchase proceeds", async () => {
    const { order, ep, restore } = await seedSoldOrderWithLabels(undefined, { consent: false });
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("shipping_address_not_shared");
      expect((err as OrderFlowError).message).toContain("share_shipping_address");
      expect(ep.calls).toHaveLength(0);
      await shareShippingAddress(order.id, buyerId);
      const result = await buyShippingLabel(order.id, sellerId, BUY_INPUT);
      expect(result.order.status).toBe("label_issued");
    } finally {
      restore();
    }
  });

  it("A1 per-label cap: rate above LABEL_MAX_COST_CENTS → label_cost_exceeds_cap, no /buy issued, no quota consumed", async () => {
    process.env.LABEL_MAX_COST_CENTS = "500";
    const { order, ep, restore } = await seedSoldOrderWithLabels();
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_cost_exceeds_cap");
      expect((err as OrderFlowError).message).toContain("LABEL_MAX_COST_CENTS=500");
      expect(ep.buyCalls()).toBe(0); // the cap runs before the spend call
      const quota = await db.query("SELECT count(*)::int AS c FROM seller_label_quota");
      expect(quota.rows[0].c).toBe(0);
    } finally {
      restore();
    }
  });

  it("A2 budget: today's persisted spend + rate over budget → label_budget_exceeded + security event; no /buy", async () => {
    const spy = spyLog();
    const { order, ep, restore } = await seedSoldOrderWithLabels();
    const s1 = sellerId; // seedOrder below rotates the harness seller — pin it
    // Another order already bought 19 500 cents of labels today.
    const other = await seedOrder();
    await confirmPayment(other.id, sellerId);
    await db.query(`UPDATE orders SET label_purchase = $2 WHERE id = $1`, [
      other.id, JSON.stringify({ shipment_id: "shp_x", rate_id: "r", carrier: "X", service: "S", cost_cents: 19500, currency: "EUR", bought_at: new Date().toISOString() }),
    ]);
    try {
      const err = await buyShippingLabel(order.id, s1, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_budget_exceeded");
      expect(ep.buyCalls()).toBe(0);
      const events = securityLines(spy, "label_budget_exceeded");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ cost_cents: 990, daily_total_cents: 19500, budget_cents: 20000 });
      expect(events[0].sellerId).toBe(s1);
    } finally {
      spy.mockRestore();
      restore();
    }
  });

  it("A2 day aggregation counts only the current UTC day: yesterday's spend does not refuse today", async () => {
    const yesterday = new Date(Date.now() - 24 * 3600_000 - 60_000).toISOString();
    const { order, restore } = await seedSoldOrderWithLabels();
    const s1 = sellerId;
    const other = await seedOrder();
    await confirmPayment(other.id, sellerId);
    await db.query(`UPDATE orders SET label_purchase = $2 WHERE id = $1`, [
      other.id, JSON.stringify({ shipment_id: "shp_y", rate_id: "r", carrier: "X", service: "S", cost_cents: 19500, currency: "EUR", bought_at: yesterday }),
    ]);
    try {
      const result = await buyShippingLabel(order.id, s1, BUY_INPUT);
      expect(result.order.status).toBe("label_issued");
    } finally {
      restore();
    }
  });

  it("A2 kill switch: LABEL_DAILY_BUDGET_CENTS=0 refuses every purchase (event emitted) while tracker-only flows stay green", async () => {
    process.env.LABEL_DAILY_BUDGET_CENTS = "0";
    const spy = spyLog();
    const { order, ep, restore } = await seedSoldOrderWithLabels();
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_budget_exceeded");
      expect((err as OrderFlowError).message).toContain("disabled");
      expect(ep.buyCalls()).toBe(0);
      expect(securityLines(spy, "label_budget_exceeded")[0].budget_cents).toBe(0);
      // tracker-only flow unchanged on the same deployment:
      const other = await seedOrder();
      await confirmPayment(other.id, sellerId);
      const tracked = await recordTracking(other.id, sellerId, { carrier: "DHL", trackingCode: "KS0" });
      expect(tracked.order.status).toBe("label_issued");
    } finally {
      spy.mockRestore();
      restore();
    }
  });

  // --- THI-2459: test-mode non-EUR flat-label allowance (LABEL_NON_EUR_CURRENCIES) ---

  function cleanupNonEur() {
    delete process.env.LABEL_NON_EUR_CURRENCIES;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.LABEL_MAX_COST_CENTS;
  }

  it("default stays EUR-only: GBP-only shipment → label_no_rate, no /buy (behavior byte-identical when the allowlist is unset)", async () => {
    const { order, ep, restore } = await seedSoldOrderWithLabels([RATE_HERMES_GBP]);
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_no_rate");
      expect((err as OrderFlowError).message).toContain("account currency (EUR)");
      expect(ep.buyCalls()).toBe(0);
    } finally {
      cleanupNonEur();
      restore();
    }
  });

  it("allowlist + Stripe test mode: GBP-only shipment buys the GBP rate; the A2 EUR ledger stays EUR-only", async () => {
    process.env.LABEL_NON_EUR_CURRENCIES = "GBP";
    const { order, ep, restore } = await seedSoldOrderWithLabels([RATE_HERMES_GBP]);
    const s1 = sellerId;
    // Two prior labels today: EUR 19000 (counts) + GBP 1600 (must NOT count —
    // unfiltered sum 19000+1600+285=20885 would refuse; filtered 19000+285 passes).
    const other = await seedOrder();
    await confirmPayment(other.id, sellerId); // harness rotates sellerId per seed
    await db.query(`UPDATE orders SET label_purchase = $2 WHERE id = $1`, [
      other.id, JSON.stringify({ shipment_id: "shp_eur", rate_id: "r", carrier: "X", service: "S", cost_cents: 19000, currency: "EUR", bought_at: new Date().toISOString() }),
    ]);
    const gbpSeed = await seedOrder();
    await confirmPayment(gbpSeed.id, sellerId);
    await db.query(`UPDATE orders SET label_purchase = $2 WHERE id = $1`, [
      gbpSeed.id, JSON.stringify({ shipment_id: "shp_gbp", rate_id: "r", carrier: "Hermes", service: "S", cost_cents: 1600, currency: "GBP", bought_at: new Date().toISOString() }),
    ]);
    // Set the test-mode key only after seeding — confirmPayment on off_platform
    // orders must run in the same env as the other tests.
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    try {
      const result = await buyShippingLabel(order.id, s1, BUY_INPUT);
      expect(result.order.status).toBe("label_issued");
      expect(result.label.cost).toBe("GBP 2.85"); // rate's own currency, £2.85
      expect(ep.buyCalls()).toBe(1);
    } finally {
      cleanupNonEur();
      restore();
    }
  });

  it("allowlist ignored when Stripe runs in live mode: the gate auto-closes, no /buy", async () => {
    process.env.LABEL_NON_EUR_CURRENCIES = "GBP";
    process.env.STRIPE_SECRET_KEY = "sk_live_k1";
    const { order, ep, restore } = await seedSoldOrderWithLabels([RATE_HERMES_GBP]);
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_no_rate");
      expect(ep.buyCalls()).toBe(0);
    } finally {
      cleanupNonEur();
      restore();
    }
  });

  it("EUR-preferred: with the allowlist on, an EUR rate still wins over an allowed GBP rate", async () => {
    process.env.LABEL_NON_EUR_CURRENCIES = "GBP";
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const { order, ep, restore } = await seedSoldOrderWithLabels([RATE_HERMES_GBP, RATE_DHL_EUR]);
    try {
      const result = await buyShippingLabel(order.id, sellerId, BUY_INPUT);
      expect(result.label.cost).toBe("EUR 9.90"); // DHL EUR, not £2.85 Hermes
    } finally {
      cleanupNonEur();
      restore();
    }
  });

  it("A1 cap applies in the rate's own minor units: LABEL_MAX_COST_CENTS=100 refuses £2.85", async () => {
    process.env.LABEL_NON_EUR_CURRENCIES = "GBP";
    process.env.LABEL_MAX_COST_CENTS = "100";
    const { order, ep, restore } = await seedSoldOrderWithLabels([RATE_HERMES_GBP]);
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_cost_exceeds_cap");
      expect((err as OrderFlowError).message).toContain("GBP 2.85");
      expect(ep.buyCalls()).toBe(0);
    } finally {
      cleanupNonEur();
      restore();
    }
  });

  it("quota wall: the 11th label of the day → rate_limited naming the reset time, no /buy", async () => {
    const { order, ep, restore } = await seedSoldOrderWithLabels();
    await db.query(
      `INSERT INTO seller_label_quota (seller_id, day, used) VALUES ($1, (now() AT TIME ZONE 'utc')::date, $2)`,
      [sellerId, MAX_LABELS_PER_SELLER_PER_DAY],
    );
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("rate_limited");
      expect((err as OrderFlowError).message).toMatch(/resets at \d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z/);
      expect(ep.buyCalls()).toBe(0);
    } finally {
      restore();
    }
  });

  it("cancel race: order leaves sold between buy and CAS → orphan alert fired, order untouched, error surfaces", async () => {
    const spy = spyLog();
    let racedOrderId = "";
    const { order, ep, restore } = await seedSoldOrderWithLabels(undefined, {
      onBuy: async () => {
        // The racing cancel wins while /buy is in flight.
        await db.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [racedOrderId]);
      },
    });
    racedOrderId = order.id;
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("invalid_transition");
      expect((err as OrderFlowError).message).toContain(ep.shipId);
      expect(ep.buyCalls()).toBe(1); // the label WAS bought…
      const events = securityLines(spy, "label_bought_orphan");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ order_id: order.id, shipment_id: ep.shipId });
      // …but nothing was persisted on the order:
      const row = await db.query<{ status: string; label_purchase: unknown; tracking_code: string | null }>(
        "SELECT status, label_purchase, tracking_code FROM orders WHERE id = $1", [order.id]);
      expect(row.rows[0].status).toBe("cancelled");
      expect(row.rows[0].label_purchase).toBeNull();
      expect(row.rows[0].tracking_code).toBeNull();
    } finally {
      spy.mockRestore();
      restore();
    }
  });

  it("currency selection: non-base-currency rates are skipped (USD cheapest ignored); all-USD → label_no_rate", async () => {
    const usdCheap = { id: "rate_usd", carrier: "USPS", service: "Priority", rate: "1.00", currency: "USD" };
    const { order, restore } = await seedSoldOrderWithLabels([usdCheap, RATE_DHL_EUR]);
    try {
      const result = await buyShippingLabel(order.id, sellerId, BUY_INPUT);
      expect((result.order.label_purchase as Record<string, unknown>).cost_cents).toBe(990); // the EUR one
    } finally {
      restore();
    }
    const onlyUsd = [usdCheap];
    const second = await seedSoldOrderWithLabels(onlyUsd);
    try {
      const err = await buyShippingLabel(second.order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_no_rate");
    } finally {
      second.restore();
    }
  });

  it("carrier preference: cheapest matching rate wins; a matching-nothing preference errors", async () => {
    const { order, restore } = await seedSoldOrderWithLabels();
    try {
      const result = await buyShippingLabel(order.id, sellerId, { ...BUY_INPUT, carrierPreference: "USPS" });
      expect((result.order.label_purchase as Record<string, unknown>).rate_id).toBe("rate_usps_eur");
    } finally {
      restore();
    }
    const fresh = await seedSoldOrderWithLabels();
    try {
      const err = await buyShippingLabel(fresh.order.id, sellerId, { ...BUY_INPUT, carrierPreference: "FedEx" }).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_no_rate");
      expect((err as OrderFlowError).message).toContain("FedEx");
    } finally {
      fresh.restore();
    }
  });

  it("idempotent re-call on label_issued returns the stored label — no second purchase", async () => {
    const { order, ep, restore } = await seedSoldOrderWithLabels();
    try {
      const first = await buyShippingLabel(order.id, sellerId, BUY_INPUT);
      const again = await buyShippingLabel(order.id, sellerId, { ...BUY_INPUT, weightGrams: 900 });
      expect(ep.buyCalls()).toBe(1);
      expect(again.order.status).toBe("label_issued");
      expect(again.label.cost).toBe(first.label.cost);
      expect(again.label.tracking_code).toBe("LP0001");
      expect(again.note).toContain("already purchased");
      const quota = await db.query<{ used: number }>("SELECT used FROM seller_label_quota WHERE seller_id = $1", [sellerId]);
      expect(quota.rows[0].used).toBe(1);
    } finally {
      restore();
    }
  });

  it("label_issued via record_tracking (no purchase) → error directing to the record_tracking correction path", async () => {
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "MAN1" });
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const realFetch = globalThis.fetch;
    globalThis.fetch = easypostFetch([RATE_DHL_EUR]).fetch;
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      expect((err as OrderFlowError).code).toBe("label_already_issued");
      expect((err as OrderFlowError).message).toContain("record_tracking");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("guards: pickup → fulfillment_mismatch; pending → invalid_transition; buyer caller → not_found", async () => {
    const pickup = await seedOrder({ tier: "local" });
    await confirmPayment(pickup.id, sellerId);
    const pickupErr = await buyShippingLabel(pickup.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
    expect((pickupErr as OrderFlowError).code).toBe("fulfillment_mismatch");

    const pending = await seedOrder();
    const pendingErr = await buyShippingLabel(pending.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
    expect((pendingErr as OrderFlowError).code).toBe("invalid_transition");

    const sold = await seedOrder();
    await confirmPayment(sold.id, sellerId);
    const buyerErr = await buyShippingLabel(sold.id, buyerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
    expect((buyerErr as OrderFlowError).code).toBe("not_found");
  });

  it("tool surface: six tools registered, anonymous callers get unauthorized", async () => {
    const registered: string[] = [];
    const fakeServer = {
      registerTool: (name: string) => registered.push(name),
    };
    registerTools(fakeServer as never, { seller: null });
    for (const t of ["record_tracking", "buy_shipping_label", "confirm_payment", "confirm_receipt", "open_dispute", "release_funds"]) {
      expect(registered).toContain(t);
    }
    const { PROTECTED_TOOLS } = await import("../src/tools.js");
    for (const t of ["record_tracking", "buy_shipping_label", "confirm_payment", "confirm_receipt", "open_dispute", "release_funds"]) {
      expect(PROTECTED_TOOLS.has(t)).toBe(true);
    }
  });

  it("buy_shipping_label tool: seller-only surface, F16-strict address, degraded mode surfaces easypost_not_configured", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = easypostFetch([]).fetch; // would quote — must never be reached
    const anon = captureTools(null);
    const anonCall = await call(anon, "buy_shipping_label", {
      order_id: "33333333-3333-4333-8333-333333333333",
      from_address: { name: "S", line1: "1 Main St", city: "Milan", postal_code: "20122", country: "IT" },
    });
    expect(anonCall.isError).toBe(true);
    expect(anonCall.body.code).toBe("unauthorized");
    globalThis.fetch = realFetch;

    // F16 parity: the from_address rejects unknown keys; schema mirrors the buyer's.
    const schema = z.object(captureTools(null).get("buy_shipping_label")!.config.inputSchema);
    const good = { order_id: "33333333-3333-4333-8333-333333333333", from_address: { name: "S", line1: "1 Main St", city: "Milan", postal_code: "20122", country: "IT" } };
    expect(schema.safeParse(good).success).toBe(true);
    expect(schema.safeParse({ ...good, from_address: { ...good.from_address, phone: "+39 333 1112223" } }).success).toBe(true);
    for (const evil of [
      { ...good, from_address: { ...good.from_address, extra: "no" } },
      { ...good, weight_grams: 0 },
      { ...good, weight_grams: 100.5 },
      { ...good, dimensions_mm: { length: 10, width: 10 } },
      { ...good, from_address: { ...good.from_address, country: "ITA" } },
    ]) {
      expect(schema.safeParse(evil).success, JSON.stringify(evil)).toBe(false);
    }

    // Degraded deployment (no EASYPOST_API_KEY): the tool surfaces the
    // service's degraded error, not a generic failure.
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    await shareShippingAddress(order.id, buyerId);
    const authed = captureTools({ id: sellerId } as never);
    const degraded = await call(authed, "buy_shipping_label", {
      order_id: order.id,
      from_address: { name: "S", line1: "1 Main St", city: "Milan", postal_code: "20122", country: "IT" },
      weight_grams: 800,
    });
    expect(degraded.isError).toBe(true);
    expect(degraded.body.code).toBe("easypost_not_configured");
    expect(String(degraded.body.error)).toContain("record_tracking");
  });

  // THI-953 regression: the MCP handler used to pass the snake_case
  // from_address straight through as EasyPostAddressInput, so toWireAddress
  // read a.postalCode (camelCase) and the live quote went out with
  // zip: undefined — every real label purchase failed with easypost_error.
  // Assert the exact wire body built from the handler's snake_case args.
  it("buy_shipping_label tool maps snake_case from_address onto the wire body: from_address.zip equals the caller's postal_code (THI-953)", async () => {
    const { order, ep, restore } = await seedSoldOrderWithLabels(undefined, { mode: "stripe" });
    try {
      const tools = captureTools({ id: sellerId } as never);
      const res = await call(tools, "buy_shipping_label", {
        order_id: order.id,
        from_address: { name: "Seller", line1: "Corso Buenos Aires 2", line2: "Int 4", city: "Milan", postal_code: "20122", country: "IT", phone: "+39 333 1112223" },
        weight_grams: 800,
      });
      expect(res.isError).toBe(false);
      const quote = ep.bodies[0] as { shipment: { from_address: Record<string, unknown> } };
      expect(quote.shipment.from_address.zip).toBe("20122");
      expect(quote.shipment.from_address.name).toBe("Seller");
      expect(quote.shipment.from_address.street1).toBe("Corso Buenos Aires 2");
      expect(quote.shipment.from_address.street2).toBe("Int 4");
      expect(quote.shipment.from_address.city).toBe("Milan");
      expect(quote.shipment.from_address.country).toBe("IT");
      expect(quote.shipment.from_address.phone).toBe("+39 333 1112223");
    } finally {
      restore();
    }
  });

  // -------------------------------------------------------------------------
  // Buyer-paid shipping quote mode (spec docs/specs/buyer-paid-shipping.md
  // §5/§6, PR 4). The seed walks a stripe order to sold, then arms a paid
  // label_quote snapshot (destination == shipping_address, 733c line).
  // -------------------------------------------------------------------------

  const BUYER_ADDR_SNAPSHOT = { name: "B", line1: "1 St", city: "C", postal_code: "20100", country: "IT" };

  async function seedQuoteModeSoldOrder(opts: { quoteAmountCents?: number; originEmail?: string } = {}) {
    const order = await seedOrder({ mode: "stripe", onboarded: true });
    await db.query("UPDATE items SET weight_grams = 800, dimensions_mm = '300x200x150' WHERE id = $1", [order.item_id]);
    await applyTransition({ orderId: order.id, trigger: "stripe_payment", actor: { type: "stripe" }, sets: { payment_intent_id: `pi_q${n}` } });
    await db.query("UPDATE orders SET shipping_address = $2::jsonb, shipping_price_cents = 0, label_quote = $3::jsonb WHERE id = $1", [
      order.id,
      JSON.stringify({ ...BUYER_ADDR_SNAPSHOT, phone: "+39 333 000111" }),
      JSON.stringify({
        shipment_id: "shp_paid", rate_id: "rate_paid", carrier: "DHLExpress", service: "ExpressWorldwide",
        amount_cents: opts.quoteAmountCents ?? 733, currency: "EUR", weight_grams: 800, dimensions_mm: "300x200x150",
        origin: {
          name: "Seller", line1: "Corso Buenos Aires 2", city: "Milan", postal_code: "20122", country: "IT",
          ...(opts.originEmail ? { email: opts.originEmail } : {}),
        },
        destination: BUYER_ADDR_SNAPSHOT, quoted_at: "2026-11-18T00:00:00Z",
      }),
    ]);
    return order;
  }

  /** The paid rate's /buy payload — what path A should return. */
  const PAID_RATE = { id: "rate_paid", carrier: "DHLExpress", service: "ExpressWorldwide", rate: "7.33", currency: "EUR" };

  /** Stripe fake with refund capture (§6 labelrefund tests). */
  function stripeWithRefunds(refundImpl?: () => Promise<unknown>) {
    const refunds: Array<{ amount?: number; idempotencyKey?: string }> = [];
    const client = {
      checkout: { sessions: { create: async () => ({ id: `cs_q${Math.random().toString(36).slice(2, 8)}`, url: "https://pay.test/q" }) } },
      refunds: {
        create: async (a: { amount?: number }, o: { idempotencyKey?: string }) => {
          refunds.push({ amount: a.amount, idempotencyKey: o.idempotencyKey });
          if (refundImpl) return refundImpl();
          return { id: `re_line_${refunds.length}` };
        },
      },
    } as unknown as Stripe;
    return { client, refunds };
  }

  it("§5 quote mode: buys the exact paid rate — no re-quote, snapshot funded_by buyer_quote", async () => {
    const order = await seedQuoteModeSoldOrder();
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const ep = easypostFetch([PAID_RATE], { shipId: "shp_paid" });
    const realFetch = globalThis.fetch;
    globalThis.fetch = ep.fetch;
    try {
      const result = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR });
      expect(result.order.status).toBe("label_issued");
      expect(result.label.cost).toBe("EUR 7.33");
      const snap = result.order.label_purchase as Record<string, unknown>;
      expect(snap.funded_by).toBe("buyer_quote");
      expect(snap.shipment_id).toBe("shp_paid");
      expect(snap.rate_id).toBe("rate_paid");
      expect(snap.cost_cents).toBe(733);
      expect(ep.calls.filter((c) => c.endsWith("/v2/shipments"))).toHaveLength(0); // no re-quote POST (the /buy URL also contains /v2/shipments)
      expect(ep.calls.filter((c) => c.endsWith("/buy"))).toHaveLength(1); // the single /buy
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("§5.3 re-quote: paid rate no longer purchasable → snapshot-only re-quote, cheaper rate bought, label_requoted event", async () => {
    const order = await seedQuoteModeSoldOrder();
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const requotedRates = [{ id: "rate_new", carrier: "USPS", service: "Priority", rate: "7.00", currency: "EUR" }];
    const ep = easypostFetch(requotedRates, { failBuyFor: "shp_paid" });
    const realFetch = globalThis.fetch;
    globalThis.fetch = ep.fetch;
    try {
      const result = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR });
      expect(result.order.status).toBe("label_issued");
      expect(result.label.cost).toBe("EUR 7.00");
      const snap = result.order.label_purchase as Record<string, unknown>;
      expect(snap.funded_by).toBe("buyer_quote");
      // The re-quote was built solely from the snapshot: origin/destination
      // reversed roles of the quote, never re-resolved account data.
      const body = ep.bodies[0] as { shipment: { to_address: Record<string, unknown>; from_address: Record<string, unknown> } };
      expect(body.shipment.to_address.street1).toBe("1 St");
      expect(body.shipment.from_address.street1).toBe("Corso Buenos Aires 2");
      const evt = await db.query("SELECT payload FROM order_events WHERE order_id = $1 AND event_type = 'label_requoted'", [order.id]);
      expect(evt.rows).toHaveLength(1);
      const payload = evt.rows[0].payload as Record<string, unknown>;
      expect(payload.amount_cents).toBe(700);
      expect(payload.paid_amount_cents).toBe(733);
      expect(payload).not.toHaveProperty("destination"); // ids + amounts only, no PII
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("§5.3 re-quote sender info (THI-1827): snapshot origin.email + env phone ride on the re-quote from_address", async () => {
    const order = await seedQuoteModeSoldOrder({ originEmail: "seller@t.dev" });
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    process.env.SHIPPING_SENDER_PHONE = "+39 02 9999";
    const sp = withShippoProvider(undefined, { txResponses: ["error", "success"] });
    try {
      const result = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR });
      expect(result.order.status).toBe("label_issued");
      // First POST /shipments = the re-quote, built solely from the snapshot:
      // origin email comes from the quote snapshot, never from a live account
      // re-read (§5.3 rule). (The paid /transactions attempt posts no shipment.)
      expect(sp.stub.bodies).toHaveLength(1);
      const body = sp.stub.bodies[0] as { address_from: Record<string, unknown> };
      expect(body.address_from.email).toBe("seller@t.dev");
      expect(body.address_from.phone).toBe("+39 02 9999");
    } finally {
      sp.restore();
    }
  });

  it("§5.3 re-quote via Shippo transaction-ERROR (THI-1756): status ERROR on a 200 = nothing bought → snapshot-only re-quote, label_requoted, buyer_quote", async () => {
    const order = await seedQuoteModeSoldOrder();
    const cheaper = { object_id: "rate_new", provider: "USPS", servicelevel: { name: "Priority" }, amount: "7.00", currency: "EUR" };
    const sp = withShippoProvider(cheaper, { txResponses: ["statusError", "success"] });
    try {
      const result = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR });
      expect(result.order.status).toBe("label_issued");
      expect(result.label.cost).toBe("EUR 7.00"); // the cheaper EUR re-quote was bought
      const snap = result.order.label_purchase as Record<string, unknown>;
      expect(snap.funded_by).toBe("buyer_quote");
      // Exactly one shipment POST (the paid /transactions attempt posts none):
      // the re-quote built solely from the snapshot — origin/destination of
      // the quote, never re-resolved account data.
      expect(sp.stub.bodies).toHaveLength(1);
      const body = sp.stub.bodies[0] as { address_to: Record<string, unknown>; address_from: Record<string, unknown> };
      expect(body.address_to.city).toBe("C"); // snapshot destination
      expect(body.address_from.street1).toBe("Corso Buenos Aires 2"); // snapshot origin
      const evt = await db.query("SELECT payload FROM order_events WHERE order_id = $1 AND event_type = 'label_requoted'", [order.id]);
      expect(evt.rows).toHaveLength(1);
      const payload = evt.rows[0].payload as Record<string, unknown>;
      expect(payload.amount_cents).toBe(700);
      expect(payload.paid_amount_cents).toBe(733);
    } finally {
      sp.restore();
    }
  });

  it("§5.3 Shippo fallback buy also transaction-ERRORs (THI-1756): terminal shippo_error, no second fallback attempt", async () => {
    const order = await seedQuoteModeSoldOrder();
    const sp = withShippoProvider(undefined, { txResponses: ["statusError", "statusError"] });
    try {
      const err = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR }).catch((e: unknown) => e as OrderFlowError);
      expect(err.code).toBe("shippo_error");
      expect(err.message).toContain("refused the label purchase");
      expect(err.message).toContain("transaction status ERROR");
      // One re-quote shipment POST, exactly two /transactions attempts — no
      // third buy: a transaction-ERROR fallback fails the purchase terminally.
      expect(sp.stub.bodies).toHaveLength(1);
      expect(sp.stub.calls.filter((c) => c.endsWith("/transactions"))).toHaveLength(2);
      const still = await db.query<{ status: string; quota: number }>(
        "SELECT o.status, (SELECT COALESCE(SUM(used), 0) FROM seller_label_quota) AS quota FROM orders o WHERE o.id = $1", [order.id]);
      expect(still.rows[0].status).toBe("sold"); // no label, buyer's paid line intact (§6 refund applies)
      expect(Number(still.rows[0].quota)).toBe(2); // path A + re-quote guards each burned a slot (fail-closed); nothing bought
    } finally {
      sp.restore();
    }
  });

  it("operator-funded Shippo buy transaction-ERROR (THI-1756): terminal provider error, no re-quote — the reclassification must not add one", async () => {
    const { order, restore } = await seedSoldOrderWithLabels(undefined, { mode: "stripe" });
    const sp = withShippoProvider(undefined, { txResponses: ["statusError"] });
    try {
      const err = await buyShippingLabel(order.id, sellerId, BUY_INPUT).catch((e: unknown) => e as OrderFlowError);
      // The unchanged operator-funded catch wraps the refusal into a terminal
      // provider error. Its code is the pre-interface "easypost_error"
      // hardcode (not the spec's {provider}_error scheme) — left byte-identical
      // per THI-2128 scope; provider-aware codes live on the quote-mode paths.
      expect(err.code).toBe("easypost_error");
      expect(err.message).toContain("Shippo refused the label purchase");
      expect(err.message).toContain("transaction status ERROR");
      // Exactly one quote shipment POST and one buy attempt — no re-quote in
      // operator-funded mode (a refusal here never re-quotes).
      expect(sp.stub.bodies).toHaveLength(1);
      expect(sp.stub.calls.filter((c) => c.endsWith("/transactions"))).toHaveLength(1);
      const still = await db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [order.id]);
      expect(still.rows[0].status).toBe("sold");
    } finally {
      sp.restore();
      restore();
    }
  });

  it("§5.4 rate-up rule: live cheapest rate above the paid amount → label_rate_exceeded, no /buy, no quota", async () => {
    const order = await seedQuoteModeSoldOrder();
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const ep = easypostFetch([{ id: "rate_hi", carrier: "DHLExpress", service: "ExpressWorldwide", rate: "9.00", currency: "EUR" }], { failBuyFor: "shp_paid" });
    const realFetch = globalThis.fetch;
    globalThis.fetch = ep.fetch;
    try {
      const err = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR }).catch((e: unknown) => e as OrderFlowError);
      expect(err.code).toBe("label_rate_exceeded");
      expect(err.message).toContain("record_tracking");
      expect(ep.calls.filter((c) => c.endsWith("/buy") && !c.includes("shp_paid"))).toHaveLength(0); // the re-quote was never bought
      const still = await db.query<{ status: string; quota: number }>(
        "SELECT o.status, (SELECT COALESCE(SUM(used), 0) FROM seller_label_quota) AS quota FROM orders o WHERE o.id = $1", [order.id]);
      expect(still.rows[0].status).toBe("sold");
      expect(Number(still.rows[0].quota)).toBe(1); // path A burned one slot (fail-closed); the re-quote bought nothing
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("§5.3 destination invariant: mutated shipping address → label_destination_mismatch, no EasyPost call at all", async () => {
    const order = await seedQuoteModeSoldOrder();
    await db.query(`UPDATE orders SET shipping_address = jsonb_set(shipping_address, '{city}', $j$"Elsewhere"$j$) WHERE id = $1`, [order.id]);
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const ep = easypostFetch([PAID_RATE], { shipId: "shp_paid" });
    const realFetch = globalThis.fetch;
    globalThis.fetch = ep.fetch;
    try {
      const err = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR }).catch((e: unknown) => e as OrderFlowError);
      expect(err.code).toBe("label_destination_mismatch");
      expect(ep.calls).toHaveLength(0); // refused before any provider call
      const still = await db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [order.id]);
      expect(still.rows[0].status).toBe("sold");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("§5.5 quote-mode guard: actual rate above the cap → label_cost_exceeds_cap with the §6 remedy set", async () => {
    const order = await seedQuoteModeSoldOrder({ quoteAmountCents: 5000 });
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    process.env.LABEL_MAX_COST_CENTS = "3000";
    const ep = easypostFetch([{ id: "rate_paid", carrier: "DHLExpress", service: "X", rate: "50.00", currency: "EUR" }], { shipId: "shp_paid" });
    const realFetch = globalThis.fetch;
    globalThis.fetch = ep.fetch;
    try {
      const err = await buyShippingLabel(order.id, sellerId, { fromAddress: FROM_ADDR }).catch((e: unknown) => e as OrderFlowError);
      expect(err.code).toBe("label_cost_exceeds_cap");
      expect(err.message).toContain("cancel the order for a full refund"); // §5.5 remedies verbatim
      expect(ep.calls.filter((c) => c.endsWith("/buy"))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.LABEL_MAX_COST_CENTS;
    }
  });

  it("§6 unused-quote refund: own-label record_tracking refunds the paid line immediately under labelrefund:{order_id}", async () => {
    const order = await seedQuoteModeSoldOrder();
    const { client, refunds } = stripeWithRefunds();
    setStripeForTests(client);
    const result = await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "OWN1" });
    expect(result.order.status).toBe("label_issued");
    expect(result.note).toContain("refunded");
    expect(refunds).toEqual([{ amount: 733, idempotencyKey: `labelrefund:${order.id}` }]);
    const row = await db.query<{ line_refund_id: string | null }>("SELECT label_quote->>'line_refund_id' AS line_refund_id FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].line_refund_id).toMatch(/^re_line_/);
    const evt = await db.query("SELECT 1 FROM order_events WHERE order_id = $1 AND event_type = 'label_line_refunded'", [order.id]);
    expect(evt.rows).toHaveLength(1);
    // A #23 correction afterwards never refunds again.
    await recordTracking(order.id, sellerId, { carrier: "UPS", trackingCode: "OWN2" });
    expect(refunds).toHaveLength(1);
  });

  it("§6 sweep rule 10: a stuck label-line refund is retried, and full-refund states are never candidates", async () => {
    const stuck = await seedQuoteModeSoldOrder();
    const broken = stripeWithRefunds(async () => { throw new Error("stripe down"); });
    setStripeForTests(broken.client);
    const tracked = await recordTracking(stuck.id, sellerId, { carrier: "DHL", trackingCode: "SW1" });
    expect(tracked.order.status).toBe("label_issued");
    expect(tracked.note).toContain("retried automatically");
    // A refunded order (own label, line already settled via a full refund at
    // cancel) must never be picked up: its refund already included the line.
    const settled = await seedQuoteModeSoldOrder();
    await applyTransition({ orderId: settled.id, trigger: "record_tracking", actor: { type: "seller", id: sellerId }, sets: { carrier: "DHL", tracking_code: "SET1" } });
    await applyTransition({ orderId: settled.id, trigger: "cancel_order", actor: { type: "buyer", id: buyerId } });
    // Fix Stripe and sweep: only the stuck order is a candidate.
    const fixed = stripeWithRefunds();
    setStripeForTests(fixed.client);
    const report = await runSweeps();
    expect(report["10-label-line-refund"].acted).toBe(1);
    expect(fixed.refunds).toEqual([{ amount: 733, idempotencyKey: `labelrefund:${stuck.id}` }]);
    const row = await db.query<{ line_refund_id: string | null }>("SELECT label_quote->>'line_refund_id' AS line_refund_id FROM orders WHERE id = $1", [stuck.id]);
    expect(row.rows[0].line_refund_id).toMatch(/^re_line_/);
    // Second pass: nothing left to do (dedupe by durable state).
    const again = await runSweeps();
    expect(again["10-label-line-refund"].acted).toBe(0);
  });

  // --- THI-2914 (fix F3, Security C4): bounded tracker-registration retry
  // (sweep rule 12) + note separator. The live failure: Shippo /tracks HTTP
  // 400 left tracking recorded with no tracker — no carrier events, so the
  // order stalls in label_issued forever.

  it("THI-2914 sweep rule 12: retries a failed tracker registration — tracker stored + tracker_registered event", async () => {
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 500 })) as typeof fetch; // inline attempt 1 fails
    const first = await recordTracking(order.id, sellerId, { carrier: "UPS", trackingCode: "RT1" });
    expect(first.order.tracker_id).toBeNull();
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ id: "trk_retry" }) })) as typeof fetch;
    try {
      const report = await runSweeps();
      expect(report["12-tracker-retry"].acted).toBe(1);
      const row = await db.query<{ tracker_id: string | null; status: string }>("SELECT tracker_id, status FROM orders WHERE id = $1", [order.id]);
      expect(row.rows[0].tracker_id).toBe("trk_retry");
      expect(row.rows[0].status).toBe("label_issued"); // no state change
      const evt = await db.query("SELECT payload FROM order_events WHERE order_id = $1 AND event_type = 'tracker_registered'", [order.id]);
      expect(evt.rowCount).toBe(1);
      expect(evt.rows[0].payload).toEqual({ carrier: "UPS", tracking_code: "RT1" });
      // Second pass: durable state (tracker_id set) — never re-selected.
      expect((await runSweeps())["12-tracker-retry"].acted).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it(`THI-2914: tracker-registration attempts are capped at ${MAX_TRACKER_REGISTRATION_ATTEMPTS} per tracking code (inline + sweep combined)`, async () => {
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls += 1; return { ok: false, status: 400 }; }) as typeof fetch;
    try {
      await recordTracking(order.id, sellerId, { carrier: "UPS", trackingCode: "BND1" }); // attempt 1 (inline)
      await runSweeps(); // attempt 2
      await runSweeps(); // attempt 3 — budget reached
      const afterBudget = calls;
      expect(afterBudget).toBe(3);
      await runSweeps(); // bound: no further provider calls, ever
      await runSweeps();
      expect(calls).toBe(afterBudget);
      const evt = await db.query("SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'tracker_registration_failed'", [order.id]);
      expect(evt.rows[0].c).toBe(MAX_TRACKER_REGISTRATION_ATTEMPTS);
      const last = await db.query("SELECT payload FROM order_events WHERE order_id = $1 AND event_type = 'tracker_registration_failed' ORDER BY created_at DESC LIMIT 1", [order.id]);
      expect(last.rows[0].payload).toMatchObject({ tracking_code: "BND1", attempt: 3, source: "sweep" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("THI-2914: a #23 correction to a new tracking code opens a fresh retry budget", async () => {
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls += 1; return { ok: false, status: 400 }; }) as typeof fetch;
    try {
      await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "OLD1" }); // OLD1 attempt 1
      await runSweeps(); // OLD1 attempt 2
      await runSweeps(); // OLD1 attempt 3 — OLD1 exhausted
      const exhausted = calls;
      await runSweeps();
      expect(calls).toBe(exhausted);
      const corrected = await recordTracking(order.id, sellerId, { carrier: "GLS", trackingCode: "NEW2" }); // NEW2 attempt 1 (inline, #23 correction)
      expect(corrected.order.tracking_code).toBe("NEW2");
      expect(corrected.order.tracker_id).toBeNull();
      await runSweeps(); // NEW2 attempt 2 — fresh budget, provider is called again
      expect(calls).toBe(exhausted + 2); // correction + one sweep retry
      const old1 = await db.query("SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'tracker_registration_failed' AND payload->>'tracking_code' = 'OLD1'", [order.id]);
      const new2 = await db.query("SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'tracker_registration_failed' AND payload->>'tracking_code' = 'NEW2'", [order.id]);
      expect(old1.rows[0].c).toBe(3);
      expect(new2.rows[0].c).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("THI-2914: the record_tracking note joins failure + outcome sentences with a separator (server-constructed strings only)", async () => {
    const order = await seedQuoteModeSoldOrder();
    const { client } = stripeWithRefunds();
    setStripeForTests(client);
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 400 })) as typeof fetch;
    try {
      const result = await recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "SEP1" });
      expect(result.note).toContain("retry with a corrected record_tracking call. Tracking recorded.");
      expect(result.note).not.toContain("call.Tracking");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("THI-2914 sweep rule 12: degraded (no provider key) — rule opens its bucket, no attempts, no events", async () => {
    const order = await seedOrder(); // no EASYPOST_API_KEY: record_tracking stores without automation
    await confirmPayment(order.id, sellerId);
    const stored = await recordTracking(order.id, sellerId, { carrier: "UPS", trackingCode: "DG1" });
    expect(stored.order.tracker_id).toBeNull();
    const report = await runSweeps();
    expect(report["12-tracker-retry"]).toEqual({ acted: 0, skipped: 0, errored: 0 });
    const evt = await db.query("SELECT 1 FROM order_events WHERE order_id = $1 AND event_type IN ('tracker_registration_failed','tracker_registered')", [order.id]);
    expect(evt.rowCount).toBe(0);
  });

  // --- THI-2941 (Security, PR #548 follow-up): provider-adapter error text
  // must never reach order_events.reason verbatim. A raw network-layer throw
  // (fetch TypeError) can embed the request URL and Authorization fragments —
  // the transport boundary (withBoundedProviderErrors, src/shipping/registry.ts)
  // normalizes ANY adapter throw to the canonical `${id} ${op} failed` shape
  // before both persistence sites (record_tracking inline + sweep rule 12)
  // store `(err as Error).message`. Regression: fails against pre-THI-2941
  // code, where the raw TypeError message was persisted as-is.
  it("THI-2941: raw adapter/network error text never reaches order_events.reason (inline + sweep rule 12)", async () => {
    process.env.EASYPOST_API_KEY = "EZTK_TEST_KEY";
    const order = await seedOrder();
    await confirmPayment(order.id, sellerId);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed: POST https://api.easypost.com/v2/trackers Authorization: Basic EZTK_SECRET_POISON");
    }) as typeof fetch;
    try {
      const stored = await recordTracking(order.id, sellerId, { carrier: "UPS", trackingCode: "SAN1" });
      expect(stored.order.tracker_id).toBeNull(); // degraded as before — only the reason text changed
      const q = () =>
        db.query<{ reason: string; payload: Record<string, unknown> }>(
          "SELECT reason, payload FROM order_events WHERE order_id = $1 AND event_type = 'tracker_registration_failed' ORDER BY created_at",
          [order.id],
        );
      let evts = await q();
      expect(evts.rowCount).toBe(1);
      expect(evts.rows[0].reason).toBe("easypost register_tracker failed");
      expect(evts.rows[0].reason).not.toContain("easypost.com");
      expect(evts.rows[0].reason).not.toContain("EZTK_SECRET_POISON");
      expect(evts.rows[0].payload).toMatchObject({ carrier: "UPS", tracking_code: "SAN1", source: "record_tracking" });

      await runSweeps(); // rule 12 retries through the same boundary
      evts = await q();
      expect(evts.rowCount).toBe(2);
      expect(evts.rows[1].reason).toBe("easypost register_tracker failed");
      expect(evts.rows[1].reason).not.toContain("EZTK_SECRET_POISON");
      expect(evts.rows[1].payload).toMatchObject({ tracking_code: "SAN1", attempt: 2, source: "sweep" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
