// Tier-2 snapshot diff (spec THI-3122 §3.2): re-fetch the shop's CSV feed or
// XML sitemap and diff membership. The ITEM'S absence while the source itself
// fetches fine is the SIGNAL (deleted_feed / sitemap_missing); a failed
// source fetch is ERROR — a shop outage must not mass-delist its catalog.
// CSV parsing reuses the import CLI's tolerant reader (decodeBuffer /
// sniffDelimiter / parseDelimited) so real-world Excel exports just work.

import { decodeBuffer, sniffDelimiter, parseDelimited } from "../../import-cli/csv.js";
import type { CheckResult, ShopSyncConfig, SyncDeps, SyncItemRef } from "../types.js";

const MAX_BYTES = 5_242_880;   // 5 MB feed cap (spec §3.3)
const MAX_KEYS = 50_000;       // snapshot size guard

const SKU_HEADERS = ["sku", "external_sku", "id", "product_id", "item_id"];

/** Fetch + parse the configured source into a Set of identity keys (SKUs for
 *  a CSV feed, listing URLs for a sitemap). Exported for the engine's
 *  run-scoped snapshot cache; never throws. */
export async function snapshotKeys(cfg: ShopSyncConfig, deps: SyncDeps): Promise<{ ok: true; keys: Set<string> } | { ok: false; detail: string }> {
  if (cfg.sitemapUrl) {
    const res = await deps.fetch(cfg.sitemapUrl, { shopOrigin: cfg.shopOrigin, maxBytes: MAX_BYTES });
    if (res.kind === "error") return { ok: false, detail: res.detail };
    if (res.status !== 200) return { ok: false, detail: `sitemap http ${res.status} (${cfg.sitemapUrl.replace(/\?.*/, "")})` };
    const locs = [...res.body.toString("utf8").matchAll(/<loc>\s*([^<]*?)\s*<\/loc>/gi)].map((m) => m[1]);
    if (locs.length === 0) return { ok: false, detail: "sitemap has no <loc> entries" };
    if (locs.length > MAX_KEYS) return { ok: false, detail: `sitemap exceeds ${MAX_KEYS} entries` };
    return { ok: true, keys: new Set(locs) };
  }
  const res = await deps.fetch(cfg.feedUrl ?? "", { shopOrigin: cfg.shopOrigin, maxBytes: MAX_BYTES });
  if (res.kind === "error") return { ok: false, detail: res.detail };
  if (res.status !== 200) return { ok: false, detail: `feed http ${res.status}` };
  const { text } = decodeBuffer(res.body);
  const rows = parseDelimited(text, sniffDelimiter(text));
  if (rows.length < 2) return { ok: false, detail: "feed has no data rows" };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = header.findIndex((h) => SKU_HEADERS.includes(h));
  const skuCol = col >= 0 ? col : 0; // fallback: first column is the id
  const keys = new Set<string>();
  for (const row of rows.slice(1)) {
    const k = (row[skuCol] ?? "").trim();
    if (k) keys.add(k);
    if (keys.size > MAX_KEYS) return { ok: false, detail: `feed exceeds ${MAX_KEYS} rows` };
  }
  return { ok: true, keys };
}

export async function checkItem(
  item: SyncItemRef,
  cfg: ShopSyncConfig,
  deps: SyncDeps,
  snapshot?: Set<string>, // run-scoped cache from the engine (PR 3)
): Promise<CheckResult> {
  const key = cfg.sitemapUrl ? item.external_url?.replace(/\/+$/, "") : item.external_sku;
  if (!key) {
    return { kind: "error", detail: `item lacks ${cfg.sitemapUrl ? "external_url" : "external_sku"} (tier 2)` };
  }
  let keys: Set<string>;
  if (snapshot) {
    keys = snapshot;
  } else {
    const snap = await snapshotKeys(cfg, deps);
    if (!snap.ok) return { kind: "error", detail: snap.detail };
    keys = snap.keys;
  }
  const present = cfg.sitemapUrl
    ? keys.has(item.external_url ?? "") || keys.has(key) // exact or trailing-slash-insensitive
    : keys.has(item.external_sku ?? "");
  if (present) return { kind: "ok" };
  return { kind: "signal", reason: cfg.sitemapUrl ? "sitemap_missing" : "deleted_feed", detail: { source: "feed" } };
}
