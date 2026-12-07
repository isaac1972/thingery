// mapping.ts — column mapping for thingery-import (P2-2).
//
// The flow from the spec: messy export → column-mapping template → dry-run
// report → create_listing via the shop's API key. This module owns the middle:
//
//   * the mapping-file contract (versioned, JSON, editable in any editor)
//   * `autoMap` — best-guess IT/EN header → listing-field dictionary so most
//     shops only nudge a couple of entries
//   * `mappingTemplate` — the annotated `init` artifact
//   * `applyMapping` — one raw row → one typed ListingDraft plus per-row
//     diagnostics (info/warn/error) that the dry-run report prints verbatim
//
// Pure module: no network, no server imports (CLI stays pg-free).

import { z } from "zod";
import { normalizeKey, cleanText, parseMoney, coerceValue, normalizeCondition, normalizeShippingTier, isUsableImageUrl, CONDITIONS, SHIPPING_TIERS } from "./normalize.js";

// --- mapping-file contract ----------------------------------------------------------

const columnEntrySchema = z.object({
  /** Source column header exactly as written in the export file. */
  from: z.string().optional(),
  /** Static value applied to every row (beats `from` when both are set). */
  value: z.string().optional(),
  /**
   * Value interpretation:
   *   money    — price cell → integer cents ("€ 1.234,56" → 123456)
   *   quantity — stock count; zero rows are skipped (skip_zero_quantity)
   *   images   — split the cell into image URLs (split regex below)
   *   weight_kg — "2,5" kg → weight_grams 2500
   *  (plain columns need no `via`)
   */
  via: z.enum(["money", "quantity", "images", "weight_kg"]).optional(),
  /** Regex the `images` cell is split on (default semicolon/comma/newline). */
  split: z.string().optional(),
  /** Extra image columns appended after `from` (eBay-style "Image 2 URL"). */
  also_from: z.array(z.string()).optional(),
  /** Coercion for attributes entries (auto tries number → boolean → string). */
  type: z.enum(["auto", "string", "number", "boolean"]).optional(),
  /** Shop-specific condition spellings → canonical CONDITIONS value. */
  synonyms: z.record(z.string(), z.string()).optional(),
});
export type ColumnEntry = z.infer<typeof columnEntrySchema>;

export const mappingSchema = z.object({
  version: z.literal(1),
  source: z
    .object({
      /** Explicit delimiter; default sniffs per file (";", ",", tab, "|"). */
      delimiter: z.string().min(1).optional(),
      header_row: z.number().int().min(1).default(1),
      /** Decimal-separator convention for money/number cells. */
      decimal_comma: z.enum(["auto", "yes", "no"]).default("auto"),
      /** Rows whose `quantity` column is 0 are reported and skipped. */
      skip_zero_quantity: z.boolean().default(true),
      /** XLSX sheet name (or 1-based index); default first sheet. */
      sheet: z.union([z.string(), z.number().int().min(1)]).optional(),
    })
    // zod v4 `.default()` is output-typed — spell the full parsed shape.
    .default({ header_row: 1, decimal_comma: "auto", skip_zero_quantity: true }),
  defaults: z
    .object({
      currency: z.string().length(3).default("EUR"),
      condition: z.enum(CONDITIONS).default("good"),
      shipping_tier: z.enum(SHIPPING_TIERS).default("unknown"),
      status: z.enum(["active", "stored"]).default("active"),
      category: z.string().min(2).max(40).default("other"),
      location: z.string().max(120).optional(),
    })
    .default({ currency: "EUR", condition: "good", shipping_tier: "unknown", status: "active", category: "other" }),
  columns: z
    .object({
      title: columnEntrySchema.optional(),
      description: columnEntrySchema.optional(),
      category: columnEntrySchema.optional(),
      condition: columnEntrySchema.optional(),
      brand: columnEntrySchema.optional(),
      price_cents: columnEntrySchema.optional(),
      currency: columnEntrySchema.optional(),
      location: columnEntrySchema.optional(),
      shipping_tier: columnEntrySchema.optional(),
      weight_grams: columnEntrySchema.optional(),
      dimensions_mm: columnEntrySchema.optional(),
      external_sku: columnEntrySchema.optional(),
      images: columnEntrySchema.optional(),
      shipping_price_cents: columnEntrySchema.optional(),
      quantity: columnEntrySchema.optional(),
      attributes: z.record(z.string(), columnEntrySchema).default({}),
    })
    .default({ attributes: {} }),
});
export type MappingFile = z.infer<typeof mappingSchema>;

