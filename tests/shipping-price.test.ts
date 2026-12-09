// Seller-set shipping price: validation at the single write choke point
// (createItem/updateItem), the pickup rule, buyer-facing totals, and the money
// path (Checkout lines, payout netting, refund). DB-free except the final
// block, which exercises the order snapshot through the real tools.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type Stripe from "stripe";
import { z, type ZodTypeAny } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeUpdateArgs, signChatConfirmToken, TOOLS, verifyChatConfirmToken } from "../src/chat.js";
import { pool, type ItemRow, type SellerRow } from "../src/db.js";
import { createItem, MAX_SHIPPING_PRICE_CENTS, ShippingPriceError, updateItem } from "../src/items.js";
import { cancelOrder } from "../src/order-flow.js";
import { createCheckoutSession, createRefundForOrder, createTransferForOrder, chargeTotalCents, refundCents, setStripeForTests } from "../src/stripe.js";
import { itemToPublic, registerTools } from "../src/tools.js";

delete process.env.EMBED_API_KEY;

type ToolResult = { isError?: boolean; content: { text: string }[] };
type RegisteredTool = {
  schema: Record<string, ZodTypeAny>;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
};

function toolsFor(seller: Pick<SellerRow, "id" | "display_name"> | null): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  registerTools(
    {
      registerTool: (name: string, config: { inputSchema: Record<string, ZodTypeAny> }, handler: RegisteredTool["handler"]) => {
        tools.set(name, { schema: config.inputSchema, handler });
      },
    },
    { seller: seller as SellerRow | null },
  );
  return tools;
}

const callTool = async (tools: Map<string, RegisteredTool>, name: string, args: Record<string, unknown>) => {
  // SDK parity (THI-958): the real server parses args through the tool's
  // zod shape (applying schema defaults) before the handler runs — mirror
  // that here, since handlers now trust their parsed args type.
  const parsed = z.object(tools.get(name)!.schema).parse(args) as Record<string, unknown>;
  const result = await tools.get(name)!.handler(parsed);
  return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
};

const itemRow = (overrides: Partial<ItemRow> = {}): ItemRow => ({
  id: "00000000-0000-4000-8000-000000000001",
  seller_id: "seller-1",
  title: "Oak desk",
  description: "",
  category: "other",
  condition: "good",
  brand: null,
  price_cents: 12000,
  currency: "EUR",
  location: null,
  weight_grams: null,
  dimensions_mm: null,
  shipping_tier: "parcel",
  shipping_price_cents: 700,
  images: [],
  attributes: {},
  status: "active",
  photo_required: true,
  created_at: new Date("2026-10-01T00:00:00Z"),
  ...overrides,
});

/** Routes pool.query by statement; `tier: null` models a missing/non-owned row. */
function fakePool(tier: string | null = "parcel", storedShippingCents = 0) {
  const queries: { text: string; params: unknown[] }[] = [];
  vi.spyOn(pool, "query").mockImplementation((async (text: string, params: unknown[] = []) => {
    queries.push({ text, params });
    if (text.includes("COUNT(*) FILTER")) return { rows: [{ creates_24h: "0", active: "0" }] };
    if (text.startsWith("SELECT shipping_tier")) return { rows: tier ? [{ shipping_tier: tier, shipping_price_cents: storedShippingCents }] : [] };
    if (text.includes("FROM categories")) return { rows: [{ name: "other", description: "", attribute_definitions: [] }] };
    if (text.includes("FROM wanted_items")) {
      return { rows: [{ id: "w1", buyer_id: "buyer-1", status: "active", expires_at: new Date(Date.now() + 3_600_000) }] };
    }
    if (text.includes("FROM wanted_responses")) return { rows: [{ count: "0" }] };
    if (text.includes("INSERT INTO wanted_responses")) return { rows: [{ id: "r1", published_at: null }] };
    if (text.includes("INSERT INTO items")) return { rows: [itemRow({ shipping_price_cents: params[15] as number })] };
    if (text.startsWith("UPDATE items")) return { rows: tier ? [itemRow()] : [] };
    return { rows: [] };
  }) as never);
  return queries;
}

const writes = (queries: { text: string }[]) =>
  queries.filter((q) => q.text.includes("INSERT INTO items") || q.text.startsWith("UPDATE items"));

const listingInput = (overrides: Partial<Parameters<typeof createItem>[0]> = {}) => ({
  seller_id: "seller-1",
  title: "Oak desk",
  description: "",
  category: "other",
  condition: "good",
  price_cents: 12000,
  currency: "EUR",
  shipping_tier: "parcel",
  images: [],
  ...overrides,
});

