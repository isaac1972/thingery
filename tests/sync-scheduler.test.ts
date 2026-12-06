// Sync scheduler engine — DB-backed tests (THI-3122 spec §3.3/§3.5/§7 PR 3).
// Covers: env config clamps, enrollment (valid + invalid config, idempotence),
// the per-shop run pipeline (transitions + events + run records + jitter
// advance), error-suspend at threshold, TTL sweep, the click-404 watermark
// consumer (init snapshot, targeted recheck, cooldown absorption, NULL-item
// skip), and per-shop single-flight across concurrent ticks. All item checks
// are scripted via the injected SchedulerDeps — no network. DDL itself is
// regression-tested in availability-schema.test.ts; the machine side in
// sync-state-machine.test.ts. Skip-guarded without Postgres (CI runs it).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";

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

import {
  syncConfig,
  enrollShops,
  runShopSync,
  runShopManually,
  runTtlSweep,
  runSyncTick,
  defaultSchedulerDeps,
  type SchedulerDeps,
} from "../src/sync/scheduler.js";
import type { CheckResult, SyncItemRef } from "../src/sync/types.js";

describe.skipIf(!available)("syncConfig — env parsing (spec §3.3)", () => {
  it("defaults: dark, 5 min tick, concurrency 2, TTL 72 h, cooldown 30, suspend 10", () => {
    const c = syncConfig({});
    expect(c).toEqual({ enabled: false, tickMinutes: 5, maxConcurrency: 2, verifyTtlMinutes: 4320, recheckCooldownMinutes: 30, suspendAfterErrors: 10, dueBatch: 5 });
  });

  it("parses env overrides and clamps nonsense", () => {
    expect(syncConfig({ SYNC_ENABLED: "true", SYNC_TICK_MINUTES: "10" }).enabled).toBe(true);
    expect(syncConfig({ SYNC_MAX_CONCURRENCY: "99" }).maxConcurrency).toBe(10);
    expect(syncConfig({ SYNC_MAX_CONCURRENCY: "0" }).maxConcurrency).toBe(1);
    expect(syncConfig({ SYNC_TICK_MINUTES: "-5" }).tickMinutes).toBe(1);
    expect(syncConfig({ SYNC_VERIFY_TTL_MINUTES: "abc" }).verifyTtlMinutes).toBe(4320);
    expect(syncConfig({ SYNC_SUSPEND_AFTER_ERRORS: "1" }).suspendAfterErrors).toBe(1);
  });
});

