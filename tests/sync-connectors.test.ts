// Connector + config unit tests (spec THI-3122 §3.2). All I/O is injected —
// no network. Covers: config validation (origin-equality fence, tier
// requirements), the Woo/generic-JSON tier-1 adapters, the tier-2 snapshot
// diff (CSV + sitemap), the tier-3 page check (JSON-LD, markers, robots,
// 404/410), and the tier→adapter dispatch.
import { describe, expect, it } from "vitest";
import { parseSyncConfig, type ShopSyncConfig, type SyncDeps, type SyncItemRef } from "../src/sync/types.js";
import { adapterFor } from "../src/sync/adapters.js";
import { snapshotKeys } from "../src/sync/connectors/feed.js";
import { robotsAllows as pageRobotsAllows } from "../src/sync/connectors/page.js";
import { safeFetch } from "../src/sync/fetch-safe.js";

const SHOP = "https://shop.example";
const cfg = (over: Partial<ShopSyncConfig>): ShopSyncConfig => ({
  tier: 1, cadenceMinutes: 180, shopOrigin: SHOP, stockApiUrl: `${SHOP}/wp-json/wc/v3/products`, ...over,
});
const item = (over: Partial<SyncItemRef>): SyncItemRef => ({ id: "i-1", external_sku: "SKU-1", external_url: `${SHOP}/p/sku-1`, ...over });

/** Fake SyncDeps: route table keyed by URL (first matching prefix wins). */
function deps(
  routes: { match: string; status?: number; body?: string; headers?: Record<string, string>; fail?: string }[],
  seen: { urls: string[]; authorizations: (string | undefined)[] } | null = null,
): SyncDeps {
  return {
    fetch: async (url, opts) => {
      seen?.urls.push(url);
      seen?.authorizations.push(opts.authorization);
      const r = routes.find((x) => url.includes(x.match));
      if (!r) throw new Error(`fake fetch: no route for ${url}`);
      if (r.fail) return { kind: "error", detail: r.fail };
      if (r.headers?.location) return { kind: "error", detail: "use safeFetch tests for redirects" };
      return { kind: "response", status: r.status ?? 200, body: Buffer.from(r.body ?? ""), contentType: "text/plain" };
    },
    lookup: async () => [{ address: "93.184.216.34" }],
  };
}

describe("parseSyncConfig — the config fence (spec §3.2)", () => {
  const profile = (sync: Record<string, unknown>, url = SHOP) => ({ shop: { url, name: "S", sync } });

  it("accepts a valid tier-2 config and clamps cadence to [30,1440]", () => {
    const r = parseSyncConfig(profile({ tier: 2, cadence_minutes: 9, feed_url: `${SHOP}/products.csv` }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.config.cadenceMinutes).toBe(30);
      expect(r.config.shopOrigin).toBe(SHOP);
    }
    const hi = parseSyncConfig(profile({ tier: 2, cadence_minutes: 9999, sitemap_url: `${SHOP}/sitemap.xml` }));
    if (hi.ok) expect(hi.config.cadenceMinutes).toBe(1440);
  });

  it("rejects wrong tiers, missing tier URLs, non-https and cross-origin sync URLs", () => {
    expect(parseSyncConfig(profile({ tier: 4 })).ok).toBe(false);
    expect(parseSyncConfig(profile({ tier: 2, feed_url: "https://other.example/f.csv" })).ok).toBe(false);
    expect(parseSyncConfig(profile({ tier: 2, feed_url: "http://shop.example/f.csv" })).ok).toBe(false);
    expect(parseSyncConfig(profile({ tier: 1 })).ok).toBe(false);          // tier 1 needs stock_api_url
    expect(parseSyncConfig(profile({ tier: 2 })).ok).toBe(false);          // tier 2 needs a source
    expect(parseSyncConfig({}).ok).toBe(false);
    expect(parseSyncConfig(profile({ tier: 2, feed_url: "::::" })).ok).toBe(false);
    // shop url itself off-origin: its own parsed origin is the anchor, so a
    // matching sync URL still validates
    const r = parseSyncConfig(profile({ tier: 2, feed_url: "https://other.example/f.csv" }, "https://other.example"));
    expect(r.ok).toBe(true);
  });

  it("validates markers and requires key+secret together", () => {
    expect(parseSyncConfig(profile({ tier: 3, markers: "sold out" })).ok).toBe(false);
    expect(parseSyncConfig(profile({ tier: 3, markers: [""], stock_api_url: undefined })).ok).toBe(false);
    expect(parseSyncConfig(profile({ tier: 3, markers: Array(21).fill("x") })).ok).toBe(false);
    const half = parseSyncConfig(profile({ tier: 1, stock_api_url: `${SHOP}/wc/v3/products`, stock_api_key: "ck" }));
    expect(half.ok).toBe(false);
    const both = parseSyncConfig(profile({ tier: 1, stock_api_url: `${SHOP}/wc/v3/products`, stock_api_key: "ck", stock_api_secret: "cs" }));
    expect(both.ok).toBe(true);
  });
});