const seller = { id: "seller-1", display_name: "Seller" };
const invalidValues: [string, unknown][] = [
  ["negative", -1],
  ["fractional", 1.5],
  ["above the cap", MAX_SHIPPING_PRICE_CENTS + 1],
  ["a numeric string", "500"],
  ["NaN", Number.NaN],
];

describe("createItem shipping_price_cents", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(invalidValues)("rejects %s before any query runs", async (_label, value) => {
    const queries = fakePool();
    await expect(createItem(listingInput({ shipping_price_cents: value as number }))).rejects.toBeInstanceOf(ShippingPriceError);
    expect(queries).toHaveLength(0);
  });

  it.each([0, 1, MAX_SHIPPING_PRICE_CENTS])("stores %i", async (value) => {
    const queries = fakePool();
    const item = await createItem(listingInput({ shipping_price_cents: value }));
    expect(item.shipping_price_cents).toBe(value);
    expect(writes(queries)[0].text).toContain("shipping_price_cents");
  });

  it("defaults to 0 (free shipping) when unset", async () => {
    fakePool();
    expect((await createItem(listingInput())).shipping_price_cents).toBe(0);
  });

  it("rejects a non-zero charge on a local pickup listing, and accepts 0 or unset", async () => {
    const queries = fakePool();
    await expect(createItem(listingInput({ shipping_tier: "local", shipping_price_cents: 1 }))).rejects.toMatchObject({
      code: "invalid_shipping_price",
    });
    expect(writes(queries)).toHaveLength(0);
    await expect(createItem(listingInput({ shipping_tier: "local", shipping_price_cents: 0 }))).resolves.toBeTruthy();
    await expect(createItem(listingInput({ shipping_tier: "local" }))).resolves.toBeTruthy();
  });
});

describe("updateItem shipping_price_cents", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("writes the new price through a parameter", async () => {
    const queries = fakePool("parcel");
    await updateItem("item-1", "seller-1", { shipping_price_cents: 900 });
    const [update] = writes(queries);
    expect(update.text).toMatch(/shipping_price_cents = \$1/);
    expect(queries.at(-1)?.params[0]).toBe(900);
  });

  it.each(invalidValues)("rejects %s without writing", async (_label, value) => {
    const queries = fakePool("parcel");
    await expect(updateItem("item-1", "seller-1", { shipping_price_cents: value as number })).rejects.toBeInstanceOf(ShippingPriceError);
    expect(writes(queries)).toHaveLength(0);
  });

  it("rejects a non-zero charge on a local listing, and accepts 0", async () => {
    const queries = fakePool("local");
    await expect(updateItem("item-1", "seller-1", { shipping_price_cents: 500 })).rejects.toBeInstanceOf(ShippingPriceError);
    expect(writes(queries)).toHaveLength(0);
    await expect(updateItem("item-1", "seller-1", { shipping_price_cents: 0 })).resolves.toBeTruthy();
  });

  it("a missing or non-owned listing stays not-found, with no pickup error to leak its tier", async () => {
    fakePool(null);
    await expect(updateItem("item-1", "seller-1", { shipping_price_cents: 500 })).resolves.toBeNull();
  });
});

describe("updateItem location and shipping details", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("writes location, tier, weight and dimensions through parameters", async () => {
    const queries = fakePool("unknown");
    await updateItem("item-1", "seller-1", {
      location: "Lisboa, PT",
      shipping_tier: "parcel",
      weight_grams: 1000,
      dimensions_mm: "380x300x180",
    });
    const [update] = writes(queries);
    expect(update.text).toMatch(/shipping_tier = \$1, location = \$2, weight_grams = \$3, dimensions_mm = \$4/);
    expect(queries.at(-1)?.params.slice(0, 4)).toEqual(["parcel", "Lisboa, PT", 1000, "380x300x180"]);
  });

  it("refuses to switch to pickup-only while a shipping charge is stored", async () => {
    const queries = fakePool("parcel", 500);
    await expect(updateItem("item-1", "seller-1", { shipping_tier: "local" })).rejects.toBeInstanceOf(ShippingPriceError);
    expect(writes(queries)).toHaveLength(0);
  });

  it("allows the switch to pickup-only when the charge is cleared in the same update", async () => {
    fakePool("parcel", 500);
    await expect(updateItem("item-1", "seller-1", { shipping_tier: "local", shipping_price_cents: 0 })).resolves.toBeTruthy();
  });

  it("a missing or non-owned listing stays not-found when only the tier changes", async () => {
    fakePool(null);
    await expect(updateItem("item-1", "seller-1", { shipping_tier: "parcel" })).resolves.toBeNull();
  });
});

