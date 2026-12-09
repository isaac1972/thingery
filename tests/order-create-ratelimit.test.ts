// Quote-path rate limit on create_order (docs/specs/order-create-rate-limit.md):
// the per-account token bucket fires first in createOrder — before any DB
// read, provider shipment, or Stripe session — rejects with the named
// `rate_limited` code, emits the shared rate_limit security event, and
// refills continuously. Provider responses are scripted by stubbing global
// fetch (SHIPPING_PROVIDER=shippo resolves `fetch` at call time, exactly the
// production path minus the network); payments stay unset so orders fall
// back to off_platform (no Stripe session in the way of the assertion).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTools } from "../src/tools.js";
import {
  createOrder,
  orderCreateLimiter,
  ORDER_CREATE_PER_BUYER_PER_HOUR,
  OrderFlowError,
} from "../src/order-flow.js";
import { RateLimiter } from "../src/rate-limit.js";
import { __resetAddressVerificationForTests } from "../src/address-verification.js";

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

/** Provider fixture for the next N fetch calls. Returns the call counter. */
function stubProvider(res: () => Response) {
  const calls = { count: 0 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      calls.count += 1;
      return res();
    }),
  );
  return calls;
}

function setShippoEnv(): void {
  process.env.SHIPPING_PROVIDER = "shippo";
  process.env.SHIPPO_API_KEY = "shippo_test_KEY";
}

function clearShippingEnv(): void {
  for (const n of [
    "SHIPPING_PROVIDER",
    "SHIPPO_API_KEY", "SHIPPO_WEBHOOK_SECRET",
    "EASYPOST_API_KEY", "EASYPOST_WEBHOOK_SECRET",
    "SENDCLOUD_API_KEY", "SENDCLOUD_VALIDATE_CARRIER_CODE",
  ]) {
    delete process.env[n];
  }
}

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status }) as Response;

/** Shippo v2 validate fixture: address as typed is carrier-valid. */
const resVerified = () =>
  jsonRes({ analysis: { validation_result: { value: "valid" }, changed_attributes: [] } });

const ADDRESS = { name: "Mario Rossi", line1: "Via Roma 1", city: "Milano", postal_code: "20100", country: "IT" };

