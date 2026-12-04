// THI-1611 §A4 (THI-1622): the transfer-reversal core. DB-backed (skips
// without Postgres — CI runs it). Invariants proven here: reconcile before
// retry (D3, same §6.6 idempotency key — replay-safe), bounded attempts with
// escalation at the boundary (D4/D5, exactly once), durable orders.reversal
// state + deduped order_events audit rows (D1), at-most-once
// reversal_failed alert shared with the A3 webhook arm, best-effort
// record/alert writes never throw (D6 — only Stripe shapes the outcome).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { PoolClient } from "pg";
import type Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { reverseTransferForOrder, REVERSAL_MAX_ATTEMPTS, type ReversalState } from "../src/reversal.js";
import type { OrderRow } from "../src/orders.js";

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

const OPS = "reversal-ops@example.test";

/** Stripe fake shaped for the core: retrieve (reconcile arm) + createReversal
 *  (retry arm), both observable, either force-failable. */
function fakeStripe(opts: { retrieveFails?: boolean; retrieveReversed?: boolean; reversalFails?: boolean } = {}) {
  const n = Math.random().toString(36).slice(2, 8);
  const calls: string[] = [];
  const client = {
    transfers: {
      retrieve: async (id: string) => {
        calls.push(`transfers.retrieve:${id}`);
        if (opts.retrieveFails) throw new Error("stripe unreachable");
        return { id, amount_reversed: opts.retrieveReversed ? 1 : 0 };
      },
      createReversal: async (id: string, _a: unknown, o: unknown) => {
        calls.push(`reversal:${(o as { idempotencyKey: string }).idempotencyKey}:${id}`);
        if (opts.reversalFails) throw new Error("insufficient_balance: simulation");
        return { id: `trr_${n}` };
      },
    },
  } as unknown as Stripe;
  return { client, calls };
}

