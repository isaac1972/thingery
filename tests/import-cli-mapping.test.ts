// P2-2 unit tests: column mapping + row application (mapping.ts).

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { autoMap, mappingTemplate, applyMapping, parseMapping, type MappingFile } from "../src/import-cli/mapping.js";
import { readTable } from "../src/import-cli/csv.js";
import { loadSource } from "../src/import-cli/source.js";

const baseMapping = (): MappingFile => ({
  version: 1,
  source: { header_row: 1, decimal_comma: "auto", skip_zero_quantity: true },
  defaults: { currency: "EUR", condition: "good", shipping_tier: "unknown", status: "active", category: "other" },
  columns: { attributes: {} },
});

const ctx = (headers: string[], mapping: MappingFile) => ({
  headers,
  decimalComma: mapping.source.decimal_comma,
  defaults: mapping.defaults,
  skipZeroQuantity: mapping.source.skip_zero_quantity,
});

describe("autoMap", () => {
  it("maps Italian headers with accents to slots", () => {
    const m = autoMap(["Titolo", "Prezzo (IVA incl.)", "Quantità", "Cod. Art.", "Foto"]);
    expect(m.columns.title?.from).toBe("Titolo");
    expect(m.columns.price_cents?.from).toBe("Prezzo (IVA incl.)");
    expect(m.columns.price_cents?.via).toBe("money");
    expect(m.columns.quantity?.via).toBe("quantity");
    expect(m.columns.external_sku?.from).toBe("Cod. Art.");
    expect(m.columns.images?.via).toBe("images");
  });

  it("never maps two headers onto the same slot", () => {
    const m = autoMap(["Prezzo", "Prezzo vendita"]);
    expect(Object.values(m.columns).filter((c) => c?.from === "Prezzo" || c?.from === "Prezzo vendita")).toHaveLength(1);
  });

  it("adds weight_kg interpretation for kg headers", () => {
    const m = autoMap(["Peso (kg)"]);
    expect(m.columns.weight_grams?.via).toBe("weight_kg");
  });

  it("matches extended headers by word-prefix (SKU interno, Prezzo al pubblico)", () => {
    const m = autoMap(["SKU interno", "Prezzo al pubblico IVA incl", "Quantità disponibile"]);
    expect(m.columns.external_sku?.from).toBe("SKU interno");
    expect(m.columns.price_cents?.from).toBe("Prezzo al pubblico IVA incl");
    expect(m.columns.price_cents?.via).toBe("money");
    expect(m.columns.quantity?.from).toBe("Quantità disponibile");
  });

  it("maps product-link headers onto attributes.external_url (THI-3117)", () => {
    for (const header of ["URL", "Product URL", "Link", "Product Link", "url prodotto"]) {
      const m = autoMap(["Titolo", header]);
      expect(m.columns.attributes.external_url?.from).toBe(header);
      expect(m.columns.attributes.external_url?.type).toBe("string");
    }
  });

  it("never re-takes a header the slot loop already claimed", () => {
    // "shop" is a location alias; only the untouched url-ish header maps.
    const m = autoMap(["Shop", "Product URL"]);
    expect(m.columns.location?.from).toBe("Shop");
    expect(m.columns.attributes.external_url?.from).toBe("Product URL");
  });

  it("leaves attributes.external_url unset without a link header", () => {
    const m = autoMap(["Titolo", "Prezzo"]);
    expect(m.columns.attributes.external_url).toBeUndefined();
  });
});

describe("mappingTemplate", () => {
  it("documents the found headers and stays schema-valid", () => {
    const t = mappingTemplate(["Titolo", "Prezzo"], "export.csv");
    expect(t._readme.join("\n")).toContain("Titolo");
    expect(parseMapping(t).ok).toBe(true);
  });
});