// ---------- tier 1 ----------

describe("woo adapter", () => {
  const route = { match: "/products", body: "[]" };

  it("ok when stock_status is instock and qty > 0", async () => {
    const d = deps([{ ...route, body: JSON.stringify([{ stock_status: "instock", stock_quantity: 3 }]) }]);
    expect(await adapterFor(cfg({}))(item({}), cfg({}), d)).toEqual({ kind: "ok" });
  });

  it("signals out_of_stock and qty_zero", async () => {
    const d = deps([{ ...route, body: JSON.stringify([{ stock_status: "outofstock" }]) }]);
    expect(await adapterFor(cfg({}))(item({}), cfg({}), d)).toMatchObject({ kind: "signal", reason: "out_of_stock" });
    const d2 = deps([{ ...route, body: JSON.stringify([{ stock_status: "instock", stock_quantity: 0 }]) }]);
    expect(await adapterFor(cfg({}))(item({}), cfg({}), d2)).toMatchObject({ kind: "signal", reason: "qty_zero" });
  });

  it("signals deleted_feed when the SKU is absent from a healthy API", async () => {
    const d = deps([{ ...route, body: "[]" }]);
    expect(await adapterFor(cfg({}))(item({}), cfg({}), d)).toMatchObject({ kind: "signal", reason: "deleted_feed" });
  });

  it("auth failures and garbage are ERROR, never signals", async () => {
    for (const status of [401, 403, 404, 500]) {
      const d = deps([{ ...route, status }]);
      expect(await adapterFor(cfg({}))(item({}), cfg({}), d)).toMatchObject({ kind: "error" });
    }
    const bad = deps([{ ...route, body: "<html>" }]);
    expect(await adapterFor(cfg({}))(item({}), cfg({}), bad)).toMatchObject({ kind: "error" });
  });

  it("credentials go out as a Basic header, never in the URL ([B3])", async () => {
    const seen = { urls: [] as string[], authorizations: [] as (string | undefined)[] };
    const c = cfg({ stockApiKey: "ck_x", stockApiSecret: "cs_y" });
    await adapterFor(c)(item({}), c, deps([{ ...route }], seen));
    expect(seen.urls[0]).not.toContain("ck_x");
    expect(seen.authorizations[0]).toMatch(/^Basic /);
    const plain = { urls: [] as string[], authorizations: [] as (string | undefined)[] };
    await adapterFor(cfg({}))(item({}), cfg({}), deps([{ ...route }], plain));
    expect(plain.authorizations[0]).toBeUndefined();
  });

  it("items without external_sku are per-item ERROR", async () => {
    const d = deps([{ ...route }]);
    expect(await adapterFor(cfg({}))(item({ external_sku: null }), cfg({}), d)).toMatchObject({ kind: "error" });
  });
});

describe("generic-json adapter", () => {
  const json = (body: string) => [deps([{ match: "/stock", body }])];

  it("understands array and map shapes and the four stock fields", async () => {
    const c = cfg({ stockApiUrl: `${SHOP}/stock.json` });
    const cases: [string, CheckResult][] = [
      [JSON.stringify({ "SKU-1": { stock_status: "outofstock" } }), { kind: "signal", reason: "out_of_stock" }],
      [JSON.stringify({ "SKU-1": { stock_quantity: 0 } }), { kind: "signal", reason: "qty_zero" }],
      [JSON.stringify({ "SKU-1": { in_stock: false } }), { kind: "signal", reason: "out_of_stock" }],
      [JSON.stringify({ "SKU-1": { available: false } }), { kind: "signal", reason: "out_of_stock" }],
      [JSON.stringify({ "SKU-1": { available: true } }), { kind: "ok" }],
      [JSON.stringify([{ sku: "SKU-1", stock_quantity: 5 }]), { kind: "ok" }],
      [JSON.stringify({ "SKU-9": { available: true } }), { kind: "signal", reason: "deleted_feed" }],
    ];
    for (const [body, expected] of cases) {
      const d = json(body)[0];
      const out = await adapterFor(c)(item({}), c, d);
      expect(out).toMatchObject(expected as object);
    }
  });

  it("non-JSON / non-object / non-200 are ERROR", async () => {
    const c = cfg({ stockApiUrl: `${SHOP}/stock.json` });
    for (const d of json("<html>").concat(deps([{ match: "/stock", body: "42" }]), deps([{ match: "/stock", status: 503 }]))) {
      expect(await adapterFor(c)(item({}), c, d)).toMatchObject({ kind: "error" });
    }
  });
});

