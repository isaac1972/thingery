// P2-2 unit tests: messy-value coercion (normalize.ts).

import { describe, expect, it } from "vitest";
import {
  cleanText,
  normalizeKey,
  parseMoney,
  parseNumber,
  coerceValue,
  normalizeCondition,
  normalizeShippingTier,
  isUsableImageUrl,
} from "../src/import-cli/normalize.js";

describe("cleanText", () => {
  it("strips zero-width chars, NBSP and collapses whitespace", () => {
    expect(cleanText("ThinkPad\u200b T480\u00a0 i5")).toBe("ThinkPad T480 i5");
  });
  it("strips HTML tags from WooCommerce-style cells", () => {
    expect(cleanText("<p>Bel camera</p>\n<b>usata</b>")).toBe("Bel camera\nusata");
  });
  it("keeps plain text untouched", () => {
    expect(cleanText("Prezzo: € 120,00")).toBe("Prezzo: € 120,00");
  });
});

describe("normalizeKey", () => {
  it("strips accents, punctuation, case for alias lookup", () => {
    expect(normalizeKey("Quantità ")).toBe("quantita");
    expect(normalizeKey("Prezzo (IVA incl.)")).toBe("prezzo iva incl");
    expect(normalizeKey("Cod. Art.")).toBe("cod art");
  });
});

describe("parseMoney", () => {
  it("parses Italian comma-decimal with thousand dots", () => {
    expect(parseMoney("€ 1.234,56", "auto")).toEqual({ ok: true, cents: 123456, currency: "EUR" });
    expect(parseMoney("1.234,56", "auto").ok).toBe(true);
  });
  it("parses English point-decimal with comma thousands", () => {
    expect(parseMoney("€ 1,234.56", "auto")).toEqual({ ok: true, cents: 123456, currency: "EUR" });
  });
  it("respects an explicit decimal_comma setting", () => {
    // No symbol present → currency stays unset (the mapping default applies).
    expect(parseMoney("1.234,56", "yes")).toEqual({ ok: true, cents: 123456, currency: undefined });
    expect(parseMoney("1,234.56", "no")).toEqual({ ok: true, cents: 123456, currency: undefined });
  });
  it("reads dot-only thousands groups the Italian way (auto)", () => {
    expect(parseMoney("1.234", "auto")).toEqual({ ok: true, cents: 123400, currency: undefined });
    expect(parseMoney("12.500", "auto").cents).toBe(1250000);
    // …but keeps 1-2 digit decimals as decimals
    expect(parseMoney("12.5", "auto").cents).toBe(1250);
  });
  it("handles currency symbols and codes", () => {
    expect(parseMoney("$ 99.99", "auto")).toEqual({ ok: true, cents: 9999, currency: "USD" });
    expect(parseMoney("12,50 GBP", "auto")).toEqual({ ok: true, cents: 1250, currency: "GBP" });
  });
  it("rejects garbage", () => {
    expect(parseMoney("_da definire_", "auto").ok).toBe(false);
    expect(parseMoney("", "auto").ok).toBe(false);
  });
  it("rejects two decimal separators (ambiguous mess)", () => {
    expect(parseMoney("1.234,56,78", "auto").ok).toBe(false);
  });
});

describe("parseNumber / coerceValue", () => {
  it("parses comma-decimal numbers", () => {
    expect(parseNumber("2,5", "auto")).toBe(2.5);
  });
  it("auto coercion prefers number, then boolean, then string", () => {
    expect(coerceValue("42", "auto", "auto")).toEqual({ ok: true, value: 42 });
    expect(coerceValue("sì", "auto", "auto")).toEqual({ ok: true, value: true });
    expect(coerceValue("no", "auto", "auto")).toEqual({ ok: true, value: false });
    expect(coerceValue("nero", "auto", "auto")).toEqual({ ok: true, value: "nero" });
  });
  it("type: number fails loudly on non-numeric", () => {
    expect(coerceValue("nero", "number", "auto").ok).toBe(false);
  });
});

describe("normalizeCondition", () => {
  it("maps Italian condition words to canonical values", () => {
    expect(normalizeCondition("Nuovo").value).toBe("new");
    expect(normalizeCondition("come nuovo").value).toBe("like_new");
    expect(normalizeCondition("buone condizioni").value).toBe("good");
    expect(normalizeCondition("discreto").value).toBe("fair");
  });
  it("accepts canonical values case-insensitively", () => {
    expect(normalizeCondition("LIKE_NEW").value).toBe("like_new");
  });
  it("maps shop-specific synonyms from the mapping file", () => {
    expect(normalizeCondition("rigenerato", { rigenerato: "like_new" }).value).toBe("like_new");
  });
  it("reports unrecognized values for the dry-run report", () => {
    const res = normalizeCondition("quasi nuovo ma no");
    expect(res.value).toBeUndefined();
    expect(res.warned).toBe(true);
  });
});

describe("normalizeShippingTier", () => {
  it("maps IT/EN tier words", () => {
    expect(normalizeShippingTier("Locker").value).toBe("locker");
    expect(normalizeShippingTier("ingombrante").value).toBe("bulky");
    expect(normalizeShippingTier("ritiro a mano").value).toBe("local");
  });
  it("warns on unknown tiers", () => {
    expect(normalizeShippingTier("corriere gigante").warned).toBe(true);
  });
});

describe("isUsableImageUrl", () => {
  it("accepts http(s) URLs", () => {
    expect(isUsableImageUrl("https://cdn.example.com/foto1.jpg")).toBe(true);
    expect(isUsableImageUrl("http://example.com/a.png")).toBe(true);
  });
  it("rejects non-http and junk cells", () => {
    expect(isUsableImageUrl("foto 1")).toBe(false);
    expect(isUsableImageUrl("ftp://example.com/a.jpg")).toBe(false);
    expect(isUsableImageUrl("")).toBe(false);
  });
  it("rejects over-long URLs (server cap)", () => {
    expect(isUsableImageUrl(`https://example.com/${"a".repeat(2100)}`)).toBe(false);
  });
});
