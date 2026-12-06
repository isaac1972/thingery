// THI-3166 (spec docs/specs/import-shipping-details.md): the import flow's
// core side — city fill from the seller's default saved address (opt-in via
// location_source on create_listing), the machine missing_shipping_details
// report (create_listing / update_listing / my_listings), and the reserved
// parcel_size_suggestion attribute treatment. Tool-level tests on the
// registerTools harness with a routed fake pool (pattern of
// tests/shipping-price.test.ts); no DB, no LLM, no network.

import { z, type ZodTypeAny } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAddress } from "../src/addresses.js";
import { pool, type ItemRow, type SellerRow } from "../src/db.js";
import { missingShippingDetails, PARCEL_SIZES } from "../src/items.js";
import { registerTools } from "../src/tools.js";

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
  // SDK parity: parse through the tool's zod shape (applying defaults) before
  // the handler runs, exactly like the real server.
  const parsed = z.object(tools.get(name)!.schema).parse(args) as Record<string, unknown>;
  const result = await tools.get(name)!.handler(parsed);
  return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
};

const itemRow = (overrides: Partial<ItemRow> = {}): ItemRow => ({
  id: "00000000-0000-4000-8000-000000000001",
  seller_id: "seller-1",
  title: "Vintage wooden puzzle set",
  description: "",
  category: "other",
  condition: "good",
  brand: null,
  price_cents: 12000,
  currency: "EUR",
  location: null,
  weight_grams: null,
  dimensions_mm: null,
  shipping_tier: "unknown",
  shipping_price_cents: 0,
  images: [],
  attributes: {},
  status: "active",
  photo_required: true,
  created_at: new Date("2026-12-01T00:00:00Z"),
  ...overrides,
});

const addressRow = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: "a1",
  account_id: "seller-1",
  label: "Home",
  name: "F Test",
  line1: "Via Test 1",
  line2: null,
  city: "Milano",
  postal_code: "20100",
  country: "IT",
  is_default: true,
  verification: { status: "not_checked" },
  created_at: new Date("2026-11-01T00:00:00Z"),
  updated_at: new Date("2026-11-01T00:00:00Z"),
  last_used_at: null,
  ...overrides,
});

/** Routed fake pool: models the default saved address (`defaultAddr: null` =
 *  no default row), and echoes the INSERT params back as the created row so
 *  assertions see exactly what createItem wrote (params: 8=location,
 *  11=shipping_tier, 15=shipping_price_cents). */
function fakePool(defaultAddr: Record<string, unknown> | null = null) {
  vi.spyOn(pool, "query").mockImplementation((async (text: string, params: unknown[] = []) => {
    if (text.includes("COUNT(*) FILTER")) return { rows: [{ creates_24h: "0", active: "0", seller_created_at: new Date("2025-01-01") }] };
    if (text.includes("FROM categories")) return { rows: [{ name: "other", description: "", attribute_definitions: [] }] };
    if (text.includes("FROM account_addresses") && text.includes("AND is_default")) {
      return { rows: defaultAddr ? [defaultAddr] : [] };
    }
    if (text.includes("INSERT INTO items")) {
      return {
        rows: [
          itemRow({
            location: (params[8] as string | null) ?? null,
            shipping_tier: params[11] as string,
            shipping_price_cents: params[15] as number,
          }),
        ],
      };
    }
    if (text.startsWith("UPDATE items")) return { rows: [itemRow()] };
    if (text.includes("FROM items i LEFT JOIN sellers")) return { rows: [itemRow()] };
    if (text.startsWith("SELECT shipping_tier")) return { rows: [{ shipping_tier: "parcel", shipping_price_cents: 0 }] };
    return { rows: [] };
  }) as never);
}

const seller = { id: "seller-1", display_name: "Seller" };

