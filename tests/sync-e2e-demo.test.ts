// THI-3122 E2E validation demo (spec §12 — the done-when evidence).
//
// Three mock shops, one per connector tier, simulated entirely in-process
// behind the engine's SyncDeps.fetch seam (no sockets, no prod data): the
// REAL adapters, REAL scheduler tick, REAL state machine, REAL visibility
// fence and REAL admin health/reset surfaces run against a DB-backed shop
// catalog whose "source of truth" is an in-memory depot we flip between
// ticks — the scripted stand-in for a shop marking an item sold.
//
// Scenario (spec §12 verbatim): seed 3 shops × items → tick → all live and
// visible → flip each shop's source → next tick: items hidden (`verify`,
// event logged) → second confirmation → `delisted` (event) → TTL path for
// the tier-3 victim (delists without a second signal) → restore/reset →
// `relisted` (event) → health endpoint dump. Every transition is asserted
// from the availability_events audit log, and public visibility is asserted
// through searchItems (the MCP search_items surface) at every stage.
//
// This suite is the evidence artifact for gate G2 ("sync validation"); it
// runs the same code paths prod will run, with the network swapped for a
// deterministic depot.

import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mountApiRoutes, adminAttemptLimiter, syncMutationLimiter } from "../src/routes.js";
import { runSyncTick, runTtlSweep, syncConfig, defaultSchedulerDeps, type SyncConfig } from "../src/sync/scheduler.js";
import type { SyncDeps } from "../src/sync/types.js";
import { searchItems } from "../src/items.js";
import { pool } from "../src/db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => {});
    return false;
  }
}
const available = await dbAvailable();

