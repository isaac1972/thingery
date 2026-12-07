// Click-out 404 hook (spec THI-3122 §3.5): watermark consumer over P1's
// tracking_events contract. A click thingery could not resolve = a buyer
// reaching for a possibly-stale listing → immediate targeted re-check of
// that item, independent of cadence, with a per-item cooldown so a
// permanently-bad URL cannot hammer the shop (Security advisory [P1-Sec]).
//
// No second queue table: the watermark lives in notify_watermarks
// (name='sync-click-404'), same pattern as the notify fan-out. First-ever
// run snapshots the stream head WITHOUT acting (fan-out precedent — a boot
// must not storm every historical 404). Watermark advances only after the
// batch is fully acted on (at-least-once; a replayed re-check inside the
// cooldown is absorbed — spec §3.5).

import type { Pool } from "pg";
import { runShopSync, type SchedulerDeps, type SyncConfig } from "./scheduler.js";

const WATERMARK = "sync-click-404";
const REASONS = "('item_missing','item_not_live','no_external_url','external_url_invalid')";
const BATCH_LIMIT = 200;
/** Re-read window behind the watermark (same-timestamp rows, clock skew).
 *  Safe because the cooldown absorbs replayed re-checks (spec §3.5). */
const OVERLAP_MS = 2000;

export interface Click404Report {
  rechecked: number;
  absorbed: number;
  initialized: boolean;
}

/** True for Postgres undefined_table (42P01) — lets the hook no-op while P1's
 *  tracking_events does not exist locally (spec §3.5), logging once. */
export function isUndefinedTable(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as { code?: string }).code === "42P01";
}

let warnedMissingTable = false;

export async function processClick404(
  db: Pool,
  cfg: SyncConfig,
  sdeps: SchedulerDeps,
  log: Console = console,
): Promise<Click404Report> {
  const report: Click404Report = { rechecked: 0, absorbed: 0, initialized: false };
  const now = sdeps.now();

  let rows: { id: string; item_id: string | null; ts: Date }[];
  try {
    const head = await db.query<{ max_ts: Date | null }>("SELECT max(ts) AS max_ts FROM tracking_events");
    const maxTs = head.rows[0]?.max_ts ? new Date(head.rows[0].max_ts) : null;

    const wm = await db.query<{ last_event_at: Date | null }>(
      "SELECT last_event_at FROM notify_watermarks WHERE name = $1",
      [WATERMARK],
    );
    if (wm.rows.length === 0) {
      // First-ever run: snapshot the head, act on nothing (no boot storm).
      await db.query(
        "INSERT INTO notify_watermarks (name, last_event_id, last_event_at) VALUES ($1, NULL, $2)",
        [WATERMARK, maxTs ?? now],
      );
      report.initialized = true;
      return report;
    }

    const lastAt = wm.rows[0].last_event_at ? new Date(wm.rows[0].last_event_at) : new Date(0);
    const since = new Date(lastAt.getTime() - OVERLAP_MS);
    const ev = await db.query<{ id: string; item_id: string | null; ts: Date }>(
      `SELECT id, item_id, ts FROM tracking_events
        WHERE type = 'click_out_404'
          AND reason IN ${REASONS}
          AND item_id IS NOT NULL
          AND ts > $1
        ORDER BY ts ASC
        LIMIT $2`,
      [since, BATCH_LIMIT],
    );
    rows = ev.rows;
  } catch (e) {
    if (isUndefinedTable(e)) {
      // P1 unmerged locally: consumer no-ops, once per process (§3.5).
      if (!warnedMissingTable) {
        warnedMissingTable = true;
        log.log("[sync] click-404: tracking_events absent, hook idle");
      }
      return report;
    }
    throw e;
  }

  if (rows.length === 0) return report;

  // Latest click per item (a burst of clicks = one re-check decision).
  const perItem = new Map<string, Date>();
  for (const r of rows) {
    if (!r.item_id) continue; // filtered by the query; belt and suspenders
    const prev = perItem.get(r.item_id);
    if (!prev || new Date(r.ts) > prev) perItem.set(r.item_id, new Date(r.ts));
  }

  for (const [itemId] of perItem) {
    // Cooldown: an item gets at most one click-triggered re-check per
    // SYNC_RECHECK_COOLDOWN_MINUTES. Any check inside the window (scheduled
    // included) absorbs the click — its outcome already decided state (§3.5).
    const cooled = await db.query<{ item_id: string }>(
      `SELECT item_id FROM item_availability
        WHERE item_id = $1 AND last_checked_at > ($2::timestamptz - ($3::double precision * interval '1 minute'))`,
      [itemId, now, cfg.recheckCooldownMinutes],
    );
    if (cooled.rows.length > 0) {
      report.absorbed++;
      continue;
    }
    // Targeted run: finds the item's seller, checks just this item, records a
    // sync_runs row (trigger='click_404') and does not advance shop cadence.
    // Items whose seller/shop row vanished mid-run skip silently (no run).
    const sellerId = await sellerOf(db, itemId);
    const run = sellerId ? await runShopSync(db, sellerId, "click_404", { cfg, sdeps, onlyItemId: itemId }) : null;
    if (run && run.skipped === undefined) report.rechecked++;
  }

  // Advance the watermark past everything read (acted + absorbed alike:
  // absorption IS the action for cooled items).
  const lastTs = rows.reduce((m, r) => (new Date(r.ts) > m ? new Date(r.ts) : m), new Date(0));
  await db.query(
    "UPDATE notify_watermarks SET last_event_id = $2, last_event_at = $3, updated_at = now() WHERE name = $1",
    [WATERMARK, rows.at(-1)?.id ?? null, lastTs],
  );
  return report;
}

async function sellerOf(db: Pool, itemId: string): Promise<string | null> {
  const r = await db.query<{ seller_id: string }>("SELECT seller_id FROM items WHERE id = $1", [itemId]);
  return r.rows[0]?.seller_id ?? null;
}
