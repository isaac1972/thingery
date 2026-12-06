// plan.ts — idempotent re-sync planning for thingery-import (P2-2).
//
// "Idempotent re-sync keyed on external SKU (upsert)" is the heart of the
// ticket. The plan is computed in pure layers so tests cover it offline:
//
//   1. `buildServerIndex` — what the shop already has on the server:
//        my_listings paged across statuses (100 per status), matched on
//        attributes.external_sku
//        + the CLI's own state file (sku → item id), which keeps re-syncs
//          correct for shops with more listings than the paged window
//   2. `planSync` — per row: create | update | unchanged | invalid | delist.
//        * hash comparison means unchanged listings make zero API calls, so a
//          nightly cron over the same export is cheap and side-effect-free
//        * update hashes cover exactly the fields update_listing accepts
//          (title/description/condition/prices/attributes); images, location,
//          brand and category are create-only server-side and excluded, so
//          they never cause perpetual "changed" plans
//
// No network here: the caller feeds in rows and listings, and executes the
// returned actions with its client.

import { createHash } from "node:crypto";
import type { ListingDraft } from "./mapping.js";

// --- state file ---------------------------------------------------------------------

export interface StateEntry {
  id: string;
  /** Hash of the last successfully-applied update payload. */
  hash: string;
  /** ISO timestamp of the last successful apply. */
  at: string;
}

export type ImportState = Record<string, StateEntry>; // external_sku → entry

export function skuKey(external_sku: string | undefined): string | undefined {
  const k = external_sku?.trim();
  return k === undefined || k === "" ? undefined : k;
}

// --- existing-listings index ----------------------------------------------------------

/** Minimal slice of the my_listings public item shape the planner needs. */
export interface ExistingListing {
  id: string;
  title: string;
  description: string;
  condition: string;
  price_cents: number;
  currency: string;
  shipping_price_cents: number | null;
  attributes: Record<string, unknown>;
  /** active | stored | reserved | sold — sold listings are never resurrected. */
  status: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function primitiveOrNull(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

export function existingFromPublicItem(item: Record<string, unknown>): ExistingListing {
  const price = (item.price ?? {}) as { cents?: unknown; amount?: unknown; currency?: unknown };
  const cents =
    typeof price.cents === "number" ? price.cents : typeof price.amount === "number" ? Math.round(price.amount * 100) : 0;
  const shipping = item.shipping_price_cents;
  return {
    id: String(item.id ?? ""),
    title: String(item.title ?? ""),
    description: String(item.description ?? ""),
    condition: String(item.condition ?? "good"),
    price_cents: cents,
    currency: typeof price.currency === "string" ? price.currency : "EUR",
    shipping_price_cents: typeof shipping === "number" ? shipping : null,
    attributes: isRecord(item.attributes) ? item.attributes : {},
    status: typeof item.status === "string" ? item.status : "active",
  };
}

/** sku → ExistingListing, from server listings (attributes.external_sku). */
export function buildServerIndex(listings: ExistingListing[]): Map<string, ExistingListing> {
  const index = new Map<string, ExistingListing>();
  for (const listing of listings) {
    const raw = listing.attributes.external_sku;
    const sku = skuKey(primitiveOrNull(raw) ? String(raw) : undefined);
    if (sku) index.set(sku, listing);
  }
  return index;
}

// --- hashing --------------------------------------------------------------------------

/**
 * Canonical update payload: exactly the fields update_listing accepts, with
 * the attribute object the CLI would write (mapping-managed keys overlaid on
 * the existing attributes — update_listing replaces the whole object, so the
 * merge happens here, not on the server).
 *
 * `existingShipping` disambiguates shipping: unset in the export means "free",
 * which we express as 0 (explicit) when the listing currently charges
 * shipping, and omit (unset = free) otherwise — the field is optional, not
 * nullable, server-side.
 */
export function updatePayloadFor(
  draft: ListingDraft,
  existingAttributes: Record<string, unknown>,
  managedAttributeKeys: ReadonlySet<string>,
  existingShipping: number | null = null,
): Record<string, unknown> {
  const mergedAttributes: Record<string, string | number | boolean> = {};
  // Attributes the shop manages outside the mapping (e.g. set later by an
  // agent) survive; the mapping's keys + external_sku are the CLI's surface.
  for (const [k, v] of Object.entries(existingAttributes)) {
    if (!managedAttributeKeys.has(k) && primitiveOrNull(v)) mergedAttributes[k] = v;
  }
  for (const [k, v] of Object.entries(draft.attributes)) mergedAttributes[k] = v;
  if (draft.external_sku !== undefined) mergedAttributes.external_sku = draft.external_sku;

  const payload: Record<string, unknown> = {
    title: draft.title,
    description: draft.description,
    condition: draft.condition,
    price_cents: draft.price_cents,
    currency: draft.currency,
    attributes: mergedAttributes,
  };
  if (draft.shipping_price_cents !== undefined) payload.shipping_price_cents = draft.shipping_price_cents;
  else if ((existingShipping ?? 0) > 0) payload.shipping_price_cents = 0;
  return payload;
}

export function hashPayload(payload: Record<string, unknown>): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex").slice(0, 32);
}

/** Deterministic JSON (sorted object keys) so hashes are stable across runs. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// --- planning --------------------------------------------------------------------------

export type RowAction =
  | { kind: "create"; draft: ListingDraft }
  | { kind: "update"; id: string; draft: ListingDraft; payload: Record<string, unknown> }
  | { kind: "unchanged"; id?: string; draft: ListingDraft }
  | { kind: "delist"; id: string; sku: string }
  | { kind: "info"; message: string };

export interface PlannedRow {
  /** 1-based data-row number for reports (0 for non-row actions like delist). */
  row: number;
  action: RowAction;
}