describe.skipIf(!available)("THI-3122 E2E validation demo — mock shops, one per tier (spec §12)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const runTag = crypto.randomBytes(4).toString("hex");
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

  // ---- the mock shops' depot: url → canned response (the flipped "source of truth") ----
  const depot = new Map<string, { status: number; body: Buffer; contentType: string }>();
  const put = (url: string, status: number, body: string, contentType = "text/html") =>
    depot.set(url, { status, body: Buffer.from(body), contentType });
  const fakeSyncDeps: SyncDeps = {
    fetch: async (url) => {
      const hit = depot.get(url);
      if (!hit) return { kind: "response", status: 404, body: Buffer.from("not found"), contentType: "text/plain" };
      return { kind: "response", status: hit.status, body: hit.body, contentType: hit.contentType };
    },
    lookup: async () => [{ address: "93.184.216.34" }], // public unicast; injected fetch never dials
  };

  // Deterministic engine config: everything due on every tick (we reset
  // next_check_at between stages), generous batch, suspend threshold high.
  const cfg: SyncConfig = {
    enabled: true, tickMinutes: 5, maxConcurrency: 3, verifyTtlMinutes: 4320,
    recheckCooldownMinutes: 30, suspendAfterErrors: 10, dueBatch: 10,
  };
  const sdeps = defaultSchedulerDeps(fakeSyncDeps);

  const T1 = "https://t1-demo.example";
  const T2 = "https://t2-demo.example";
  const T3 = "https://t3-demo.example";
  let t1Stock: Record<string, { stock_quantity: number }>;
  let t2FeedRows: string[];
  const t3Pages = new Map<string, { status: number; body: string }>();
  const victims: Record<string, { itemId: string; sku?: string; url?: string }> = {};
  const controls: Record<string, string> = {};
  let t3SellerId = "";

  const dueNow = () => db.query("UPDATE shop_sync_state SET next_check_at = now() WHERE seller_id IN (SELECT id FROM sellers WHERE profile->'shop' IS NOT NULL)");

  const tick = async (excludeSeller?: string) => {
    syncDepot();
    await dueNow();
    if (excludeSeller) await db.query("UPDATE shop_sync_state SET next_check_at = now() + interval '1 hour' WHERE seller_id = $1", [excludeSeller]);
    return runSyncTick({ cfg, sdeps, db: pool, log: { ...console, error: consoleError, log: consoleLog } as Console });
  };

  const stateOf = async (itemId: string) =>
    (await db.query<{ status: string; signal_count: number; last_signal: string | null }>(
      "SELECT status, signal_count, last_signal FROM item_availability WHERE item_id = $1", [itemId])).rows[0] ?? null;

  const eventsOf = async (itemId: string) =>
    (await db.query<{ from_status: string; to_status: string; reason: string }>(
      "SELECT from_status, to_status, reason FROM availability_events WHERE item_id = $1 ORDER BY ts, id", [itemId])).rows;

  const visibleIds = async (q: string) =>
    (await searchItems({ q, limit: 50 })).map((r) => r.id);

  const renderFeed = () => `sku,title\n${t2FeedRows.join("\n")}\n`;
  const renderStock = () => JSON.stringify(t1Stock);

  /** Render the mutable shop state into the depot (called before every tick
   *  and after every flip, so the "source of truth" is what the shops serve). */
  const syncDepot = () => {
    put(`${T1}/stock.json`, 200, renderStock(), "application/json");
    put(`${T2}/products.csv`, 200, renderFeed(), "text/csv");
    for (const [url, page] of t3Pages) put(url, page.status, page.body);
  };

  async function seedShop(origin: string, name: string, sync: Record<string, unknown>, victim: { attr: Record<string, unknown>; title: string }, control: { attr: Record<string, unknown>; title: string }) {
    const profile = { shop: { url: `${origin}/`, name, sync } };
    const s = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, profile) VALUES ($1, 'x', $2, $3::jsonb) RETURNING id`,
      [`e2e-${runTag}-${name.toLowerCase().replace(/\W+/g, "-")}-${crypto.randomBytes(3).toString("hex")}@example.test`, name, JSON.stringify(profile)],
    );
    const sellerId = s.rows[0].id;
    const v = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, photo_required, attributes) VALUES ($1, $2, 100, false, $3::jsonb) RETURNING id`,
      [sellerId, victim.title, JSON.stringify(victim.attr)],
    );
    const c = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, photo_required, attributes) VALUES ($1, $2, 100, false, $3::jsonb) RETURNING id`,
      [sellerId, control.title, JSON.stringify(control.attr)],
    );
    return { sellerId, victimId: v.rows[0].id, controlId: c.rows[0].id };
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    await db.query("TRUNCATE sellers, items, sync_runs, availability_events RESTART IDENTITY CASCADE");

    // ---- Tier 1 (generic JSON stock endpoint): flip = stock_quantity 0 ----
    t1Stock = {};
    put(`${T1}/robots.txt`, 200, "User-agent: *\nAllow: /\n");
    // ---- Tier 2 (CSV feed diff): flip = row deleted from the feed ----
    t2FeedRows = [];
    put(`${T2}/robots.txt`, 200, "User-agent: *\nAllow: /\n");
    // ---- Tier 3 (page health check): flip = sold-out marker / 404 ----
    put(`${T3}/robots.txt`, 200, "User-agent: *\nAllow: /\n");

    const r1 = await seedShop(T1, "T1 Demo Electronics", { tier: 1, cadence_minutes: 30, stock_api_url: `${T1}/stock.json` },
      { attr: { external_sku: "T1-SKU-VICTIM" }, title: `Victim amp T1 ${runTag}` },
      { attr: { external_sku: "T1-SKU-CONTROL" }, title: `Control tuner T1 ${runTag}` });
    victims.T1 = { itemId: r1.victimId, sku: "T1-SKU-VICTIM" };
    controls.T1 = r1.controlId;
    const r2 = await seedShop(T2, "T2 Demo Refurb", { tier: 2, cadence_minutes: 30, feed_url: `${T2}/products.csv` },
      { attr: { external_sku: "T2-SKU-VICTIM" }, title: `Victim laptop T2 ${runTag}` },
      { attr: { external_sku: "T2-SKU-CONTROL" }, title: `Control tablet T2 ${runTag}` });
    victims.T2 = { itemId: r2.victimId, sku: "T2-SKU-VICTIM" };
    controls.T2 = r2.controlId;
    const listingUrl = `${T3}/products/t3-victim`;
    const controlUrl = `${T3}/products/t3-control`;
    const r3 = await seedShop(T3, "T3 Demo Gadgets", { tier: 3, cadence_minutes: 30 },
      { attr: { external_url: listingUrl }, title: `Victim camera T3 ${runTag}` },
      { attr: { external_url: controlUrl }, title: `Control lens T3 ${runTag}` });
    victims.T3 = { itemId: r3.victimId, url: listingUrl };
    controls.T3 = r3.controlId;
    t3SellerId = r3.sellerId;

    // Initial "in stock" sources.
    t1Stock["T1-SKU-VICTIM"] = { stock_quantity: 3 };
    t1Stock["T1-SKU-CONTROL"] = { stock_quantity: 2 };
    t2FeedRows.push("T1-SKU-IGNORED,Ignored", "T2-SKU-VICTIM,Victim laptop", "T2-SKU-CONTROL,Control tablet");
    t3Pages.set(listingUrl, { status: 200, body: "<html><body>In stock, ready to ship</body></html>" });
    t3Pages.set(controlUrl, { status: 200, body: "<html><body>In stock, ready to ship</body></html>" });

    // Admin surface for the health dump + item-reset rollback tool demo.
    process.env.ADMIN_API_KEY = "e".repeat(40);
    const app = express();
    app.use(express.json({ limit: "100kb" }));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    server.close();
    await db.end();
    consoleError.mockRestore();
    consoleLog.mockRestore();
    delete process.env.ADMIN_API_KEY;
  });

  beforeEach(() => {
    adminAttemptLimiter.reset();
    syncMutationLimiter.reset();
  });

  it("sold on the shop → hidden within one cycle → delisted after confirmation → relisted on restore; every transition logged; health visible", async () => {
    // ---- Stage 0: first tick — enrollment + first checks; everything live & visible ----
    const t0 = await tick();
    expect(t0.shopsRun).toBe(3);
    for (const tier of ["T1", "T2", "T3"]) {
      expect(await stateOf(victims[tier]!.itemId)).toMatchObject({ status: "live", signal_count: 0 });
      expect(await stateOf(controls[tier]!)).toMatchObject({ status: "live", signal_count: 0 });
    }
    for (const q of [runTag]) {
      const ids = await visibleIds(q);
      expect(ids).toEqual(expect.arrayContaining([victims.T1!.itemId, victims.T2!.itemId, victims.T3!.itemId, controls.T1!, controls.T2!, controls.T3!]));
    }

    // ---- Stage 1: mark each victim sold at its shop's source ----
    t1Stock["T1-SKU-VICTIM"] = { stock_quantity: 0 };                    // tier 1: qty 0
    t2FeedRows = t2FeedRows.filter((r) => !r.startsWith("T2-SKU-VICTIM,")); // tier 2: feed row deleted
    t3Pages.set(victims.T3!.url!, { status: 200, body: "<html><body><h1>Sold out</h1></body></html>" }); // tier 3: marker
    await tick();

    expect(await stateOf(victims.T1!.itemId)).toMatchObject({ status: "verify", signal_count: 1, last_signal: "qty_zero" });
    expect(await stateOf(victims.T2!.itemId)).toMatchObject({ status: "verify", signal_count: 1, last_signal: "deleted_feed" });
    expect(await stateOf(victims.T3!.itemId)).toMatchObject({ status: "verify", signal_count: 1, last_signal: "sold_out_marker" });
    // Fail-closed visibility: victims leave the public surface ON ONE signal; controls stay.
    const hidden = await visibleIds(runTag);
    expect(hidden).toContain(controls.T1!);
    expect(hidden).toContain(controls.T2!);
    expect(hidden).toContain(controls.T3!);
    expect(hidden).not.toContain(victims.T1!.itemId);
    expect(hidden).not.toContain(victims.T2!.itemId);
    expect(hidden).not.toContain(victims.T3!.itemId);
    expect(await eventsOf(victims.T1!.itemId)).toEqual([{ from_status: "live", to_status: "verify", reason: "qty_zero" }]);
    expect(await eventsOf(victims.T2!.itemId)).toEqual([{ from_status: "live", to_status: "verify", reason: "deleted_feed" }]);
    expect(await eventsOf(victims.T3!.itemId)).toEqual([{ from_status: "live", to_status: "verify", reason: "sold_out_marker" }]);

    // ---- Stage 2: second confirmation at each source → delisted ----
    // T3 sits this cycle out (next_check_at pushed past the tick) so its
    // single verify signal stays unconfirmed — the TTL path below is what
    // must delist it WITHOUT a second check.
    await tick(t3SellerId);
    expect(await stateOf(victims.T1!.itemId)).toMatchObject({ status: "delisted", signal_count: 2 });
    expect(await stateOf(victims.T2!.itemId)).toMatchObject({ status: "delisted", signal_count: 2 });
    expect(await stateOf(victims.T3!.itemId)).toMatchObject({ status: "verify", signal_count: 1 }); // untouched by this tick
    expect(await eventsOf(victims.T1!.itemId)).toHaveLength(2);
    expect(await eventsOf(victims.T2!.itemId)).toHaveLength(2);
    expect((await eventsOf(victims.T1!.itemId))[1]).toMatchObject({ from_status: "verify", to_status: "delisted", reason: "qty_zero" });
    expect((await eventsOf(victims.T2!.itemId))[1]).toMatchObject({ from_status: "verify", to_status: "delisted", reason: "deleted_feed" });

    // ---- Stage 3 (tier-3 TTL path): verify → delisted WITHOUT a second signal ----
    // Backdate verify_since past the 72 h staleness deadline and run the real sweep.
    await db.query("UPDATE item_availability SET verify_since = now() - interval '73 hours' WHERE item_id = $1", [victims.T3!.itemId]);
    const ttlDelisted = await runTtlSweep(pool, cfg, new Date());
    expect(ttlDelisted).toBeGreaterThanOrEqual(1);
    expect(await stateOf(victims.T3!.itemId)).toMatchObject({ status: "delisted", signal_count: 1 }); // TTL path keeps its one signal
    expect((await eventsOf(victims.T3!.itemId))[1]).toMatchObject({ from_status: "verify", to_status: "delisted", reason: "ttl_expired" });

    // ---- Stage 4: shops restore the items → auto-relist on reappearance ----
    t1Stock["T1-SKU-VICTIM"] = { stock_quantity: 5 };
    // T2's feed row deliberately stays MISSING: its delist is rolled back via
    // the admin item-reset tool in stage 5 ("shop lost the feed row but the
    // item is actually fine" — the exact ops case the tool exists for).
    t3Pages.set(victims.T3!.url!, { status: 200, body: "<html><body>In stock, ready to ship</body></html>" });
    await tick();
    expect(await stateOf(victims.T1!.itemId)).toMatchObject({ status: "live", signal_count: 0 });
    expect(await stateOf(victims.T3!.itemId)).toMatchObject({ status: "live", signal_count: 0 });
    expect((await eventsOf(victims.T1!.itemId))[2]).toMatchObject({ from_status: "delisted", to_status: "live", reason: "reappearance" });
    expect((await eventsOf(victims.T3!.itemId))[2]).toMatchObject({ from_status: "delisted", to_status: "live", reason: "reappearance" });
    // T2 victim stays delisted (source restored only for it later via the rollback tool).
    expect(await stateOf(victims.T2!.itemId)).toMatchObject({ status: "delisted" });
    const relisted = await visibleIds(runTag);
    expect(relisted).toEqual(expect.arrayContaining([victims.T1!.itemId, victims.T3!.itemId]));
    expect(relisted).not.toContain(victims.T2!.itemId);

    // ---- Stage 5 (admin rollback tool): item-reset forces the delisted T2 victim live ----
    t2FeedRows.push("T2-SKU-VICTIM,Victim laptop"); // shop re-adds the row; next check would relist naturally
    const reset = await fetch(`${base}/api/admin/sync/item-reset`, {
      method: "POST",
      headers: { Authorization: "Bearer " + "e".repeat(40), "Content-Type": "application/json" },
      body: JSON.stringify({ item_id: victims.T2!.itemId }),
    });
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({ item_id: victims.T2!.itemId, from_status: "delisted", to_status: "live", reset: true });
    expect(await stateOf(victims.T2!.itemId)).toMatchObject({ status: "live", signal_count: 0 });
    expect((await eventsOf(victims.T2!.itemId))[2]).toMatchObject({ from_status: "delisted", to_status: "live", reason: "manual_reset" });
    expect(await visibleIds(runTag)).toEqual(expect.arrayContaining([victims.T2!.itemId]));

    // ---- Stage 6: health endpoint — the P2 report structure input ----
    const health = await fetch(`${base}/api/admin/sync/health`, { headers: { Authorization: "Bearer " + "e".repeat(40) } });
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toContain("no-store");
    const payload = (await health.json()) as { shops: Array<Record<string, unknown>>; totals: Record<string, unknown> };
    expect(payload.shops).toHaveLength(3);
    for (const shop of payload.shops) {
      expect(shop).toMatchObject({ status: "active", sla_overdue: false, consecutive_errors: 0 });
      expect(shop.items).toMatchObject({ verify: 0, delisted: 0 });
    }
    expect(payload.totals).toMatchObject({ shops: 3, active: 3, suspended: 0, sla_overdue: 0, items: { verify: 0, delisted: 0 } });

    // ---- Evidence line: the full transition log (posted with the demo) ----
    const audit = await db.query<{ display_name: string; title: string; from_status: string; to_status: string; reason: string }>(
      `SELECT s.display_name, i.title, e.from_status, e.to_status, e.reason
         FROM availability_events e
         JOIN items i ON i.id = e.item_id
         LEFT JOIN sellers s ON s.id = e.seller_id
        ORDER BY e.ts, e.id`);
    console.log(JSON.stringify({ e2e_transition_log: audit.rows }, null, 1));
    process.stdout.write("E2E_DEMO_EVIDENCE " + JSON.stringify({ transitions: audit.rows }) + "\n");
    // Every transition of every victim+control is exactly the machine's legal set.
    expect(audit.rows.every((r) => r.from_status !== r.to_status)).toBe(true);
    expect(audit.rows.every((r) =>
      (r.to_status === "live" && ["reappearance", "manual_reset"].includes(r.reason)) ||
      (r.to_status === "verify" && !["reappearance", "ttl_expired", "manual_reset"].includes(r.reason)) ||
      (r.to_status === "delisted" && r.reason !== "reappearance"),
    )).toBe(true);
  });
});
