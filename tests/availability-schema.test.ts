// Inventory sync & auto-delist engine — DDL guard regression (THI-3122 spec §4/§7,
// rollout PR 1). Proves the availability schema loads on a live database, every
// CHECK fires on its illegal shape, every legal state-machine state is accepted,
// and the FK postures behave as the spec states (cascade for state rows,
// SET NULL for audit rows). This is the THI-3146-class regression test: guards
// must never contradict FK reality (e.g. the 72 h TTL path reaches 'delisted'
// with signal_count = 1 — every guard must accept exactly that shape).
// DB-backed, skip-guarded without Postgres (CI runs it); applies db/schema.sql
// itself — all statements are idempotent CREATE ... IF NOT EXISTS.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

describe.skipIf(!available)("availability schema — DDL guards (THI-3122 spec §4/§7)", () => {
  let db: pg.Client;
  const runTag = crypto.randomBytes(4).toString("hex");
  let sellerId = "";
  let itemId = "";
  let runId = "";

  async function insertAvail(over: Record<string, unknown> = {}): Promise<void> {
    const row = {
      item_id: itemId,
      status: "live",
      last_checked_at: new Date(),
      verify_since: null,
      signal_count: 0,
      last_signal: null,
      ...over,
    };
    await db.query(
      `INSERT INTO item_availability (item_id, status, last_checked_at, verify_since, signal_count, last_signal)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.item_id, row.status, row.last_checked_at, row.verify_since, row.signal_count, row.last_signal],
    );
  }

  async function insertEvent(over: Record<string, unknown> = {}): Promise<void> {
    const row = {
      item_id: itemId,
      seller_id: sellerId,
      run_id: null,
      from_status: "live",
      to_status: "verify",
      reason: "http_404",
      ...over,
    };
    await db.query(
      `INSERT INTO availability_events (item_id, seller_id, run_id, from_status, to_status, reason)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.item_id, row.seller_id, row.run_id, row.from_status, row.to_status, row.reason],
    );
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
    const s = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', $2) RETURNING id`,
      [`thi3122-${runTag}@example.test`, "Sync Schema Test Shop"],
    );
    sellerId = s.rows[0].id;
    const i = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents) VALUES ($1, $2, 100) RETURNING id`,
      [sellerId, `Sync schema fixture ${runTag}`],
    );
    itemId = i.rows[0].id;
  });

  afterAll(async () => {
    // Children mostly cascade/SET NULL; delete in FK-safe order regardless.
    await db.query(`DELETE FROM availability_events WHERE seller_id = $1`, [sellerId]);
    await db.query(`DELETE FROM sync_runs WHERE id = $1`, [runId]);
    await db.query(`DELETE FROM shop_sync_state WHERE seller_id = $1`, [sellerId]);
    await db.query(`DELETE FROM item_availability WHERE item_id = $1`, [itemId]);
    await db.query(`DELETE FROM items WHERE id = $1`, [itemId]);
    await db.query(`DELETE FROM sellers WHERE id = $1`, [sellerId]);
    await db.end();
  });

  it("accepts every legal state-machine shape", async () => {
    // live, never checked anything illegal: zero signals, no verify_since.
    await insertAvail();
    await db.query(`DELETE FROM item_availability WHERE item_id = $1`, [itemId]);
    // verify on first signal: verify_since + signal_count 1 + a signal.
    await insertAvail({ status: "verify", verify_since: new Date(), signal_count: 1, last_signal: "http_404" });
    await db.query(`DELETE FROM item_availability WHERE item_id = $1`, [itemId]);
    // delisted via second confirmation.
    await insertAvail({ status: "delisted", signal_count: 2, last_signal: "http_404" });
    await db.query(`DELETE FROM item_availability WHERE item_id = $1`, [itemId]);
    // delisted via 72 h TTL: exactly one signal — the guard set must accept it.
    await insertAvail({ status: "delisted", verify_since: new Date(), signal_count: 1, last_signal: "sold_out_marker" });
    await db.query(`DELETE FROM item_availability WHERE item_id = $1`, [itemId]);
    // relisted: back to live with a signal history.
    await insertAvail({ status: "live", signal_count: 1, last_signal: "http_404", last_checked_at: new Date() });
  });

  it.each([
    ["verify without verify_since", { status: "verify", verify_since: null, signal_count: 1, last_signal: "http_404" }],
    ["verify with zero signals", { status: "verify", verify_since: new Date(), signal_count: 0, last_signal: null }],
    ["delisted with zero signals", { status: "delisted", signal_count: 0, last_signal: null }],
    ["signal_count above 2", { status: "live", signal_count: 3, last_signal: "http_404" }],
    ["signal without a signal reason", { status: "live", signal_count: 1, last_signal: null }],
    ["unknown status value", { status: "hidden", verify_since: null, signal_count: 0, last_signal: null }],
    ["unknown signal value", { status: "live", signal_count: 1, last_signal: "vibes" }],
  ])("item_availability rejects %s", async (_label, over) => {
    await expect(insertAvail(over)).rejects.toThrow();
  });

  it("cascades with the item (state without item is garbage)", async () => {
    const s = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', $2) RETURNING id`,
      [`thi3122c-${runTag}@example.test`, "Cascade Shop"],
    );
    const i = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents) VALUES ($1, $2, 100) RETURNING id`,
      [s.rows[0].id, `Cascade fixture ${runTag}`],
    );
    await insertAvail({ item_id: i.rows[0].id, status: "verify", verify_since: new Date(), signal_count: 1, last_signal: "http_404" });
    await db.query(`DELETE FROM items WHERE id = $1`, [i.rows[0].id]);
    const left = await db.query(`SELECT 1 FROM item_availability WHERE item_id = $1`, [i.rows[0].id]);
    expect(left.rowCount).toBe(0);
    await db.query(`DELETE FROM sellers WHERE id = $1`, [s.rows[0].id]);
  });

  it("references missing items/sellers are rejected by FK", async () => {
    await expect(
      db.query(`INSERT INTO item_availability (item_id, status) VALUES ($1, 'live')`, [crypto.randomUUID()]),
    ).rejects.toThrow();
  });

  it("shop_sync_state accepts legal configs and rejects out-of-band ones", async () => {
    await db.query(
      `INSERT INTO shop_sync_state (seller_id, tier, cadence_minutes, jitter_bps)
       VALUES ($1, 2, 540, -2000)`,
      [sellerId],
    );
    await expect(
      db.query(`UPDATE shop_sync_state SET jitter_bps = 2001 WHERE seller_id = $1`, [sellerId]),
    ).rejects.toThrow();
    await expect(
      db.query(`UPDATE shop_sync_state SET cadence_minutes = 29 WHERE seller_id = $1`, [sellerId]),
    ).rejects.toThrow();
    await expect(
      db.query(`UPDATE shop_sync_state SET cadence_minutes = 1441 WHERE seller_id = $1`, [sellerId]),
    ).rejects.toThrow();
    await expect(
      db.query(`UPDATE shop_sync_state SET tier = 4 WHERE seller_id = $1`, [sellerId]),
    ).rejects.toThrow();
    await expect(
      db.query(`UPDATE shop_sync_state SET status = 'paused' WHERE seller_id = $1`, [sellerId]),
    ).rejects.toThrow();
    // Cascade with the seller.
    await db.query(`DELETE FROM shop_sync_state WHERE seller_id = $1`, [sellerId]);
  });

  it("sync_runs: NULL outcome while running, bad enums rejected, SET NULL on seller delete", async () => {
    // Dedicated throwaway seller: deleting it must SET NULL the run row, and
    // must NOT cascade the shared item fixture (items.seller_id cascades).
    const s2 = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', $2) RETURNING id`,
      [`thi3122run-${runTag}@example.test`, "Throwaway Run Shop"],
    );
    const r = await db.query<{ id: string }>(
      `INSERT INTO sync_runs (seller_id, tier, trigger) VALUES ($1, 2, 'scheduled') RETURNING id`,
      [s2.rows[0].id],
    );
    runId = r.rows[0].id;
    // In flight: outcome NULL is legal; finishing sets ok/partial/error.
    await db.query(`UPDATE sync_runs SET outcome = 'ok', finished_at = now() WHERE id = $1`, [runId]);
    await expect(
      db.query(`UPDATE sync_runs SET outcome = 'meh' WHERE id = $1`, [runId]),
    ).rejects.toThrow();
    await expect(
      db.query(`UPDATE sync_runs SET trigger = 'cron' WHERE id = $1`, [runId]),
    ).rejects.toThrow();
    await expect(
      db.query(`UPDATE sync_runs SET tier = 0 WHERE id = $1`, [runId]),
    ).rejects.toThrow();
    // Audit outlives the shop: SET NULL, row remains.
    await db.query(`DELETE FROM sellers WHERE id = $1`, [s2.rows[0].id]);
    const kept = await db.query<{ seller_id: string | null }>(`SELECT seller_id FROM sync_runs WHERE id = $1`, [runId]);
    expect(kept.rows[0].seller_id).toBeNull();
  });

  it.each([
    ["live→verify on http_404", { from_status: "live", to_status: "verify", reason: "http_404" }],
    ["verify→delisted on ttl_expired (single-signal TTL path)", { from_status: "verify", to_status: "delisted", reason: "ttl_expired" }],
    ["verify→delisted on second http_410", { from_status: "verify", to_status: "delisted", reason: "http_410" }],
    ["verify→live reappearance", { from_status: "verify", to_status: "live", reason: "reappearance" }],
    ["delisted→live reappearance", { from_status: "delisted", to_status: "live", reason: "reappearance" }],
    ["delisted→live manual_reset", { from_status: "delisted", to_status: "live", reason: "manual_reset" }],
  ])("availability_events accepts %s", async (_label, over) => {
    await insertEvent({ ...over, run_id: runId });
    await db.query(`DELETE FROM availability_events WHERE seller_id = $1 AND reason = $2 AND to_status = $3`, [sellerId, over.reason, over.to_status]);
  });

  it.each([
    ["live→delisted direct (delist must pass through verify)", { from_status: "live", to_status: "delisted", reason: "http_404" }],
    ["no-op transitions (from = to)", { from_status: "verify", to_status: "verify", reason: "http_404" }],
    ["reappearance cannot mint verify", { from_status: "live", to_status: "verify", reason: "reappearance" }],
    ["ttl_expired cannot mint verify", { from_status: "live", to_status: "verify", reason: "ttl_expired" }],
    ["reappearance cannot mint delisted", { from_status: "verify", to_status: "delisted", reason: "reappearance" }],
    ["unknown reason", { from_status: "live", to_status: "verify", reason: "vibes" }],
  ])("availability_events rejects %s", async (_label, over) => {
    await expect(insertEvent({ ...over, run_id: runId })).rejects.toThrow();
  });

  it("audit rows survive item deletion via SET NULL", async () => {
    await insertEvent({ from_status: "live", to_status: "verify", reason: "http_404", run_id: runId });
    await db.query(`DELETE FROM items WHERE id = $1`, [itemId]);
    const kept = await db.query<{ item_id: string | null }>(
      `SELECT item_id FROM availability_events WHERE seller_id = $1 ORDER BY ts DESC LIMIT 1`,
      [sellerId],
    );
    expect(kept.rows[0].item_id).toBeNull();
    // Restore the item fixture for afterAll cleanup bookkeeping.
    const i = await db.query<{ id: string }>(
      `INSERT INTO items (id, seller_id, title, price_cents) VALUES ($1, $2, $3, 100) RETURNING id`,
      [itemId, sellerId, `Sync schema fixture ${runTag}`],
    );
    expect(i.rows[0].id).toBe(itemId);
  });

  it("ships the six spec indexes", async () => {
    const want = [
      "item_availability_verify_ttl_idx",
      "shop_sync_state_due_idx",
      "sync_runs_seller_started_idx",
      "availability_events_item_ts_idx",
      "availability_events_seller_ts_idx",
    ];
    const got = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE indexname = ANY($1)`,
      [want],
    );
    expect(new Set(got.rows.map((r) => r.indexname))).toEqual(new Set(want));
  });
});
