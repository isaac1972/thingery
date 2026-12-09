// Inventory sync engine — config + result contracts (spec THI-3122 §3.2).
// Pure layer: no DB, no scheduler (those land in PR 3). The per-shop config
// home is sellers.profile.shop.sync (ops-written at onboarding — never
// seller-writable, the [B4] trust anchor); it is engine-validated at every
// run and invalid config is a shop-run ERROR, never an item signal.

import type { SafeFetchResult } from "./fetch-safe.js";

export type SignalReason =
  | "out_of_stock" | "qty_zero"                                          // tier 1
  | "deleted_feed" | "sitemap_missing"                                   // tier 2
  | "http_404" | "http_410" | "sold_out_marker" | "schema_oos";          // tier 3

export type EventReason = SignalReason | "ttl_expired" | "reappearance" | "manual_reset";

/** Adapter verdict for one item check (spec §3.2 adapter interface). Errors
 *  carry a short message string — every URL inside it is already redacted at
 *  the source (redactUrl, [B3]). */
export type CheckResult =
  | { kind: "ok" }
  | { kind: "signal"; reason: SignalReason; detail?: SignalDetail }
  | { kind: "error"; detail: string };

/** Fixed-shape, redacted bookkeeping. Never a raw URL ([B3]: query strings
 *  stripped at the source before anything reaches detail/logs/storage) and
 *  size-capped by the engine when persisted. */
export interface SignalDetail {
  status?: number;
  count?: number;
  source?: string;
  message?: string;
}

/** The item fields adapters may read. */
export interface SyncItemRef {
  id: string;
  external_sku: string | null;
  external_url: string | null;
}

/** Engine-validated shape of sellers.profile.shop.sync. */
export interface ShopSyncConfig {
  tier: 1 | 2 | 3;
  /** Clamped to [30, 1440] minutes; engine adds the stable per-shop jitter. */
  cadenceMinutes: number;
  /** Parsed origin of profile.shop.url — the anchor every sync URL and every
   *  redirect hop is compared against (same invariant as P1's /go, [B1]). */
  shopOrigin: string;
  stockApiUrl?: string;   // tier 1 (Woo REST or generic JSON endpoint)
  feedUrl?: string;       // tier 2 (CSV feed)
  sitemapUrl?: string;    // tier 2 alt (XML sitemap)
  markers?: string[];     // tier 3 sold-out marker override (default EN list)
  /** Tier-1 credentials (Woo app password / key+secret). Sent ONLY as an
   *  Authorization: Basic header over https — query-string auth is
   *  deliberately not implemented so no credential-bearing URL is ever
   *  constructed, logged or stored ([B3] posture, tighter than the spec's
   *  "query supported" minimum). Never serialized into details. */
  stockApiKey?: string;
  stockApiSecret?: string;
}

export type ConfigResult = { ok: true; config: ShopSyncConfig } | { ok: false; detail: string };

/** WHATWG-parse every sync URL and require https + parsed-origin equality to
 *  profile.shop.url (spec §3.2: same parser and invariant as P1's /go).
 *  Cadence clamped; tier restricted to 1|2|3. Invalid → error detail. */
export function parseSyncConfig(profile: Record<string, unknown>): ConfigResult {
  const shop = profile["shop"] as { url?: unknown; sync?: unknown } | undefined;
  if (!shop || typeof shop !== "object" || typeof shop.url !== "string") {
    return { ok: false, detail: "missing profile.shop.url" };
  }
  let shopOrigin: string;
  try {
    shopOrigin = new URL(shop.url).origin;
  } catch {
    return { ok: false, detail: "profile.shop.url does not parse" };
  }
  if (!shop.sync || typeof shop.sync !== "object") return { ok: false, detail: "missing profile.shop.sync" };
  const sync = shop.sync as Record<string, unknown>;
  const tier = sync["tier"];
  if (tier !== 1 && tier !== 2 && tier !== 3) return { ok: false, detail: "tier must be 1, 2 or 3" };
  const cadenceRaw = Number(sync["cadence_minutes"]);
  const cadenceMinutes = Number.isFinite(cadenceRaw)
    ? Math.min(1440, Math.max(30, Math.round(cadenceRaw)))
    : tier === 1 ? 180 : tier === 2 ? 540 : 1080; // spec §3.2 tier defaults

  const urls: { stockApiUrl?: string; feedUrl?: string; sitemapUrl?: string } = {};
  for (const [field, key] of [["stockApiUrl", "stock_api_url"], ["feedUrl", "feed_url"], ["sitemapUrl", "sitemap_url"]] as const) {
    const v = sync[key];
    if (v === undefined) continue;
    if (typeof v !== "string") return { ok: false, detail: `${key} must be a string` };
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return { ok: false, detail: `${key} does not parse` };
    }
    if (u.protocol !== "https:" || u.origin !== shopOrigin) {
      return { ok: false, detail: `${key} must be an https URL on the shop origin` };
    }
    urls[field] = v;
  }
  if (tier === 1 && !urls.stockApiUrl) return { ok: false, detail: "tier 1 requires stock_api_url" };
  if (tier === 2 && !urls.feedUrl && !urls.sitemapUrl) return { ok: false, detail: "tier 2 requires feed_url or sitemap_url" };

  let markers: string[] | undefined;
  if (sync["markers"] !== undefined) {
    const m = sync["markers"];
    if (!Array.isArray(m) || !m.every((x) => typeof x === "string" && x.length > 0 && x.length <= 60)) {
      return { ok: false, detail: "markers must be an array of short strings" };
    }
    if (m.length > 20) return { ok: false, detail: "at most 20 markers" };
    markers = m as string[];
  }
  const creds: { stockApiKey?: string; stockApiSecret?: string } = {};
  for (const [field, key] of [["stockApiKey", "stock_api_key"], ["stockApiSecret", "stock_api_secret"]] as const) {
    const v = sync[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.length === 0 || v.length > 256) return { ok: false, detail: `${key} must be a 1–256 char string` };
    creds[field] = v;
  }
  if ((creds.stockApiKey === undefined) !== (creds.stockApiSecret === undefined)) {
    return { ok: false, detail: "stock_api_key and stock_api_secret must be set together" };
  }
  return { ok: true, config: { tier, cadenceMinutes, shopOrigin, markers, ...urls, ...creds } };
}

/** Injected I/O surface so adapters stay unit-testable without network; the
 *  engine passes the real safeFetch/dns pair (PR 3). */
export interface SyncDeps {
  fetch(url: string, opts: {
    shopOrigin: string; timeoutMs?: number; maxBytes?: number; authorization?: string;
  }): Promise<SafeFetchResult>;
  lookup(host: string): Promise<{ address: string }[]>;
}