// --- auto-mapping dictionary --------------------------------------------------------

/** Header alias → mapping slot. Keys are normalizeKey() forms (accent-free). */
const ALIASES: Record<string, string> = {
  // title
  titolo: "title", "titolo prodotto": "title", nome: "title", "nome prodotto": "title",
  denominazione: "title", oggetto: "title", name: "title", "product name": "title",
  "item title": "title", "item name": "title", designation: "title",
  // description
  descrizione: "description", "descrizione prodotto": "description", note: "description",
  dettagli: "description", details: "description", description: "description",
  "product description": "description", "descrizione articolo": "description",
  // category
  categoria: "category", category: "category", tipo: "category", type: "category",
  reparto: "category", department: "category", gruppo: "category",
  // condition
  condizione: "condition", condizioni: "condition", stato: "condition", "stato articolo": "condition",
  "stato del prodotto": "condition", condition: "condition", grade: "condition", grado: "condition",
  "condizioni articolo": "condition",
  // brand
  marca: "brand", brand: "brand", produttore: "brand", manufacturer: "brand",
  marchio: "brand", fabbricante: "brand", "brand name": "brand",
  // price
  prezzo: "price_cents", "prezzo iva incl": "price_cents", "prezzo iva inclusa": "price_cents",
  "prezzo di vendita": "price_cents", "prezzo vendita": "price_cents", "prezzo unitario": "price_cents",
  "prezzo euro": "price_cents", costo: "price_cents", price: "price_cents",
  "asking price": "price_cents", "unit price": "price_cents", "sale price": "price_cents",
  "regular price": "price_cents", "prezzo al pubblico": "price_cents",
  // currency
  valuta: "currency", currency: "currency", divisa: "currency",
  // location
  sede: "location", luogo: "location", location: "location", citta: "location",
  negozio: "location", store: "location", filiale: "location", shop: "location", city: "location",
  // external SKU — the idempotency key
  sku: "external_sku", codice: "external_sku", "cod art": "external_sku", "codice articolo": "external_sku",
  "codice prodotto": "external_sku", "cod prodotto": "external_sku", "codice a barre": "external_sku",
  "product code": "external_sku", "article no": "external_sku", "item no": "external_sku",
  "item number": "external_sku", "reference": "external_sku", riferimento: "external_sku",
  // images
  foto: "images", fotos: "images", "foto url": "images", "foto urls": "images", immagini: "images",
  image: "images", images: "images", "image url": "images", "image urls": "images", photos: "images", photo: "images",
  // shipping
  spedizione: "shipping_price_cents", "costo spedizione": "shipping_price_cents",
  "prezzo spedizione": "shipping_price_cents", shipping: "shipping_price_cents",
  "shipping cost": "shipping_price_cents", "shipping price": "shipping_price_cents",
  // weight / dimensions
  peso: "weight_grams", "peso grammi": "weight_grams", weight: "weight_grams",
  dimensioni: "dimensions_mm", dimensions: "dimensions_mm", misure: "dimensions_mm",
  // quantity (availability gate, not a listing field)
  quantita: "quantity", quantity: "quantity", qty: "quantity",
  qta: "quantity", giacenza: "quantity", stock: "quantity", availability: "quantity",
};

const DEFAULT_IMAGE_SPLIT = "[;,\\n]+";

/** Headers that auto-map to `attributes.external_url` (THI-3117 referral deep links). */
const URL_HEADER_ALIASES = new Set([
  "url", "product url", "link", "product link", "url prodotto",
]);

/**
 * Header → mapping slot: exact alias match first, then the longest alias the
 * normalized header starts with as a whole-word prefix ("Peso (kg)" → "peso
 * kg" → "peso"). Real exports extend base headers with units or qualifiers
 * ("Prezzo al pubblico IVA incl", "SKU interno"), and Excel renames them
 * slightly on every save.
 */