describe("applyMapping", () => {
  const headers = ["Titolo", "Descrizione", "Prezzo", "Condizione", "Marca", "Quantità", "SKU", "Foto 1", "Foto 2"];
  const row = ["ThinkPad T480 i5", "8GB RAM, SSD nuovo", "€ 350,00", "Come nuovo", "Lenovo", "3", "TP-480-001", "https://img.example.com/a.jpg", "foto non valida"];

  it("produces a full draft with cents, canonical condition and image filtering", () => {
    const m: MappingFile = {
      ...baseMapping(),
      columns: {
        ...baseMapping().columns,
        title: { from: "Titolo" },
        description: { from: "Descrizione" },
        price_cents: { from: "Prezzo", via: "money" },
        condition: { from: "Condizione" },
        brand: { from: "Marca" },
        quantity: { from: "Quantità", via: "quantity" },
        external_sku: { from: "SKU" },
        images: { from: "Foto 1", via: "images" },
        attributes: {},
      },
    };
    const { draft, diagnostics } = applyMapping(row, m, ctx(headers, m));
    expect(draft).toBeDefined();
    expect(draft!.price_cents).toBe(35000);
    expect(draft!.condition).toBe("like_new");
    expect(draft!.currency).toBe("EUR");
    expect(draft!.images).toEqual(["https://img.example.com/a.jpg"]);
    expect(draft!.external_sku).toBe("TP-480-001");
    // second image column exists but is not mapped → no error, just unused
    expect(diagnostics.some((d) => d.severity === "error")).toBe(false);
  });

  it("skips zero-quantity rows with an info diagnostic", () => {
    const m = baseMapping();
    m.columns.quantity = { from: "Quantità", via: "quantity" };
    const { draft, skipped, diagnostics } = applyMapping(
      ["x", "", "10", "", "", "0", "", "", ""],
      m,
      ctx(headers, m),
    );
    expect(draft).toBeUndefined();
    expect(skipped).toBe(true);
    expect(diagnostics.some((d) => d.field === "quantity" && d.severity === "info")).toBe(true);
  });

  it("errors on missing title and price but keeps collecting other diagnostics", () => {
    const m = baseMapping();
    m.columns.price_cents = { value: "" };
    const { draft, diagnostics } = applyMapping(["", "", "", "", "", "", "", "", ""], m, ctx(headers, m));
    expect(draft).toBeUndefined();
    const errors = diagnostics.filter((d) => d.severity === "error").map((d) => d.field);
    expect(errors).toContain("title");
    expect(errors).toContain("price_cents");
    // SKU warn still present
    expect(diagnostics.some((d) => d.field === "external_sku" && d.severity === "warn")).toBe(true);
  });

  it("maps shop-specific condition synonyms from the mapping file", () => {
    const m = baseMapping();
    m.columns.title = { from: "Titolo" };
    m.columns.price_cents = { from: "Prezzo", via: "money" };
    m.columns.condition = { value: "rigenerato", synonyms: { rigenerato: "like_new" } };
    const { draft } = applyMapping(["Titolo ok", "", "10", "", "", "", "", "", ""], m, ctx(headers, m));
    expect(draft!.condition).toBe("like_new");
  });

  it("warns on a non-https attributes.external_url but keeps the row valid (THI-3117)", () => {
    const m = baseMapping();
    m.columns.title = { from: "Titolo" };
    m.columns.price_cents = { from: "Prezzo", via: "money" };
    m.columns.attributes = { external_url: { from: "Link", type: "string" } };
    const bad = applyMapping(
      ["Titolo ok", "10", "http://shop.example/p"],
      m,
      ctx(["Titolo", "Prezzo", "Link"], m),
    );
    expect(bad.draft!.attributes.external_url).toBe("http://shop.example/p");
    expect(bad.diagnostics.some((d) => d.field === "attributes.external_url" && d.severity === "warn")).toBe(true);

    const good = applyMapping(
      ["Titolo ok", "10", "https://shop.example/p?ref=feed"],
      m,
      ctx(["Titolo", "Prezzo", "Link"], m),
    );
    expect(good.draft!.attributes.external_url).toBe("https://shop.example/p?ref=feed");
    expect(good.diagnostics.some((d) => d.field === "attributes.external_url")).toBe(false);
  });

  it("coerces attribute values and respects declared types", () => {
    const m = baseMapping();
    m.columns.attributes = {
      RAM: { from: "Descrizione", type: "string" },
      anno: { value: "2021", type: "number" },
      garanzia: { value: "sì", type: "boolean" },
    };
    m.columns.title = { value: "Titolo" };
    m.columns.price_cents = { value: "10" };
    const { draft } = applyMapping(["", "8GB RAM", "", "", "", "", "", "", ""], m, ctx(headers, m));
    expect(draft!.attributes).toEqual({ RAM: "8GB RAM", anno: 2021, garanzia: true });
  });

  it("truncates over-long titles with a warning", () => {
    const m = baseMapping();
    m.columns.title = { value: "x".repeat(250) };
    m.columns.price_cents = { value: "10" };
    const { draft, diagnostics } = applyMapping(["", "", "", "", "", "", "", "", ""], m, ctx(headers, m));
    expect(draft!.title).toHaveLength(200);
    expect(diagnostics.some((d) => d.field === "title" && d.severity === "warn")).toBe(true);
  });

  it("collects images from also_from columns (eBay Image 1..N URL)", () => {
    const m = baseMapping();
    m.columns.title = { value: "Titolo" };
    m.columns.price_cents = { value: "10" };
    m.columns.images = { from: "Foto 1", via: "images", also_from: ["Foto 2"] };
    const { draft, diagnostics } = applyMapping(
      ["", "", "", "", "", "", "", "https://img.example.com/a.jpg", "notaurl.jpg;https://img.example.com/b.jpg"],
      m,
      ctx(headers, m),
    );
    expect(draft!.images).toEqual(["https://img.example.com/a.jpg", "https://img.example.com/b.jpg"]);
    expect(diagnostics.some((d) => d.field === "images" && d.severity === "warn")).toBe(true);
  });

  it("rejects unknown also_from columns gracefully (cells read empty)", () => {
    const m = baseMapping();
    m.columns.title = { value: "Titolo" };
    m.columns.price_cents = { value: "10" };
    m.columns.images = { from: "Foto 1", via: "images", also_from: ["Foto Mancante"] };
    const { draft, diagnostics } = applyMapping(
      ["", "", "", "", "", "", "", "https://img.example.com/a.jpg", ""],
      m,
      ctx(headers, m),
    );
    expect(draft!.images).toEqual(["https://img.example.com/a.jpg"]);
    expect(diagnostics.some((d) => d.severity === "error")).toBe(false);
  });
});