// ---------- tier 2 ----------

describe("feed adapter (snapshot diff)", () => {
  const c = cfg({ tier: 2, stockApiUrl: undefined, feedUrl: `${SHOP}/products.csv` });

  it("CSV: present sku → ok; absent sku → deleted_feed", async () => {
    const d = deps([{ match: "/products.csv", body: "sku;title\nSKU-1;Thing\nSKU-2;Other\n" }]);
    expect(await adapterFor(c)(item({}), c, d)).toEqual({ kind: "ok" });
    expect(await adapterFor(c)(item({ external_sku: "GONE" }), c, d)).toMatchObject({ kind: "signal", reason: "deleted_feed" });
  });

  it("sitemap: url present → ok; absent → sitemap_missing (trailing slash tolerated)", async () => {
    const s = cfg({ tier: 2, feedUrl: undefined, sitemapUrl: `${SHOP}/sitemap.xml` });
    const d = deps([{ match: "/sitemap.xml", body: `<?xml?><urlset><url><loc>${SHOP}/p/sku-1</loc></url></urlset>` }]);
    expect(await adapterFor(s)(item({}), s, d)).toEqual({ kind: "ok" });
    expect(await adapterFor(s)(item({ external_url: `${SHOP}/p/sku-1/` }), s, d)).toEqual({ kind: "ok" });
    expect(await adapterFor(s)(item({ external_url: `${SHOP}/p/gone` }), s, d)).toMatchObject({ kind: "signal", reason: "sitemap_missing" });
  });

  it("failed source fetch is ERROR, never a signal (shop outage ≠ sold)", async () => {
    const d = deps([{ match: "/products.csv", fail: "timeout" }]);
    expect(await adapterFor(c)(item({ external_sku: "SKU-1" }), c, d)).toMatchObject({ kind: "error" });
  });

  it("tier-2 items need the identity attribute their source uses", async () => {
    const d = deps([{ match: "/products.csv", body: "sku\nSKU-1\n" }]);
    expect(await adapterFor(c)(item({ external_sku: null }), c, d)).toMatchObject({ kind: "error" });
    const s = cfg({ tier: 2, feedUrl: undefined, sitemapUrl: `${SHOP}/sitemap.xml` });
    expect(await adapterFor(s)(item({ external_url: null }), s, d)).toMatchObject({ kind: "error" });
  });

  it("snapshotKeys feeds the run-scoped cache and unhealthy sources error", async () => {
    const d = deps([{ match: "/products.csv", body: "sku\nSKU-1\nSKU-2\n" }]);
    const snap = await snapshotKeys(c, d);
    expect(snap.ok && [...snap.keys]).toEqual(["SKU-1", "SKU-2"]);
    expect(await adapterFor(c)(item({}), c, d, new Set(["SKU-1"]))).toEqual({ kind: "ok" });
    const empty = await snapshotKeys(c, deps([{ match: "/products.csv", body: "sku\n" }]));
    expect(empty.ok).toBe(false); // no data rows = unhealthy source
  });
});

// ---------- tier 3 ----------