function aliasSlot(header: string): string | undefined {
  const key = normalizeKey(header);
  const exact = ALIASES[key];
  if (exact !== undefined) return exact;
  let bestAlias: string | undefined;
  for (const alias of Object.keys(ALIASES)) {
    if (!key.startsWith(`${alias} `)) continue;
    if (bestAlias === undefined || alias.length > bestAlias.length) bestAlias = alias;
  }
  return bestAlias !== undefined ? ALIASES[bestAlias] : undefined;
}

/** Best-guess mapping for a header row; unmapped headers are left alone. */
export function autoMap(headers: string[]): MappingFile {
  const columns: Record<string, ColumnEntry> = {};
  const used = new Set<string>();
  for (const header of headers) {
    const slot = aliasSlot(header);
    if (!slot || used.has(slot)) continue;
    used.add(slot);
    columns[slot] = slot === "images" ? { from: header, via: "images" } : { from: header };
  }
  if (columns.price_cents) columns.price_cents = { ...columns.price_cents, via: "money" };
  if (columns.quantity) columns.quantity = { ...columns.quantity, via: "quantity" };
  if (columns.weight_grams && /kg/i.test(columns.weight_grams.from ?? "")) {
    columns.weight_grams = { ...columns.weight_grams, via: "weight_kg" };
  }

  // THI-3117: referral deep links ride `attributes.external_url`. Convenience
  // auto-map for the common product-link headers; explicit mapping files
  // could always express this via a plain `attributes` entry. A header that
  // the slot loop already claimed is never re-taken.
  columns.attributes ??= {}; // always serialize the defaulted shape
  const attributes = columns.attributes as Record<string, ColumnEntry>;
  const taken = new Set(Object.values(columns).flatMap((e) => (e?.from ? [e.from as string] : [])));
  const urlHeader = headers.find(
    (h) => !taken.has(h) && URL_HEADER_ALIASES.has(normalizeKey(h)),
  );
  if (urlHeader !== undefined) {
    attributes.external_url = { from: urlHeader, type: "string" };
  }
  return {
    version: 1,
    // Mapping files always serialize with source/defaults spelled out, so the
    // runtime shape matches the zod output type even before parseMapping runs.
    source: { header_row: 1, decimal_comma: "auto", skip_zero_quantity: true },
    defaults: { currency: "EUR", condition: "good", shipping_tier: "unknown", status: "active", category: "other" },
    columns: columns as MappingFile["columns"],
  };
}

/** The `init` artifact: the auto-mapping plus usage notes, ready to edit. */
export function mappingTemplate(headers: string[], sourceFile: string): MappingFile & { _readme: string[] } {
  const mapping = autoMap(headers);
  const mappedHeaders = new Set(
    Object.values(mapping.columns)
      .filter((e): e is ColumnEntry => Boolean(e?.from))
      .map((e) => e.from as string),
  );
  return {
    ...mapping,
    _readme: [
      `Column mapping for thingery-import — source: ${sourceFile}`,
      "Edit the `columns` entries: point `from` at a header from the list below,",
      "or set `value` to pin a constant. Delete entries you do not need.",
      "",
      "Slots: title (required), price_cents (required, via: money), external_sku",
      "(strongly recommended — the re-sync key), description, category, condition,",
      "brand, currency, location, shipping_tier, weight_grams, dimensions_mm,",
      "images (via: images), shipping_price_cents (via: money), quantity (via: quantity).",
      "Free-form columns go under `attributes` (type: auto|string|number|boolean).",
      "Headers named url / product url / link auto-map to attributes.external_url",
      "(the referral deep link — https product page on your own domain).",
      "",
      `Headers found in the file: ${headers.join(" | ")}`,
      ...(mappedHeaders.size > 0
        ? [`Auto-mapped from: ${[...mappedHeaders].join(" | ")}`]
        : ["No headers were auto-mapped — fill `from` values manually."]),
    ],
  };
}

// --- row application ----------------------------------------------------------------

export type DiagSeverity = "error" | "warn" | "info";
export interface Diagnostic {
  severity: DiagSeverity;
  field: string;
  message: string;
}

export interface ListingDraft {
  title: string;
  description: string;
  category: string;
  condition: string;
  brand?: string;
  price_cents: number;
  shipping_price_cents?: number;
  currency: string;
  location?: string;
  shipping_tier: string;
  weight_grams?: number;
  dimensions_mm?: string;
  images: string[];
  attributes: Record<string, string | number | boolean>;
  external_sku?: string;
  quantity?: number;
}