describe("parseMapping", () => {
  it("accepts a minimal file with only required fields", () => {
    const res = parseMapping({ version: 1, columns: { title: { from: "Titolo" }, price_cents: { from: "Prezzo", via: "money" } } });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.mapping.defaults.currency).toBe("EUR");
      expect(res.mapping.source.header_row).toBe(1);
    }
  });

  it("rejects bad via values and unknown defaults", () => {
    expect(parseMapping({ version: 1, columns: { title: { via: "magic" } } }).ok).toBe(false);
    expect(parseMapping({ version: 1, defaults: { condition: "mint" } }).ok).toBe(false);
    expect(parseMapping({ version: 2 }).ok).toBe(false);
  });
});

describe("header_row banner skip", () => {
  it("reads the banner as the first non-blank row; records keep the rest", () => {
    const text = "Il mio negozio SRL;;\n;;\nTitolo;Prezzo\nTavolo;100\n";
    const table = readTable(text, { delimiter: ";" });
    // Line 1 (the banner) becomes headers; the degenerate banner line and the
    // real header stay in records until loadSource applies header_row.
    expect(table.headers).toEqual(["Il mio negozio SRL", "unnamed", "unnamed.2"]);
    expect(table.records[0]).toEqual(["", "", ""]); // degenerate banner line
    expect(table.records[1]).toEqual(["Titolo", "Prezzo", ""]); // real header, padded
    expect(table.records[2]).toEqual(["Tavolo", "100", ""]);
  });

  it("loadSource re-points headers at header_row below the banner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thg-import-"));
    try {
      const file = join(dir, "banner.csv");
      await writeFile(file, "Il mio negozio SRL;;\n;;\nTitolo;Prezzo;Qta\nTavolo;100;2\n", "utf-8");
      // header_row counts non-blank rows of the file (banner = 1, junk = 2,
      // real header = 3).
      const mapping = {
        version: 1,
        source: { header_row: 3, decimal_comma: "auto", skip_zero_quantity: true },
        defaults: { currency: "EUR", condition: "good", shipping_tier: "unknown", status: "active", category: "other" },
        columns: { attributes: {} },
      } as MappingFile;
      const loaded = await loadSource(file, mapping);
      expect(loaded.headers).toEqual(["Titolo", "Prezzo", "Qta"]);
      expect(loaded.records).toEqual([["Tavolo", "100", "2"]]);
      // Shape stats are recounted against the final width, not the banner's.
      expect(loaded.meta.paddedRows).toBe(0);
      expect(loaded.meta.raggedRows).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