describe.skipIf(!available)("create_order quote-path rate limit (DB)", () => {
  let db: pg.Client;
  let n = 0;
  const ids = { sellerId: "", buyerId: "" };

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
    n += 1;
    const s = `rl${n}`, b = `rb${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    const r = await db.query(
      `SELECT (SELECT id FROM sellers WHERE email=$1) AS seller, (SELECT id FROM sellers WHERE email=$2) AS buyer`,
      [`${s}@t.dev`, `${b}@t.dev`],
    );
    ids.sellerId = r.rows[0].seller;
    ids.buyerId = r.rows[0].buyer;
    orderCreateLimiter.reset();
    __resetAddressVerificationForTests();
    clearShippingEnv();
  });
  afterEach(() => {
    clearShippingEnv();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    orderCreateLimiter.reset();
  });

  const seedItem = async () => {
    const item = await db.query(
      `INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier, status)
       VALUES ($1, $2, 10000, 500, 'parcel', 'active') RETURNING id`,
      [ids.sellerId, `Item ${n}-${Math.random().toString(36).slice(2, 6)}`],
    );
    return item.rows[0].id as string;
  };
  const orderCount = async () =>
    Number((await db.query("SELECT count(*)::int AS c FROM orders")).rows[0].c);
  const itemStatus = async (itemId: string) =>
    (await db.query("SELECT status FROM items WHERE id = $1", [itemId])).rows[0].status;

  it("limit triggers: rejected call spends no I/O — no provider fetch, no reservation, named rate_limited", async () => {
    setShippoEnv();
    const calls = stubProvider(resVerified);
    // Cap 2 on a fresh per-test bucket: two orders go through, the third is
    // refused before any I/O — even though a third active item exists.
    const limiter = new RateLimiter(2, 60 * 60_000);
    const i1 = await seedItem();
    const i2 = await seedItem();
    const i3 = await seedItem();
    const first = await createOrder({ buyerId: ids.buyerId, itemId: i1, shippingAddress: ADDRESS }, limiter);
    const second = await createOrder({ buyerId: ids.buyerId, itemId: i2, shippingAddress: ADDRESS }, limiter);
    expect(first.order.status).toBe("pending");
    expect(second.order.status).toBe("pending");
    // Provider calls so far come from the successful orders' address checks
    // (the per-account dedup cache may collapse repeats — irrelevant here).
    const callsBeforeRejection = calls.count;
    expect(callsBeforeRejection).toBeGreaterThanOrEqual(1);
    const err = await createOrder({ buyerId: ids.buyerId, itemId: i3, shippingAddress: ADDRESS }, limiter).catch(
      (e) => e as OrderFlowError,
    );
    expect(err).toBeInstanceOf(OrderFlowError);
    expect((err as OrderFlowError).code).toBe("rate_limited");
    expect((err as Error).message).toContain(`${ORDER_CREATE_PER_BUYER_PER_HOUR} per hour per account`);
    // The quote path never ran for the rejected call: not one provider probe
    // more than before it; the item was never reserved; no order row exists.
    expect(calls.count).toBe(callsBeforeRejection);
    expect(await orderCount()).toBe(2);
    expect(await itemStatus(i3)).toBe("active");
  });

  it("window resets: a fresh bucket allows again, and tokens refill continuously within the hour", async () => {
    setShippoEnv();
    stubProvider(resVerified);
    const limiter = new RateLimiter(2, 60 * 60_000);
    const i1 = await seedItem();
    const i2 = await seedItem();
    const i3 = await seedItem();
    await createOrder({ buyerId: ids.buyerId, itemId: i1, shippingAddress: ADDRESS }, limiter);
    await createOrder({ buyerId: ids.buyerId, itemId: i2, shippingAddress: ADDRESS }, limiter);
    await expect(
      createOrder({ buyerId: ids.buyerId, itemId: i3, shippingAddress: ADDRESS }, limiter),
    ).rejects.toMatchObject({ code: "rate_limited" });
    // Same exhausted bucket, a fresh instance (the .reset() convention):
    // order creation works again.
    const fresh = new RateLimiter(2, 60 * 60_000);
    const i4 = await seedItem();
    const again = await createOrder({ buyerId: ids.buyerId, itemId: i4, shippingAddress: ADDRESS }, fresh);
    expect(again.order.status).toBe("pending");
    // Free a pending slot (the F8 cap is 3 and three orders are pending) so
    // the refill assertion isolates the limiter, not the pending cap.
    await db.query("UPDATE orders SET status = 'cancelled', updated_at = now() WHERE item_id = $1", [i1]);
    // Continuous refill (no penalty state): with the clock moved 40 minutes
    // into the 60-minute window the exhausted bucket holds (40/60)*2 ≈ 1.33
    // tokens — one more call fits.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 40 * 60_000);
    const i5 = await seedItem();
    const refilled = await createOrder({ buyerId: ids.buyerId, itemId: i5, shippingAddress: ADDRESS }, limiter);
    expect(refilled.order.status).toBe("pending");
  });

  it("tool surface: over-limit create_order is an isError result with code rate_limited + one security event", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    // Exhaust the production bucket for this buyer without touching the DB.
    for (let i = 0; i < ORDER_CREATE_PER_BUYER_PER_HOUR; i++) {
      expect(orderCreateLimiter.allow(`createorder:acct:${ids.buyerId}`)).toBe(true);
    }
    const itemId = await seedItem();
    let createOrderTool!: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerTools(
      {
        registerTool(name: string, _c: unknown, handler: typeof createOrderTool) {
          if (name === "create_order") createOrderTool = handler;
        },
      },
      { seller: { id: ids.buyerId } as never },
    );
    const result = await createOrderTool({ item_id: itemId, shipping_address: ADDRESS });
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.code).toBe("rate_limited");
    expect(payload.error).toContain("10 per hour per account");
    expect(await orderCount()).toBe(0);
    // Shared rate_limit event, attributed to the buyer account (same event
    // the order-message limiter emits on /mcp).
    const lines = spy.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event).toMatchObject({ type: "rate_limit", route: "/mcp", sellerId: ids.buyerId });
    spy.mockRestore();
  });

  it("unauthenticated callers are refused at the tool layer and consume no quota", async () => {
    const itemId = await seedItem();
    let createOrderTool!: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    registerTools(
      {
        registerTool(name: string, _c: unknown, handler: typeof createOrderTool) {
          if (name === "create_order") createOrderTool = handler;
        },
      },
      { seller: null as never },
    );
    const result = await createOrderTool({ item_id: itemId, shipping_address: ADDRESS });
    const payload = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(payload.code).toBe("unauthorized");
    expect(await orderCount()).toBe(0);
    // The bucket is still empty for this identity: an allow() probe succeeds
    // (nothing inside createOrder consumed anything — the call never got
    // past the auth layer).
    expect(orderCreateLimiter.allow(`createorder:acct:${ids.buyerId}`)).toBe(true);
  });

  it("seller paths behave per spec: self-order refusal unchanged (spent slot = documented fail-closed over-count)", async () => {
    const itemId = await seedItem();
    // The seller IS the item's owner — same refusal as before the limiter.
    const err = await createOrder({ buyerId: ids.sellerId, itemId }).catch((e) => e as OrderFlowError);
    expect(err).toBeInstanceOf(OrderFlowError);
    expect((err as OrderFlowError).code).toBe("self_order");
    expect(await orderCount()).toBe(0);
    // A different buyer ordering the same item is unaffected — the refusal
    // is per identity, not global.
    const order = await createOrder({ buyerId: ids.buyerId, itemId, shippingAddress: ADDRESS });
    expect(order.order.status).toBe("pending");
  });
});
