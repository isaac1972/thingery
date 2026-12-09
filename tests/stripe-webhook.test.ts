// Stripe webhook endpoint (spec THI-3 rev 2 §4.3/§5.4/§6.5; PR-6).
// HTTP-level against a real express app; signatures minted with the SDK's
// generateTestHeaderString. Postgres-backed.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Server } from "node:http";
import net from "node:net";
import pg from "pg";
import type Stripe from "stripe";
import StripeCtor from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setStripeForTests } from "../src/stripe.js";
import { pool } from "../src/db.js";
import { processStripeEvent, stripeWebhookRouter, stripeV2WebhookRouter, WebhookRejectError } from "../src/webhooks-stripe.js";
import { createOrder } from "../src/order-flow.js";
import { applyTransition, type OrderRow } from "../src/orders.js";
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

const SECRET = "whsec_test_secret";
const PREVIOUS = "whsec_old_secret";
// THI-1611 A1: the 'Connected accounts'-scoped endpoint has its own signing
// secret (and a rotation twin) — distinct values from the platform endpoint's.
const CONNECT_SECRET = "whsec_connect_secret";
const CONNECT_PREVIOUS = "whsec_connect_old_secret";
const stripe = new StripeCtor("sk_test_k1");

const n0 = Math.random().toString(36).slice(2, 8);

/** Fake Stripe client: real constructEvent (crypto), fake money calls.
 *  `reversalImpl` simulates transfer.createReversal failures (A2 race arm);
 *  `transfersImpl` (A3 tests) overrides the transfer recovery calls — default
 *  retrieve reports an unreversed transfer, createReversal succeeds. */
function fakeStripe(
  refundImpl?: () => unknown,
  reversalImpl?: () => unknown,
  transfersImpl?: { retrieve?: (id: string) => unknown; createReversal?: (id: string) => unknown },
): Stripe {
  return {
    webhooks: stripe.webhooks, // real verification
    checkout: {
      sessions: {
        create: async () => ({ id: `cs_${n0}`, url: `https://pay.test/${n0}` }),
        expire: async () => ({}),
        retrieve: async () => ({ payment_status: "unpaid" }),
      },
    },
    refunds: {
      create: async () => {
        if (refundImpl) await refundImpl();
        return { id: `re_${n0}` };
      },
    },
    charges: {
      // A2: a lost dispute auto-refunds the charge — the id rides on the charge
      retrieve: async () => ({ id: "ch_lost", refunds: { data: [{ id: `re_${n0}` }] } }),
    },
    transfers: {
      retrieve: async (id: string) =>
        transfersImpl?.retrieve ? transfersImpl.retrieve(id) : { id, amount_reversed: false },
      createReversal: async (id: string) => {
        if (reversalImpl) await reversalImpl();
        return transfersImpl?.createReversal ? transfersImpl.createReversal(id) : { id: "tr_reversal", amount: 10500 };
      },
    },
  } as unknown as Stripe;
}

function event(type: string, object: Record<string, unknown>, id = `evt_${Math.random().toString(36).slice(2, 10)}`): Stripe.Event {
  return {
    id, type, livemode: false, api_version: null, created: 1, object: "event",
    data: { object: { object: type.split(".")[0], ...object } as never },
    request: null, pending_webhooks: 0,
  } as unknown as Stripe.Event;
}

/** express strips nothing here — mount exactly like index.ts does. */
function buildApp(withConnectSecret = true): express.Express {
  const app = express();
  const cfg = {
    stripePaymentsEnabled: true, stripeMode: "test",
    stripeWebhookReady: true, stripeWebhookSecret: SECRET, stripeWebhookSecretPrevious: PREVIOUS,
    ...(withConnectSecret ? { stripeConnectWebhookSecret: CONNECT_SECRET, stripeConnectWebhookSecretPrevious: CONNECT_PREVIOUS } : {}),
  } as unknown as OrderFlowConfig;
  app.use(stripeWebhookRouter(cfg));
  return app;
}

