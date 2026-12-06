// In-process sync scheduler (spec THI-3122 §3.3): TTL sweep, click-404
// consumer, due-queue shop runs. Dark by default — startSyncScheduler()
// starts nothing unless SYNC_ENABLED=true; scheduler state lives in Postgres
// (shop_sync_state), so restarts lose nothing. Same sweep posture as the
// other timers: unref'd, single-flight per tick.
//
// NOT a protected path; db/schema.sql is untouched by this PR (spec §10 row 3).

import type { Pool, PoolClient } from "pg";
import dns from "node:dns";
import { pool } from "../db.js";
import { adapterFor } from "./adapters.js";
import { snapshotKeys } from "./connectors/feed.js";
import { stepAvailability, type AvailState, type Trigger } from "./state-machine.js";
import type { CheckResult, ShopSyncConfig, SyncDeps, SyncItemRef } from "./types.js";
import { parseSyncConfig } from "./types.js";
import { safeFetch } from "./fetch-safe.js";

// ---------- config (env, §3.3) ----------

export interface SyncConfig {
  enabled: boolean;
  tickMinutes: number;
  maxConcurrency: number;
  verifyTtlMinutes: number;
  recheckCooldownMinutes: number;
  suspendAfterErrors: number;
  /** Due-shops batch size per tick (spec: LIMIT 5). */
  dueBatch: number;
}

const intEnv = (v: string | undefined, dflt: number, min: number, max: number): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
};

export function syncConfig(env: Record<string, string | undefined> = process.env): SyncConfig {
  return {
    enabled: env["SYNC_ENABLED"] === "true",
    tickMinutes: intEnv(env["SYNC_TICK_MINUTES"], 5, 1, 1440),
    maxConcurrency: intEnv(env["SYNC_MAX_CONCURRENCY"], 2, 1, 10),
    verifyTtlMinutes: intEnv(env["SYNC_VERIFY_TTL_MINUTES"], 4320, 1, 60 * 24 * 30),
    recheckCooldownMinutes: intEnv(env["SYNC_RECHECK_COOLDOWN_MINUTES"], 30, 0, 60 * 24 * 30),
    suspendAfterErrors: intEnv(env["SYNC_SUSPEND_AFTER_ERRORS"], 10, 1, 1000),
    dueBatch: intEnv(env["SYNC_DUE_BATCH"], 5, 1, 100),
  };
}

export const DEFAULT_SYNC_DEPS: SyncDeps = {
  fetch: (url, opts) => safeFetch(url, opts),
  lookup: (host) => dns.promises.lookup(host, { all: true, verbatim: true }),
};

/** Test seam: the engine calls `check` for every item; tests inject scripted
 *  outcomes instead of network. Default dispatches the real adapter. */
export interface SchedulerDeps {
  syncDeps: SyncDeps;
  check(item: SyncItemRef, cfg: ShopSyncConfig, runDeps: { syncDeps: SyncDeps; snapshot?: Set<string> }): Promise<CheckResult>;
  now(): Date;
}

export function defaultSchedulerDeps(syncDeps: SyncDeps = DEFAULT_SYNC_DEPS): SchedulerDeps {
  return {
    syncDeps,
    check: async (item, cfg, { syncDeps: d, snapshot }) => adapterFor(cfg)(item, cfg, d, snapshot),
    now: () => new Date(),
  };
}

// ---------- enrollment (§3.3: state rows; jitter drawn once at creation) ----------

/** Shops = sellers with a profile.shop.sync object. Rows are created once;
 *  the tier snapshot columns take the VALIDATED tier/cadence when the config
 *  parses, else the safest defaults (tier 3 universal check, 180 min) so an
 *  invalid config still has a health-visible row (§3.2: invalid config =
 *  shop-run ERROR, never an item signal). */