const createArgs = (overrides: Record<string, unknown> = {}) => ({
  title: "Vintage wooden puzzle set",
  category: "other",
  condition: "good",
  price_cents: 12000,
  currency: "EUR",
  shipping_tier: "parcel",
  images: ["https://img.example.com/p.jpg"],
  ...overrides,
});

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("create_listing city fill from the default saved address (THI-3166 §1)", () => {
  it("fills 'City, CC' from the default address when location_source is set and no location given", async () => {
    fakePool(addressRow());
    const { isError, body } = await callTool(toolsFor(seller), "create_listing", createArgs({ location_source: "default_address" }));
    expect(isError).toBe(false);
    // City + ISO country only — never street, postal code, name or label.
    expect(body.item.location).toBe("Milano, IT");
    expect(JSON.stringify(body)).not.toContain("Via Test");
    expect(JSON.stringify(body)).not.toContain("20100");
    expect(body.note).toContain("default saved address");
    expect(body.note).toContain("Milano");
    // Location filled → the report no longer names city; a parcel-tier
    // listing with no size info still names parcel_size.
    expect(body.missing_shipping_details).toEqual(["parcel_size"]);
    // The prose twin (PR #563) is satisfied: omitted when nothing is missing.
    expect(body.missing_details).toBeUndefined();
  });

  it("never overrides an explicit location; the two together are invalid_params", async () => {
    fakePool(addressRow());
    const both = await callTool(toolsFor(seller), "create_listing", createArgs({ location: "Rome, IT", location_source: "default_address" }));
    expect(both.isError).toBe(true);
    expect(both.body.code).toBe("invalid_params");

    const explicit = await callTool(toolsFor(seller), "create_listing", createArgs({ location: "Rome, IT" }));
    expect(explicit.body.item.location).toBe("Rome, IT");
    expect(explicit.body.note).toBeUndefined();
  });

  it("no default address → location stays unset, city is reported missing, note says why", async () => {
    fakePool(null);
    const { isError, body } = await callTool(toolsFor(seller), "create_listing", createArgs({ location_source: "default_address" }));
    expect(isError).toBe(false);
    expect(body.item.location).toBeNull();
    expect(body.missing_shipping_details).toContain("city");
    expect(body.note).toContain("No default saved address");
  });

  it("no location_source → legacy behaviour: no fill, no note", async () => {
    fakePool(addressRow()); // a default exists but must NOT be read
    const { body } = await callTool(toolsFor(seller), "create_listing", createArgs({}));
    expect(body.item.location).toBeNull();
    expect(body.note).toBeUndefined();
    // Parcel tier + no size info → city and parcel_size are reported.
    expect(body.missing_shipping_details).toEqual(["city", "parcel_size"]);
  });
});

describe("defaultAddress (THI-3166 §1)", () => {
  it("returns the account's single default row", async () => {
    fakePool(addressRow());
    const row = await defaultAddress("seller-1");
    expect(row?.city).toBe("Milano");
    expect(row?.country).toBe("IT");
    expect(row?.is_default).toBe(true);
  });

  it("returns null when no default is set", async () => {
    fakePool(null);
    expect(await defaultAddress("seller-1")).toBeNull();
  });
});

