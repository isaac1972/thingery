// Tier-1 WooCommerce REST adapter (spec THI-3122 §3.2). Read-only product
// lookup by SKU on the ops-configured stock_api_url. Credentials (app
// password / key+secret) go out ONLY as Authorization: Basic over https —
// query-string auth is deliberately not implemented, so no credential-bearing
// URL is ever constructed to be logged or stored ([B3], Security THI-3163).
// Deleted product → SKU absent from the API catalog → deleted_feed SIGNAL.

import { redactUrl } from "../fetch-safe.js";
import type { CheckResult, ShopSyncConfig, SignalDetail, SyncDeps, SyncItemRef } from "../types.js";

const MAX_BYTES = 262_144; // per-SKU lookup: tiny

export async function checkItem(item: SyncItemRef, cfg: ShopSyncConfig, deps: SyncDeps): Promise<CheckResult> {
  if (!item.external_sku) return { kind: "error", detail: "item lacks external_sku (tier 1)" };
  const base = (cfg.stockApiUrl ?? "").replace(/\/+$/, "");
  const url = `${base}/products?per_page=1&sku=${encodeURIComponent(item.external_sku)}`;
  const authorization = cfg.stockApiKey && cfg.stockApiSecret
    ? `Basic ${Buffer.from(`${cfg.stockApiKey}:${cfg.stockApiSecret}`).toString("base64")}`
    : undefined; // transient header only — never stored, never logged
  const res = await deps.fetch(url, { shopOrigin: cfg.shopOrigin, maxBytes: MAX_BYTES, authorization });
  if (res.kind === "error") return { kind: "error", detail: res.detail };
  // Auth/endpoint failures are cannot-determine → ERROR, never a signal.
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    return { kind: "error", detail: `stock api http ${res.status} (${redactUrl(base)})` };
  }
  if (res.status !== 200) return { kind: "error", detail: `stock api http ${res.status} (${redactUrl(base)})` };
  let list: unknown;
  try {
    list = JSON.parse(res.body.toString("utf8"));
  } catch {
    return { kind: "error", detail: "stock api returned non-JSON" };
  }
  if (!Array.isArray(list)) return { kind: "error", detail: "stock api returned non-array" };
  const detail: SignalDetail = { source: "woo" };
  if (list.length === 0) return { kind: "signal", reason: "deleted_feed", detail };
  const p = list[0] as { stock_status?: string; stock_quantity?: number | null };
  if (p.stock_status === "outofstock" || p.stock_status === "out_of_stock") {
    return { kind: "signal", reason: "out_of_stock", detail };
  }
  if (p.stock_quantity === 0) return { kind: "signal", reason: "qty_zero", detail };
  return { kind: "ok" };
}