describe.skipIf(!available)("sync scheduler — engine (THI-3122 §3.3/§3.5)", () => {
  let db: pg.Pool;
  const runTag = crypto.randomBytes(4).toString("hex");
  const now = new Date("2026-12-06T12:00:00Z");
  // 1 ms steps: every sync run gets a strictly increasing started_at/ts.
  // A fixed now() ties all runs of a test on started_at (and their
  // availability events on ts), making runsOf/eventsOf ORDER BY
  // plan-dependent — the exact order of [signal, signal, ok] runs flapped.
  let nowTick = 0;
  const sdeps = (script: (item: SyncItemRef, call: number) => CheckResult): SchedulerDeps => {
    let calls = 0;
    return {
      syncDeps: defaultSchedulerDeps().syncDeps,
      check: async (item) => script(item, ++calls),
      now: () => new Date(now.getTime() + nowTick++),
    };
  };

  interface Fixture {
    sellerId: string;
    itemIds: string[];
  }
  const fixtures: Fixture[] = [];
  let nullItem404Id = "";

  async function makeShop(profile: Record<string, unknown>, items = 1): Promise<Fixture> {
    const s = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, profile) VALUES ($1, 'x', $2, $3::jsonb) RETURNING id`,
      [`thi3122s-${runTag}-${fixtures.length}-${crypto.randomBytes(3).toString("hex")}@example.test`, "Sync Scheduler Shop", JSON.stringify(profile)],
    );
    const sellerId = s.rows[0].id;
    const itemIds: string[] = [];
    for (let k = 0; k < items; k++) {
      const i = await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents) VALUES ($1, $2, 100) RETURNING id`,
        [sellerId, `Sync scheduler fixture ${runTag} #${k}`],
      );
      itemIds.push(i.rows[0].id);
    }
    const f = { sellerId, itemIds };
    fixtures.push(f);
    return f;
  }

  const validProfile = (tier = 2, cadence = 60): Record<string, unknown> => ({
    shop: { url: "https://shop.example", name: "Shop", sync: { tier, cadence_minutes: cadence, feed_url: "https://shop.example/products.csv" } },
  });

  const stateOf = async (sellerId: string) =>
    (await db.query<{ tier: number; cadence_minutes: number; jitter_bps: number; next_check_at: Date; status: string; consecutive_errors: number; last_success_at: Date | null }>(
      "SELECT tier, cadence_minutes, jitter_bps, next_check_at, status, consecutive_errors, last_success_at FROM shop_sync_state WHERE seller_id = $1",
      [sellerId],
    )).rows[0];

  const availOf = async (itemId: string) =>
    (await db.query<{ status: string; signal_count: number; last_signal: string | null }>(
      "SELECT status, signal_count, last_signal FROM item_availability WHERE item_id = $1",
      [itemId],
    )).rows[0] ?? null;

  const eventsOf = async (itemId: string) =>
    (await db.query<{ from_status: string; to_status: string; reason: string }>(
      "SELECT from_status, to_status, reason FROM availability_events WHERE item_id = $1 ORDER BY ts",
      [itemId],
    )).rows;

  const runsOf = async (sellerId: string) =>
    (await db.query<{ trigger: string; outcome: string; items_checked: number; signals: number; transitions: number; errors: number; details: Record<string, unknown> }>(
      "SELECT trigger, outcome, items_checked, signals, transitions, errors, details FROM sync_runs WHERE seller_id = $1 ORDER BY started_at",
      [sellerId],
    )).rows;

  beforeAll(async () => {
    db = new pg.Pool({ connectionString });
    await db.query("DELETE FROM notify_watermarks WHERE name = 'sync-click-404'");
    // Serial-lock makes this safe: any click_out_404 rows here are suite
    // fixtures (no live traffic writes this type on dev/CI databases).
    await db.query(`DELETE FROM tracking_events WHERE type = 'click_out_404'`);
  });

  afterAll(async () => {
    for (const f of fixtures) {
      await db.query(`DELETE FROM availability_events WHERE seller_id = $1`, [f.sellerId]);
      await db.query(`DELETE FROM sync_runs WHERE seller_id = $1`, [f.sellerId]);
      for (const id of f.itemIds) {
        await db.query(`DELETE FROM item_availability WHERE item_id = $1`, [id]);
        await db.query(`DELETE FROM tracking_events WHERE item_id = $1`, [id]);
        await db.query(`DELETE FROM items WHERE id = $1`, [id]);
      }
      await db.query(`DELETE FROM shop_sync_state WHERE seller_id = $1`, [f.sellerId]);
      await db.query(`DELETE FROM sellers WHERE id = $1`, [f.sellerId]);
    }
    // Row with no item (consumer-skip fixture): no FK to a fixture item.
    if (nullItem404Id) await db.query(`DELETE FROM tracking_events WHERE id = $1`, [nullItem404Id]);
    await db.query(`DELETE FROM notify_watermarks WHERE name = 'sync-click-404'`);
    await db.end();
  });

  it("enrolls shops with valid config (tier/cadence snapshot, jitter in ±20%), invalid config falls back to tier 3/180, and is idempotent", async () => {
    const good = await makeShop(validProfile(2, 90));
    const bad = await makeShop({ shop: { url: "https://shop.example", sync: { tier: 7 } } });
    const n = await enrollShops(db);
    expect(n).toBeGreaterThanOrEqual(2);
    const g = await stateOf(good.sellerId);
    expect([g.tier, g.cadence_minutes]).toEqual([2, 90]);
    expect(g.jitter_bps).toBeGreaterThanOrEqual(-2000);
    expect(g.jitter_bps).toBeLessThanOrEqual(2000);
    expect(g.status).toBe("active");
    const b = await stateOf(bad.sellerId);
    expect([b.tier, b.cadence_minutes]).toEqual([3, 180]); // safest fallback (§3.2)
    expect(await enrollShops(db)).toBe(0); // no duplicates
  });

  it("first ok run creates the live row, records the run, and advances next_check_at by cadence×jitter", async () => {
    const f = await makeShop(validProfile(2, 60));
    await enrollShops(db);
    await db.query("UPDATE shop_sync_state SET next_check_at = now() WHERE seller_id = $1", [f.sellerId]);
    const before = await stateOf(f.sellerId);
    const r = await runShopSync(db, f.sellerId, "scheduled", { sdeps: sdeps(() => ({ kind: "ok" })) });
    expect(r).toMatchObject({ outcome: "ok", itemsChecked: 1, errors: 0, transitions: 0 });
    expect(await availOf(f.itemIds[0])).toMatchObject({ status: "live", signal_count: 0 });
    const runs = await runsOf(f.sellerId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: "scheduled", outcome: "ok" });
    expect(runs[0].details).toEqual({ error_samples: [] });
    const after = await stateOf(f.sellerId);
    const expectedMin = 60 * 0.8; // jitter_bps ≥ -2000 → ≥ 48 min
    const expectedMax = 60 * 1.2; // jitter_bps ≤ +2000 → ≤ 72 min
    const deltaMin = (after.next_check_at.getTime() - before.next_check_at.getTime()) / 60000;
    expect(deltaMin).toBeGreaterThanOrEqual(expectedMin - 0.01);
    expect(deltaMin).toBeLessThanOrEqual(expectedMax + 0.01);
    expect(after.last_success_at).not.toBeNull();
    expect(after.consecutive_errors).toBe(0);
  });

  it("signal → verify (hidden) with event; second signal → delisted; ok → reappearance", async () => {
    const f = await makeShop(validProfile(2, 60));
    await enrollShops(db);
    const id = f.itemIds[0];
    await runShopSync(db, f.sellerId, "scheduled", { sdeps: sdeps(() => ({ kind: "signal", reason: "deleted_feed", detail: { source: "products.csv" } })) });
    expect(await availOf(id)).toMatchObject({ status: "verify", signal_count: 1, last_signal: "deleted_feed" });
    expect(await eventsOf(id)).toEqual([{ from_status: "live", to_status: "verify", reason: "deleted_feed" }]);
    await runShopSync(db, f.sellerId, "scheduled", { sdeps: sdeps(() => ({ kind: "signal", reason: "deleted_feed" })) });
    expect(await availOf(id)).toMatchObject({ status: "delisted", signal_count: 2 });
    await runShopSync(db, f.sellerId, "scheduled", { sdeps: sdeps(() => ({ kind: "ok" })) });
    expect(await availOf(id)).toMatchObject({ status: "live", signal_count: 0 });
    expect(await eventsOf(id)).toEqual([
      { from_status: "live", to_status: "verify", reason: "deleted_feed" },
      { from_status: "verify", to_status: "delisted", reason: "deleted_feed" },
      { from_status: "delisted", to_status: "live", reason: "reappearance" },
    ]);
    const runs = await runsOf(f.sellerId);
    expect(runs.map((r) => r.transitions)).toEqual([1, 1, 1]);
    expect(runs[2].signals).toBe(0);
  });

  it("error outcomes never touch item rows; run outcome is error/partial accordingly", async () => {
    const f = await makeShop(validProfile(2, 60), 2);
    await enrollShops(db);
    const r = await runShopSync(db, f.sellerId, "scheduled", { sdeps: sdeps((_i, call) => (call === 1 ? { kind: "error", detail: "timeout" } : { kind: "ok" })) });
    expect(r.outcome).toBe("partial");
    expect(r.errors).toBe(1);
    expect(await availOf(f.itemIds[0])).toBeNull(); // ERROR never writes (§3.1)
    const runs = await runsOf(f.sellerId);
    expect(runs.at(-1)).toMatchObject({ outcome: "partial", errors: 1 });
    expect((runs.at(-1)!.details as { error_samples: string[] }).error_samples).toContain("timeout");
    const r2 = await runShopSync(db, f.sellerId, "scheduled", { sdeps: sdeps(() => ({ kind: "error", detail: "timeout" })) });
    expect(r2.outcome).toBe("error");
    expect((await stateOf(f.sellerId)).consecutive_errors).toBe(1);
    const r3 = await runShopSync(db, f.sellerId, "scheduled", { sdeps: sdeps(() => ({ kind: "ok" })) });
    expect(r3.outcome).toBe("ok");
    expect((await stateOf(f.sellerId)).consecutive_errors).toBe(0);
  });

  it("invalid config is a shop-run ERROR with health detail, no item checks", async () => {
    const f = await makeShop({ shop: { url: "https://shop.example", sync: { tier: 2 } } }); // tier 2 without feed/sitemap
    await enrollShops(db);
    const r = await runShopSync(db, f.sellerId, "scheduled", { sdeps: sdeps(() => ({ kind: "ok" })) });
    expect(r.outcome).toBe("error");
    expect(r.itemsChecked).toBe(0);
    const runs = await runsOf(f.sellerId);
    expect((runs.at(-1)!.details as { error_samples: string[] }).error_samples[0]).toContain("invalid_config");
  });

  it("flips the shop to suspended after SYNC_SUSPEND_AFTER_ERRORS consecutive errored runs; suspended shops skip", async () => {
    const f = await makeShop(validProfile(3, 60));
    await enrollShops(db);
    const cfg = { ...syncConfig({}), suspendAfterErrors: 2 };
    await runShopSync(db, f.sellerId, "scheduled", { cfg, sdeps: sdeps(() => ({ kind: "error", detail: "down" })) });
    expect((await stateOf(f.sellerId)).status).toBe("active");
    await runShopSync(db, f.sellerId, "scheduled", { cfg, sdeps: sdeps(() => ({ kind: "error", detail: "down" })) });
    expect((await stateOf(f.sellerId)).status).toBe("suspended");
    const r = await runShopSync(db, f.sellerId, "scheduled", { cfg, sdeps: sdeps(() => ({ kind: "ok" })) });
    expect(r.skipped).toBe("suspended");
    expect(await runsOf(f.sellerId)).toHaveLength(2); // suspended run records nothing
  });

  it("manual trigger records a manual run and advances cadence", async () => {
    const f = await makeShop(validProfile(2, 60));
    await enrollShops(db);
    const r = await runShopManually(f.sellerId, { sdeps: sdeps(() => ({ kind: "ok" })), db });
    expect(r).toMatchObject({ trigger: "manual", outcome: "ok" });
    expect((await runsOf(f.sellerId)).at(-1)?.trigger).toBe("manual");
  });

  it("TTL sweep delists overdue verify rows with ttl_expired events and leaves fresh/live rows alone", async () => {
    const f = await makeShop(validProfile(2, 60), 3);
    const [overdue, fresh, live] = f.itemIds;
    const past = new Date(now.getTime() - 73 * 60 * 60 * 1000); // 73 h old
    await db.query(
      `INSERT INTO item_availability (item_id, status, last_checked_at, verify_since, signal_count, last_signal)
       VALUES ($1, 'verify', $4, $4, 1, 'http_404'), ($2, 'verify', now(), now(), 1, 'http_404'), ($3, 'live', now(), NULL, 0, NULL)`,
      [overdue, fresh, live, past],
    );
    const n = await runTtlSweep(db, syncConfig({}), now);
    expect(n).toBe(1);
    expect(await availOf(overdue)).toMatchObject({ status: "delisted", signal_count: 1, last_signal: "http_404" });
    expect(await availOf(fresh)).toMatchObject({ status: "verify" });
    expect(await availOf(live)).toMatchObject({ status: "live" });
    expect(await eventsOf(overdue)).toEqual([{ from_status: "verify", to_status: "delisted", reason: "ttl_expired" }]);
    expect(await eventsOf(fresh)).toEqual([]);
  });

  describe("click-404 hook (§3.5)", () => {
    // Seed a mid-stream watermark so tests don't depend on the init test's
    // side effects (order-independent; the init test deletes it in beforeAll).
    const seedWatermark = async (ts: Date) => {
      await db.query(
        `INSERT INTO notify_watermarks (name, last_event_id, last_event_at) VALUES ('sync-click-404', NULL, $1)
         ON CONFLICT (name) DO UPDATE SET last_event_at = $1, updated_at = now()`,
        [ts],
      );
    };

  async function insert404(itemId: string | null, reason = "item_missing"): Promise<string> {
    const r = await db.query<{ id: string }>(
      `INSERT INTO tracking_events (type, item_id, reason) VALUES ('click_out_404', $1, $2) RETURNING id`,
      [itemId, reason],
    );
    return r.rows[0].id;
  }

    it("first-ever run snapshots the head and acts on nothing", async () => {
      nullItem404Id = await insert404(null, "item_missing");
      const f = await makeShop(validProfile(2, 60));
      await enrollShops(db);
      await db.query("UPDATE shop_sync_state SET next_check_at = now() + interval '1 hour' WHERE seller_id = $1", [f.sellerId]);
      const { processClick404 } = await import("../src/sync/click404.js");
      const rep = await processClick404(db, syncConfig({}), sdeps(() => ({ kind: "ok" })));
      expect(rep.initialized).toBe(true);
      expect(rep.rechecked).toBe(0);
      expect(await runsOf(f.sellerId)).toHaveLength(0);
    });

    it("a click triggers a targeted click_404 recheck and advances the watermark", async () => {
      const f = await makeShop(validProfile(2, 60));
      await enrollShops(db);
      await seedWatermark(new Date(now.getTime() - 60_000)); // behind the stream
      // Plant a stale next_check_at BEFORE the click: click runs must not
      // advance shop cadence (§3.5), so it must still be planted after the run.
      await db.query("UPDATE shop_sync_state SET next_check_at = now() - interval '3 hours' WHERE seller_id = $1", [f.sellerId]);
      const planted = (await stateOf(f.sellerId)).next_check_at;
      await insert404(f.itemIds[0], "item_not_live");
      const { processClick404 } = await import("../src/sync/click404.js");
      const rep = await processClick404(db, syncConfig({}), sdeps(() => ({ kind: "ok" })));
      expect(rep.rechecked).toBe(1);
      const runs = await runsOf(f.sellerId);
      expect(runs.at(-1)?.trigger).toBe("click_404");
      expect(await availOf(f.itemIds[0])).toMatchObject({ status: "live" });
      const st = await stateOf(f.sellerId);
      // Unchanged (±2 s clock-read tolerance), i.e. cadence untouched.
      expect(Math.abs(st.next_check_at.getTime() - planted.getTime())).toBeLessThan(2000);
    });

    it("a click inside the cooldown is absorbed (no second run); overlap replays are absorbed too", async () => {
      const f = await makeShop(validProfile(2, 60));
      await enrollShops(db);
      await seedWatermark(new Date(now.getTime() - 60_000));
      await insert404(f.itemIds[0], "item_missing");
      const { processClick404 } = await import("../src/sync/click404.js");
      await processClick404(db, syncConfig({}), sdeps(() => ({ kind: "ok" }))); // rechecks, sets last_checked_at=now
      await insert404(f.itemIds[0], "item_missing");
      const rep = await processClick404(db, syncConfig({}), sdeps(() => ({ kind: "ok" })));
      expect(rep.rechecked).toBe(0);
      // 2 absorptions: the new click (inside cooldown) + the replayed previous
      // event (within the 2 s overlap window) — replay-safety by design.
      expect(rep.absorbed).toBe(2);
      expect(await runsOf(f.sellerId)).toHaveLength(1);
    });

    it("cooldown expiry lets a later click re-check again", async () => {
      const f = await makeShop(validProfile(2, 60));
      await enrollShops(db);
      await seedWatermark(new Date(now.getTime() - 60_000));
      await insert404(f.itemIds[0], "item_missing");
      const { processClick404 } = await import("../src/sync/click404.js");
      await processClick404(db, syncConfig({}), sdeps(() => ({ kind: "ok" })));
      // Backdate the item's last check beyond the cooldown cutoff, which is
      // measured from the FROZEN scheduler clock (sdeps.now), not DB now().
      await db.query(`UPDATE item_availability SET last_checked_at = $1::timestamptz - interval '45 minutes' WHERE item_id = $2`, [now, f.itemIds[0]]);
      await insert404(f.itemIds[0], "item_missing");
      const rep = await processClick404(db, syncConfig({}), sdeps(() => ({ kind: "ok" })));
      expect(rep.rechecked).toBe(1);
      expect(await runsOf(f.sellerId)).toHaveLength(2);
    });

    it("NULL-item rows are skipped by the consumer", async () => {
      // Deterministic stream: this test owns the whole 404 table (fixture-only
      // type; serial lock makes the scoped delete safe mid-suite).
      await db.query(`DELETE FROM tracking_events WHERE type = 'click_out_404'`);
      nullItem404Id = await insert404(null, "no_external_url");
      await seedWatermark(new Date(now.getTime() - 60_000));
      const { processClick404 } = await import("../src/sync/click404.js");
      const rep = await processClick404(db, syncConfig({}), sdeps(() => ({ kind: "ok" })));
      expect(rep.rechecked).toBe(0);
      expect(rep.absorbed).toBe(0); // filtered before any action
      const wm = await db.query<{ last_event_at: Date | null }>("SELECT last_event_at FROM notify_watermarks WHERE name = 'sync-click-404'");
      expect(wm.rows[0].last_event_at).not.toBeNull(); // advanced past it
    });
  });

  it("runSyncTick runs each due shop once even under concurrent ticks (single-flight)", async () => {
    const f = await makeShop(validProfile(2, 60));
    await enrollShops(db);
    await db.query("UPDATE shop_sync_state SET next_check_at = now() - interval '1 minute' WHERE seller_id = $1", [f.sellerId]);
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let fixtureChecks = 0;
    const blockingDeps: SchedulerDeps = {
      syncDeps: defaultSchedulerDeps().syncDeps,
      check: async (item) => {
        if (item.id === f.itemIds[0]) fixtureChecks++;
        await gate;
        return { kind: "ok" };
      },
      now: () => now,
    };
    const t1 = runSyncTick({ sdeps: blockingDeps, db });
    await new Promise((r) => setTimeout(r, 120)); // let tick 1 enter the check
    const t2 = runSyncTick({ sdeps: blockingDeps, db });
    release();
    await Promise.all([t1, t2]);
    expect(fixtureChecks).toBe(1); // exactly one in-flight run for the shop
    expect(await runsOf(f.sellerId)).toHaveLength(1);
  });

  it("runSyncTick reports and the due queue skips non-due shops", async () => {
    // Park every fixture shop beyond the horizon so only this test's shop (and
    // nothing enrolled by earlier tests) is due.
    await db.query(
      `UPDATE shop_sync_state SET next_check_at = now() + interval '2 hours' WHERE seller_id = ANY($1)`,
      [fixtures.map((f) => f.sellerId)],
    );
    const f = await makeShop(validProfile(2, 60));
    await enrollShops(db);
    await db.query("UPDATE shop_sync_state SET next_check_at = now() + interval '2 hours' WHERE seller_id = $1", [f.sellerId]);
    const rep = await runSyncTick({ sdeps: sdeps(() => ({ kind: "ok" })), db });
    expect(rep.shopsRun).toBe(0);
    expect(await runsOf(f.sellerId)).toHaveLength(0);
  });
});