export interface SyncPlan {
  rows: PlannedRow[];
  counts: { create: number; update: number; unchanged: number; delist: number; invalid: number; skipped: number };
}

export interface PlanOptions {
  /** Mapped rows ready to sync, with their 1-based row numbers. */
  validRows: Array<{ row: number; draft: ListingDraft }>;
  /** Rows that failed mapping, with error messages for the report. */
  invalidRows: Array<{ row: number; messages: string[] }>;
  /** Out-of-stock rows (skip_zero_quantity): informational, not failures. */
  skippedRows?: Array<{ row: number; message: string }>;
  serverIndex: Map<string, ExistingListing>;
  state: ImportState;
  /** Attribute keys the mapping manages (mapping attribute keys + external_sku). */
  managedAttributeKeys: ReadonlySet<string>;
  /** Delist server/state skus that vanished from the export (explicit opt-in). */
  delistMissing: boolean;
  /** All skus present in this export, to compute delist candidates. */
  presentSkus: Set<string>;
}

export function planSync(options: PlanOptions): SyncPlan {
  const { serverIndex, state, managedAttributeKeys, invalidRows, delistMissing, presentSkus, validRows } = options;
  const rows: PlannedRow[] = [];
  const counts = { create: 0, update: 0, unchanged: 0, delist: 0, invalid: invalidRows.length, skipped: 0 };

  for (const invalid of invalidRows) {
    rows.push({ row: invalid.row, action: { kind: "info", message: `invalid row — ${invalid.messages.join("; ")}` } });
  }
  for (const skipped of options.skippedRows ?? []) {
    rows.push({ row: skipped.row, action: { kind: "info", message: skipped.message } });
    counts.skipped++;
  }

  for (const { row, draft } of validRows) {
    const sku = skuKey(draft.external_sku);
    const existing = sku !== undefined ? serverIndex.get(sku) : undefined;
    const stateEntry = sku !== undefined ? state[sku] : undefined;
    const stateId = stateEntry !== undefined && stateEntry.id !== "" ? stateEntry.id : undefined;

    if (existing !== undefined) {
      // A sold listing is a closed deal — re-syncs never resurrect or edit it
      // (the shop marks the item back in stock / re-lists deliberately).
      if (existing.status === "sold") {
        rows.push({ row, action: { kind: "info", message: `SKU ${sku} matches a sold listing (${existing.id}) — left untouched` } });
        counts.skipped++;
        continue;
      }
      const payload = updatePayloadFor(draft, existing.attributes, managedAttributeKeys, existing.shipping_price_cents);
      const hash = hashPayload(payload);
      const unchanged =
        stateEntry?.hash === hash ||
        hash === hashPayload(updatePayloadFor(existingAsDraft(existing), existing.attributes, managedAttributeKeys, existing.shipping_price_cents));
      if (unchanged) {
        rows.push({ row, action: { kind: "unchanged", id: existing.id, draft } });
        counts.unchanged++;
      } else {
        rows.push({ row, action: { kind: "update", id: existing.id, draft, payload } });
        counts.update++;
      }
      continue;
    }

    if (stateId !== undefined) {
      // Known from the state file but outside the my_listings page window:
      // attempt the update by id; the executor falls back to create when the
      // server answers not_found (e.g. the listing was deleted meanwhile).
      const payload = updatePayloadFor(draft, {}, managedAttributeKeys, null);
      rows.push({ row, action: { kind: "update", id: stateId, draft, payload } });
      counts.update++;
      continue;
    }

    rows.push({ row, action: { kind: "create", draft } });
    counts.create++;
  }

  if (delistMissing) {
    const known = new Set<string>([...serverIndex.keys(), ...Object.keys(state)]);
    for (const sku of known) {
      if (presentSkus.has(sku)) continue;
      const id = serverIndex.get(sku)?.id ?? state[sku]?.id;
      if (id === undefined || id === "") continue;
      rows.push({ row: 0, action: { kind: "delist", id, sku } });
      counts.delist++;
    }
  }

  return { rows, counts };
}

/** Re-shape an existing listing into the draft shape the payload builder reads. */
function existingAsDraft(existing: ExistingListing): ListingDraft {
  const attributes: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(existing.attributes)) if (primitiveOrNull(v)) attributes[k] = v;
  return {
    title: existing.title,
    description: existing.description,
    category: "existing",
    condition: existing.condition,
    price_cents: existing.price_cents,
    currency: existing.currency,
    ...(existing.shipping_price_cents !== null ? { shipping_price_cents: existing.shipping_price_cents } : {}),
    shipping_tier: "unknown",
    images: [],
    attributes,
    ...(typeof existing.attributes.external_sku === "string" ? { external_sku: existing.attributes.external_sku } : {}),
  };
}
