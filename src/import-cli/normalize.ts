// normalize.ts — messy-value coercion for thingery-import (P2-2).
//
// Shop exports carry prices like "€ 1.234,56 IVA incl.", conditions like
// "Come nuovo", quantities like "2 ", booleans like "sì". The server accepts
// only typed, canonical values (integer cents, CONDITIONS enum, plain
// numbers/booleans in attributes). This module converts the first into the
// second and says exactly what it had to assume, so the dry-run report can
// surface every guess before anything is written.
//
// Canonical value lists are duplicated here (instead of importing src/db.ts)
// to keep pg out of the CLI's module graph; tests/import-cli/assert-constants
// pins the copies to the server constants so they cannot drift.

export const CONDITIONS = ["new", "like_new", "good", "fair", "poor"] as const;
export const SHIPPING_TIERS = ["locker", "parcel", "bulky", "local", "unknown"] as const;
export type Condition = (typeof CONDITIONS)[number];
export type ShippingTier = (typeof SHIPPING_TIERS)[number];

// --- text ---------------------------------------------------------------------------

/** Collapse NBSP/zero-width junk, trim, and squash 3+ blank lines to one. */
export function cleanText(raw: string, opts: { collapseNewlines?: boolean } = {}): string {
  let s = raw
    .replace(/\uFEFF/g, "") // BOM re-appearing inside cells
    .replace(/[\u200B-\u200D\u2060]/g, "") // zero-width chars from copy-paste
    .replace(/[\u00A0\u202F]/g, " "); // NBSP family → plain space
  if (/<[a-z][^>]*>/i.test(s)) s = s.replace(/<[^>]*>/g, " "); // strip HTML remnants
  s = s.replace(/[ \t]*\n[ \t]*/g, "\n"); // tags leave " \n " padding behind
  if (opts.collapseNewlines) s = s.replace(/\s*\n\s*/g, " ");
  return s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/** Lowercase, strip accents, non-alphanumerics → single space (alias keys). */
export function normalizeKey(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// --- money --------------------------------------------------------------------------

export type MoneyResult =
  | { ok: true; cents: number; currency?: string }
  | { ok: false; error: string };

const CURRENCY_TOKENS: Array<[RegExp, string]> = [
  [/[€]/, "EUR"], [/\beur\b|\beuro\b/i, "EUR"],
  [/\$/, "USD"], [/\busd\b/i, "USD"],
  [/[£]/, "GBP"], [/\bgbp\b/i, "GBP"],
  [/\bchf\b/i, "CHF"], [/[¥]/, "JPY"], [/\bjpy\b/i, "JPY"],
];

function detectCurrency(raw: string): string | undefined {
  for (const [pattern, code] of CURRENCY_TOKENS) {
    if (pattern.test(raw)) return code;
  }
  return undefined;
}

function stripToNumeric(raw: string): string {
  return raw
    .replace(/[\u00A0\u202F\s]/g, "")
    .replace(/[()]/g, "") // accounting negatives handled below, never as value
    .replace(/[^0-9.,\-]/g, "");
}

/**
 * Parse a price cell into integer cents.
 *
 * `decimalComma` resolves ambiguous formats:
 *   "auto" — when both "." and "," appear the rightmost is the decimal
 *            separator; comma-only ",XX" (≤2 digits) is decimal, longer
 *            groups are thousands; dot-only ".NNN" (exactly 3 digits at a
 *            group boundary) is thousands, anything else is decimal.
 *   "yes"/"no" — force "," / "." as decimal separator.
 *
 * Currency symbols/codes in the cell are detected and returned alongside.
 * Negative prices are a hard error (asking prices are ≥ 0 server-side).
 */
export function parseMoney(raw: string, decimalComma: "auto" | "yes" | "no" = "auto"): MoneyResult {
  const numeric = stripToNumeric(raw);
  const currency = detectCurrency(raw);
  if (!/\d/.test(numeric)) return { ok: false, error: `no number found in price cell '${raw.trim()}'` };
  const normalized = normalizeNumeric(numeric, decimalComma);
  const value = Number.parseFloat(normalized);
  if (!Number.isFinite(value)) return { ok: false, error: `unparseable price '${raw.trim()}'` };
  if (value < 0) return { ok: false, error: `negative price '${raw.trim()}'` };
  if (/\.\d*\./.test(normalized)) return { ok: false, error: `ambiguous price with two decimal separators: '${raw.trim()}'` };
  return { ok: true, cents: Math.round(value * 100), currency };
}

/** True when dot-groups look like thousands separators ("1.234", "1.234.567").
 *  A dot followed by exactly 3 digits at a group boundary, with no 1-2 digit
 *  decimal tail ("12.50" stays decimal, "1.234" is thousands). */
function looksLikeThousandsDots(numeric: string): boolean {
  return /\.\d{3}(\.|$)/.test(numeric) && !/\.\d{1,2}$/.test(numeric);
}

function normalizeNumeric(numeric: string, decimalComma: "auto" | "yes" | "no"): string {
  if (decimalComma === "yes") return numeric.replace(/\./g, "").replace(/,/g, ".");
  if (decimalComma === "no") return numeric.replace(/,/g, "");
  const hasComma = numeric.includes(",");
  const hasDot = numeric.includes(".");
  if (hasComma && hasDot) {
    // Rightmost separator is the decimal one.
    return numeric.lastIndexOf(",") > numeric.lastIndexOf(".")
      ? numeric.replace(/\./g, "").replace(/,/g, ".")
      : numeric.replace(/,/g, "");
  }
  if (hasComma) {
    return /,\d{1,2}$/.test(numeric) ? numeric.replace(/\./g, "").replace(/,/g, ".") : numeric.replace(/,/g, "");
  }
  if (hasDot) {
    return looksLikeThousandsDots(numeric) ? numeric.replace(/\./g, "") : numeric;
  }
  return numeric;
}

// --- numbers & booleans (attributes) ------------------------------------------------

export type ValueResult =
  | { ok: true; value: string | number | boolean }
  | { ok: false; error: string };

const TRUE_TOKENS = new Set(["true", "yes", "si", "sì", "vero", "s", "y", "1", "x"]);
const FALSE_TOKENS = new Set(["false", "no", "non", "falso", "n", "0", "-"]);

/** Parse a plain (non-money) numeric cell; same separator logic as prices. */
export function parseNumber(raw: string, decimalComma: "auto" | "yes" | "no" = "auto"): number | null {
  const numeric = stripToNumeric(raw);
  if (!/^\d+([.,]\d+)?$/.test(numeric)) return null;
  const money = parseMoney(raw, decimalComma);
  return money.ok ? money.cents / 100 : null;
}

/**
 * Coerce a cell into an attribute value. `type: "auto"` tries number, then
 * boolean, then keeps the string (matching the server's union attribute type).
 */
export function coerceValue(
  raw: string,
  type: "auto" | "string" | "number" | "boolean",
  decimalComma: "auto" | "yes" | "no" = "auto",
): ValueResult {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: "" };
  if (type === "string") return { ok: true, value: cleanText(trimmed, { collapseNewlines: true }) };
  if (type === "number") {
    const n = parseNumber(trimmed, decimalComma);
    return n === null ? { ok: false, error: `'${trimmed}' is not a number` } : { ok: true, value: n };
  }
  if (type === "boolean") {
    const t = normalizeKey(trimmed);
    if (TRUE_TOKENS.has(t)) return { ok: true, value: true };
    if (FALSE_TOKENS.has(t)) return { ok: true, value: false };
    return { ok: false, error: `'${trimmed}' is not a yes/no value` };
  }
  // auto
  const n = parseNumber(trimmed, decimalComma);
  if (n !== null) return { ok: true, value: n };
  const t = normalizeKey(trimmed);
  if (TRUE_TOKENS.has(t)) return { ok: true, value: true };
  if (FALSE_TOKENS.has(t)) return { ok: true, value: false };
  return { ok: true, value: cleanText(trimmed, { collapseNewlines: true }) };
}

// --- condition ----------------------------------------------------------------------

/**
 * IT/EN condition vocabulary → canonical CONDITIONS values. Anything the
 * mapping's `synonyms` extension does not cover and that is not already
 * canonical falls back to the mapping default with a warning (never a hard
 * row error — a shop writing " bella condizione " still imports).
 */
const CONDITION_SYNONYMS: Record<string, Condition> = {
  // canonical passthrough handled separately
  new: "new", neu: "new",
  nuovo: "new", nuova: "new", sigillato: "new", "sealed": "new", "brand new": "new",
  "like new": "like_new", mint: "like_new", "near mint": "like_new", "open box": "like_new", excellent: "like_new",
  "come nuovo": "like_new", "come da nuovo": "like_new", ottimo: "like_new", "ottimo stato": "like_new", perfetto: "like_new",
  good: "good", "used good": "good", used: "good",
  buono: "good", "buono stato": "good", "buone condizioni": "good", usato: "good", funzionante: "good",
  fair: "fair", "accettabile": "fair", discreto: "fair", "discreto stato": "fair", "segni d'uso": "fair", "segni di usura": "fair",
  poor: "poor", "heavily used": "poor", "for parts": "poor", "not working": "poor", broken: "poor", salvage: "poor", defective: "poor",
  "per pezzi": "poor", "non funzionante": "poor", difettoso: "poor", rottamato: "poor", guasto: "poor",
};

// normalizeKey() turns "like_new" into "like new", so synonym targets must be
// resolved through the same normalization, not compared verbatim.
const CANONICAL_BY_KEY = new Map<string, Condition>(CONDITIONS.map((c) => [normalizeKey(c), c]));

export function normalizeCondition(
  raw: string,
  extraSynonyms: Record<string, string> = {},
): { value: Condition | undefined; warned: boolean } {
  const key = normalizeKey(raw);
  if (key === "") return { value: undefined, warned: false };
  const canonical = CANONICAL_BY_KEY.get(key);
  if (canonical !== undefined) return { value: canonical, warned: false };
  const extraRaw = extraSynonyms[raw.trim()] ?? extraSynonyms[key];
  if (extraRaw !== undefined) {
    const extra = CANONICAL_BY_KEY.get(normalizeKey(extraRaw));
    if (extra !== undefined) return { value: extra, warned: false };
  }
  const mapped = CONDITION_SYNONYMS[key];
  if (mapped) return { value: mapped, warned: false };
  return { value: undefined, warned: true };
}

// --- shipping tier ------------------------------------------------------------------

const TIER_SYNONYMS: Record<string, ShippingTier> = {
  locker: "locker", puck: "locker",
  parcel: "parcel", package: "parcel", pacco: "parcel", piccolo: "parcel",
  bulky: "bulky", ingombrante: "bulky", pallet: "bulky",
  local: "local", pickup: "local", "ritiro in sede": "local", "ritiro a mano": "local", ritiro: "local",
};

export function normalizeShippingTier(raw: string): { value: ShippingTier | undefined; warned: boolean } {
  const key = normalizeKey(raw);
  if (key === "") return { value: undefined, warned: false };
  const tier = TIER_SYNONYMS[key];
  if (tier) return { value: tier, warned: false };
  if ((SHIPPING_TIERS as readonly string[]).includes(key)) return { value: key as ShippingTier, warned: false };
  return { value: undefined, warned: true };
}

/** true when the string is an http(s) URL within the server's URL cap. */
export function isUsableImageUrl(raw: string): boolean {
  const s = cleanText(raw, { collapseNewlines: true });
  return /^https?:\/\//i.test(s) && s.length <= 2048;
}