describe("page adapter (universal health check)", () => {
  const c = cfg({ tier: 3, stockApiUrl: undefined, markers: undefined });
  const page = (body: string, status = 200) => deps([{ match: "/robots.txt", body: "User-agent: *\nAllow: /\n" }, { match: "/p/sku-1", body, status }]);

  it("404/410 → http_404 / http_410 signals", async () => {
    expect(await adapterFor(c)(item({}), c, page("", 404))).toMatchObject({ kind: "signal", reason: "http_404" });
    expect(await adapterFor(c)(item({}), c, page("", 410))).toMatchObject({ kind: "signal", reason: "http_410" });
  });

  it("JSON-LD OutOfStock → schema_oos; SoldOut also matches", async () => {
    const ld = (avail: string) =>
      page(`<html><script type="application/ld+json">{"@type":"Product","offers":{"availability":"${avail}"}}</script></html>`);
    expect(await adapterFor(c)(item({}), c, ld("https://schema.org/OutOfStock"))).toMatchObject({ kind: "signal", reason: "schema_oos" });
    expect(await adapterFor(c)(item({}), c, ld("https://schema.org/SoldOut"))).toMatchObject({ kind: "signal", reason: "schema_oos" });
    expect(await adapterFor(c)(item({}), c, ld("https://schema.org/InStock"))).toEqual({ kind: "ok" });
  });

  it("text markers → sold_out_marker; ops override list wins", async () => {
    expect(await adapterFor(c)(item({}), c, page("<html>Sorry, this item is SOLD OUT!</html>"))).toMatchObject({ kind: "signal", reason: "sold_out_marker" });
    const custom = cfg({ tier: 3, stockApiUrl: undefined, markers: ["esaurito"] });
    const d = deps([{ match: "/robots.txt", body: "User-agent: *\nAllow: /\n" }, { match: "/p/sku-1", body: "<html>prodotto esaurito</html>" }]);
    expect(await adapterFor(custom)(item({}), custom, d)).toMatchObject({ kind: "signal", reason: "sold_out_marker" });
    expect(await adapterFor(c)(item({}), c, page("<html>prodotto esaurito</html>"))).toEqual({ kind: "ok" });
  });

  it("5xx/403 and network failures are ERROR; malformed JSON-LD blocks don't fail the check", async () => {
    expect(await adapterFor(c)(item({}), c, page("boom", 500))).toMatchObject({ kind: "error" });
    expect(await adapterFor(c)(item({}), c, page("<html><script type=\"application/ld+json\">{oops</script></html>"))).toEqual({ kind: "ok" });
    const fail = deps([{ match: "/robots.txt", fail: "timeout" }]);
    expect(await adapterFor(c)(item({}), c, fail)).toMatchObject({ kind: "error" });
  });

  it("robots.txt disallow → ERROR (cannot-determine, never a signal)", async () => {
    const d = deps([{ match: "/robots.txt", body: "User-agent: ThingeryAvailabilityBot\nDisallow: /p/\n" }, { match: "/p/sku-1", body: "x" }]);
    expect(await adapterFor(c)(item({}), c, d)).toMatchObject({ kind: "error" });
    const forbidden = deps([{ match: "/robots.txt", status: 403 }]);
    expect(await adapterFor(c)(item({}), c, forbidden)).toMatchObject({ kind: "error" });
  });

  it("items without external_url or with off-origin urls are per-item ERROR", async () => {
    expect(await adapterFor(c)(item({ external_url: null }), c, page("x"))).toMatchObject({ kind: "error" });
    expect(await adapterFor(c)(item({ external_url: "https://evil.example/p" }), c, page("x"))).toMatchObject({ kind: "error" });
  });

  it("robotsAllows: longest-match, allow-wins-ties, explicit group beats *", () => {
    expect(pageRobotsAllows("User-agent: *\nDisallow: /p/\n", "/p/sku-1")).toBe(false);
    expect(pageRobotsAllows("User-agent: *\nDisallow: /p/\n", "/other/page")).toBe(true);
    expect(pageRobotsAllows("User-agent: *\nDisallow: /\nAllow: /p/\n", "/p/sku-1")).toBe(true);
    expect(pageRobotsAllows("User-agent: ThingeryAvailabilityBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n", "/p/sku-1")).toBe(false);
    expect(pageRobotsAllows("", "/p/sku-1")).toBe(true);
    expect(pageRobotsAllows("# comment only\n", "/p/sku-1")).toBe(true);
  });
});

// ---------- dispatch ----------

describe("adapterFor tier dispatch", () => {
  it("picks woo for /wc/v3 endpoints, generic json otherwise, feed for t2, page for t3", async () => {
    const t1woo = cfg({});
    expect(await adapterFor(t1woo)(item({ external_sku: "X" }), t1woo, deps([{ match: "/products", body: "[]" }])))
      .toMatchObject({ kind: "signal", reason: "deleted_feed" }); // woo shape: empty array
    const t1gen = cfg({ stockApiUrl: `${SHOP}/stock.json` });
    expect(await adapterFor(t1gen)(item({}), t1gen, deps([{ match: "/stock", body: `{"${"SKU-1"}": {"available": true}}` }])))
      .toEqual({ kind: "ok" }); // map shape: generic json
    const emptyFeed = cfg({ tier: 2, stockApiUrl: undefined, feedUrl: `${SHOP}/products.csv` });
    expect(await adapterFor(emptyFeed)(item({}), emptyFeed, deps([{ match: "/products.csv", body: "sku\n" }])))
      .toMatchObject({ kind: "error" }); // feed shape: no data rows
    const t3 = cfg({ tier: 3, stockApiUrl: undefined });
    expect(await adapterFor(t3)(item({}), t3, deps([{ match: "/robots.txt", body: "UA: *\nAllow: /\n" }, { match: "/p/", body: "<html>ok</html>" }])))
      .toEqual({ kind: "ok" }); // page shape: robots + 200, no markers
  });

  it("safeFetch is wire-compatible with SyncDeps.fetch (engine wiring compiles)", async () => {
    const d: SyncDeps = { fetch: (url, opts) => safeFetch(url, opts), lookup: async () => [{ address: "93.184.216.34" }] };
    expect(typeof d.fetch).toBe("function");
  });
});