describe("missingShippingDetails (THI-3166 §4)", () => {
  const item = (overrides: Partial<ItemRow> = {}) => itemRow({ status: "active", ...overrides });

  it("unknown tier + no location + no size info → all three tokens", () => {
    expect(missingShippingDetails(item())).toEqual(["city", "shipping_tier", "parcel_size"]);
  });

  it.each(["unknown", "parcel"])("tier %s needs a parcel size when no dims and no suggestion", (tier) => {
    // An `unknown` tier is itself missing (no cost quoted), so it reports both
    // tokens; a named parcel tier only lacks the box size.
    const expected = tier === "unknown" ? ["shipping_tier", "parcel_size"] : ["parcel_size"];
    expect(missingShippingDetails(item({ shipping_tier: tier, location: "Milano, IT" }))).toEqual(expected);
  });

  it.each(["locker", "bulky", "local"])("tier %s never asks for a parcel size", (tier) => {
    expect(missingShippingDetails(item({ shipping_tier: tier, location: "Milano, IT" }))).toEqual([]);
  });

  it("explicit dimensions suppress parcel_size", () => {
    expect(missingShippingDetails(item({ dimensions_mm: "380x300x180" }))).toEqual(["city", "shipping_tier"]);
  });

  it("a well-formed parcel_size_suggestion attribute suppresses parcel_size", () => {
    expect(missingShippingDetails(item({ attributes: { parcel_size_suggestion: "s" } }))).toEqual(["city", "shipping_tier"]);
  });

  it.each(PARCEL_SIZES)("suggestion '%s' counts as a known size", (size) => {
    expect(missingShippingDetails(item({ attributes: { parcel_size_suggestion: size } }))).not.toContain("parcel_size");
  });

  it("a malformed suggestion is treated as absent (passthrough key, validated on read)", () => {
    for (const junk of ["xxl", 2, true, null]) {
      expect(missingShippingDetails(item({ attributes: { parcel_size_suggestion: junk } }))).toContain("parcel_size");
    }
  });

  it("a stored (non-active) listing reports nothing", () => {
    expect(missingShippingDetails(item({ status: "stored" }))).toEqual([]);
    expect(missingShippingDetails(item({ status: "sold" }))).toEqual([]);
  });

  it("a fully specified listing reports nothing", () => {
    expect(
      missingShippingDetails(item({ location: "Milano, IT", shipping_tier: "parcel", dimensions_mm: "380x300x180" })),
    ).toEqual([]);
  });
});

describe("missing_shipping_details surfaces (THI-3166 §4)", () => {
  it("create_listing carries the report for the created row", async () => {
    fakePool(null);
    const { body } = await callTool(toolsFor(seller), "create_listing", createArgs({}));
    expect(body.missing_shipping_details).toEqual(["city", "parcel_size"]);
  });

  it("update_listing carries the report for the updated row", async () => {
    fakePool(null);
    const { body } = await callTool(toolsFor(seller), "update_listing", { id: itemRow().id, status: "active" });
    expect(body.missing_shipping_details).toEqual(["city", "shipping_tier", "parcel_size"]);
    // The agent-facing prose twin is unchanged.
    expect(body.missing_details).toEqual(["shipping_tier", "location"]);
  });

  it("update_listing omits the field when nothing is missing", async () => {
    fakePool(null);
    vi.spyOn(pool, "query").mockImplementation((async (text: string) => {
      if (text.startsWith("UPDATE items")) {
        return { rows: [itemRow({ location: "Milano, IT", shipping_tier: "parcel", dimensions_mm: "380x300x180" })] };
      }
      if (text.includes("FROM items WHERE")) return { rows: [itemRow({ location: "Milano, IT", shipping_tier: "parcel" })] };
      if (text.startsWith("SELECT shipping_tier")) return { rows: [{ shipping_tier: "parcel", shipping_price_cents: 0 }] };
      return { rows: [] };
    }) as never);
    const { body } = await callTool(toolsFor(seller), "update_listing", { id: itemRow().id, status: "active" });
    expect(body.missing_shipping_details).toBeUndefined();
  });

  it("my_listings items carry the report; fully-specified items omit it", async () => {
    fakePool(null);
    vi.spyOn(pool, "query").mockImplementation((async (text: string) => {
      if (text.includes("COUNT(*) FILTER")) return { rows: [{ creates_24h: "0", active: "0", seller_created_at: new Date("2025-01-01") }] };
      if (text.includes("FROM items WHERE seller_id")) {
        return {
          rows: [
            itemRow(),
            itemRow({ id: "00000000-0000-4000-8000-000000000002", location: "Milano, IT", shipping_tier: "parcel", dimensions_mm: "380x300x180" }),
          ],
        };
      }
      return { rows: [] };
    }) as never);
    const { body } = await callTool(toolsFor(seller), "my_listings", {});
    expect(body.items[0].missing_shipping_details).toEqual(["city", "shipping_tier", "parcel_size"]);
    expect(body.items[1].missing_shipping_details).toBeUndefined();
  });
});