export async function enrollShops(db: Pool | PoolClient, log = console): Promise<number> {
  const candidates = await db.query<{ id: string; shop_url: string | null; sync: unknown }>(
    `SELECT s.id, s.profile->'shop'->>'url' AS shop_url, s.profile->'shop'->'sync' AS sync
       FROM sellers s
       LEFT JOIN shop_sync_state st ON st.seller_id = s.id
      WHERE s.profile->'shop'->'sync' IS NOT NULL
        AND s.profile->'shop' IS NOT NULL
        AND st.seller_id IS NULL`,
  );
  let enrolled = 0;
  for (const row of candidates.rows) {
    const parsed = parseSyncConfig({ shop: { url: row.shop_url, sync: row.sync } });
    const sync = (row.sync ?? {}) as Record<string, unknown>;
    const rawTier = Number(sync["tier"]);
    const rawCad = Number(sync["cadence_minutes"]);
    const tier = parsed.ok ? parsed.config.tier : rawTier === 1 || rawTier === 2 ? rawTier : 3;
    const cadence = parsed.ok ? parsed.config.cadenceMinutes : Math.min(1440, Math.max(30, Number.isFinite(rawCad) ? Math.round(rawCad) : 180));
    // Stable ±20% offset (jitter_bps ∈ [-2000, +2000]) drawn once, here.
    const jitter = Math.floor(Math.random() * 4001) - 2000;
    const ins = await db.query(
      `INSERT INTO shop_sync_state (seller_id, tier, cadence_minutes, jitter_bps, next_check_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (seller_id) DO NOTHING`,
      [row.id, tier, cadence, jitter],
    );
    enrolled += ins.rowCount ?? 0;
  }
  if (enrolled > 0) log.log(`[sync] enrolled ${enrolled} shop(s)`);
  return enrolled;
}

// ---------- TTL sweep (§3.3 step 1, one batched statement pair) ----------

export async function runTtlSweep(db: Pool | PoolClient, cfg: SyncConfig, now = new Date()): Promise<number> {
  const client = "query" in db ? await (db as Pool).connect() : (db as PoolClient);
  const own = "query" in db;
  try {
    await client.query("BEGIN");
    const due = await client.query<{ item_id: string; seller_id: string | null; last_signal: string | null }>(
      `UPDATE item_availability av
          SET status = 'delisted', verify_since = NULL, updated_at = $1
         FROM items i
        WHERE av.item_id = i.id
          AND av.status = 'verify'
          AND av.verify_since < ($1::timestamptz - ($2::double precision * interval '1 minute'))
        RETURNING av.item_id, i.seller_id, av.last_signal`,
      [now, cfg.verifyTtlMinutes],
    );
    if (due.rows.length > 0) {
      // Events in the same transaction — every real transition is logged (§4).
      const values = due.rows.map((_, i) => `($${i * 3 + 1}::uuid, $${i * 3 + 2}::uuid, $${i * 3 + 3}::uuid, 'verify', 'delisted', 'ttl_expired')`).join(",");
      const params: (string | null)[] = [];
      due.rows.forEach((r) => params.push(r.item_id, r.seller_id, null));
      await client.query(
        `INSERT INTO availability_events (item_id, seller_id, run_id, from_status, to_status, reason)
         SELECT v.item_id, v.seller_id, v.run_id, v.from_status, v.to_status, v.reason
           FROM (VALUES ${values}) AS v(item_id, seller_id, run_id, from_status, to_status, reason)`,
        params,
      );
    }
    await client.query("COMMIT");
    return due.rows.length;
  } catch (e) {
    if (own) await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    if (own) client.release();
  }
}

// ---------- the shop run (§3.3) ----------

export interface ShopRunOutcome {
  sellerId: string;
  trigger: "scheduled" | "click_404" | "manual";
  outcome: "ok" | "partial" | "error";
  itemsChecked: number;
  signals: number;
  transitions: number;
  errors: number;
  skipped?: "missing_state_row" | "invalid_config" | "suspended";
}

const clampDetail = (s: string): string => (s.length > 200 ? `${s.slice(0, 197)}…` : s);

