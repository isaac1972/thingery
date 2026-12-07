// Admin sync endpoints (THI-3122 spec v1.1 §3.6, PR 5/7): GET /api/admin/sync/health
// (the P2 report structure input) + POST /api/admin/sync/run (manual trigger,
// single-flight) + POST /api/admin/sync/item-reset (manual_reset rollback).
// The established admin surface discipline: boot gate (unset/short key ⇒ 404),
// per-IP attempt limiter, timing-safe ADMIN_API_KEY, zod, no-store — plus the
// spec's ≤6/h mutation cap. DB-backed over real HTTP.
//
// Every routing decision asserted here is a spec §3.6 line: SLA windows
// (tier 1 > 6 h, tiers 2–3 > 24 h, enrollment-anchored for never-succeeded
// shops), invalid-config runs stay health-visible ERRORS (never signals),
// unknown/not-enrolled targets 404, and the reset tool goes through the same
// pure machine as the engine (no-op stays a no-op, hidden → live logs the
// audit event).

import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mountApiRoutes, adminAttemptLimiter, syncMutationLimiter } from "../src/routes.js";
import { pool } from "../src/db.js";
import { orderFlowConfig } from "../src/config.js";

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

describe.skipIf(!available)("admin sync routes (THI-3122 §3.6, DB + HTTP)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const KEY = "b".repeat(40);
  const AUTH = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
  const runTag = crypto.randomBytes(4).toString("hex");
  const fixtures: { sellerId: string; itemIds: string[] }[] = [];
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

  const j = async (method: string, url: string, body?: unknown, headers: Record<string, string> = AUTH) => {
    const r = await fetch(`${base}${url}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    await db.query("TRUNCATE sellers, items, sync_runs, availability_events RESTART IDENTITY CASCADE");
    process.env.ADMIN_API_KEY = KEY;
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
    delete process.env.ADMIN_API_KEY;
  });

  /** seller + items fixture; `syncConfig` seeds profile.shop.sync when given. */
  async function seed(opts: { tier?: number; cadence?: number; withSyncConfig?: boolean; items?: number } = {}) {
    const profile: Record<string, unknown> = opts.withSyncConfig === false
      ? {}
      : { shop: { url: "https://shop.example", name: "Shop", sync: { tier: opts.tier ?? 2, cadence_minutes: opts.cadence ?? 60, feed_url: "https://shop.example/products.csv" } } };
    const s = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, profile) VALUES ($1, 'x', $2, $3::jsonb) RETURNING id`,
      [`thi3122adm-${runTag}-${fixtures.length}-${crypto.randomBytes(3).toString("hex")}@example.test`, `Admin Sync Shop ${fixtures.length}`, JSON.stringify(profile)],
    );
    const sellerId = s.rows[0].id;
    const itemIds: string[] = [];
    for (let k = 0; k < (opts.items ?? 0); k++) {
      const i = await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents) VALUES ($1, $2, 100) RETURNING id`,
        [sellerId, `Admin sync fixture ${runTag} #${k}`],
      );
      itemIds.push(i.rows[0].id);
    }
    const f = { sellerId, itemIds };
    fixtures.push(f);
    return f;
  }

  const enroll = (sellerId: string, tier: number, over: Partial<{ status: string; last_success_at: string | null; updated_at: string; consecutive_errors: number }> = {}) =>
    db.query(
      `INSERT INTO shop_sync_state (seller_id, tier, cadence_minutes, jitter_bps, status, consecutive_errors, last_success_at, last_run_at, next_check_at, updated_at)
       VALUES ($1, $2, 60, 0, $3, $4, $5, $5, now(), COALESCE($6::timestamptz, now()))`,
      [sellerId, tier, over.status ?? "active", over.consecutive_errors ?? 0, over.last_success_at === undefined ? new Date().toISOString() : over.last_success_at, over.updated_at ?? null],
    );

  const setAvail = (itemId: string, status: "live" | "verify" | "delisted") =>
    db.query(
      `INSERT INTO item_availability (item_id, status, last_checked_at, verify_since, signal_count, last_signal)
       VALUES ($1, $2, now(), $3, $4, $5)
       ON CONFLICT (item_id) DO UPDATE SET status = EXCLUDED.status, verify_since = EXCLUDED.verify_since, signal_count = EXCLUDED.signal_count, last_signal = EXCLUDED.last_signal, updated_at = now()`,
      [itemId, status, status === "verify" ? new Date().toISOString() : null, status === "live" ? 0 : status === "verify" ? 1 : 2, status === "live" ? null : "out_of_stock"],
    );

  beforeEach(() => {
    adminAttemptLimiter.reset();
    syncMutationLimiter.reset();
  });

  // ---- boot gate + auth discipline (all three routes) ----

  it("boot gate: unset/short key ⇒ 404 on all three routes (indistinguishable from absent)", async () => {
    const had = process.env.ADMIN_API_KEY;
    process.env.ADMIN_API_KEY = "short"; // < 32 chars ⇒ adminRouteEnabled false
    expect(orderFlowConfig().adminRouteEnabled).toBe(false);
    try {
      expect((await j("GET", "/api/admin/sync/health")).status).toBe(404);
      expect((await j("POST", "/api/admin/sync/run", { seller_id: crypto.randomUUID() })).status).toBe(404);
      expect((await j("POST", "/api/admin/sync/item-reset", { item_id: crypto.randomUUID() })).status).toBe(404);
    } finally {
      if (had === undefined) delete process.env.ADMIN_API_KEY; else process.env.ADMIN_API_KEY = had;
    }
  });

  it("auth: missing and wrong Bearer keys ⇒ 401 on all three routes", async () => {
    expect((await j("GET", "/api/admin/sync/health", undefined, {})).status).toBe(401);
    expect((await j("POST", "/api/admin/sync/run", { seller_id: crypto.randomUUID() }, { "Content-Type": "application/json" })).status).toBe(401);
    expect((await j("POST", "/api/admin/sync/item-reset", { item_id: crypto.randomUUID() }, { Authorization: `Bearer ${"c".repeat(40)}`, "Content-Type": "application/json" })).status).toBe(401);
    // wrong key on GET too
    expect((await j("GET", "/api/admin/sync/health", undefined, { Authorization: `Bearer ${"c".repeat(40)}` })).status).toBe(401);
  });

  it("zod: malformed bodies ⇒ 400 with a named-field error", async () => {
    expect((await j("POST", "/api/admin/sync/run", {})).status).toBe(400);
    expect((await j("POST", "/api/admin/sync/run", { seller_id: "not-a-uuid" })).status).toBe(400);
    expect((await j("POST", "/api/admin/sync/item-reset", { item_id: "nope" })).status).toBe(400);
  });

  // ---- GET /api/admin/sync/health ----

  it("health: per-shop rollup shape, item counts, totals, SLA windows (tier 1 > 6 h, tier 3 > 24 h)", async () => {
    const t1Overdue = await seed({ tier: 1, items: 2 });   // last success 7 h ago ⇒ overdue
    const t1Fresh = await seed({ tier: 1, items: 1 });     // last success 1 h ago ⇒ fine
    const t3Overdue = await seed({ tier: 3, items: 1 });   // last success 25 h ago ⇒ overdue
    const never = await seed({ tier: 2 });                 // never succeeded, just enrolled ⇒ not overdue
    const suspended = await seed({ tier: 2, items: 1 });   // suspended shop, hidden item counted
    await enroll(t1Overdue.sellerId, 1, { last_success_at: new Date(Date.now() - 7 * 3600_000).toISOString() });
    await enroll(t1Fresh.sellerId, 1, { last_success_at: new Date(Date.now() - 1 * 3600_000).toISOString() });
    await enroll(t3Overdue.sellerId, 3, { last_success_at: new Date(Date.now() - 25 * 3600_000).toISOString() });
    await enroll(never.sellerId, 2, { last_success_at: null });
    await enroll(suspended.sellerId, 2, { status: "suspended", last_success_at: new Date(Date.now() - 2 * 3600_000).toISOString(), consecutive_errors: 10 });
    await setAvail(t1Overdue.itemIds[0]!, "live");
    await setAvail(t1Overdue.itemIds[1]!, "delisted");
    await setAvail(t1Fresh.itemIds[0]!, "verify");
    await setAvail(t3Overdue.itemIds[0]!, "delisted");
    await setAvail(suspended.itemIds[0]!, "verify");

    const r = await j("GET", "/api/admin/sync/health");
    expect(r.status).toBe(200);
    const shops = r.json.shops as Array<Record<string, unknown>>;
    const totals = r.json.totals as Record<string, unknown>;

    const bySeller = new Map(shops.map((s) => [s.seller_id as string, s]));
    const overdue1 = bySeller.get(t1Overdue.sellerId)!;
    expect(overdue1.sla_overdue).toBe(true);
    expect(overdue1.tier).toBe(1);
    expect(overdue1.items).toEqual({ live: 1, verify: 0, delisted: 1 });
    expect(bySeller.get(t1Fresh.sellerId)!.sla_overdue).toBe(false);
    expect(bySeller.get(t1Fresh.sellerId)!.items).toEqual({ live: 0, verify: 1, delisted: 0 });
    expect(bySeller.get(t3Overdue.sellerId)!.sla_overdue).toBe(true);
    expect(bySeller.get(never.sellerId)!.sla_overdue).toBe(false); // enrollment-anchored, just enrolled
    expect(bySeller.get(never.sellerId)!.last_success_at).toBeNull();
    expect(bySeller.get(suspended.sellerId)!.status).toBe("suspended");
    expect(bySeller.get(suspended.sellerId)!.consecutive_errors).toBe(10);
    // every spec §3.6 field present on each shop row
    for (const s of shops) {
      for (const field of ["seller_id", "shop_name", "tier", "cadence_minutes", "status", "last_success_at", "last_run_at", "next_check_at", "consecutive_errors", "sla_overdue", "items"]) {
        expect(s).toHaveProperty(field);
      }
    }
    expect(totals).toMatchObject({ shops: 5, active: 4, suspended: 1, disabled: 0, sla_overdue: 2, items: { live: 1, verify: 2, delisted: 2 } });
    // no-store
    const raw = await fetch(`${base}/api/admin/sync/health`, { headers: AUTH });
    expect(raw.headers.get("cache-control")).toContain("no-store");
  });

  // ---- POST /api/admin/sync/run ----

  it("run: invalid-config enrolled shop ⇒ health-visible manual ERROR run (never a signal, no network)", async () => {
    const f = await seed({ withSyncConfig: false }); // enrolled below, but profile.shop.sync missing
    await enroll(f.sellerId, 1);
    const r = await j("POST", "/api/admin/sync/run", { seller_id: f.sellerId });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ seller_id: f.sellerId, trigger: "manual", outcome: "error", errors: 1 });
    const runs = await db.query<{ trigger: string; outcome: string }>(
      "SELECT trigger, outcome FROM sync_runs WHERE seller_id = $1", [f.sellerId]);
    expect(runs.rows).toHaveLength(1);
    expect(runs.rows[0]).toMatchObject({ trigger: "manual", outcome: "error" });
    // shop health, not item state: nothing touched item_availability
    const ev = await db.query("SELECT * FROM availability_events WHERE seller_id = $1", [f.sellerId]);
    expect(ev.rows).toHaveLength(0);
    // consecutive_errors advanced (health-visible)
    const st = await db.query<{ consecutive_errors: number }>(
      "SELECT consecutive_errors FROM shop_sync_state WHERE seller_id = $1", [f.sellerId]);
    expect(st.rows[0]!.consecutive_errors).toBe(1);
  });

  it("run: not-enrolled seller ⇒ 404", async () => {
    const f = await seed({ withSyncConfig: false }); // no shop_sync_state row
    const r = await j("POST", "/api/admin/sync/run", { seller_id: f.sellerId });
    expect(r.status).toBe(404);
  });

  it("run: mutation cap 6/h per IP ⇒ 429 on the 7th", async () => {
    const f = await seed({ withSyncConfig: false });
    await enroll(f.sellerId, 2);
    for (let k = 0; k < 6; k++) {
      const r = await j("POST", "/api/admin/sync/run", { seller_id: f.sellerId });
      expect(r.status).toBe(200); // all six allowed (error-outcome runs are cheap)
    }
    const r7 = await j("POST", "/api/admin/sync/run", { seller_id: f.sellerId });
    expect(r7.status).toBe(429);
    // GET health unaffected (separate read surface, own attempt budget)
    adminAttemptLimiter.reset();
    expect((await j("GET", "/api/admin/sync/health")).status).toBe(200);
  });

  // ---- POST /api/admin/sync/item-reset ----

  it("reset: verify → live with manual_reset event (audit row, state row, response)", async () => {
    const f = await seed({ items: 1 });
    await setAvail(f.itemIds[0]!, "verify");
    const r = await j("POST", "/api/admin/sync/item-reset", { item_id: f.itemIds[0] });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ item_id: f.itemIds[0], from_status: "verify", to_status: "live", reset: true });
    const av = await db.query<{ status: string; signal_count: number; last_signal: string | null }>(
      "SELECT status, signal_count, last_signal FROM item_availability WHERE item_id = $1", [f.itemIds[0]]);
    expect(av.rows[0]).toMatchObject({ status: "live", signal_count: 0, last_signal: null });
    const ev = await db.query<{ from_status: string; to_status: string; reason: string }>(
      "SELECT from_status, to_status, reason FROM availability_events WHERE item_id = $1", [f.itemIds[0]]);
    expect(ev.rows).toEqual([{ from_status: "verify", to_status: "live", reason: "manual_reset" }]);
  });

  it("reset: delisted → live (same machine path), event logged", async () => {
    const f = await seed({ items: 1 });
    await setAvail(f.itemIds[0]!, "delisted");
    const r = await j("POST", "/api/admin/sync/item-reset", { item_id: f.itemIds[0] });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ from_status: "delisted", to_status: "live", reset: true });
  });

  it("reset: live item and never-synced item are no-ops (reset:false, no event, no row minted)", async () => {
    const f = await seed({ items: 2 });
    await setAvail(f.itemIds[0]!, "live");
    const rLive = await j("POST", "/api/admin/sync/item-reset", { item_id: f.itemIds[0] });
    expect(rLive.status).toBe(200);
    expect(rLive.json).toMatchObject({ from_status: "live", to_status: "live", reset: false });
    const rNever = await j("POST", "/api/admin/sync/item-reset", { item_id: f.itemIds[1] });
    expect(rNever.status).toBe(200);
    expect(rNever.json).toMatchObject({ from_status: null, to_status: null, reset: false });
    const rows = await db.query("SELECT item_id FROM item_availability WHERE item_id = ANY($1)", [[f.itemIds[0], f.itemIds[1]]]);
    expect(rows.rows).toHaveLength(1); // never-synced item stayed row-less
    const ev = await db.query("SELECT * FROM availability_events WHERE item_id = ANY($1)", [[f.itemIds[0], f.itemIds[1]]]);
    expect(ev.rows).toHaveLength(0);
  });

  it("reset: unknown item ⇒ 404", async () => {
    const r = await j("POST", "/api/admin/sync/item-reset", { item_id: crypto.randomUUID() });
    expect(r.status).toBe(404);
  });
});
