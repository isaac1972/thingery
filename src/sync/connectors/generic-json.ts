// Tier-1 generic JSON stock endpoint adapter (spec THI-3122 §3.2): an
// ops-configured URL on the shop origin returning the whole catalog's stock
// state as either an array of products or a map "SKU" → entry. Stock-signal
// fields understood per entry: stock_status ("outofstock"/"out_of_stock"),
// stock_quantity === 0, in_stock === false, available === false. A SKU absent
// from a response that still fetches and parses fine is deleted_feed (SIGNAL)
// — but a failed fetch/parse is ERROR (shop outage never mass-delists).

import { redactUrl } from "../fetch-safe.js";
import type { CheckResult, ShopSyncConfig, SyncDeps, SyncItemRef } from "../types.js";

const MAX_BYTES = 5_242_880; // 5 MB feed cap (spec §3.3)

type Entry = { stock_status?: string; stock_quantity?: number | null; in_stock?: boolean; available?: boolean };

function entrySignal(e: Entry): CheckResult {
  if (e.stock_status === "outofstock" || e.stock_status === "out_of_stock" || e.stock_status === "out-of-stock") {
    return { kind: "signal", reason: "out_of_stock", detail: { source: "json" } };
  }
  if (e.stock_quantity === 0) return { kind: "signal", reason: "qty_zero", detail: { source: "json" } };
  if (e.in_stock === false || e.available === false) {
    return { kind: "signal", reason: "out_of_stock", detail: { source: "json" } };
  }
  return { kind: "ok" };
}

export async function checkItem(item: SyncItemRef, cfg: ShopSyncConfig, deps: SyncDeps): Promise<CheckResult> {
  if (!item.external_sku) return { kind: "error", detail: "item lacks external_sku (tier 1)" };
  const res = await deps.fetch(cfg.stockApiUrl ?? "", { shopOrigin: cfg.shopOrigin, maxBytes: MAX_BYTES });
  if (res.kind === "error") return { kind: "error", detail: res.detail };
  if (res.status !== 200) return { kind: "error", detail: `stock api http ${res.status} (${redactUrl(cfg.stockApiUrl ?? "")})` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body.toString("utf8"));
  } catch {
    return { kind: "error", detail: "stock api returned non-JSON" };
  }
  let entry: Entry | undefined;
  if (Array.isArray(parsed)) {
    entry = parsed.find((p) => (p as Entry & { sku?: string }).sku === item.external_sku) as Entry | undefined;
  } else if (parsed && typeof parsed === "object") {
    entry = (parsed as Record<string, Entry>)[item.external_sku as string];
  } else {
    return { kind: "error", detail: "stock api returned non-object" };
  }
  if (entry === undefined || entry === null) {
    return { kind: "signal", reason: "deleted_feed", detail: { source: "json" } };
  }
  return entrySignal(entry);
}
