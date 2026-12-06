// P2-2 acceptance: three messy real-world exports ingest cleanly.
//
// Fixtures (tests/fixtures/import/):
//   1. negozio-export.csv       — Italian refurbisher Excel dump: windows-1252,
//                                 semicolons, banner rows, comma decimals, € cells,
//                                 out-of-stock row, quoted multi-URL image cell.
//   2. ebay-seller.csv          — eBay File Exchange: CRLF, quoted cells with
//                                 embedded commas and a literal newline, USD,
//                                 numeric ConditionID codes, Image 1..2 URL columns.
//   3. woocommerce-products.csv — WooCommerce export: UTF-8 BOM, dot-decimal
//                                 prices but hand-edited comma-decimal weights,
//                                 boolean flag column, multi-URL Images cell.
//
// The runs go through the REAL pipeline (loadSource → mapRows → planSync →
// McpClient → executor) against an in-process MCP-over-HTTP stub that mirrors
// the server's response shapes (my_listings items, create_listing { item },
// describe_category nested attribute_definitions). Live-transport proof
// without Postgres; the compose-stack end-to-end is exercised separately.

import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cmdDryRun, cmdSync, mapRows } from "../src/import-cli/run.js";
import { loadSource } from "../src/import-cli/source.js";
import { parseMapping } from "../src/import-cli/mapping.js";
import type { ImportState } from "../src/import-cli/plan.js";

// --- MCP stub --------------------------------------------------------------------------

interface StubItem {
  id: string;
  title: string;
  description: string;
  category: string;
  condition: string;
  price_cents: number;
  currency: string;
  shipping_price_cents: number;
  images: string[];
  attributes: Record<string, unknown>;
  status: string;
}