describe("update_listing tool details", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const seller = { id: "seller-1", display_name: "Fede" };

  it("accepts the new fields and rejects an unknown tier", async () => {
    fakePool("unknown");
    const tools = toolsFor(seller);
    const id = "00000000-0000-4000-8000-000000000001";
    const ok = await callTool(tools, "update_listing", { id, location: "Lisboa, PT", shipping_tier: "parcel" });
    expect(ok.isError).toBe(false);
    expect(() => z.object(tools.get("update_listing")!.schema).parse({ id, shipping_tier: "drone" })).toThrow();
  });

  it("names what an active listing still lacks, and stays silent once complete", async () => {
    fakePool("unknown");
    const base = vi.mocked(pool.query).getMockImplementation()!;
    const stored = { current: itemRow({ shipping_tier: "unknown", location: null }) };
    vi.spyOn(pool, "query").mockImplementation((async (text: string, params: unknown[] = []) =>
      text.startsWith("UPDATE items") ? { rows: [stored.current] } : base(text, params)) as never);
    const tools = toolsFor(seller);
    const id = "00000000-0000-4000-8000-000000000001";
    const incomplete = await callTool(tools, "update_listing", { id, title: "Oak desk" });
    expect(incomplete.body.missing_details).toEqual(["shipping_tier", "location"]);
    expect(incomplete.body.details_note).toMatch(/Ask the seller/);
    stored.current = itemRow({ shipping_tier: "parcel", location: "Lisboa, PT" });
    const complete = await callTool(tools, "update_listing", { id, title: "Oak desk" });
    expect(complete.body.missing_details).toBeUndefined();
  });
});

describe("listing tool surface", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["create_listing", "update_listing", "respond_to_wanted"])("%s validates shipping_price_cents bounds", (name) => {
    const field = toolsFor(seller).get(name)!.schema.shipping_price_cents;
    expect(field.safeParse(undefined).success).toBe(true);
    expect(field.safeParse(0).success).toBe(true);
    expect(field.safeParse(MAX_SHIPPING_PRICE_CENTS).success).toBe(true);
    expect(field.safeParse(MAX_SHIPPING_PRICE_CENTS + 1).success).toBe(false);
    expect(field.safeParse(-1).success).toBe(false);
    expect(field.safeParse(1.5).success).toBe(false);
    expect(field.safeParse("500").success).toBe(false);
  });

  it("create_listing reports the pickup rejection with its typed code", async () => {
    fakePool();
    const out = await callTool(toolsFor(seller), "create_listing", {
      title: "Sofa", price_cents: 1000, shipping_tier: "local", shipping_price_cents: 500,
    });
    expect(out.isError).toBe(true);
    expect(out.body.code).toBe("invalid_shipping_price");
  });

  it("update_listing reports the pickup rejection with its typed code", async () => {
    fakePool("local");
    const out = await callTool(toolsFor(seller), "update_listing", {
      id: "00000000-0000-4000-8000-000000000001", shipping_price_cents: 500,
    });
    expect(out.isError).toBe(true);
    expect(out.body.code).toBe("invalid_shipping_price");
  });

  it("respond_to_wanted stores the shipping price and applies the pickup rule", async () => {
    const queries = fakePool();
    const tools = toolsFor(seller);
    const base = { wanted_id: "00000000-0000-4000-8000-00000000000a", title: "Oak desk", price_cents: 12000 };
    const ok = await callTool(tools, "respond_to_wanted", { ...base, shipping_tier: "parcel", shipping_price_cents: 700 });
    expect(ok.body.item.shipping_price_cents).toBe(700);
    expect(ok.body.item.total_price_cents).toBe(12700);
    expect(writes(queries)).toHaveLength(1);

    const pickup = await callTool(tools, "respond_to_wanted", { ...base, shipping_tier: "local", shipping_price_cents: 700 });
    expect(pickup.isError).toBe(true);
    expect(pickup.body.code).toBe("invalid_shipping_price");
    expect(writes(queries)).toHaveLength(1);
  });

  it("itemToPublic returns the shipping price and the buyer total", () => {
    const shipped = itemToPublic(itemRow());
    expect(shipped.shipping_price_cents).toBe(700);
    expect(shipped.total_price_cents).toBe(12700);
    expect(itemToPublic(itemRow({ shipping_price_cents: 0 })).total_price_cents).toBe(12000);
  });

  it("the total of a local listing never includes shipping, matching the order snapshot", () => {
    expect(itemToPublic(itemRow({ shipping_tier: "local", shipping_price_cents: 700 })).total_price_cents).toBe(12000);
  });
});