async function post(app: express.Express, body: string, opts: { secret?: string; ct?: string; sig?: string } = {}) {
  const payload = Buffer.from(body, "utf8");
  const sig =
    opts.sig ??
    stripe.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? SECRET, timestamp: Math.floor(Date.now() / 1000) });
  const res = await fetch(`http://127.0.0.1:${(app as unknown as { _port: number })._port}/api/webhooks/stripe`, {
    method: "POST",
    headers: { "Content-Type": opts.ct ?? "application/json", "Stripe-Signature": sig },
    body: payload,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

describe.skipIf(!available)("Stripe webhook endpoint (HTTP)", () => {
  let db: pg.Client;
  let app: express.Express;
  let server: Server;
  let port = 0;
  let n = 0;
  let sellerId = "";
  let buyerId = "";

  async function seedOrder(mode: "stripe" | "off_platform" = "stripe"): Promise<OrderRow> {
    // Stripe seeds go through createOrder, which now also stores the D3
    // buyer-protection fee: round_to_cent(2% × (10000 + 500)) + €0.40 = 250 →
    // the charge (and every session amount_total below) is 10750, not 10500.
    // The seller-side payout base stays 10500 — the fee never touches it.
    n += 1;
    const s = `ws${n}`, b = `wb${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    const ids = await db.query<{ s: string; b: string }>(
      "SELECT (SELECT id FROM sellers WHERE email=$1) AS s, (SELECT id FROM sellers WHERE email=$2) AS b",
      [`${s}@t.dev`, `${b}@t.dev`],
    );
    sellerId = ids.rows[0].s;
    buyerId = ids.rows[0].b;
    if (mode === "stripe") {
      process.env.STRIPE_SECRET_KEY = "sk_test_k1";
      await db.query("UPDATE sellers SET stripe_account_id = $2, stripe_onboarded_at = now() WHERE id = $1", [sellerId, `acct_${n}`]);
    }
    const item = await db.query<{ id: string }>(
      "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier) VALUES ($1,$2,10000,500,'parcel') RETURNING id",
      [sellerId, `Item ${n}`],
    );
    const { order } = await createOrder({
      buyerId,
      itemId: item.rows[0].id,
      shippingAddress: { name: "B", line1: "1 St", city: "C", postal_code: "00", country: "IT" },
      paymentMode: mode,
    });
    return order as OrderRow;
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    app = buildApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        (app as unknown as { _port: number })._port = port;
        resolve();
      });
    });
  });
  afterAll(async () => {
    server.close();
    await db.end();
  });
  beforeEach(async () => {
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, email_outbox RESTART IDENTITY CASCADE");
    delete process.env.STRIPE_SECRET_KEY;
    setStripeForTests(fakeStripe());
  });

  it("returns 500 with no unhandled rejection when the DB fails at ingest — dedupe store (THI-64 V1 regression)", async () => {
    const spy = vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("ECONNREFUSED db down"));
    let unhandled: unknown = null;
    const onUnhandled = (e: unknown) => { unhandled = e; };
    process.on("unhandledRejection", onUnhandled);
    try {
      const r = await post(app, JSON.stringify(event("checkout.session.completed", { id: "cs_ing1", payment_status: "paid" })));
      expect(r.status).toBe(500);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      spy.mockRestore();
    }
    expect(unhandled).toBeNull();
  });

  it("returns 500 with no unhandled rejection when pool.connect fails; row marked for sweep rule 6 (THI-64 V1 regression)", async () => {
    // Pre-store the dedupe row (the mocked dedupe query below hands the
    // handler this id) — note node-pg's pool.query internally acquires via
    // connect(), so the connect spy must only see the handler's explicit
    // pool.connect() call, never a query's internal callback-style one.
    const evt = event("checkout.session.completed", { id: "cs_ing2", payment_status: "paid" });
    const pre = await db.query<{ id: string }>(
      "INSERT INTO webhook_events (source, external_id, payload) VALUES ('stripe', $1, '{}'::jsonb) RETURNING id",
      [evt.id],
    );
    const querySpy = vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{ id: pre.rows[0].id }] } as never);
    const connectSpy = vi.spyOn(pool, "connect").mockRejectedValueOnce(new Error("pool exhausted"));
    let unhandled: unknown = null;
    const onUnhandled = (e: unknown) => { unhandled = e; };
    process.on("unhandledRejection", onUnhandled);
    try {
      const r = await post(app, JSON.stringify(evt));
      expect(r.status).toBe(500);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      querySpy.mockRestore();
      connectSpy.mockRestore();
    }
    expect(unhandled).toBeNull();
    // stored-but-unprocessed row must be marked so rule 6 reprocesses it —
    // the dedupe path would otherwise swallow it as `duplicate`.
    const row = await db.query<{ process_error: string | null; processed_at: Date | null }>(
      "SELECT process_error, processed_at FROM webhook_events WHERE source = 'stripe'",
    );
    expect(row.rows[0].process_error).toMatch(/^ingest failed/);
    expect(row.rows[0].processed_at).toBeNull();
  });

  it("rejects non-JSON, empty bodies, and bad signatures with 400 — and writes nothing (F12)", async () => {
    const ev = event("checkout.session.completed", { id: "cs_x" });
    const body = JSON.stringify(ev);
    const r1 = await post(app, body, { ct: "text/plain" });
    expect(r1.status).toBe(400);
    const r2 = await post(app, "", { });
    expect(r2.status).toBe(400);
    const r3 = await post(app, body, { secret: "whsec_wrong" });
    expect(r3.status).toBe(400);
    const r4 = await post(app, body, { sig: "t=1,v1=deadbeef" });
    expect(r4.status).toBe(400);
    const count = await db.query("SELECT count(*)::int AS c FROM webhook_events");
    expect(count.rows[0].c).toBe(0);
  });

  it("accepts the previous secret during rotation (F13)", async () => {
    const ev = event("account.updated", { id: `acct_unknown_${n0}` });
    const r = await post(app, JSON.stringify(ev), { secret: PREVIOUS });
    expect(r.status).toBe(200);
  });

  it("checkout.session.completed: pending → sold, payment_intent stored, amount verified", async () => {
    const order = await seedOrder();
    const ev = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "paid", payment_intent: "pi_1", amount_total: 10750, currency: "eur",
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const row = await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].status).toBe("sold");
    expect(row.rows[0].payment_intent_id).toBe("pi_1");
    const item = await db.query("SELECT status FROM items WHERE id = $1", [order.item_id]);
    expect(item.rows[0].status).toBe("sold");
  });

  it("amount mismatch is a 2xx rejection with no state change; processing payment_status is ignored (F5)", async () => {
    const order = await seedOrder();
    const bad = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "paid", payment_intent: "pi_2", amount_total: 100, currency: "eur",
    });
    const r1 = await post(app, JSON.stringify(bad));
    expect(r1.status).toBe(200);
    expect(r1.json).toMatchObject({ rejected: expect.stringContaining("mismatch") });
    const processing = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "processing", payment_intent: "pi_3", amount_total: 10750, currency: "eur",
    });
    const r2 = await post(app, JSON.stringify(processing));
    expect(r2.status).toBe(200);
    const row = await db.query("SELECT status, payment_intent_id FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].status).toBe("pending");
    expect(row.rows[0].payment_intent_id).toBeNull();
    const we = await db.query("SELECT process_error FROM webhook_events WHERE external_id = $1", [bad.id]);
    expect(we.rows[0].process_error).toContain("rejected");
  });

  it("quote-mode F5 (buyer-paid shipping §3): amount_total = price + label is accepted; price-only is a mismatch", async () => {
    const order = await seedOrder();
    // Turn the seeded order into a quote-mode row exactly as createOrder
    // would have: label_quote set, flat amount stored 0 — and the fee
    // re-based to the quote-mode mint (2% × (10000 + 733) + 40 = 255), since
    // the fee is computed once on the item+shipping spend at creation.
    await db.query(
      "UPDATE orders SET label_quote = $2::jsonb, shipping_price_cents = 0, buyer_protection_fee_cents = 255 WHERE id = $1",
      [order.id, JSON.stringify({ shipment_id: "shp_1", rate_id: "rate_1", carrier: "DPD", service: "Classic", amount_cents: 733, currency: "EUR", weight_grams: 2000, dimensions_mm: null, origin: { name: "S", line1: "1", city: "C", postal_code: "00", country: "IT" }, destination: { name: "B", line1: "1", city: "C", postal_code: "00", country: "IT" }, quoted_at: "2026-11-18T00:00:00Z" })],
    );
    const good = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "paid", payment_intent: "pi_q", amount_total: 10988, currency: "eur",
    });
    const r1 = await post(app, JSON.stringify(good));
    expect(r1.status).toBe(200);
    const row = await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].status).toBe("sold");
    expect(row.rows[0].payment_intent_id).toBe("pi_q");
  });

  it("quote-mode F5: a session that omits the label line (price-only amount) is rejected", async () => {
    const order = await seedOrder();
    await db.query(
      "UPDATE orders SET label_quote = $2::jsonb, shipping_price_cents = 0, buyer_protection_fee_cents = 255 WHERE id = $1",
      [order.id, JSON.stringify({ shipment_id: "shp_1", rate_id: "rate_1", carrier: "DPD", service: "Classic", amount_cents: 733, currency: "EUR", weight_grams: 2000, dimensions_mm: null, origin: { name: "S", line1: "1", city: "C", postal_code: "00", country: "IT" }, destination: { name: "B", line1: "1", city: "C", postal_code: "00", country: "IT" }, quoted_at: "2026-11-18T00:00:00Z" })],
    );
    const bad = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "paid", payment_intent: "pi_q2", amount_total: 10733, currency: "eur",
    });
    const r1 = await post(app, JSON.stringify(bad));
    expect(r1.status).toBe(200);
    expect(r1.json).toMatchObject({ rejected: expect.stringContaining("mismatch") });
    const row = await db.query("SELECT status FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].status).toBe("pending");
  });

  it("duplicate event id is a 200 no-op (replay-safe, §5.4)", async () => {
    const order = await seedOrder();
    const ev = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "paid", payment_intent: "pi_1", amount_total: 10750, currency: "eur",
    }, "evt_dup");
    await post(app, JSON.stringify(ev));
    const r2 = await post(app, JSON.stringify(ev));
    expect(r2.status).toBe(200);
    expect(r2.json).toEqual({ received: true, duplicate: true });
    const we = await db.query("SELECT count(*)::int AS c FROM webhook_events WHERE external_id = 'evt_dup'");
    expect(we.rows[0].c).toBe(1);
  });

  it("late payment on a cancelled order auto-refunds and alerts (F2) — never a stranded payment", async () => {
    const order = await seedOrder();
    await applyTransition({ orderId: order.id, trigger: "cancel_order", actor: { type: "buyer", id: buyerId } });
    const ev = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "paid", payment_intent: "pi_late", amount_total: 10750, currency: "eur",
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const row = await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].status).toBe("cancelled"); // terminal state preserved
    expect(row.rows[0].refund_id).toBe(`re_${n0}`);
    const alert = await db.query("SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'unexpected_payment'", [order.id]);
    expect(alert.rows[0].c).toBe(1);
  });

  it("transfer.paid: payout_pending → paid_out; unknown transfers are stored no-ops", async () => {
    const order = await seedOrder();
    await db.query("UPDATE orders SET status = 'payout_pending', payment_intent_id = 'pi_9' WHERE id = $1", [order.id]);
    const ev = event("transfer.paid", { id: "tr_1", object: "transfer" });
    const r0 = await post(app, JSON.stringify(ev)); // unknown transfer → stored, 200
    expect(r0.status).toBe(200);
    await db.query("UPDATE orders SET transfer_id = 'tr_1' WHERE id = $1", [order.id]);
    const ev2 = event("transfer.paid", { id: "tr_1", object: "transfer" });
    const r = await post(app, JSON.stringify(ev2));
    expect(r.status).toBe(200);
    const row = await db.query("SELECT status FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].status).toBe("paid_out");
  });

  it("transfer.reversed: durable order_events.transfer_reversed marker, no transition (A6/THI-1624)", async () => {
    const order = await seedOrder();
    await db.query("UPDATE orders SET status = 'paid_out', transfer_id = 'tr_9', payment_intent_id = 'pi_9' WHERE id = $1", [order.id]);
    const ev = event("transfer.reversed", {
      id: "tr_9", object: "transfer", amount: 7300, amount_reversed: 7300, currency: "eur",
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const rows = await db.query(
      "SELECT event_type, actor_type, actor_id, payload FROM order_events WHERE order_id = $1 AND event_type = 'transfer_reversed'",
      [order.id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].actor_id).toBe(ev.id);
    const payload = rows.rows[0].payload as Record<string, unknown>;
    expect(payload.transfer_id).toBe("tr_9");
    expect(payload.amount_reversed).toBe(7300);
    // No order transition: the refund/dispute path already settled the state.
    const ord = await db.query("SELECT status FROM orders WHERE id = $1", [order.id]);
    expect(ord.rows[0].status).toBe("paid_out");
    // Replay-safe: a duplicate event id adds no second marker.
    await post(app, JSON.stringify(ev));
    const again = await db.query(
      "SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND event_type = 'transfer_reversed'",
      [order.id],
    );
    expect(again.rows[0].n).toBe(1);
    // Unknown transfer: stored, 200, no marker.
    const stranger = event("transfer.reversed", { id: "tr_stranger", object: "transfer", amount_reversed: 100 });
    const r2 = await post(app, JSON.stringify(stranger));
    expect(r2.status).toBe(200);
    const none = await db.query("SELECT count(*)::int AS n FROM order_events WHERE event_type = 'transfer_reversed' AND payload->>'transfer_id' = 'tr_stranger'");
    expect(none.rows[0].n).toBe(0);
  });

  it("payout.failed: deduped operator alert row; replay and re-delivery never duplicate (A6/THI-1624)", async () => {
    const order = await seedOrder(); // seeds the seller with stripe_account_id acct_<n>
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [order.seller_id])).rows[0].stripe_account_id;
    process.env.OPERATOR_ALERT_EMAIL = "ops@t.dev";
    try {
      const ev = event("payout.failed", {
          id: "po_1", object: "payout", amount: 7300, currency: "eur",
          failure_code: "account_closed", failure_message: "The bank account has been closed.",
        });
      // THI-1711 fixture fidelity: payout.failed is a connect-class event —
      // signed with the Connect secret, with the top-level `account` field.
      const withAccount = { ...ev, account: acct } as Stripe.Event;
      const r = await post(app, JSON.stringify(withAccount), { secret: CONNECT_SECRET });
      expect(r.status).toBe(200);
      const outbox = await db.query(
        "SELECT to_email, subject, template, dedupe_key, payload FROM email_outbox WHERE dedupe_key = $1",
        ["opalert:payout_failed:po_1"],
      );
      expect(outbox.rows).toHaveLength(1);
      expect(outbox.rows[0].template).toBe("operator.payout_failed.v1");
      expect(outbox.rows[0].to_email).toBe("ops@t.dev");
      const payload = outbox.rows[0].payload as Record<string, unknown>;
      expect(payload.kind).toBe("payout_failed");
      expect(JSON.stringify(payload)).toContain(acct);
      expect(JSON.stringify(payload)).toContain(order.seller_id);
      // Same payout, DIFFERENT event id (Stripe retry semantics vary): the
      // outbox dedupe key keeps it at-most-once per payout.
      const secondDelivery = event(
        "payout.failed",
        { id: "po_1", object: "payout", amount: 7300, currency: "eur", failure_code: "account_closed" },
      );
      await post(app, JSON.stringify({ ...secondDelivery, account: acct } as Stripe.Event), { secret: CONNECT_SECRET });
      const still = await db.query("SELECT count(*)::int AS n FROM email_outbox WHERE dedupe_key = $1", ["opalert:payout_failed:po_1"]);
      expect(still.rows[0].n).toBe(1);
    } finally {
      delete process.env.OPERATOR_ALERT_EMAIL;
    }
  });

  it("payout.failed with no OPERATOR_ALERT_EMAIL stays log-only — no outbox row, still 200 (A6)", async () => {
    await seedOrder();
    delete process.env.OPERATOR_ALERT_EMAIL;
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = (SELECT seller_id FROM orders ORDER BY created_at DESC LIMIT 1)")).rows[0].stripe_account_id;
    const ev = event("payout.failed", { id: "po_2", object: "payout", amount: 500, currency: "eur", failure_code: "account_closed" });
    const r = await post(app, JSON.stringify({ ...ev, account: acct } as Stripe.Event), { secret: CONNECT_SECRET });
    expect(r.status).toBe(200);
    const outbox = await db.query("SELECT count(*)::int AS n FROM email_outbox WHERE template = 'operator.payout_failed.v1'");
    expect(outbox.rows[0].n).toBe(0);
  });

  it("charge.refunded: refunding → refunded", async () => {
    const order = await seedOrder();
    await db.query("UPDATE orders SET status = 'refunding', payment_intent_id = 'pi_5', refund_id = 're_9' WHERE id = $1", [order.id]);
    // SDK shape: the event object is the Charge; the Refund rides in refunds.data
    const ev = event("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_5", refunds: { data: [{ id: "re_9" }] } });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const row = await db.query("SELECT status FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].status).toBe("refunded");
  });

  it("charge.dispute.created → disputed from delivered; closed-won restores the pre-dispute state (#22r)", async () => {
    const order = await seedOrder();
    await db.query(
      "UPDATE orders SET status = 'delivered', payment_intent_id = 'pi_7', dispute_deadline = now() + interval '1 day' WHERE id = $1",
      [order.id],
    );
    const created = event("charge.dispute.created", { id: "dp_1", object: "dispute", payment_intent: "pi_7", reason: "fraudulent" });
    const r1 = await post(app, JSON.stringify(created));
    expect(r1.status).toBe(200);
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("disputed");

    const closed = event("charge.dispute.closed", { id: "dp_1", object: "dispute", payment_intent: "pi_7", status: "won" });
    const r2 = await post(app, JSON.stringify(closed));
    expect(r2.status).toBe(200);
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("delivered");
  });

  // --- A2 (THI-1611): lost chargebacks reach a terminal state; release refused

  it("A2: dispute.closed lost → refunded terminal; item active; refund_id recorded; alert fired; admin_release refused", async () => {
    const order = await seedOrder();
    await db.query(
      "UPDATE orders SET status = 'delivered', payment_intent_id = 'pi_a2', dispute_deadline = now() + interval '1 day' WHERE id = $1",
      [order.id],
    );
    const created = event("charge.dispute.created", { id: "dp_a2", object: "dispute", payment_intent: "pi_a2", reason: "product_not_received" });
    await post(app, JSON.stringify(created));
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("disputed");

    process.env.OPERATOR_ALERT_EMAIL = "ops-a2@test.dev";
    try {
      const closed = event("charge.dispute.closed", { id: "dp_a2", object: "dispute", payment_intent: "pi_a2", status: "lost", charge: "ch_a2" });
      const r = await post(app, JSON.stringify(closed));
      expect(r.status).toBe(200);
    } finally {
      delete process.env.OPERATOR_ALERT_EMAIL;
    }

    const row = (await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id])).rows[0];
    expect(row.status).toBe("refunded"); // terminal from the moment the verdict lands
    expect(row.refund_id).toBe(`re_${n0}`); // Stripe-provided refund id recorded
    const item = await db.query("SELECT status FROM items WHERE id = $1", [order.item_id]);
    expect(item.rows[0].status).toBe("active"); // seller may relist
    const transition = await db.query(
      "SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'transition' AND to_status = 'refunded' AND reason LIKE '%dp_a2 lost%'",
      [order.id],
    );
    expect(transition.rows[0].c).toBe(1); // durable order_events entry
    const alert = await db.query(
      "SELECT count(*)::int AS c FROM email_outbox WHERE dedupe_key = $1 AND template = 'operator.dispute_lost.v1'",
      [`opalert:${order.id}`],
    );
    expect(alert.rows[0].c).toBe(1); // operator alert fired

    // Release attempt refused: refunded is terminal — #19 has no edge from it.
    await expect(
      applyTransition({ orderId: order.id, trigger: "admin_release", actor: { type: "admin", id: "op" } }),
    ).rejects.toThrow(/invalid_transition/);
  });

  it("A2 race: lost verdict on payout_pending → refunded + in-flight transfer reversed (durable record)", async () => {
    const order = await seedOrder();
    await db.query(
      "UPDATE orders SET status = 'payout_pending', payment_intent_id = 'pi_race', transfer_id = 'tr_race' WHERE id = $1",
      [order.id],
    );
    const closed = event("charge.dispute.closed", { id: "dp_race", object: "dispute", payment_intent: "pi_race", status: "lost", charge: "ch_race" });
    const r = await post(app, JSON.stringify(closed));
    expect(r.status).toBe(200);
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("refunded");
    const reversed = await db.query(
      "SELECT payload FROM order_events WHERE order_id = $1 AND event_type = 'transfer_reversed' AND dedupe_key = $2",
      [order.id, `dispute_lost_reversal:${order.id}`],
    );
    expect(reversed.rows.length).toBe(1);
    expect(reversed.rows[0].payload).toMatchObject({ transfer_id: "tr_race" });
  });

  // THI-1660 (security review THI-1650): the reversal decision must read the
  // transition's RETURNING row. The pre-transition SELECT is stale by
  // construction — a payout writer that commits transfer_id between it and
  // applyTransition's re-SELECT is invisible to the stale row. The
  // charges.retrieve call sits inside exactly that window.
  it("THI-1660: transfer landing mid-handler (stale pre-transition read) is reversed on the RETURNING row", async () => {
    const order = await seedOrder();
    await db.query("UPDATE orders SET status = 'payout_pending', payment_intent_id = 'pi_mid' WHERE id = $1", [order.id]);
    const base = fakeStripe();
    setStripeForTests({
      ...base,
      charges: {
        retrieve: async () => {
          // The racing payout writer's transfer_id write commits while the
          // handler is between its pre-transition read and the CAS re-SELECT.
          await db.query("UPDATE orders SET transfer_id = 'tr_midrace' WHERE id = $1", [order.id]);
          return { id: "ch_mid", refunds: { data: [{ id: `re_${n0}` }] } };
        },
      },
    } as unknown as Stripe);
    const closed = event("charge.dispute.closed", { id: "dp_mid", object: "dispute", payment_intent: "pi_mid", status: "lost", charge: "ch_mid" });
    const r = await post(app, JSON.stringify(closed));
    expect(r.status).toBe(200);
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("refunded");
    const reversed = await db.query(
      "SELECT event_type, payload FROM order_events WHERE dedupe_key = $1",
      [`dispute_lost_reversal:${order.id}`],
    );
    expect(reversed.rows.length).toBe(1);
    expect(reversed.rows[0].event_type).toBe("transfer_reversed");
    expect(reversed.rows[0].payload).toMatchObject({ transfer_id: "tr_midrace" });
  });

  it("A2: charge_refunded closure (dispute settled by refund) → refunded terminal; refund id optional", async () => {
    const order = await seedOrder();
    await db.query("UPDATE orders SET status = 'disputed', payment_intent_id = 'pi_cr' WHERE id = $1", [order.id]);
    const closed = event("charge.dispute.closed", { id: "dp_cr", object: "dispute", payment_intent: "pi_cr", status: "charge_refunded" });
    const r = await post(app, JSON.stringify(closed));
    expect(r.status).toBe(200);
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("refunded");
  });

  it("A2: failed in-flight reversal is recorded durably; the order still terminals (tracked debt, not a log line)", async () => {
    setStripeForTests(fakeStripe(undefined, () => { throw new Error("reversal declined"); }));
    const order = await seedOrder();
    await db.query(
      "UPDATE orders SET status = 'payout_pending', payment_intent_id = 'pi_revfail', transfer_id = 'tr_fail' WHERE id = $1",
      [order.id],
    );
    const closed = event("charge.dispute.closed", { id: "dp_rf", object: "dispute", payment_intent: "pi_revfail", status: "lost", charge: "ch_rf" });
    const r = await post(app, JSON.stringify(closed));
    expect(r.status).toBe(200);
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("refunded");
    const failed = await db.query(
      "SELECT reason FROM order_events WHERE order_id = $1 AND event_type = 'transfer_reversal_failed'",
      [order.id],
    );
    expect(failed.rows.length).toBe(1);
    expect(failed.rows[0].reason).toContain("tr_fail");
  });

  it("A2: lost verdict on a refunding order is stale — the refund path owns it (§5.4 rule 4)", async () => {
    const order = await seedOrder();
    await db.query("UPDATE orders SET status = 'refunding', payment_intent_id = 'pi_stale', refund_id = 're_stale' WHERE id = $1", [order.id]);
    const closed = event("charge.dispute.closed", { id: "dp_st", object: "dispute", payment_intent: "pi_stale", status: "lost", charge: "ch_st" });
    const r = await post(app, JSON.stringify(closed));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ stale: true });
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("refunding");
  });

  it("account.updated: known connected accounts set/clear stripe_onboarded_at; unknown ids change nothing (F5)", async () => {
    const order = await seedOrder();
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const on = event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } });
    await post(app, JSON.stringify(on));
    const set = await db.query("SELECT stripe_onboarded_at IS NOT NULL AS ok FROM sellers WHERE id = $1", [sellerId]);
    expect(set.rows[0].ok).toBe(true);

    const off = event("account.updated", { id: acct, object: "account", capabilities: { transfers: "pending" } });
    await post(app, JSON.stringify(off));
    const cleared = await db.query("SELECT stripe_onboarded_at IS NULL AS ok FROM sellers WHERE id = $1", [sellerId]);
    expect(cleared.rows[0].ok).toBe(true);

    const unknown = event("account.updated", { id: "acct_stranger", object: "account", capabilities: { transfers: "active" } });
    await post(app, JSON.stringify(unknown));
    const unchanged = await db.query("SELECT count(*)::int AS c FROM sellers WHERE stripe_account_id IS NOT NULL AND stripe_onboarded_at IS NOT NULL");
    expect(unchanged.rows[0].c).toBe(0);
  });

  // --- THI-1611 A1: Connect-scoped endpoint secret -------------------------

  it("connect-scoped account.updated (signed with STRIPE_CONNECT_WEBHOOK_SECRET) flips stripe_onboarded_at — the payout-ready path (THI-1611 A1)", async () => {
    const order = await seedOrder();
    // seedOrder() pre-boards; reset to the un-onboarded state under test.
    await db.query("UPDATE sellers SET stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    // THI-1711 fixture fidelity: real connect deliveries carry the top-level
    // `account` field — without it the binding would (correctly) 400.
    const on = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
    const r = await post(app, JSON.stringify(on), { secret: CONNECT_SECRET });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ received: true });
    const set = await db.query("SELECT stripe_onboarded_at IS NOT NULL AS ok FROM sellers WHERE id = $1", [sellerId]);
    expect(set.rows[0].ok).toBe(true);
    // The flip (NULL→set) is also the seller notification trigger — exercised,
    // not just the column write.
    const notified = await db.query("SELECT count(*)::int AS c FROM notifications WHERE event_type = 'seller.payouts_enabled'");
    expect(notified.rows[0].c).toBe(1);
    expect(order.status).toBe("pending"); // untouched by onboarding
  });

  it("a bad Connect secret is a 400 and never writes (THI-1611 A1: 400-on-all-fail, F12)", async () => {
    await seedOrder();
    await db.query("UPDATE sellers SET stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const on = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
    const r = await post(app, JSON.stringify(on), { secret: "whsec_wrong_connect_secret" });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: "signature verification failed" });
    const rows = await db.query("SELECT count(*)::int AS c FROM webhook_events");
    expect(rows.rows[0].c).toBe(0); // no ingest on a bad signature
    const flag = await db.query("SELECT stripe_onboarded_at IS NULL AS ok FROM sellers WHERE id = $1", [sellerId]);
    expect(flag.rows[0].ok).toBe(true); // no state change either
  });

  it("accepts the Connect PREVIOUS secret during rotation (F13, THI-1611 A1)", async () => {
    await seedOrder();
    await db.query("UPDATE sellers SET stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const on = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
    const r = await post(app, JSON.stringify(on), { secret: CONNECT_PREVIOUS });
    expect(r.status).toBe(200);
    const set = await db.query("SELECT stripe_onboarded_at IS NOT NULL AS ok FROM sellers WHERE id = $1", [sellerId]);
    expect(set.rows[0].ok).toBe(true);
  });

  it("without STRIPE_CONNECT_WEBHOOK_SECRET configured, a Connect-signed delivery 400s exactly as before (self-hosters unchanged)", async () => {
    await seedOrder();
    await db.query("UPDATE sellers SET stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const on = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
    const bare = buildApp(false);
    let closeBare = () => {};
    await new Promise<void>((resolve) => {
      const s = bare.listen(0, "127.0.0.1", () => {
        (bare as unknown as { _port: number })._port = (s.address() as net.AddressInfo).port;
        closeBare = () => s.close();
        resolve();
      });
    });
    try {
      const r = await post(bare, JSON.stringify(on), { secret: CONNECT_SECRET });
      expect(r.status).toBe(400);
      const rows = await db.query("SELECT count(*)::int AS c FROM webhook_events");
      expect(rows.rows[0].c).toBe(0);
    } finally {
      closeBare();
    }
  });

  // --- THI-1711: webhook secret↔event-class binding -----------------------
  // Spec test plan (docs/specs/webhook-secret-class-binding.md): each secret
  // family verifies only its own event class — platform family ↔ events with
  // no top-level acct_… `account`, Connect family ↔ connect-class events.
  // Mismatch is a FINAL 400 (no store, no dedupe pre-burn, F12); rotation
  // twins inherit their family's binding; strict `acct_` discriminator.

  it("binding 1 (THI-1711): platform-class event signed with the platform secret processes as today; account_scope=platform stored", async () => {
    const order = await seedOrder();
    const ev = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "paid", payment_intent: `pi_b1_${n}`, amount_total: 10750, currency: "eur",
    });
    const r = await post(app, JSON.stringify(ev), { secret: SECRET });
    expect(r.status).toBe(200);
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("sold");
    const we = await db.query("SELECT payload->>'account_scope' AS scope FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].scope).toBe("platform");
  });

  it("binding 2 (THI-1711): connect-class account.updated (top-level account) signed with the Connect secret flips stripe_onboarded_at", async () => {
    await seedOrder();
    await db.query("UPDATE sellers SET stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const on = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
    const r = await post(app, JSON.stringify(on), { secret: CONNECT_SECRET });
    expect(r.status).toBe(200);
    const set = await db.query("SELECT stripe_onboarded_at IS NOT NULL AS ok FROM sellers WHERE id = $1", [sellerId]);
    expect(set.rows[0].ok).toBe(true);
    const we = await db.query("SELECT payload->>'account_scope' AS scope FROM webhook_events WHERE external_id = $1", [on.id]);
    expect(we.rows[0].scope).toBe("connect");
  });

  it("binding 3 (THI-1711): platform-class event signed with the Connect secret → FINAL 400, no store, no order change, distinct log line", async () => {
    const order = await seedOrder();
    const ev = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session",
      payment_status: "paid", payment_intent: `pi_b3_${n}`, amount_total: 10750, currency: "eur",
    });
    const errLines: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errLines.push(args.map(String).join(" "));
    });
    try {
      const r = await post(app, JSON.stringify(ev), { secret: CONNECT_SECRET });
      expect(r.status).toBe(400);
      expect(r.json).toEqual({ error: "signature verification failed" });
    } finally {
      errSpy.mockRestore();
    }
    // Nothing written: no webhook_events row (no dedupe pre-burn), order untouched.
    const count = await db.query("SELECT count(*)::int AS c FROM webhook_events");
    expect(count.rows[0].c).toBe(0);
    const row = await db.query("SELECT status, payment_intent_id FROM orders WHERE id = $1", [order.id]);
    expect(row.rows[0].status).toBe("pending");
    expect(row.rows[0].payment_intent_id).toBeNull();
    // Distinct log line per spec Design.
    expect(errLines.some((l) => l.includes("class violation: STRIPE_CONNECT_WEBHOOK_SECRET verified a platform-scoped event checkout.session.completed"))).toBe(true);
  });

  it("binding 4 (THI-1711): connect-class event signed with the platform secret → FINAL 400, nothing written", async () => {
    await seedOrder();
    await db.query("UPDATE sellers SET stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const on = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
    const r = await post(app, JSON.stringify(on), { secret: SECRET });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: "signature verification failed" });
    const count = await db.query("SELECT count(*)::int AS c FROM webhook_events");
    expect(count.rows[0].c).toBe(0);
    const flag = await db.query("SELECT stripe_onboarded_at IS NULL AS ok FROM sellers WHERE id = $1", [sellerId]);
    expect(flag.rows[0].ok).toBe(true);
  });

  it("binding 5 (THI-1711): symmetric 2×2 rotation matrix — twins inherit their family's binding (F13)", async () => {
    await seedOrder();
    // platform _PREVIOUS × platform-class → accepted, rotation warning logged.
    const plat = event("transfer.updated", { id: `tr_b5_${n}`, object: "transfer" });
    const warnLines: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnLines.push(args.map(String).join(" "));
    });
    let r1: { status: number; json: Record<string, unknown> };
    try {
      r1 = await post(app, JSON.stringify(plat), { secret: PREVIOUS });
    } finally {
      warnSpy.mockRestore();
    }
    expect(r1.status).toBe(200);
    expect(warnLines.some((l) => l.includes("verified with STRIPE_WEBHOOK_SECRET_PREVIOUS"))).toBe(true);

    // connect _PREVIOUS × connect-class → accepted (flag flips).
    await db.query("UPDATE sellers SET stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const on = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
    const r2 = await post(app, JSON.stringify(on), { secret: CONNECT_PREVIOUS });
    expect(r2.status).toBe(200);
    expect((await db.query("SELECT stripe_onboarded_at IS NOT NULL AS ok FROM sellers WHERE id = $1", [sellerId])).rows[0].ok).toBe(true);

    // connect _PREVIOUS × platform-class → FINAL 400, nothing written.
    const platViolator = event("checkout.session.completed", { id: `cs_b5_${n}`, object: "checkout_session", payment_status: "paid" });
    const r3 = await post(app, JSON.stringify(platViolator), { secret: CONNECT_PREVIOUS });
    expect(r3.status).toBe(400);

    // platform _PREVIOUS × connect-class → FINAL 400, nothing written.
    const onViolator = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
    const r4 = await post(app, JSON.stringify(onViolator), { secret: PREVIOUS });
    expect(r4.status).toBe(400);

    const violators = await db.query(
      "SELECT count(*)::int AS c FROM webhook_events WHERE external_id = ANY($1)",
      [[platViolator.id, onViolator.id]],
    );
    expect(violators.rows[0].c).toBe(0);
  });

  it("binding 6 (THI-1711): prefix pinning — a non-acct_ account string is NOT connect-class → 400 under the Connect secret", async () => {
    await seedOrder();
    const on = {
      ...event("account.updated", { id: "acct_x", object: "account", capabilities: { transfers: "active" } }),
      account: "user_12345", // non-empty but not acct_-prefixed: fail-closed platform-class
    } as Stripe.Event;
    const errLines: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errLines.push(args.map(String).join(" "));
    });
    try {
      const r = await post(app, JSON.stringify(on), { secret: CONNECT_SECRET });
      expect(r.status).toBe(400);
    } finally {
      errSpy.mockRestore();
    }
    const count = await db.query("SELECT count(*)::int AS c FROM webhook_events");
    expect(count.rows[0].c).toBe(0);
    expect(errLines.some((l) => l.includes("class violation: STRIPE_CONNECT_WEBHOOK_SECRET verified a platform-scoped event account.updated"))).toBe(true);
  });

  it("binding 7 (THI-1711): single-secret deployment — platform family behaves exactly as pre-#402", async () => {
    await seedOrder();
    await db.query("UPDATE sellers SET stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const bare = buildApp(false); // Connect secrets unset
    let closeBare = () => {};
    await new Promise<void>((resolve) => {
      const s = bare.listen(0, "127.0.0.1", () => {
        (bare as unknown as { _port: number })._port = (s.address() as net.AddressInfo).port;
        closeBare = () => s.close();
        resolve();
      });
    });
    try {
      // Platform-class delivery accepted by the platform secret, as before.
      const plat = event("account.updated", { id: "acct_unknown_b7", object: "account", capabilities: { transfers: "active" } });
      const r1 = await post(bare, JSON.stringify(plat), { secret: SECRET });
      expect(r1.status).toBe(200);
      // Connect-class delivery (connect-signed, with account) 400s exactly as before.
      const on = { ...event("account.updated", { id: acct, object: "account", capabilities: { transfers: "active" } }), account: acct } as Stripe.Event;
      const r2 = await post(bare, JSON.stringify(on), { secret: CONNECT_SECRET });
      expect(r2.status).toBe(400);
      const count = await db.query("SELECT count(*)::int AS c FROM webhook_events");
      expect(count.rows[0].c).toBe(1); // only the accepted platform-class event
    } finally {
      closeBare();
    }
  });

  it("binding 8 (THI-1711): accepted connect event stores account_scope=connect and only the F6 keys (redaction intact)", async () => {
    await seedOrder();
    const acct = (await db.query<{ stripe_account_id: string }>("SELECT stripe_account_id FROM sellers WHERE id = $1", [sellerId])).rows[0].stripe_account_id;
    const on = {
      ...event("account.updated", {
        id: acct, object: "account", capabilities: { transfers: "active" },
        email: "seller@example.com", business_profile: { name: "Sensitive GmbH" },
      }),
      account: acct,
    } as Stripe.Event;
    const r = await post(app, JSON.stringify(on), { secret: CONNECT_SECRET });
    expect(r.status).toBe(200);
    const we = await db.query("SELECT payload::text AS p, payload FROM webhook_events WHERE external_id = $1", [on.id]);
    expect(Object.keys(we.rows[0].payload).sort()).toEqual(["account_scope", "id", "livemode", "object_id", "object_type", "type"]);
    expect(we.rows[0].payload).toMatchObject({ account_scope: "connect", object_id: acct, object_type: "account" });
    expect(we.rows[0].p).not.toContain("seller@example.com");
    expect(we.rows[0].p).not.toContain("Sensitive");
  });

  it("drift pin a (THI-1711 reconciliation): a v1-shaped body signed with the v2 destination-family secret is a 400 — the v1 candidate list is static and never offers STRIPE_EVENT_DESTINATION_SECRET", async () => {
    await seedOrder();
    const ev = event("checkout.session.completed", {
      id: "cs_pin", object: "checkout_session", payment_status: "paid",
      payment_intent: "pi_pin", amount_total: 10750, currency: "eur",
    });
    // Distinct secret value belonging to the v2 event-destination family only.
    // Real crypto: an HMAC under this key cannot verify under any v1 candidate,
    // so 400 is guaranteed today; the PIN is that the v1 loop never offers the
    // destination key material — if a future change drifts the v1 candidate
    // list to include STRIPE_EVENT_DESTINATION_SECRET, this body verifies and
    // (platform-class, so binding-clean) would process — this test fails first.
    const r = await post(app, JSON.stringify(ev), { secret: "whsec_destination_family_secret" });
    expect(r.status).toBe(400);
    const we = await db.query("SELECT count(*)::int AS c FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].c).toBe(0);
  });

  it("livemode mismatch is stored redacted and never processed (F5/§6.7)", async () => {
    const ev = event("checkout.session.completed", {
      id: "cs_live_x", object: "checkout_session", payment_status: "paid",
      payment_intent: "pi_live", amount_total: 10750, currency: "eur",
    });
    const live = { ...ev, livemode: true } as Stripe.Event;
    const r = await post(app, JSON.stringify(live));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ received: true, rejected: "livemode mismatch" });
    const we = await db.query("SELECT payload->>'id' AS id, process_error FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].id).toBe(ev.id);
    expect(we.rows[0].process_error).toContain("livemode");
  });

  it("processStripeEvent livemode gate (THI-1694 R2): mismatched-mode event rejected, order untouched", async () => {
    // Direct-call contract for the sweep rule-6 path: rule 6 re-fetches stored
    // events and calls processStripeEvent without the ingest gate, so the
    // function itself must refuse a mode-mismatched event (F5/§6.7).
    const order = await seedOrder();
    const ev = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session", payment_status: "paid",
      payment_intent: `pi_gate_${n}`, amount_total: 10750, currency: "eur",
    });
    const live = { ...ev, livemode: true } as Stripe.Event; // configured mode is "test"
    const cfg = { stripePaymentsEnabled: true, stripeMode: "test" } as unknown as OrderFlowConfig;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await expect(processStripeEvent(live, client, cfg)).rejects.toBeInstanceOf(WebhookRejectError);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    const o = await db.query("SELECT status FROM orders WHERE id = $1", [order.id]);
    expect(o.rows[0].status).toBe("pending"); // no state change
  });

  it("redaction at ingest (F6): no customer_details or free text is stored", async () => {
    const order = await seedOrder();
    const ev = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session", payment_status: "paid",
      payment_intent: "pi_r", amount_total: 10750, currency: "eur",
      customer_details: { email: "buyer@example.com", address: { line1: "1 Privy St" } },
    });
    await post(app, JSON.stringify(ev));
    const we = await db.query("SELECT payload::text AS p FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].p).not.toContain("buyer@example.com");
    expect(we.rows[0].p).not.toContain("Privy");
  });

  // --- A3 (THI-1611 §A3): disputes on terminal orders — never a silent drop.

  /** Seed a paid_out stripe order with a transfer on record. */
  async function seedPaidOut(pi: string, transfer: string): Promise<OrderRow> {
    const order = await seedOrder();
    await db.query(
      "UPDATE orders SET status = 'paid_out', payment_intent_id = $2, transfer_id = $3 WHERE id = $1",
      [order.id, pi, transfer],
    );
    return order as OrderRow;
  }

  it("A3: charge.dispute.created on paid_out — durable alert + automatic transfer reversal, order stays paid_out", async () => {
    const order = await seedPaidOut("pi_a3c", "tr_a3c");
    process.env.OPERATOR_ALERT_EMAIL = "ops@t.dev";
    const reversals: string[] = [];
    setStripeForTests(fakeStripe(undefined, undefined, { createReversal: async (id) => { reversals.push(id); return { id: `trr_${id}` }; } }));
    try {
      const ev = event("charge.dispute.created", { id: "dp_a3c", object: "dispute", payment_intent: "pi_a3c", reason: "product_not_received", status: "under_review" });
      const r = await post(app, JSON.stringify(ev));
      expect(r.status).toBe(200);
      // Terminal order untouched, event processed (not stale-marked)
      expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("paid_out");
      const we = await db.query("SELECT process_error FROM webhook_events WHERE external_id = $1", [ev.id]);
      expect(we.rows[0].process_error).toBeNull();
      // Durable record + recorded reversal outcome
      const evs = await db.query(
        "SELECT event_type, payload->>'outcome' AS outcome, payload->>'reversal_id' AS rid FROM order_events WHERE order_id = $1 AND event_type IN ('terminal_dispute','transfer_reversal')",
        [order.id],
      );
      expect(evs.rows.map((x) => x.event_type).sort()).toEqual(["terminal_dispute", "transfer_reversal"]);
      const rev = evs.rows.find((x) => x.event_type === "transfer_reversal");
      expect(rev.outcome).toBe("succeeded");
      expect(rev.rid).toBe("trr_tr_a3c");
      expect(reversals).toEqual(["tr_a3c"]); // §6.6 idempotency key — one call
      // Operator alert mirrored to the outbox
      const alert = await db.query("SELECT template FROM email_outbox WHERE dedupe_key = $1", [`opalert:post_payout_chargeback:${ev.id}`]);
      expect(alert.rows.length).toBe(1);
      expect(alert.rows[0].template).toBe("operator.post_payout_chargeback.v1");
    } finally {
      delete process.env.OPERATOR_ALERT_EMAIL;
    }
  });

  it("A3: charge.dispute.closed (lost) on paid_out with already-reversed transfer — recorded, no duplicate reversal", async () => {
    const order = await seedPaidOut("pi_a3l", "tr_a3l");
    process.env.OPERATOR_ALERT_EMAIL = "ops@t.dev";
    let reversalCalls = 0;
    setStripeForTests(fakeStripe(undefined, undefined, {
      retrieve: async (id) => ({ id, amount_reversed: true }),
      createReversal: async () => { reversalCalls += 1; return { id: "trr_never" }; },
    }));
    try {
      const ev = event("charge.dispute.closed", { id: "dp_a3l", object: "dispute", payment_intent: "pi_a3l", status: "lost" });
      const r = await post(app, JSON.stringify(ev));
      expect(r.status).toBe(200);
      const rev = await db.query(
        "SELECT payload->>'outcome' AS outcome FROM order_events WHERE order_id = $1 AND event_type = 'transfer_reversal'",
        [order.id],
      );
      expect(rev.rows[0].outcome).toBe("already_reversed");
      expect(reversalCalls).toBe(0);
      const escalate = await db.query("SELECT 1 FROM email_outbox WHERE dedupe_key = $1", [`opalert:reversal_failed:${order.id}`]);
      expect(escalate.rows.length).toBe(0); // benign outcome — no escalation
    } finally {
      delete process.env.OPERATOR_ALERT_EMAIL;
    }
  });

  it("A3: failed reversal escalates — durable failed outcome + reversal_failed alert", async () => {
    const order = await seedPaidOut("pi_a3f", "tr_a3f");
    process.env.OPERATOR_ALERT_EMAIL = "ops@t.dev";
    setStripeForTests(fakeStripe(undefined, undefined, { createReversal: async () => { throw new Error("insufficient funds"); } }));
    try {
      const ev = event("charge.dispute.created", { id: "dp_a3f", object: "dispute", payment_intent: "pi_a3f", reason: "fraudulent", status: "under_review" });
      const r = await post(app, JSON.stringify(ev));
      expect(r.status).toBe(200);
      const rev = await db.query(
        "SELECT payload->>'outcome' AS outcome, payload->>'error' AS err FROM order_events WHERE order_id = $1 AND event_type = 'transfer_reversal'",
        [order.id],
      );
      expect(rev.rows[0].outcome).toBe("failed");
      expect(rev.rows[0].err).toContain("insufficient funds");
      const escalate = await db.query("SELECT template FROM email_outbox WHERE dedupe_key = $1", [`opalert:reversal_failed:${order.id}`]);
      expect(escalate.rows.length).toBe(1);
      expect(escalate.rows[0].template).toBe("operator.reversal_failed.v1");
    } finally {
      delete process.env.OPERATOR_ALERT_EMAIL;
    }
  });

  it("A3: charge.dispute.closed (won) on paid_out — alert only, no clawback", async () => {
    const order = await seedPaidOut("pi_a3w", "tr_a3w");
    let reversalCalls = 0;
    setStripeForTests(fakeStripe(undefined, undefined, { createReversal: async () => { reversalCalls += 1; return { id: "trr_never" }; } }));
    const ev = event("charge.dispute.closed", { id: "dp_a3w", object: "dispute", payment_intent: "pi_a3w", status: "won" });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    expect((await db.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("paid_out");
    const dispute = await db.query("SELECT 1 FROM order_events WHERE order_id = $1 AND event_type = 'terminal_dispute'", [order.id]);
    expect(dispute.rows.length).toBe(1); // recorded + alerted even though nothing reverses
    const rev = await db.query("SELECT 1 FROM order_events WHERE order_id = $1 AND event_type = 'transfer_reversal'", [order.id]);
    expect(rev.rows.length).toBe(0); // won representment — payout stands
    expect(reversalCalls).toBe(0);
  });

  // --- THI-3342 PR 2: billing ingest tolerance + BC-2 Option A ids-only
  // redaction extension (Security verdict THI-3346).

  it("subscription-mode checkout.session.completed: stored + acked, no order side-effects, no process_error (tolerance)", async () => {
    const ev = event("checkout.session.completed", {
      id: `cs_sub_${n0}`, object: "checkout_session", mode: "subscription",
      payment_status: "paid", subscription: `sub_${n0}`, customer: `cus_${n0}`,
      // PII bait: must never reach the store even though the event is money-adjacent
      customer_details: { email: "sub.buyer@example.com" },
      metadata: { seller_email: "sub.seller@example.com" },
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ received: true });
    const we = await db.query(
      "SELECT processed_at, process_error, payload FROM webhook_events WHERE external_id = $1",
      [ev.id],
    );
    expect(we.rows[0].processed_at).not.toBeNull();
    expect(we.rows[0].process_error).toBeNull();
    expect(we.rows[0].payload.object_ids).toEqual({ subscription: `sub_${n0}`, customer: `cus_${n0}` });
    const p = JSON.stringify(we.rows[0].payload);
    expect(p).not.toContain("example.com");
    expect(p).not.toContain("metadata");
    expect(p).not.toContain("customer_details");
    // the order handler never saw it: no order rows created/changed
    const orders = await db.query("SELECT count(*)::int AS c FROM orders WHERE checkout_session_id = $1", [`cs_sub_${n0}`]);
    expect(orders.rows[0].c).toBe(0);
  });

  it("order-mode checkout.session.completed keeps processing + gains ids-only object_ids (additive, redaction intact)", async () => {
    const order = await seedOrder();
    const ev = event("checkout.session.completed", {
      id: order.checkout_session_id, object: "checkout_session", mode: "payment",
      payment_status: "paid", payment_intent: `pi_obj_${n0}`, customer: `cus_obj_${n0}`,
      amount_total: 10750, currency: "eur",
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const o = await db.query("SELECT status, payment_intent_id FROM orders WHERE id = $1", [order.id]);
    expect(o.rows[0].status).toBe("sold"); // order flow unchanged
    expect(o.rows[0].payment_intent_id).toBe(`pi_obj_${n0}`);
    const we = await db.query("SELECT payload FROM webhook_events WHERE external_id = $1", [ev.id]);
    // additive keys only — the ids the billing reconciler ignores on order events
    expect(we.rows[0].payload.object_ids).toEqual({ subscription: null, customer: `cus_obj_${n0}` });
    expect(Object.keys(we.rows[0].payload).sort()).toEqual([
      "account_scope", "id", "livemode", "object_id", "object_ids", "object_type", "type",
    ]);
  });

  it("billing event object_ids: expanded objects and non-id values drop to null (ids-only forever)", async () => {
    const ev = event("customer.subscription.updated", {
      id: `sub_x_${n0}`, object: "subscription",
      customer: { object: "customer", email: "expanded@example.com" }, // expanded object, not an id
      latest_invoice: "in_ok", // plain id passes
      metadata: { seller_email: "never@example.com" },
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const we = await db.query("SELECT payload FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].payload.object_ids).toEqual({ customer: null, latest_invoice: "in_ok" });
    const p = JSON.stringify(we.rows[0].payload);
    expect(p).not.toContain("example.com");
    expect(p).not.toContain("metadata");
  });

  it("non-billing types keep the exact pre-THI-3342 payload key set (no object_ids key)", async () => {
    const ev = event("payout.failed", { id: `po_${n0}`, object: "payout" });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const we = await db.query("SELECT payload FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(Object.keys(we.rows[0].payload).sort()).toEqual(["account_scope", "id", "livemode", "object_id", "object_type", "type"]);
    expect(we.rows[0].payload.object_ids).toBeUndefined();
  });

  // --- THI-3368: clover-API invoices dropped the top-level `subscription`
  // field; the generating subscription id now rides lines.data[].subscription.

  it("invoice.payment_failed (clover shape): subscription id derived from lines, no top-level field", async () => {
    const ev = event("invoice.payment_failed", {
      id: `in_clv_${n0}`, object: "invoice",
      customer: `cus_clv_${n0}`,
      // clover API: NO top-level `subscription` — the id rides the lines;
      // non-subscription lines (invoice items) carry null there
      lines: {
        object: "list",
        data: [
          { id: `il_a_${n0}`, object: "line_item", subscription: `sub_clv_${n0}`, amount: 1900 },
          { id: `il_b_${n0}`, object: "line_item", subscription: null, amount: 500 },
        ],
      },
      // PII bait: hosted url + metadata must never reach the store
      hosted_invoice_url: "https://pay.example.com/inv/clv",
      metadata: { seller_email: "dun.seller@example.com" },
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const we = await db.query("SELECT payload FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].payload.object_ids).toEqual({ customer: `cus_clv_${n0}`, subscription: `sub_clv_${n0}` });
    // same key set as the PR2 envelope — derivation changed the VALUE source only
    expect(Object.keys(we.rows[0].payload.object_ids).sort()).toEqual(["customer", "subscription"]);
    // THI-1711 binding-8 pin: no free-form text, not even an '@' anywhere
    const p = JSON.stringify(we.rows[0].payload);
    expect(p).not.toContain("@");
    expect(p).not.toContain("metadata");
    expect(p).not.toContain("https");
  });

  it("invoice.payment_failed (legacy shape): top-level subscription keeps precedence over lines", async () => {
    const ev = event("invoice.payment_failed", {
      id: `in_leg_${n0}`, object: "invoice",
      customer: `cus_leg_${n0}`,
      subscription: `sub_leg_${n0}`,
      lines: {
        object: "list",
        data: [{ id: `il_c_${n0}`, object: "line_item", subscription: `sub_lineside_${n0}` }],
      },
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const we = await db.query("SELECT payload FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].payload.object_ids).toEqual({ customer: `cus_leg_${n0}`, subscription: `sub_leg_${n0}` });
  });

  it("invoice.payment_failed: non-sub_ values in lines drop to null (prefix guard)", async () => {
    const ev = event("invoice.payment_failed", {
      id: `in_gbg_${n0}`, object: "invoice",
      customer: `cus_gbg_${n0}`,
      lines: {
        object: "list",
        data: [
          { id: `il_d_${n0}`, object: "line_item", subscription: "cus_wrong_prefix" },
          { id: `il_e_${n0}`, object: "line_item", subscription: { object: "subscription", id: `sub_exp_${n0}` } }, // expanded
        ],
      },
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const we = await db.query("SELECT payload FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].payload.object_ids).toEqual({ customer: `cus_gbg_${n0}`, subscription: null });
    expect(JSON.stringify(we.rows[0].payload)).not.toContain("sub_exp_");
  });

  it("invoice.payment_failed: ambiguous multi-subscription invoice drops to null (fail-closed)", async () => {
    const ev = event("invoice.payment_failed", {
      id: `in_amb_${n0}`, object: "invoice",
      customer: `cus_amb_${n0}`,
      lines: {
        object: "list",
        data: [
          { id: `il_f_${n0}`, object: "line_item", subscription: `sub_one_${n0}` },
          { id: `il_g_${n0}`, object: "line_item", subscription: `sub_two_${n0}` },
        ],
      },
    });
    const r = await post(app, JSON.stringify(ev));
    expect(r.status).toBe(200);
    const we = await db.query("SELECT payload FROM webhook_events WHERE external_id = $1", [ev.id]);
    expect(we.rows[0].payload.object_ids).toEqual({ customer: `cus_amb_${n0}`, subscription: null });
  });
});

// ---------------------------------------------------------------------------
// THI-1681: Accounts v2 event-destination endpoint (/api/webhooks/stripe-v2).
// v2 capability notifications never arrive on the v1 endpoints — this is the
// payout-ready path for v2 recipient accounts. The SDK's parseEventNotification
// is faked at the client boundary (real signature crypto is Stripe SDK
// territory); everything OUR code owns — secret order + rotation twins, F5
// livemode, F6 redaction, dedupe/replay safety, the flip itself — is exercised
// for real against Postgres.
describe.skipIf(!available)("Stripe v2 event-destination webhook (HTTP, THI-1681)", () => {
  const DEST_SECRET = "whsec_dest_secret";
  const DEST_PREVIOUS = "whsec_dest_old_secret";
  let db: pg.Client;
  let server: Server;
  let port = 0;
  let n = 0;

  /** Notification the way the SDK's parse returns it: thin, ids only, plus a
   *  fetchRelatedObject that returns the account's CURRENT state. */
  function notification(
    acctId: string,
    transfersStatus: string,
    id = `evt_v2_${Math.random().toString(36).slice(2, 10)}`,
    livemode = false,
    type = "v2.core.account[configuration.recipient].capability_status_updated",
  ) {
    return {
      id,
      type,
      livemode,
      created: "2026-11-26T00:00:00Z",
      related_object: { id: acctId, type: "v2.core.account", url: `https://api.test/${acctId}` },
      fetchRelatedObject: async () => ({
        id: acctId,
        object: "v2.core.account",
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: transfersStatus } } } } },
      }),
    };
  }

  function fakeV2Stripe(acceptSecret: string, notif: ReturnType<typeof notification>): Stripe {
    return {
      parseEventNotification: ((_payload: unknown, _sig: unknown, secret: string) => {
        if (secret !== acceptSecret) throw new Error("signature verification failed");
        return notif;
      }) as unknown as Stripe["parseEventNotification"],
    } as unknown as Stripe;
  }

  function buildV2App(opts: { acceptSecret?: string; withSecret?: boolean; notif?: ReturnType<typeof notification> } = {}): express.Express {
    const app = express();
    const withSecret = opts.withSecret ?? true;
    const cfg = {
      stripePaymentsEnabled: true, stripeMode: "test",
      stripeEventDestinationSecret: withSecret ? DEST_SECRET : undefined,
      stripeEventDestinationSecretPrevious: withSecret ? DEST_PREVIOUS : undefined,
    } as unknown as OrderFlowConfig;
    setStripeForTests(fakeV2Stripe(opts.acceptSecret ?? DEST_SECRET, opts.notif ?? notification("acct_none", "inactive")));
    app.use(stripeV2WebhookRouter(cfg));
    return app;
  }

  async function postV2(app: express.Express, body: string): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`http://127.0.0.1:${port}/api/webhooks/stripe-v2`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1,v1=fake" },
      body: Buffer.from(body, "utf8"),
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  }

  async function seedSellerWithAccount(acctId: string, onboarded = false): Promise<string> {
    n += 1;
    const s = `v2s${n}`;
    await db.query("INSERT INTO sellers (api_key_hash, display_name, email, stripe_account_id, stripe_onboarded_at) VALUES ($1,$2,$3,$4,$5)", [
      `thg_${s}`, s, `${s}@t.dev`, acctId, onboarded ? new Date() : null,
    ]);
    return (await db.query<{ id: string }>("SELECT id FROM sellers WHERE api_key_hash = $1", [`thg_${s}`])).rows[0].id;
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
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, email_outbox, notifications RESTART IDENTITY CASCADE");
    delete process.env.STRIPE_SECRET_KEY;
    const app = buildV2App();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
  });
  afterEach(async () => {
    server.close();
    setStripeForTests(null);
  });

  it("happy path: capability_status_updated active flips stripe_onboarded_at and badges the seller exactly once", async () => {
    const acct = `acct_v2_happy_${n0}`;
    const sellerPk = await seedSellerWithAccount(acct);
    const notif = notification(acct, "active");
    const app = buildV2App({ notif });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r = await postV2(app, JSON.stringify({ id: notif.id, type: notif.type }));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ received: true });
    const set = await db.query("SELECT stripe_onboarded_at IS NOT NULL AS ok FROM sellers WHERE id = $1", [sellerPk]);
    expect(set.rows[0].ok).toBe(true);
    const notified = await db.query("SELECT count(*)::int AS c FROM notifications WHERE event_type = 'seller.payouts_enabled'");
    expect(notified.rows[0].c).toBe(1);
    const we = await db.query("SELECT processed_at, payload FROM webhook_events WHERE external_id = $1", [`v2:${notif.id}`]);
    expect(we.rows[0].processed_at).not.toBeNull();
    expect(we.rows[0].payload).toMatchObject({ type: notif.type, object_id: acct, object_type: "v2.core.account" });
  });

  it("replay-safe: a redelivered notification is a dedupe 200 with no second badge", async () => {
    const acct = `acct_v2_replay_${n0}`;
    const sellerPk = await seedSellerWithAccount(acct);
    const notif = notification(acct, "active");
    const app = buildV2App({ notif });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    await postV2(app, JSON.stringify({ id: notif.id }));
    const r2 = await postV2(app, JSON.stringify({ id: notif.id }));
    expect(r2.status).toBe(200);
    expect(r2.json).toEqual({ received: true, duplicate: true });
    const badges = await db.query("SELECT count(*)::int AS c FROM notifications WHERE event_type = 'seller.payouts_enabled'");
    expect(badges.rows[0].c).toBe(1);
    const seller = await db.query("SELECT stripe_onboarded_at IS NOT NULL AS ok FROM sellers WHERE id = $1", [sellerPk]);
    expect(seller.rows[0].ok).toBe(true);
  });

  it("not-active status clears stripe_onboarded_at (re-off mirror of the v1 path); unknown accounts change nothing (F5)", async () => {
    const acct = `acct_v2_reoff_${n0}`;
    const sellerPk = await seedSellerWithAccount(acct, true); // pre-onboarded
    const notif = notification(acct, "restricted");
    const app = buildV2App({ notif });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r = await postV2(app, JSON.stringify({ id: notif.id }));
    expect(r.status).toBe(200);
    const cleared = await db.query("SELECT stripe_onboarded_at IS NULL AS ok FROM sellers WHERE id = $1", [sellerPk]);
    expect(cleared.rows[0].ok).toBe(true);

    const stranger = notification("acct_v2_stranger", "active");
    const app2 = buildV2App({ notif: stranger });
    await new Promise<void>((resolve) => {
      server.close();
      server = app2.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r2 = await postV2(app2, JSON.stringify({ id: stranger.id }));
    expect(r2.status).toBe(200);
    const unchanged = await db.query("SELECT count(*)::int AS c FROM sellers WHERE stripe_onboarded_at IS NOT NULL");
    expect(unchanged.rows[0].c).toBe(0);
  });

  it("wrong destination secret → 400, nothing written (F12)", async () => {
    const acct = `acct_v2_badsig_${n0}`;
    await seedSellerWithAccount(acct);
    const notif = notification(acct, "active");
    const app = buildV2App({ acceptSecret: "whsec_totally_different", notif });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r = await postV2(app, JSON.stringify({ id: notif.id }));
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: "signature verification failed" });
    const rows = await db.query("SELECT count(*)::int AS c FROM webhook_events");
    expect(rows.rows[0].c).toBe(0);
  });

  it("accepts the destination PREVIOUS secret during rotation (F13)", async () => {
    const acct = `acct_v2_rot_${n0}`;
    const sellerPk = await seedSellerWithAccount(acct);
    const notif = notification(acct, "active");
    const app = buildV2App({ acceptSecret: DEST_PREVIOUS, notif });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r = await postV2(app, JSON.stringify({ id: notif.id }));
    expect(r.status).toBe(200);
    const set = await db.query("SELECT stripe_onboarded_at IS NOT NULL AS ok FROM sellers WHERE id = $1", [sellerPk]);
    expect(set.rows[0].ok).toBe(true);
  });

  it("drift pin b (THI-1711 reconciliation): a signature only valid under a v1-family secret never verifies on the v2 endpoint — the v2 candidate list offers only destination-family key material", async () => {
    const acct = `acct_v2_xfamily_${n0}`;
    await seedSellerWithAccount(acct);
    const notif = notification(acct, "active");
    // The fake parseEventNotification accepts ONLY this v1-family value —
    // modeling real crypto (an HMAC under a v1 key never verifies under a
    // destination key). Today the v2 loop tries just the two destination
    // secrets ⇒ 400. If the v2 candidate list ever drifts to offer v1 family
    // secrets, this body verifies and processes — this test fails first.
    const app = buildV2App({ acceptSecret: "whsec_v1_platform_family_secret", notif });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r = await postV2(app, JSON.stringify({ id: notif.id }));
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: "signature verification failed" });
    const rows = await db.query("SELECT count(*)::int AS c FROM webhook_events");
    expect(rows.rows[0].c).toBe(0);
    const flipped = await db.query("SELECT count(*)::int AS c FROM sellers WHERE stripe_onboarded_at IS NOT NULL");
    expect(flipped.rows[0].c).toBe(0);
  });

  it("livemode mismatch → rejected 200, never touches test rows (F5)", async () => {
    const acct = `acct_v2_live_${n0}`;
    await seedSellerWithAccount(acct);
    const notif = notification(acct, "active", `evt_v2_live_${n0}`, true);
    const app = buildV2App({ notif });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r = await postV2(app, JSON.stringify({ id: notif.id }));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ received: true, rejected: "livemode mismatch" });
    const rows = await db.query("SELECT count(*)::int AS c FROM sellers WHERE stripe_onboarded_at IS NOT NULL");
    expect(rows.rows[0].c).toBe(0);
  });

  it("unset destination secret → fail-closed 503 stub (F1 posture)", async () => {
    const app = buildV2App({ withSecret: false });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r = await postV2(app, JSON.stringify({ id: "evt_v2_any" }));
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ error: "stripe v2 webhook not configured" });
  });

  it("unrelated v2 notification types are stored + acked, no state change", async () => {
    const notif = notification("acct_v2_other", "active", `evt_v2_ping_${n0}`, false, "v2.core.event_destination.ping");
    const app = buildV2App({ notif });
    await new Promise<void>((resolve) => {
      server.close();
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
    const r = await postV2(app, JSON.stringify({ id: notif.id, type: notif.type }));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ received: true });
    const rows = await db.query("SELECT count(*)::int AS c FROM sellers WHERE stripe_onboarded_at IS NOT NULL");
    expect(rows.rows[0].c).toBe(0);
    const we = await db.query("SELECT count(*)::int AS c FROM webhook_events WHERE external_id = $1", [`v2:${notif.id}`]);
    expect(we.rows[0].c).toBe(1);
  });
});