function startStubMcp(): Promise<{ server: Server; url: string; items: Map<string, StubItem>; calls: Map<string, number> }> {
  const items = new Map<string, StubItem>();
  const calls = new Map<string, number>();
  let nextId = 1;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const req1 = JSON.parse(body) as { id: number; params?: { name?: string; arguments?: Record<string, unknown> } };
      const name = req1.params?.name ?? "";
      const args = req1.params?.arguments ?? {};
      calls.set(name, (calls.get(name) ?? 0) + 1);
      let payload: unknown;
      if (name === "my_listings") {
        const status = String(args.status ?? "active");
        payload = { items: [...items.values()].filter((i) => i.status === status).map(toPublic) };
      } else if (name === "describe_category") {
        payload = {
          category: { name: args.category, attribute_definitions: STUB_CATEGORY_DEFS[String(args.category) ?? ""] ?? [] },
        };
      } else if (name === "create_listing") {
        const id = `itm_${String(nextId++).padStart(4, "0")}`;
        const item: StubItem = {
          id,
          title: String(args.title ?? ""),
          description: String(args.description ?? ""),
          category: String(args.category ?? "other"),
          condition: String(args.condition ?? "good"),
          price_cents: Number(args.price_cents ?? 0),
          currency: String(args.currency ?? "EUR"),
          shipping_price_cents: typeof args.shipping_price_cents === "number" ? args.shipping_price_cents : 0,
          images: Array.isArray(args.images) ? (args.images as string[]) : [],
          attributes: (typeof args.attributes === "object" && args.attributes !== null ? args.attributes : {}) as Record<string, unknown>,
          status: String(args.status ?? "active"),
        };
        items.set(id, item);
        payload = { item: toPublic(item) };
      } else if (name === "update_listing") {
        const id = String(args.id ?? "");
        const existing = items.get(id);
        if (existing === undefined) {
          reply(res, req1.id, { error: "not found", code: "not_found" });
          return;
        }
        Object.assign(existing, {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.condition !== undefined ? { condition: args.condition } : {}),
          ...(args.price_cents !== undefined ? { price_cents: args.price_cents } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(typeof args.attributes === "object" && args.attributes !== null ? { attributes: args.attributes } : {}),
        });
        payload = { item: toPublic(existing) };
      } else {
        payload = {};
      }
      reply(res, req1.id, payload);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}/mcp`, items, calls });
    });
  });
}

/** Shape of the server's itemToPublic(): price is a nested object. */
function toPublic(item: StubItem): Record<string, unknown> {
  return {
    ...item,
    price: { amount: item.price_cents / 100, currency: item.currency, cents: item.price_cents },
  };
}

function reply(res: import("node:http").ServerResponse, id: number, payload: unknown): void {
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
    }),
  );
}

/** Mirrors the live registry (required keys included — see db seed). */
const STUB_CATEGORY_DEFS: Record<string, Array<{ key: string; type?: string; required?: boolean }>> = {
  computers: [{ key: "model", type: "string", required: true }],
  phones: [{ key: "model", type: "string", required: true }],
  electronics: [{ key: "model", type: "string" }],
  home: [
    { key: "material", type: "string" },
    { key: "color", type: "string" },
  ],
  collectibles: [{ key: "franchise", type: "string" }],
};

// --- shared helpers ---------------------------------------------------------------------

const FIXTURES = join(import.meta.dirname, "fixtures", "import");

async function loadMapping(name: string) {
  const raw = JSON.parse(await readFile(join(FIXTURES, `${name}.mapping.json`), "utf-8"));
  const parsed = parseMapping(raw);
  if (!parsed.ok) throw new Error(`fixture mapping ${name} invalid: ${parsed.error}`);
  return parsed.mapping;
}

const stub = await startStubMcp();
let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "thg-import-fixtures-"));
});
afterAll(async () => {
  stub.server.close();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

// --- fixture 1: Italian refurbisher ------------------------------------------------------

describe("fixture: Italian refurbisher Excel dump (windows-1252, banner, comma decimals)", () => {
  const file = join(FIXTURES, "negozio-export.csv");

  it("maps every row (except the out-of-stock one) with correct coercion", async () => {
    const mapping = await loadMapping("negozio-export");
    const table = await loadSource(file, mapping);
    expect(table.meta.encoding).toBe("windows-1252");
    expect(table.headers[0]).toBe("Cod. Art."); // header_row: 4 skipped the banners
    const mapped = mapRows(table, mapping, { requireSku: false });
    expect(mapped.invalidRows).toEqual([]);
    expect(mapped.skippedRows.map((r) => r.row)).toEqual([3]); // RF-003 quantity 0
    const bySku = new Map(mapped.validRows.map((r) => [r.draft.external_sku, r.draft]));
    const rf1 = bySku.get("RF-001")!;
    expect(rf1.price_cents).toBe(35000);
    expect(rf1.condition).toBe("like_new"); // "Come nuovo"
    expect(rf1.weight_grams).toBe(1450); // "1,45" kg
    expect(rf1.attributes.model).toBe("RF-001");
    expect(rf1.category).toBe("computers");
    const rf2 = bySku.get("RF-002")!;
    expect(rf2.price_cents).toBe(109990); // "1.099,90"
    expect(rf2.condition).toBe("good"); // synonym from the mapping file
    expect(rf2.weight_grams).toBe(350);
    expect(rf2.images).toEqual([]);
    const rf4 = bySku.get("RF-004")!;
    expect(rf4.images).toEqual(["https://img.example.com/hp-1.jpg", "https://img.example.com/hp-2.jpg"]);
    expect(rf4.price_cents).toBe(12000); // "120"
    expect(rf4.condition).toBe("fair"); // "Discreto"
  });

  it("dry-runs clean offline against the stub (exit 0)", async () => {
    const mapping = await loadMapping("negozio-export");
    const reportPath = join(tmp, "negozio-dry.json");
    const code = await cmdDryRun(
      { file, serverUrl: stub.url, apiKey: "thg_test", quiet: true, reportJsonPath: reportPath, delayMs: 0 },
      mapping,
      () => {},
    );
    expect(code).toBe(0);
    const report = JSON.parse(await readFile(reportPath, "utf-8")) as { counts: Record<string, number> };
    expect(report.counts).toMatchObject({ create: 4, update: 0, unchanged: 0, invalid: 0, skipped: 1 });
  });
});

// --- fixture 2: eBay File Exchange --------------------------------------------------------

describe("fixture: eBay seller CSV (CRLF, embedded newline, USD, ConditionID, Image 1..2)", () => {
  const file = join(FIXTURES, "ebay-seller.csv");

  it("maps every row with correct coercion", async () => {
    const mapping = await loadMapping("ebay-seller");
    const table = await loadSource(file, mapping);
    const mapped = mapRows(table, mapping, { requireSku: false });
    expect(mapped.invalidRows).toEqual([]);
    expect(mapped.skippedRows.map((r) => r.row)).toEqual([3]); // NSW-LITE-TQ quantity 0
    const bySku = new Map(mapped.validRows.map((r) => [r.draft.external_sku, r.draft]));
    const pol = bySku.get("POL-600-01")!;
    expect(pol.price_cents).toBe(4999);
    expect(pol.currency).toBe("USD");
    expect(pol.condition).toBe("good"); // ConditionID 3000
    expect(pol.category).toBe("collectibles"); // pinned value
    expect(pol.attributes.ebay_category_id).toBe("293"); // string, not number
    expect(pol.attributes.ebay_format).toBe("FixedPrice");
    const luke = bySku.get("SW-77-LUKE")!;
    expect(luke.price_cents).toBe(8950);
    expect(luke.condition).toBe("like_new"); // ConditionID 4000
    expect(luke.description).toContain("\n"); // embedded newline survived
    expect(luke.images).toEqual(["https://img.example.com/luke-1.jpg", "https://img.example.com/luke-2.jpg"]); // also_from
    expect(luke.attributes.ebay_format).toBe("Auction");
    const nik = bySku.get("NIK-FM2-BODY")!;
    expect(nik.images).toEqual(["https://img.example.com/nikon-1.jpg"]); // notaurl.gif dropped
  });

  it("dry-runs clean against the stub (exit 0)", async () => {
    const mapping = await loadMapping("ebay-seller");
    const code = await cmdDryRun(
      { file, serverUrl: stub.url, apiKey: "thg_test", quiet: true, delayMs: 0 },
      mapping,
      () => {},
    );
    expect(code).toBe(0);
  });
});

// --- fixture 3: WooCommerce export ---------------------------------------------------------

describe("fixture: WooCommerce export (UTF-8 BOM, mixed decimal conventions, flags)", () => {
  const file = join(FIXTURES, "woocommerce-products.csv");

  it("maps every row (except the zero-stock one) with correct coercion", async () => {
    const mapping = await loadMapping("woocommerce-products");
    const table = await loadSource(file, mapping);
    expect(table.headers[0]).toBe("ID"); // BOM stripped
    const mapped = mapRows(table, mapping, { requireSku: false });
    expect(mapped.invalidRows).toEqual([]);
    expect(mapped.skippedRows.map((r) => r.row)).toEqual([2]); // WC-LAMP-01 stock 0
    const bySku = new Map(mapped.validRows.map((r) => [r.draft.external_sku, r.draft]));
    const table02 = bySku.get("WC-TABLE-02")!;
    expect(table02.price_cents).toBe(24000);
    expect(table02.weight_grams).toBe(38500); // "38,5" comma decimal → weight_kg
    expect(table02.images).toHaveLength(2);
    expect(table02.attributes.featured).toBe(true);
    expect(table02.attributes.tags).toBe("vintage,noce");
    expect(table02.category).toBe("home");
    const desk = bySku.get("WC-DESK-01")!;
    expect(desk.price_cents).toBe(42500); // dot decimal
    expect(desk.weight_grams).toBe(42500); // 42.50 kg dot decimal
    expect(desk.images).toEqual([]);
    expect(desk.attributes.featured).toBe(true);
    const chair = bySku.get("WC-CHAIR-07")!;
    expect(chair.weight_grams).toBe(3200); // "3,2"
    expect(chair.images).toHaveLength(5);
    expect(chair.attributes.featured).toBe(false);
  });

  it("dry-runs clean against the stub (exit 0)", async () => {
    const mapping = await loadMapping("woocommerce-products");
    const code = await cmdDryRun(
      { file, serverUrl: stub.url, apiKey: "thg_test", quiet: true, delayMs: 0 },
      mapping,
      () => {},
    );
    expect(code).toBe(0);
  });
});

// --- live apply + idempotent re-sync (fixture 1 through the real executor) -----------------

describe("sync --apply publishes fixture 1 and re-syncs idempotently", () => {
  const file = join(FIXTURES, "negozio-export.csv");
  let statePath: string;

  beforeAll(() => {
    statePath = join(tmp, "negozio.state.json");
  });

  it("creates 4 listings and records them in the state file", async () => {
    const mapping = await loadMapping("negozio-export");
    const code = await cmdSync(
      { file, serverUrl: stub.url, apiKey: "thg_test", apply: true, yes: true, requireSku: false, delistMissing: false, statePath, quiet: true, delayMs: 0 },
      mapping,
      () => {},
    );
    expect(code).toBe(0);
    expect(stub.items.size).toBe(4);
    const skus = [...stub.items.values()].map((i) => i.attributes.external_sku).sort();
    expect(skus).toEqual(["RF-001", "RF-002", "RF-004", "RF-005"]);
    const state = JSON.parse(await readFile(statePath, "utf-8")) as ImportState;
    expect(Object.keys(state).sort()).toEqual(["RF-001", "RF-002", "RF-004", "RF-005"]);
    for (const entry of Object.values(state)) {
      expect(entry.id).toMatch(/^itm_\d{4}$/);
      expect(entry.hash).toHaveLength(32);
    }
  });

  it("re-syncs the same export with zero API writes (unchanged)", async () => {
    const mapping = await loadMapping("negozio-export");
    stub.calls.set("create_listing", 0);
    stub.calls.set("update_listing", 0);
    const code = await cmdSync(
      { file, serverUrl: stub.url, apiKey: "thg_test", apply: true, yes: true, requireSku: false, delistMissing: false, statePath, quiet: true, delayMs: 0 },
      mapping,
      () => {},
    );
    expect(code).toBe(0);
    expect(stub.calls.get("create_listing")).toBe(0);
    expect(stub.calls.get("update_listing")).toBe(0);
    expect(stub.items.size).toBe(4);
  });

  it("re-syncs a changed export as updates (price change on RF-002)", async () => {
    const mapping = await loadMapping("negozio-export");
    const dir = await mkdtemp(join(tmpdir(), "thg-import-change-"));
    try {
      const changedPath = join(dir, "changed.csv");
      // Price edit uses pure ASCII+comma cells so the byte-level latin1 round
      // trip is lossless (cp1252 "€" is 0x80, which latin1 mangles).
      const text = (await readFile(file, "latin1")).replace("1.099,90", "999,90");
      await writeFile(changedPath, text, "latin1");
      const code = await cmdSync(
        { file: changedPath, serverUrl: stub.url, apiKey: "thg_test", apply: true, yes: true, requireSku: false, delistMissing: false, statePath, quiet: true, delayMs: 0 },
        mapping,
        () => {},
      );
      expect(code).toBe(0);
      expect(stub.calls.get("update_listing")).toBe(1);
      expect(stub.items.size).toBe(4);
      const updated = [...stub.items.values()].find((i) => i.attributes.external_sku === "RF-002");
      expect(updated?.price_cents).toBe(99990);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