describe.skipIf(!available)("reverseTransferForOrder (THI-1622 core, DB-backed)", () => {
  let db: pg.Client;
  let n = 0;
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    await db.query("TRUNCATE email_outbox, order_events, webhook_events, notifications, orders, items, sellers RESTART IDENTITY CASCADE");
  });
  afterAll(async () => {
    consoleError.mockRestore();
    consoleLog.mockRestore();
    delete process.env.OPERATOR_ALERT_EMAIL;
    await db.end();
  });

  /** Minimal stripe-mode order carrying a transfer id (the core validates no
   *  status — callers own that; see admin-route.test.ts for the §6.6 flow). */
  async function seedOrder(reversal: ReversalState | null = null): Promise<OrderRow> {
    n += 1;
    const tag = `rv${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3), ($4, $5, $6)",
      [`thg_${tag}s`, `${tag}s`, `${tag}s@t.dev`, `thg_${tag}b`, `${tag}b`, `${tag}b@t.dev`],
    );
    const item = await db.query(
      "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents) SELECT id, $1, 10000, 500 FROM sellers WHERE email = $2 RETURNING id",
      [`Reversal item ${n}`, `${tag}s@t.dev`],
    );
    const order = await db.query<OrderRow>(
      `INSERT INTO orders (item_id, seller_id, buyer_id, status, payment_mode, price_cents, shipping_price_cents, currency, fulfillment, payment_intent_id, transfer_id, reversal)
       SELECT i.id, s.id, b.id, 'disputed', 'stripe', 10000, 500, 'EUR', 'shipping', $3, $4, $5::jsonb
       FROM items i, sellers s, sellers b WHERE i.id = $1 AND s.email = $2 AND b.email = $6 RETURNING *`,
      [item.rows[0].id, `${tag}s@t.dev`, `pi_${n}`, `tr_${n}`, reversal ? JSON.stringify(reversal) : null, `${tag}b@t.dev`],
    );
    return order.rows[0];
  }

  const rowState = async (orderId: string): Promise<ReversalState | null> =>
    ((await db.query("SELECT reversal FROM orders WHERE id = $1", [orderId])).rows[0]?.reversal ?? null) as ReversalState | null;
  const events = async (orderId: string): Promise<Array<{ dedupe_key: string; reason: string }>> =>
    (await db.query("SELECT dedupe_key, reason FROM order_events WHERE order_id = $1 AND event_type = 'transfer_reversal' ORDER BY created_at", [orderId])).rows;
  const outbox = async (dedupe: string): Promise<number> =>
    (await db.query("SELECT count(*)::int AS c FROM email_outbox WHERE dedupe_key = $1", [dedupe])).rows[0].c;

  it("no transfer → skipped, nothing written", async () => {
    consoleError.mockClear();
    const order = await seedOrder();
    await db.query("UPDATE orders SET transfer_id = NULL WHERE id = $1", [order.id]);
    const plain = { ...order, transfer_id: null };
    const { client, calls } = fakeStripe();
    const r = await reverseTransferForOrder(plain, { stripe: client });
    expect(r).toEqual({ outcome: "skipped", reason: "no_transfer" });
    expect(calls.length).toBe(0);
    expect(await rowState(order.id)).toBeNull();
  });

  it("success → reversed state + deduped event, no alert, info line not error (D7)", async () => {
    consoleError.mockClear();
    const order = await seedOrder();
    const { client, calls } = fakeStripe();
    const r = await reverseTransferForOrder(order, { stripe: client });
    expect(r).toEqual({ outcome: "reversed", reversalId: expect.any(String), via: "reversal" });
    expect(calls).toContain(`reversal:reversal:${order.id}:tr_${n}`);
    expect(await rowState(order.id)).toMatchObject({ status: "reversed", via: "reversal", reversal_id: expect.any(String) });
    expect((await events(order.id)).map((e) => e.dedupe_key)).toEqual([`reversal:${order.id}:reversed`]);
    expect(await outbox(`opalert:reversal_failed:${order.id}`)).toBe(0);
    expect(consoleLog).toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("forced failure → failed state attempts:1 + failed:1 event + reversal_failed outbox row; no throw (D6)", async () => {
    process.env.OPERATOR_ALERT_EMAIL = OPS;
    const order = await seedOrder();
    const { client, calls } = fakeStripe({ reversalFails: true });
    const r = await reverseTransferForOrder(order, { stripe: client }); // must not throw
    expect(r).toMatchObject({ outcome: "failed", attempts: 1, escalated: false });
    expect(calls).toContain(`reversal:reversal:${order.id}:tr_${n}`); // same §6.6 idempotency key
    expect(await rowState(order.id)).toMatchObject({ status: "failed", attempts: 1, last_error: "insufficient_balance: simulation" });
    expect((await events(order.id)).map((e) => e.dedupe_key)).toEqual([`reversal:${order.id}:failed:1`]);
    expect(await outbox(`opalert:reversal_failed:${order.id}`)).toBe(1);
    expect(consoleError).toHaveBeenCalled(); // floor
    delete process.env.OPERATOR_ALERT_EMAIL;
  });

  it("second failure → attempts:2, failed:2 event, alert NOT duplicated (per-order dedupe)", async () => {
    process.env.OPERATOR_ALERT_EMAIL = OPS;
    const order = await seedOrder({ status: "failed", attempts: 1, last_error: "x", last_attempt_at: new Date().toISOString() });
    const { client } = fakeStripe({ reversalFails: true });
    const r = await reverseTransferForOrder(order, { stripe: client });
    expect(r).toMatchObject({ outcome: "failed", attempts: 2 });
    expect((await events(order.id)).map((e) => e.dedupe_key)).toEqual([`reversal:${order.id}:failed:2`]);
    expect(await outbox(`opalert:reversal_failed:${order.id}`)).toBe(1);
    delete process.env.OPERATOR_ALERT_EMAIL;
  });

  it("reconcile first (D3): amount_reversed → reversed via reconcile, no createReversal", async () => {
    const order = await seedOrder({ status: "failed", attempts: 1, last_error: "timeout-after-commit", last_attempt_at: new Date().toISOString() });
    const { client, calls } = fakeStripe({ retrieveReversed: true });
    const r = await reverseTransferForOrder(order, { stripe: client });
    expect(r).toEqual({ outcome: "reversed", reversalId: null, via: "reconcile" });
    expect(calls).toContain(`transfers.retrieve:tr_${n}`);
    expect(calls.some((c) => c.startsWith("reversal:"))).toBe(false);
    expect(await rowState(order.id)).toMatchObject({ status: "reversed", via: "reconcile" });
    expect((await events(order.id)).map((e) => e.dedupe_key)).toEqual([`reversal:${order.id}:recovered`]);
  });

  it("retries exhausted → skipped attempts_exhausted, escalation exactly once across repeated calls", async () => {
    process.env.OPERATOR_ALERT_EMAIL = OPS;
    const order = await seedOrder({ status: "failed", attempts: REVERSAL_MAX_ATTEMPTS, last_error: "persistent", last_attempt_at: new Date().toISOString() });
    const { client, calls } = fakeStripe();
    const r1 = await reverseTransferForOrder(order, { stripe: client });
    expect(r1).toEqual({ outcome: "skipped", reason: "attempts_exhausted" });
    expect(calls.length).toBe(0); // terminal — no Stripe chatter
    expect((await events(order.id)).map((e) => e.dedupe_key)).toEqual([`reversal:${order.id}:escalated`]);
    expect(await outbox(`opalert:reversal_escalated:${order.id}`)).toBe(1);
    // Second pass: escalated flag now set — no new writes at all.
    const after = (await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id])).rows[0];
    const r2 = await reverseTransferForOrder(after, { stripe: client });
    expect(r2).toEqual({ outcome: "skipped", reason: "attempts_exhausted" });
    expect((await events(order.id)).length).toBe(1);
    expect(await outbox(`opalert:reversal_escalated:${order.id}`)).toBe(1);
    delete process.env.OPERATOR_ALERT_EMAIL;
  });

  it("boundary: failure at MAX attempts escalates in the same call", async () => {
    process.env.OPERATOR_ALERT_EMAIL = OPS;
    const order = await seedOrder({ status: "failed", attempts: REVERSAL_MAX_ATTEMPTS - 1, last_error: "x", last_attempt_at: new Date().toISOString() });
    const { client } = fakeStripe({ reversalFails: true });
    const r = await reverseTransferForOrder(order, { stripe: client });
    expect(r).toMatchObject({ outcome: "failed", attempts: REVERSAL_MAX_ATTEMPTS, escalated: true });
    expect((await events(order.id)).map((e) => e.dedupe_key)).toEqual([
      `reversal:${order.id}:failed:${REVERSAL_MAX_ATTEMPTS}`,
      `reversal:${order.id}:escalated`,
    ]);
    expect(await outbox(`opalert:reversal_escalated:${order.id}`)).toBe(1);
    expect(await rowState(order.id)).toMatchObject({ status: "failed", attempts: REVERSAL_MAX_ATTEMPTS, escalated: true });
    delete process.env.OPERATOR_ALERT_EMAIL;
  });

  it("D6: a broken record path never throws — the outcome still returns", async () => {
    consoleError.mockClear();
    const order = await seedOrder();
    const { client } = fakeStripe({ reversalFails: true });
    const brokenClient = {
      query: async () => {
        throw new Error("db write failed");
      },
    } as unknown as PoolClient;
    const r = await reverseTransferForOrder(order, { stripe: client, client: brokenClient });
    expect(r).toMatchObject({ outcome: "failed", attempts: 1 });
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("durable record failed"), expect.anything());
  });
});