describe("chat surface", () => {
  it("exposes shipping_price_cents on create_listing and update_listing with the shared cap", () => {
    for (const name of ["create_listing", "update_listing"]) {
      const tool = TOOLS.find((t) => t.function.name === name)!;
      const properties = tool.function.parameters.properties as Record<string, { maximum?: number }>;
      expect(properties.shipping_price_cents.maximum).toBe(MAX_SHIPPING_PRICE_CENTS);
    }
  });

  it("normalizeUpdateArgs keeps a valid value and fails closed on anything else", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(normalizeUpdateArgs({ id, shipping_price_cents: 700 })).toEqual({ ok: true, args: { id, shipping_price_cents: 700 } });
    for (const value of ["700", 1.5, -1, MAX_SHIPPING_PRICE_CENTS + 1]) {
      expect(normalizeUpdateArgs({ id, shipping_price_cents: value }).ok).toBe(false);
    }
  });

  it("a shipping confirmation op survives signing and verification", () => {
    const token = signChatConfirmToken("abc", "shipping=0", Math.floor(Date.now() / 1000) + 60);
    expect(verifyChatConfirmToken(token)).toEqual({ itemId: "abc", op: "shipping=0" });
  });
});

describe("money path includes shipping", () => {
  const order = { id: "o1", payment_intent_id: "pi_1", price_cents: 12000, shipping_price_cents: 700, currency: "EUR" };

  const stripeWithCharge = (amount: number, fee: number) => {
    const transfers: { amount: number }[] = [];
    const client = {
      paymentIntents: {
        retrieve: async () => ({
          // A1 presentment exactness (THI-2479): the fake presents the charge
          // for exactly what the balance transaction settled — every test in
          // this block pairs them.
          latest_charge: { id: "ch_1", status: "succeeded", amount, currency: "eur", balance_transaction: { amount, currency: "eur", fee } },
        }),
      },
      transfers: { create: async (params: { amount: number }) => { transfers.push(params); return { id: "tr_1" }; } },
    } as unknown as Stripe;
    return { client, transfers };
  };

  it("Checkout charges the item and shipping as separate lines summing to the order amount", async () => {
    let params: Stripe.Checkout.SessionCreateParams | undefined;
    const client = {
      checkout: { sessions: { create: async (p: Stripe.Checkout.SessionCreateParams) => { params = p; return { id: "cs_1" }; } } },
    } as unknown as Stripe;
    await createCheckoutSession(
      {
        orderId: "o1",
        item: { title: "Oak desk", currency: "EUR", price_cents: 12000 },
        shippingPriceCents: 700,
        expiresAt: new Date(Date.now() + 3_600_000),
        baseUrl: "https://thingery.test",
      },
      client,
    );
    const amounts = params!.line_items!.map((line) => line.price_data!.unit_amount);
    expect(amounts).toEqual([12000, 700]);
    expect(params!.line_items![1].price_data!.product_data!.name).toBe("Shipping");
    expect(amounts[0]! + amounts[1]!).toBe(chargeTotalCents(order));
    expect(params!.metadata).toEqual({ order_id: "o1" }); // no label metadata on flat orders
  });

  it("quote-mode Checkout: the Shipping line is the label amount, flat stays off, metadata carries the split", async () => {
    let params: Stripe.Checkout.SessionCreateParams | undefined;
    const client = {
      checkout: { sessions: { create: async (p: Stripe.Checkout.SessionCreateParams) => { params = p; return { id: "cs_2" }; } } },
    } as unknown as Stripe;
    const quoteOrder = { ...order, shipping_price_cents: 0, label_quote: { amount_cents: 733 } };
    await createCheckoutSession(
      {
        orderId: "o1",
        item: { title: "Oak desk", currency: "EUR", price_cents: 12000 },
        shippingPriceCents: 0,
        labelQuoteAmountCents: 733,
        expiresAt: new Date(Date.now() + 3_600_000),
        baseUrl: "https://thingery.test",
      },
      client,
    );
    const amounts = params!.line_items!.map((line) => line.price_data!.unit_amount);
    expect(amounts).toEqual([12000, 733]); // item + label — no flat line
    expect(params!.line_items![1].price_data!.product_data!.name).toBe("Shipping");
    expect(amounts[0]! + amounts[1]!).toBe(chargeTotalCents(quoteOrder));
    expect(params!.metadata).toEqual({ order_id: "o1", label_quote_amount_cents: "733" });
    expect(params!.payment_intent_data!.metadata).toEqual({ order_id: "o1", label_quote_amount_cents: "733" });
  });

  it("pays the seller the full price plus shipping — the platform covers the Stripe fee (THI-2130)", async () => {
    const { client, transfers } = stripeWithCharge(12700, 216);
    await createTransferForOrder(order, "acct_1", client);
    expect(transfers[0].amount).toBe(12700);
  });

  it("refuses to pay out when the charge excludes shipping", async () => {
    const { client, transfers } = stripeWithCharge(12000, 216);
    await expect(createTransferForOrder(order, "acct_1", client)).rejects.toThrow(/payout_charge_mismatch/);
    expect(transfers).toHaveLength(0);
  });

  it("refunds the buyer price plus shipping", async () => {
    let refunded: number | undefined;
    const client = {
      refunds: { create: async (p: { amount: number }) => { refunded = p.amount; return { id: "re_1" }; } },
    } as unknown as Stripe;
    await createRefundForOrder(order, "pi_1", client);
    expect(refunded).toBe(12700);
  });

  it("quote-mode full refund includes the label line the buyer paid", async () => {
    let refunded: number | undefined;
    const client = {
      refunds: { create: async (p: { amount: number }) => { refunded = p.amount; return { id: "re_2" }; } },
    } as unknown as Stripe;
    await createRefundForOrder({ ...order, shipping_price_cents: 0, label_quote: { amount_cents: 733 } }, "pi_1", client);
    expect(refunded).toBe(12733);
  });

  it("§6 settle-aware refunds: label retained / already refunded / policy matrix", async () => {
    // Matrix over refundCents — every combination the five sites can see.
    const base = { id: "o1", price_cents: 12000, shipping_price_cents: 0 };
    const quote = (extra: Record<string, unknown> = {}) => ({ amount_cents: 733, ...extra });
    // Flat mode: full amount, policies are irrelevant (no line to deduct).
    expect(refundCents({ ...base, shipping_price_cents: 700, label_quote: null, label_purchase: null }, "exclude_label")).toBe(12700);
    // Quote mode, no label bought (cancel before purchase, stale sale, never
    // shipped): full charge — the deployment never spent.
    expect(refundCents({ ...base, label_quote: quote(), label_purchase: null }, "exclude_label")).toBe(12733);
    expect(refundCents({ ...base, label_quote: quote(), label_purchase: null }, "include_label")).toBe(12733);
    // Platform label bought, excluding policy (cancel, stale, never-shipped,
    // admin): the line is the buyer's — refunded amount omits it.
    expect(refundCents({ ...base, label_quote: quote(), label_purchase: { shipment_id: "shp_1" } }, "exclude_label")).toBe(12000);
    // Platform label bought, including policy (carrier failure with a
    // platform label): the deployment's procurement failed — full refund.
    expect(refundCents({ ...base, label_quote: quote(), label_purchase: { shipment_id: "shp_1" } }, "include_label")).toBe(12733);
    // Own-label line refund already fired (labelrefund): remainder only,
    // regardless of policy — the two refunds pair to exactly the charge.
    expect(refundCents({ ...base, label_quote: quote({ line_refund_id: "re_line" }), label_purchase: null }, "exclude_label")).toBe(12000);
    expect(refundCents({ ...base, label_quote: quote({ line_refund_id: "re_line" }), label_purchase: null }, "include_label")).toBe(12000);
    // The impossible stack (C1): over-deduct, clamped to ≥ 0 and never above
    // the charge — refunds too little, alertable, never too much.
    expect(refundCents({ ...base, label_quote: quote({ line_refund_id: "re_line" }), label_purchase: { shipment_id: "shp_1" } }, "exclude_label")).toBe(11267);
  });


  it("§4 quote-mode payout: balance must equal the full charge; the seller receives the full base (no fee share)", async () => {
    // Charge 12733 (12000 item + 733 label), payout base 12000, fee 216 on
    // the whole charge: the seller receives the full 12000 base — the
    // platform absorbs the whole fee including the label line's slice
    // (THI-2130). The label line itself is still never transferable.
    const { client, transfers } = stripeWithCharge(12733, 216);
    await createTransferForOrder({ ...order, shipping_price_cents: 0, label_quote: { amount_cents: 733 } }, "acct_1", client);
    expect(transfers).toHaveLength(1);
    expect(transfers[0].amount).toBe(12000);
  });

  it("§4 rule 1: a balance transaction that omits the label line fails closed (no wrong transfer)", async () => {
    const { client, transfers } = stripeWithCharge(12000, 216); // base only, not the charge
    await expect(
      createTransferForOrder({ ...order, shipping_price_cents: 0, label_quote: { amount_cents: 733 } }, "acct_1", client),
    ).rejects.toThrow(/payout_charge_mismatch/);
    expect(transfers).toHaveLength(0);
  });

  it("B1 (THI-1013): a zero remainder refunds nothing due — no Stripe call, no throw", async () => {
    // Free item + bought label, excluding policy: the charge IS the label
    // line, so the remainder is 0 — Stripe would reject amount 0 with
    // invalid_request_error and the old code threw, wedging every refund
    // site. Regression: the helper settles without calling Stripe.
    const created: number[] = [];
    const client = {
      refunds: { create: async (p: { amount: number }) => { created.push(p.amount); return { id: "re_never" }; } },
    } as unknown as Stripe;
    const free = { id: "o1", payment_intent_id: "pi_1", price_cents: 0, shipping_price_cents: 0, currency: "EUR", label_quote: { amount_cents: 733 }, label_purchase: { shipment_id: "shp_1" } };
    const r = await createRefundForOrder(free, "pi_1", client, "exclude_label");
    expect(created).toEqual([]); // no zero-amount refund attempt ever reaches Stripe
    expect(r).toEqual({ nothingDue: true, id: null });
    // Same zero remainder with the own-label line already refunded: the line
    // refund id surfaces so refund_id reconcile guards stay sound.
    const lineRefunded = { ...free, label_purchase: null, label_quote: { amount_cents: 733, line_refund_id: "re_line" } };
    const r2 = await createRefundForOrder(lineRefunded, "pi_1", client, "exclude_label");
    expect(created).toEqual([]);
    expect(r2).toEqual({ nothingDue: true, id: "re_line" });
  });

  it("B1-sibling (THI-1013): a zero payout base settles without a transfer", async () => {
    // Free listing in quote mode: the buyer's charge is the label line only,
    // which never enters the payout base. The old netting throw wedged the
    // order in payout_pending forever; now it is an explicit zero-base
    // outcome with no Stripe call (Stripe rejects amount-0 transfers too).
    const { client, transfers } = stripeWithCharge(733, 88);
    const free = { ...order, price_cents: 0, shipping_price_cents: 0, label_quote: { amount_cents: 733 } };
    const t = await createTransferForOrder(free, "acct_1", client);
    expect(transfers).toHaveLength(0);
    expect(t).toEqual({ zeroBase: true, id: null });
  });
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString = process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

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

describe.skipIf(!available)("shipping price through the order flow (DB)", () => {
  let db: pg.Client;
  let sellerTools: Map<string, RegisteredTool>;
  let buyerTools: Map<string, RegisteredTool>;
  let sellerId = "";
  let buyerId = "";
  const address = { name: "B", line1: "Via Roma 1", city: "Milan", postal_code: "20100", country: "IT" };

  const list = async (args: Record<string, unknown> = {}) => {
    const created = await callTool(sellerTools, "create_listing", {
      title: "Oak desk", price_cents: 12000, shipping_tier: "parcel", shipping_price_cents: 700,
      images: ["https://cdn.test/desk.jpg"], ...args,
    });
    expect(created.isError).toBe(false);
    return created.body.item as { id: string; shipping_price_cents: number; total_price_cents: number };
  };

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, email_outbox RESTART IDENTITY CASCADE");
    const { rows } = await db.query<{ id: string; display_name: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email)
       VALUES ('ship-fixture-s', 'ship-seller', 'ship-s@t.dev'), ('ship-fixture-b', 'ship-buyer', 'ship-b@t.dev')
       RETURNING id, display_name`,
    );
    sellerId = rows[0].id;
    buyerId = rows[1].id;
    sellerTools = toolsFor(rows[0]);
    buyerTools = toolsFor(rows[1]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setStripeForTests(null);
    delete process.env.STRIPE_SECRET_KEY;
  });

  it("returns the shipping price and total on get_item, search_items and my_listings", async () => {
    const item = await list();
    expect(item.shipping_price_cents).toBe(700);
    expect(item.total_price_cents).toBe(12700);

    const got = await callTool(buyerTools, "get_item", { id: item.id });
    expect(got.body.item).toMatchObject({ shipping_price_cents: 700, total_price_cents: 12700 });
    const found = await callTool(buyerTools, "search_items", {});
    expect(found.body.results[0]).toMatchObject({ shipping_price_cents: 700, total_price_cents: 12700 });
    const mine = await callTool(sellerTools, "my_listings", {});
    expect(mine.body.items[0]).toMatchObject({ shipping_price_cents: 700, total_price_cents: 12700 });
  });

  it("a pickup listing charges no shipping", async () => {
    const rejected = await callTool(sellerTools, "create_listing", {
      title: "Oak desk", price_cents: 12000, shipping_tier: "local", shipping_price_cents: 700,
    });
    expect(rejected.body.code).toBe("invalid_shipping_price");
    expect((await db.query("SELECT COUNT(*)::int AS n FROM items")).rows[0].n).toBe(0);

    const item = await list({ shipping_tier: "local", shipping_price_cents: undefined });
    const ordered = await callTool(buyerTools, "create_order", { item_id: item.id });
    expect(ordered.body.order).toMatchObject({ fulfillment: "pickup", shipping_price_cents: 0, total_price_cents: 12000 });
  });

  it("changing the listing's shipping price leaves an existing order's snapshot untouched", async () => {
    const item = await list();
    const ordered = await callTool(buyerTools, "create_order", { item_id: item.id, shipping_address: address });
    expect(ordered.body.order).toMatchObject({ shipping_price_cents: 700, total_price_cents: 12700 });

    const updated = await callTool(sellerTools, "update_listing", { id: item.id, shipping_price_cents: 1500 });
    expect(updated.body.item).toMatchObject({ shipping_price_cents: 1500, total_price_cents: 13500 });

    const order = await callTool(buyerTools, "get_order", { order_id: ordered.body.order.id });
    expect(order.body.order).toMatchObject({ shipping_price_cents: 700, total_price_cents: 12700 });
    const row = await db.query("SELECT shipping_price_cents FROM orders WHERE id = $1", [ordered.body.order.id]);
    expect(row.rows[0].shipping_price_cents).toBe(700);
  });

  it("Stripe orders charge, refund and pay out the snapshot including shipping", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_shipping";
    await db.query("UPDATE sellers SET stripe_account_id = 'acct_x', stripe_onboarded_at = now() WHERE id = $1", [sellerId]);
    let session: Stripe.Checkout.SessionCreateParams | undefined;
    let refunded: number | undefined;
    let transferred: number | undefined;
    const client = {
      checkout: { sessions: { create: async (p: Stripe.Checkout.SessionCreateParams) => { session = p; return { id: "cs_ship", url: "https://pay.test/ship" }; } } },
      paymentIntents: {
        retrieve: async () => ({
          // The mint now presents item + shipping + stored fee (2% × 12700 + 40 = 294).
          latest_charge: { id: "ch_1", status: "succeeded", amount: 12994, currency: "eur", balance_transaction: { amount: 12994, currency: "eur", fee: 216 } },
        }),
      },
      transfers: { create: async (p: { amount: number }) => { transferred = p.amount; return { id: "tr_ship" }; } },
      refunds: { create: async (p: { amount: number }) => { refunded = p.amount; return { id: "re_ship" }; } },
    } as unknown as Stripe;
    setStripeForTests(client);

    const item = await list();
    const ordered = await callTool(buyerTools, "create_order", { item_id: item.id, shipping_address: address });
    expect(ordered.body.payment_url).toBe("https://pay.test/ship");
    expect(ordered.body.order).toMatchObject({ payment_mode: "stripe", shipping_price_cents: 700, buyer_protection_fee_cents: 294, total_price_cents: 12994 });
    expect(session!.line_items!.map((line) => line.price_data!.unit_amount)).toEqual([12000, 700, 294]);

    // The seller raises shipping after the buyer ordered: money still follows the snapshot.
    await callTool(sellerTools, "update_listing", { id: item.id, shipping_price_cents: 1500 });
    const orderId = ordered.body.order.id as string;
    await db.query("UPDATE orders SET status = 'sold', payment_intent_id = 'pi_ship', status_changed_at = now() WHERE id = $1", [orderId]);
    await db.query("UPDATE items SET status = 'sold' WHERE id = $1", [item.id]);

    const snapshot = (await db.query("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
    await createTransferForOrder(snapshot, "acct_x", client);
    expect(transferred).toBe(12700); // full gross — R1: the fee never touches seller net (THI-2130)

    await cancelOrder(orderId, buyerId, "changed mind");
    expect(refunded).toBe(12994); // full charge back — fee line included
  });

  it("B1 regression (THI-1013): free item + bought label — cancel settles the zero remainder without a Stripe refund", async () => {
    // Fails against pre-fix code: the charge is the label line only, so the
    // cancel-site remainder is 0 and Stripe (here: the fake, mirroring the
    // real invalid_request_error on amount 0) rejects it — cancelOrder threw
    // and the order stayed wedged in `sold`. With the fix the transition
    // fires and no zero-amount refund is ever attempted.
    process.env.STRIPE_SECRET_KEY = "sk_test_b1";
    await db.query("UPDATE sellers SET stripe_account_id = 'acct_x', stripe_onboarded_at = now() WHERE id = $1", [sellerId]);
    const created: number[] = [];
    const client = {
      checkout: { sessions: { create: async () => ({ id: "cs_b1", url: "https://pay.test/b1" }) } },
      refunds: {
        create: async (p: { amount: number }) => {
          created.push(p.amount);
          if (p.amount <= 0) throw new Error("invalid_request_error: amount must be greater than 0");
          return { id: "re_b1" };
        },
      },
    } as unknown as Stripe;
    setStripeForTests(client);

    // Free listing in the quote-mode shape: price 0, flat shipping stored 0 —
    // the buyer's charge is the label line only (snapshot the label purchase
    // onto the row below, as the §5 flow leaves it after buying the label).
    // The row keeps buyer_protection_fee_cents = 0 (explicit here): post-D3 a
    // minted zero-base order would carry the €0.40 floor, so the zero-
    // remainder branch this regression guards is exactly the pre-fee
    // population — label line == whole charge → remainder 0 → no refund call.
    const item = await list({ price_cents: 0, shipping_price_cents: 0 });
    const ordered = await callTool(buyerTools, "create_order", { item_id: item.id, shipping_address: address });
    expect(ordered.body.order).toMatchObject({ payment_mode: "stripe" });
    const orderId = ordered.body.order.id as string;
    await db.query(
      `UPDATE orders SET status = 'sold', payment_intent_id = 'pi_b1', status_changed_at = now(), buyer_protection_fee_cents = 0,
         label_quote = '{"amount_cents":733}', label_purchase = '{"shipment_id":"shp_1"}' WHERE id = $1`,
      [orderId],
    );
    await db.query("UPDATE items SET status = 'sold' WHERE id = $1", [item.id]);

    await cancelOrder(orderId, buyerId, "changed mind"); // must not throw
    const row = (await db.query("SELECT status, refund_id FROM orders WHERE id = $1", [orderId])).rows[0];
    // #8 cancel → refunding, then the inline settle fires #21 refund_confirmed —
    // the same terminal the charge.refunded webhook produces for a real refund.
    expect(row.status).toBe("refunded"); // the unwind completed — the path never breaks
    expect(row.refund_id).toBeNull(); // nothing due, nothing recorded
    expect(created).toEqual([]); // no refunds.create with amount <= 0 ever reached Stripe
  });

    it("§6 + C1: a stacked row (label_purchase ∧ line_refund_id) still refunds, clamped, and files one operator alert", async () => {
    let refunded: number | undefined;
    const client = {
      refunds: { create: async (p: { amount: number }) => { refunded = p.amount; return { id: "re_3" }; } },
    } as unknown as Stripe;
    const baseOrder = { id: "o1", payment_intent_id: "pi_1", price_cents: 12000, shipping_price_cents: 700, currency: "EUR" };
    const stacked = { ...baseOrder, shipping_price_cents: 0, label_quote: { amount_cents: 733, line_refund_id: "re_line" }, label_purchase: { shipment_id: "shp_1" } };
    process.env.OPERATOR_ALERT_EMAIL = "ops@test.dev";
    try {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      await createRefundForOrder(stacked, "pi_1", client, "exclude_label");
      expect(refunded).toBe(11267); // 12000 + 733 − 733 (retained) − 733 (already refunded)
      expect(spy).toHaveBeenCalledWith(expect.stringContaining("C1 stacked state"));
      const row = await pool.query("SELECT to_email, subject, template FROM email_outbox WHERE dedupe_key = $1", [`opalert:label_stack:${baseOrder.id}`]);
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0].to_email).toBe("ops@test.dev");
      expect(row.rows[0].subject).toContain(baseOrder.id);
      // Deduped: a second refund attempt on the same row alerts once.
      await createRefundForOrder(stacked, "pi_1", client, "exclude_label");
      const again = await pool.query("SELECT count(*)::int AS c FROM email_outbox WHERE dedupe_key = $1", [`opalert:label_stack:${baseOrder.id}`]);
      expect(again.rows[0].c).toBe(1);
      spy.mockRestore();
    } finally {
      delete process.env.OPERATOR_ALERT_EMAIL;
    }
  });


});