const TITLE_MAX = 200;
const TITLE_MIN = 3;
const DESCRIPTION_MAX = 5000;
const IMAGES_MAX = 12;

interface RowContext {
  headers: string[];
  decimalComma: "auto" | "yes" | "no";
  defaults: MappingFile["defaults"];
  skipZeroQuantity: boolean;
}

function columnIndex(headers: string[], entry: ColumnEntry | undefined): number {
  if (!entry?.from) return -1;
  // Exact match first, then accent/case-insensitive — shops edit the template
  // with autocomplete typos and Excel renames "Città" on every save.
  const exact = headers.indexOf(entry.from);
  if (exact !== -1) return exact;
  const wanted = normalizeKey(entry.from);
  return headers.findIndex((h) => normalizeKey(h) === wanted);
}

function cellFor(headers: string[], record: string[], entry: ColumnEntry | undefined): string | undefined {
  const idx = columnIndex(headers, entry);
  if (idx === -1 || idx >= record.length) return undefined;
  return record[idx];
}

/**
 * One raw row → ListingDraft + diagnostics. Field-level problems are
 * collected (not thrown): the dry-run report shows every row's issues at once
 * — "ingested cleanly" means zero errors after the shop fixes the mapping.
 */
export function applyMapping(
  record: string[],
  mapping: MappingFile,
  ctx: RowContext,
): { draft?: ListingDraft; skipped?: boolean; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const cols = mapping.columns;
  const error = (field: string, message: string) => diagnostics.push({ severity: "error", field, message });
  const warn = (field: string, message: string) => diagnostics.push({ severity: "warn", field, message });
  const info = (field: string, message: string) => diagnostics.push({ severity: "info", field, message });

  // --- quantity gate ------------------------------------------------------------
  const qtyRaw = cellFor(ctx.headers, record, cols.quantity);
  let quantity: number | undefined;
  if (cols.quantity && qtyRaw !== undefined && qtyRaw.trim() !== "") {
    const q = coerceValue(qtyRaw, "number", ctx.decimalComma);
    if (!q.ok || typeof q.value !== "number") {
      warn("quantity", `unreadable quantity '${qtyRaw.trim()}' — treating as in-stock`);
    } else {
      quantity = q.value;
      if (quantity <= 0 && ctx.skipZeroQuantity) {
        info("quantity", "out of stock (quantity 0) — row skipped");
        // A deliberate skip is not a data error: it must not fail the run
        // (exit code 0) or show as an ✗ row in the report.
        return { skipped: true, diagnostics };
      }
    }
  }

  // --- title --------------------------------------------------------------------
  let title = cleanText(cellFor(ctx.headers, record, cols.title) ?? "", { collapseNewlines: true });
  if (cols.title?.value !== undefined) title = cleanText(cols.title.value, { collapseNewlines: true });
  if (title.length > TITLE_MAX) {
    warn("title", `title too long (${title.length} > ${TITLE_MAX} chars) — truncated`);
    title = title.slice(0, TITLE_MAX).trim();
  }
  if (title.length < TITLE_MIN) {
    error("title", `title missing or too short ('${title}') — must be at least ${TITLE_MIN} chars`);
  }

  // --- description --------------------------------------------------------------
  let description = cleanText(cellFor(ctx.headers, record, cols.description) ?? "");
  if (cols.description?.value !== undefined) description = cleanText(cols.description.value);
  if (description.length > DESCRIPTION_MAX) {
    warn("description", `description too long (${description.length} > ${DESCRIPTION_MAX}) — truncated`);
    description = description.slice(0, DESCRIPTION_MAX).trim();
  }

  // --- price --------------------------------------------------------------------
  let price_cents: number | undefined;
  const priceRaw = cellFor(ctx.headers, record, cols.price_cents) ?? cols.price_cents?.value;
  if (priceRaw === undefined || priceRaw.trim() === "") {
    error("price_cents", "no price mapped or empty price cell");
  } else {
    const money = parseMoney(priceRaw, ctx.decimalComma);
    if (!money.ok) error("price_cents", money.error);
    else price_cents = money.cents;
  }

  // --- currency -----------------------------------------------------------------
  let currency = ctx.defaults.currency;
  const currencyRaw = cellFor(ctx.headers, record, cols.currency) ?? cols.currency?.value;
  if (currencyRaw && currencyRaw.trim() !== "") {
    const code = currencyRaw.trim().toUpperCase().slice(0, 3);
    if (/^[A-Z]{3}$/.test(code)) {
      if (code !== currency) info("currency", `cell currency ${code} overrides default ${currency}`);
      currency = code;
    } else {
      warn("currency", `'${currencyRaw.trim()}' is not a 3-letter code — using default ${currency}`);
    }
  }

  // --- condition ----------------------------------------------------------------
  let condition: string = ctx.defaults.condition;
  const conditionRaw = cellFor(ctx.headers, record, cols.condition) ?? cols.condition?.value;
  if (conditionRaw && conditionRaw.trim() !== "") {
    const norm = normalizeCondition(conditionRaw, cols.condition?.synonyms ?? {});
    if (norm.value) condition = norm.value;
    else warn("condition", `'${conditionRaw.trim()}' unrecognized — using default '${condition}' (add it to columns.condition.synonyms to map it)`);
  }

  // --- shipping tier ------------------------------------------------------------
  let shipping_tier: string = ctx.defaults.shipping_tier;
  const tierRaw = cellFor(ctx.headers, record, cols.shipping_tier) ?? cols.shipping_tier?.value;
  if (tierRaw && tierRaw.trim() !== "") {
    const tier = normalizeShippingTier(tierRaw);
    if (tier.value) shipping_tier = tier.value;
    else warn("shipping_tier", `'${tierRaw.trim()}' unrecognized — using default '${shipping_tier}'`);
  }

  // --- simple string fields -------------------------------------------------------
  const stringField = (
    entry: ColumnEntry | undefined,
    field: "brand" | "location" | "dimensions_mm",
    maxLen: number,
    fallback?: string,
  ): string | undefined => {
    let v = cellFor(ctx.headers, record, entry) ?? entry?.value;
    if (v === undefined || v.trim() === "") return fallback;
    v = cleanText(v, { collapseNewlines: true });
    if (v.length > maxLen) {
      warn(field, `${field} too long (${v.length} > ${maxLen}) — truncated`);
      v = v.slice(0, maxLen).trim();
    }
    return v === "" ? fallback : v;
  };
  const brand = stringField(cols.brand, "brand", 80);
  const location = stringField(cols.location, "location", 120, ctx.defaults.location);
  const dimensions_mm = stringField(cols.dimensions_mm, "dimensions_mm", 40);

  // --- weight ---------------------------------------------------------------------
  let weight_grams: number | undefined;
  const weightRaw = cellFor(ctx.headers, record, cols.weight_grams) ?? cols.weight_grams?.value;
  if (weightRaw && weightRaw.trim() !== "") {
    const w = coerceValue(weightRaw, "number", ctx.decimalComma);
    if (!w.ok || typeof w.value !== "number") {
      warn("weight_grams", `unreadable weight '${weightRaw.trim()}' — left unset`);
    } else {
      weight_grams = Math.max(1, Math.round(cols.weight_grams?.via === "weight_kg" ? w.value * 1000 : w.value));
    }
  }

  // --- shipping price --------------------------------------------------------------
  let shipping_price_cents: number | undefined;
  const shipRaw = cellFor(ctx.headers, record, cols.shipping_price_cents) ?? cols.shipping_price_cents?.value;
  if (shipRaw && shipRaw.trim() !== "") {
    const money = parseMoney(shipRaw, ctx.decimalComma);
    if (!money.ok) warn("shipping_price_cents", money.error + " — free shipping assumed");
    else shipping_price_cents = money.cents;
  }

  // --- category ---------------------------------------------------------------------
  let category = cellFor(ctx.headers, record, cols.category) ?? cols.category?.value ?? ctx.defaults.category;
  category = cleanText(category, { collapseNewlines: true }).toLowerCase();
  if (category.length > 40) {
    warn("category", `category '${category.slice(0, 30)}…' too long — using default '${ctx.defaults.category}'`);
    category = ctx.defaults.category;
  }

  // --- external SKU -------------------------------------------------------------------
  let external_sku: string | undefined;
  const skuRaw = cellFor(ctx.headers, record, cols.external_sku) ?? cols.external_sku?.value;
  if (skuRaw && skuRaw.trim() !== "") {
    external_sku = cleanText(skuRaw, { collapseNewlines: true }).slice(0, 120);
  } else {
    warn("external_sku", "no SKU — this row will re-create on every sync instead of updating (map external_sku to make re-syncs idempotent)");
  }

  // --- images ---------------------------------------------------------------------------
  const images: string[] = [];
  const imagesRaw = cellFor(ctx.headers, record, cols.images) ?? cols.images?.value;
  const extraImageCells = (cols.images?.also_from ?? [])
    .map((h) => cellFor(ctx.headers, record, { from: h }) ?? "");
  const allImageCells = [imagesRaw ?? "", ...extraImageCells];
  if (allImageCells.some((c) => c.trim() !== "")) {
    const splitRe = new RegExp(cols.images?.split ?? DEFAULT_IMAGE_SPLIT);
    const candidates = allImageCells
      .flatMap((cell) => cell.split(splitRe))
      .map((u) => cleanText(u, { collapseNewlines: true }))
      .filter((u) => u.length > 0);
    let dropped = 0;
    for (const url of candidates) {
      if (!isUsableImageUrl(url)) {
        dropped++;
        continue;
      }
      if (images.length >= IMAGES_MAX) break;
      images.push(url);
    }
    if (dropped > 0) warn("images", `${dropped} non-http(s) or oversized URL(s) dropped`);
    if (candidates.length > IMAGES_MAX) info("images", `more than ${IMAGES_MAX} images — kept the first ${IMAGES_MAX}`);
  }
  if (images.length === 0) {
    // Server rule THI-308: a zero-image create succeeds but stays pending
    // (hidden from feeds) until the first photo. The CLI imports URL columns,
    // not photos — say so instead of letting the listing silently stay dark.
    warn("images", "no usable image URL — the listing is created pending (hidden from buyers) until a photo is added with add_item_image");
  }

  // --- attributes -------------------------------------------------------------------------
  const attributes: Record<string, string | number | boolean> = {};
  for (const [key, entry] of Object.entries(cols.attributes)) {
    const raw = cellFor(ctx.headers, record, entry) ?? entry.value;
    if (raw === undefined || raw.trim() === "") continue;
    const coerced = coerceValue(raw, entry.type ?? "auto", ctx.decimalComma);
    if (!coerced.ok) {
      warn(`attributes.${key}`, `${coerced.error} — attribute left unset`);
      continue;
    }
    if (coerced.value === "" ) continue;
    attributes[key] = coerced.value;
  }

  // THI-3117: the deep link only ever lands if it passes the click-time gate
  // (https, origin == the shop's registered origin). A non-https feed value is
  // not a row error — the listing is still valid — but /go will refuse it, so
  // surface that in the dry-run instead of silently dropping clicks.
  if (typeof attributes.external_url === "string" && !/^https:\/\//i.test(attributes.external_url)) {
    warn("attributes.external_url", "not an https URL — /go will refuse it at click time");
  }

  if (diagnostics.some((d) => d.severity === "error")) return { diagnostics };
  // (skipped stays undefined here — only the quantity gate sets it)

  return {
    draft: {
      title,
      description,
      category,
      condition,
      ...(brand !== undefined ? { brand } : {}),
      price_cents: price_cents as number,
      ...(shipping_price_cents !== undefined ? { shipping_price_cents } : {}),
      currency,
      ...(location !== undefined ? { location } : {}),
      shipping_tier,
      ...(weight_grams !== undefined ? { weight_grams } : {}),
      ...(dimensions_mm !== undefined ? { dimensions_mm } : {}),
      images,
      attributes,
      ...(external_sku !== undefined ? { external_sku } : {}),
      ...(quantity !== undefined ? { quantity } : {}),
    },
    diagnostics,
  };
}

/** Parse + validate a mapping file (already-JSON object) into its typed shape. */
export function parseMapping(raw: unknown): { ok: true; mapping: MappingFile } | { ok: false; error: string } {
  const parsed = mappingSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `invalid mapping: ${issue.path.join(".") || "(root)"} — ${issue.message}` };
  }
  return { ok: true, mapping: parsed.data };
}