export async function runShopSync(
  db: Pool,
  sellerId: string,
  trigger: "scheduled" | "click_404" | "manual",
  opts: { cfg?: SyncConfig; sdeps?: SchedulerDeps; onlyItemId?: string } = {},
): Promise<ShopRunOutcome> {
  const cfg = opts.cfg ?? syncConfig();
  const sdeps = opts.sdeps ?? defaultSchedulerDeps();
  const now = sdeps.now();
  const outcome: ShopRunOutcome = { sellerId, trigger, outcome: "ok", itemsChecked: 0, signals: 0, transitions: 0, errors: 0 };

  const state = await db.query<{ tier: number; cadence_minutes: number; jitter_bps: number; status: string }>(
    "SELECT tier, cadence_minutes, jitter_bps, status FROM shop_sync_state WHERE seller_id = $1",
    [sellerId],
  );
  if (state.rows.length === 0) {
    outcome.skipped = "missing_state_row";
    return outcome;
  }
  if (state.rows[0].status === "suspended") {
    outcome.skipped = "suspended";
    return outcome;
  }

  const profile = await db.query<{ profile: Record<string, unknown> }>("SELECT profile FROM sellers WHERE id = $1", [sellerId]);
  const parsed = profile.rows.length > 0 ? parseSyncConfig(profile.rows[0].profile) : { ok: false as const, detail: "seller missing" };

  const errorSamples: string[] = [];
  if (!parsed.ok) {
    // §3.2: invalid config = shop-run ERROR, health-visible, never a signal.
    outcome.outcome = "error";
    outcome.errors = 1;
    errorSamples.push(clampDetail(`invalid_config: ${parsed.detail}`));
  } else {
    const shopCfg = parsed.config;
    const items = await db.query<{ id: string; external_sku: string | null; external_url: string | null }>(
      `SELECT i.id, i.attributes->>'external_sku' AS external_sku, i.attributes->>'external_url' AS external_url
         FROM items i
        WHERE i.seller_id = $1 AND i.status = 'active'` + (opts.onlyItemId ? " AND i.id = $2" : ""),
      opts.onlyItemId ? [sellerId, opts.onlyItemId] : [sellerId],
    );

    // Tier 2: one snapshot per run (run-scoped cache), so the feed/sitemap is
    // fetched once regardless of item count (§3.3 politeness).
    let snapshot: Set<string> | undefined;
    if (shopCfg.tier === 2) {
      const snap = await snapshotKeys(shopCfg, DEFAULT_SYNC_DEPS);
      if (snap.ok) snapshot = snap.keys;
      // A failed snapshot is NOT fatal here: the per-item check re-fetches and
      // surfaces the source failure as per-item ERROR (feed 404 ≠ mass delist).
    }

    for (const it of items.rows) {
      outcome.itemsChecked++;
      let result: CheckResult;
      try {
        result = await sdeps.check({ id: it.id, external_sku: it.external_sku, external_url: it.external_url }, shopCfg, { syncDeps: sdeps.syncDeps, snapshot });
      } catch (e) {
        result = { kind: "error", detail: clampDetail(`adapter threw: ${(e as Error).message}`) };
      }
      if (result.kind === "error") outcome.errors++;
      if (result.kind === "signal") outcome.signals++;

      // prev state + pure transition; ERROR/no-row outcomes write nothing.
      const prev = await db.query<AvailState & { item_id: string }>(
        `SELECT item_id, status, signal_count, last_signal, verify_since, last_checked_at
           FROM item_availability WHERE item_id = $1`,
        [it.id],
      );
      const prevRow = prev.rows[0]
        ? { status: prev.rows[0].status as AvailState["status"], signal_count: prev.rows[0].signal_count, last_signal: prev.rows[0].last_signal, verify_since: prev.rows[0].verify_since ? new Date(prev.rows[0].verify_since) : null, last_checked_at: prev.rows[0].last_checked_at ? new Date(prev.rows[0].last_checked_at) : now }
        : null;
      const step = stepAvailability(prevRow, { type: "check", result }, now);

      // Row changes + event in ONE transaction (§3.3).
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        if (step.row) {
          await client.query(
            `INSERT INTO item_availability (item_id, status, last_checked_at, verify_since, signal_count, last_signal)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (item_id) DO UPDATE SET
               status = EXCLUDED.status, last_checked_at = EXCLUDED.last_checked_at,
               verify_since = EXCLUDED.verify_since, signal_count = EXCLUDED.signal_count,
               last_signal = EXCLUDED.last_signal, updated_at = now()`,
            [it.id, step.row.status, now, step.row.verify_since, step.row.signal_count, step.row.last_signal],
          );
        }
        if (step.event) {
          outcome.transitions++;
          await client.query(
            `INSERT INTO availability_events (item_id, seller_id, from_status, to_status, reason, signal_detail)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              it.id, sellerId, step.event.from, step.event.to, step.event.reason,
              // Fixed shape, redacted strings, size-capped ([B3]/§4: ≤1KB,
              // never a raw URL — detail strings are redacted at the source).
              JSON.stringify(step.event.detail
                ? { status: step.event.detail.status, count: step.event.detail.count,
                    source: clampDetail(step.event.detail.source ?? ""), message: clampDetail(step.event.detail.message ?? "") }
                : {}),
            ],
          );
        }
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
        outcome.errors++;
        errorSamples.push(clampDetail(`db: ${(e as Error).message}`));
        continue;
      }
      client.release();
      if (result.kind === "error") errorSamples.push(clampDetail(result.detail));
    }
  }

  // Run record (§4: fixed-shape details, redacted strings only, ≤4KB).
  outcome.outcome = outcome.errors === 0 ? "ok" : outcome.transitions > 0 || outcome.itemsChecked > outcome.errors ? "partial" : "error";
  await db.query(
    `INSERT INTO sync_runs (seller_id, tier, trigger, started_at, finished_at, outcome, items_checked, signals, transitions, errors, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
    [
      sellerId, state.rows[0].tier, trigger, now, sdeps.now(), outcome.outcome,
      outcome.itemsChecked, outcome.signals, outcome.transitions, outcome.errors,
      JSON.stringify({ error_samples: errorSamples.slice(0, 3) }),
    ],
  );

  // Shop scheduling state: cadence × (1 + jitter) advance on scheduled/manual
  // runs; click-404 targeted runs record last_run_at but never move the queue.
  const jitterFactor = 1 + state.rows[0].jitter_bps / 10000;
  const cadenceMinutes = state.rows[0].cadence_minutes * jitterFactor;
  if (outcome.outcome === "error") {
    const after = await db.query<{ consecutive_errors: number; status: string }>(
      `UPDATE shop_sync_state
          SET consecutive_errors = consecutive_errors + 1, last_run_at = $2,
              next_check_at = CASE WHEN $3 = 'click_404' THEN next_check_at ELSE now() + ($4::double precision * interval '1 minute') END,
              status = CASE WHEN consecutive_errors + 1 >= $5 THEN 'suspended' ELSE status END,
              updated_at = now()
        WHERE seller_id = $1
        RETURNING consecutive_errors, status`,
      [sellerId, sdeps.now(), trigger, cadenceMinutes, cfg.suspendAfterErrors],
    );
    if (after.rows[0]?.status === "suspended") {
      console.error(JSON.stringify({ sync_alert: "shop_suspended", seller_id: sellerId, consecutive_errors: after.rows[0].consecutive_errors }));
    }
  } else {
    await db.query(
      `UPDATE shop_sync_state
          SET consecutive_errors = 0, last_success_at = $2, last_run_at = $2,
              next_check_at = CASE WHEN $3 = 'click_404' THEN next_check_at ELSE now() + ($4::double precision * interval '1 minute') END,
              updated_at = now()
        WHERE seller_id = $1`,
      [sellerId, sdeps.now(), trigger, cadenceMinutes],
    );
  }
  return outcome;
}

// ---------- tick (§3.3) ----------

export interface TickReport {
  ttlDelisted: number;
  shopsRun: number;
  click404: { rechecked: number; absorbed: number; initialized: boolean };
}

export async function runSyncTick(opts: { cfg?: SyncConfig; sdeps?: SchedulerDeps; db?: Pool; log?: Console } = {}): Promise<TickReport> {
  const cfg = opts.cfg ?? syncConfig();
  const sdeps = opts.sdeps ?? defaultSchedulerDeps();
  const db = opts.db ?? pool;
  const log = opts.log ?? console;

  // 1. TTL sweep.
  const ttlDelisted = await runTtlSweep(db, cfg, sdeps.now()).catch((e) => {
    log.error(`[sync] ttl sweep failed: ${(e as Error).message}`);
    return 0;
  });

  // 2. Click-404 hook (§3.5).
  const { processClick404 } = await import("./click404.js");
  const click404 = await processClick404(db, cfg, sdeps, log).catch((e) => {
    log.error(`[sync] click-404 hook failed: ${(e as Error).message}`);
    return { rechecked: 0, absorbed: 0, initialized: false };
  });

  // 3. Enrollment + due shops with global concurrency cap + per-shop
  // single-flight (§3.3).
  await enrollShops(db, log);
  const due = await db.query<{ seller_id: string }>(
    `SELECT seller_id FROM shop_sync_state WHERE status = 'active' AND next_check_at <= now()
      ORDER BY next_check_at LIMIT $1`,
    [cfg.dueBatch],
  );
  let shopsRun = 0;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(cfg.maxConcurrency, due.rows.length) }, async () => {
    while (cursor < due.rows.length) {
      const shop = due.rows[cursor++];
      if (running.has(shop.seller_id)) continue; // one run per shop at a time
      running.add(shop.seller_id);
      try {
        const r = await runShopSync(db, shop.seller_id, "scheduled", { cfg, sdeps });
        shopsRun++;
        if (r.outcome !== "ok") log.log(`[sync] shop run: ${r.outcome} (${r.errors}e/${r.signals}s/${r.transitions}t)`);
      } catch (e) {
        log.error(`[sync] shop run ${shop.seller_id} threw: ${(e as Error).message}`);
      } finally {
        running.delete(shop.seller_id);
      }
    }
  });
  await Promise.all(workers);

  return { ttlDelisted, shopsRun, click404 };
}

/** In-process per-shop single-flight set. */
const running = new Set<string>();

/** Kick a shop run from outside the tick (admin `manual` trigger, PR 5).
 *  Honors the same single-flight set. */
export async function runShopManually(sellerId: string, opts: { cfg?: SyncConfig; sdeps?: SchedulerDeps; db?: Pool } = {}): Promise<ShopRunOutcome | { skipped: "already_running" }> {
  const db = opts.db ?? pool;
  if (running.has(sellerId)) return { skipped: "already_running" };
  running.add(sellerId);
  try {
    return await runShopSync(db, sellerId, "manual", opts);
  } finally {
    running.delete(sellerId);
  }
}

// ---------- timer (dark unless SYNC_ENABLED=true) ----------

export function startSyncScheduler(cfg: SyncConfig = syncConfig()): void {
  if (!cfg.enabled) return; // §6: dark by default — no timers when disabled
  const sdeps = defaultSchedulerDeps();
  let runningTick = false;
  const tick = async () => {
    if (runningTick) return;
    runningTick = true;
    try {
      const r = await runSyncTick({ cfg, sdeps });
      if (r.ttlDelisted > 0 || r.shopsRun > 0 || r.click404.rechecked > 0) {
        console.log(`[sync] tick ${JSON.stringify(r)}`);
      }
    } catch (e) {
      console.error(`[sync] tick failed: ${(e as Error).message}`);
    } finally {
      runningTick = false;
    }
  };
  tick().catch((e) => console.error(`[sync] boot tick failed: ${(e as Error).message}`));
  const timer = setInterval(() => {
    tick().catch((e) => console.error(`[sync] tick failed: ${(e as Error).message}`));
  }, cfg.tickMinutes * 60 * 1000);
  timer.unref();
}
