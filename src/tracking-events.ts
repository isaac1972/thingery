// THI-3117 (click-out tracking & attribution, spec v2.1 §3.3): the
// `tracking_events` emitter. One pseudonymous row per tracked event —
// query (a search via MCP tool or the web /browse), impression (item-detail
// page render), click_out (successful /go redirect), click_out_404 (a /go
// click that failed closed). Non-protected module: producers call in from
// src/go-redirect.ts, src/routes.ts (POST /api/track) and the analytics
// tool wrapper (src/analytics.ts); the MCP tool surface (src/tools.ts) is
// deliberately untouched.
//
// Privacy contract (docs/metrics.md, amended in THI-3117 PR 1):
//   - NEVER stored: IPs, user agents, query text, item titles/attributes,
//     request-supplied URLs, tokens, free-form content. Only UUIDs,
//     timestamps, counts and the fixed reason enum reach the table.
//   - `details` is built ONLY from the per-type fixed shapes below
//     (buildQueryDetails is the single write path) — never a passthrough of
//     request data. This module is the "no free-form content" enforcement
//     point; the schema CHECK guards make everything else unrepresentable.
//   - Emission is best-effort and bounded: an insert failure or a degraded
//     DB must never break a redirect or a page render. A per-insert race
//     caps the added latency at TRACKING_INSERT_TIMEOUT_MS (≤1 s) — the
//     pool's own statement_timeout is 3 s (src/db.ts), too slow to sit in
//     front of a 302 (Security verdict THI-3146, constraint 3).

import { pool } from "./db.js";

export type TrackingEventType = "query" | "impression" | "click_out" | "click_out_404";

/** Fixed reason enum for click_out_404 rows (schema CHECK; P7's watermark
 *  hook consumes the availability subset — spec §3.5). */
export type ClickOut404Reason =
  | "item_malformed_id"
  | "item_missing"
  | "item_not_live"
  | "shop_not_onboarded"
  | "no_external_url"
  | "external_url_invalid";

const CLICK_OUT_404_REASONS: readonly ClickOut404Reason[] = [
  "item_malformed_id",
  "item_missing",
  "item_not_live",
  "shop_not_onboarded",
  "no_external_url",
  "external_url_invalid",
];

/** 404 reasons where NO items row exists (input isn't a UUID / unknown id):
 *  the FK forces item_id NULL for these — the emitter's per-reason fixed
 *  shape sets it (DDL stays permissive-nullable, spec §3.3). */
const ITEM_LESS_404_REASONS: readonly ClickOut404Reason[] = ["item_malformed_id", "item_missing"];

/** Reasons that are NOT availability signals (never re-checked by P7):
 *  garbage ids and un-onboarded shops say nothing about a listing's stock. */
export const NON_AVAILABILITY_404_REASONS: readonly ClickOut404Reason[] = [
  "item_malformed_id",
  "shop_not_onboarded",
];

export type TrackingChannel = "web" | "mcp" | "api";

/** The only non-empty details shape: query events carry the results count
 *  and up to MAX_MATCHED_IDS matched item UUIDs (clamped here — write
 *  amplification cap; docs/metrics.md documents the store). */
export interface QueryEventDetails {
  results: number;
  matched_item_ids: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_MATCHED_IDS = 50;
export const TRACKING_INSERT_TIMEOUT_MS = 1000;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** Clamp a caller-supplied matched-id list to the fixed shape: UUIDs only,
 *  deduped, at most MAX_MATCHED_IDS. Never throws. */
export function clampMatchedIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  for (const id of ids) {
    if (isUuid(id) && !out.includes(id)) out.push(id);
    if (out.length >= MAX_MATCHED_IDS) break;
  }
  return out;
}

/** Build the ONLY details object a query event may carry. Everything else
 *  (impression/click_out/click_out_404) gets the fixed empty shape. */
export function buildQueryDetails(results: number, matchedItemIds: unknown): QueryEventDetails {
  const clamped =
    typeof results === "number" && Number.isFinite(results)
      ? Math.max(0, Math.min(200, Math.trunc(results)))
      : 0;
  return { results: clamped, matched_item_ids: clampMatchedIds(matchedItemIds) };
}

export interface TrackingEventInput {
  type: TrackingEventType;
  itemId?: string | null;
  sellerId?: string | null;
  queryId?: string | null;
  channel?: TrackingChannel;
  reason?: ClickOut404Reason;
  details?: QueryEventDetails;
}

export interface TrackingEventRow {
  id: string | null;
  itemId: string | null;
  sellerId: string | null;
  queryId: string | null;
  type: TrackingEventType;
  channel: TrackingChannel;
  reason: ClickOut404Reason | null;
  details: QueryEventDetails | Record<string, never>;
}

/** Normalize an event to its exact insert shape (the per-type state machine
 *  from spec §3.3 — mirrors the schema guards, rejects illegal states):
 *  query rows carry no item_id; impression/click_out rows must carry one;
 *  click_out_404 rows need a fixed reason, with item_id NULL exactly for
 *  item_malformed_id/item_missing (no items row exists / input isn't a
 *  UUID — the FK forces NULL; spec v1's blanket NOT NULL guard made both
 *  classes unloggable, Security verdict THI-3146). Returns null when the
 *  input is itself an illegal state — callers never get a partial write. */
export function toEventRow(input: TrackingEventInput): Omit<TrackingEventRow, "id"> | null {
  const itemId = isUuid(input.itemId) ? input.itemId : null;
  const sellerId = isUuid(input.sellerId) ? input.sellerId : null;
  const queryId = isUuid(input.queryId) ? input.queryId : null;
  const channel: TrackingChannel =
    input.channel === "mcp" || input.channel === "api" ? input.channel : "web";

  if (input.type === "query") {
    // Query rows never carry an item (schema guard: query_no_item_check).
    if (itemId) return null;
    return {
      type: "query",
      itemId: null,
      sellerId,
      queryId: null, // a query row IS the query — it never references another
      channel,
      reason: null,
      // Re-clamp through the fixed-shape builder: this stays the single
      // write path for details, even for direct callers.
      details: buildQueryDetails(input.details?.results ?? 0, input.details?.matched_item_ids),
    };
  }
  if (input.type === "impression" || input.type === "click_out") {
    if (!itemId) return null;
    return { type: input.type, itemId, sellerId, queryId, channel, reason: null, details: {} };
  }
  // click_out_404
  const reason = input.reason;
  if (!reason || !(CLICK_OUT_404_REASONS as readonly string[]).includes(reason)) return null;
  const noItem = (ITEM_LESS_404_REASONS as readonly string[]).includes(reason);
  return {
    type: "click_out_404",
    itemId: noItem ? null : itemId,
    sellerId,
    queryId,
    channel,
    reason,
    details: {},
  };
}

/** Emit one event. Resolves to the inserted row id (query rows use it as
 *  query_id downstream) or null on any failure. NEVER rejects, never takes
 *  longer than TRACKING_INSERT_TIMEOUT_MS: the insert races a timeout so a
 *  degraded DB cannot stall a redirect (constraint 3, THI-3146).
 *
 *  Dangling query_id degrade (spec §3.2 step 6): query_id carries an FK to
 *  tracking_events(id). A valid-looking but nonexistent id (spoofed link,
 *  pruned query row) would fail the insert and lose the whole event — so on
 *  insert failure the emit retries ONCE without the query_id: the event is
 *  kept, the attribution degrades to NULL. Hung inserts don't retry (the
 *  race already capped latency; a second attempt would double it). */
export async function trackEvent(input: TrackingEventInput): Promise<string | null> {
  try {
    const first = await insertEvent(input);
    if (first !== undefined) return first;
    // Insert threw: retry once without the attribution reference.
    if (!isUuid(input.queryId)) return null;
    return (await insertEvent({ ...input, queryId: null })) ?? null;
  } catch {
    // Retry itself failed — give up, best-effort by contract.
    return null;
  }
}

/** Single bounded insert attempt. Resolves to the row id, null on a timeout
 *  race loss, or undefined when the insert threw (caller decides on retry). */
async function insertEvent(input: TrackingEventInput): Promise<string | null | undefined> {
  try {
    const row = toEventRow(input);
    if (!row) return null;
    const insert = pool.query<{ id: string }>(
      `INSERT INTO tracking_events (type, item_id, seller_id, query_id, channel, reason, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING id`,
      [row.type, row.itemId, row.sellerId, row.queryId, row.channel, row.reason, JSON.stringify(row.details)],
    );
    const raced = await Promise.race([
      insert,
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), TRACKING_INSERT_TIMEOUT_MS);
        // Never hold process shutdown open for a best-effort event.
        timer.unref();
      }),
    ]);
    if (raced === null) {
      // Timeout won — log-and-let-go; the insert may still land later.
      console.log(JSON.stringify({ ts: new Date().toISOString(), type: "tracking_event_slow", event: input.type }));
      return null;
    }
    return raced.rows[0]?.id ?? null;
  } catch (err) {
    // Swallow: event tracking must never break a redirect or a page render.
    // Fixed-shape line only — no error text (DB errors can echo row values;
    // the privacy contract keeps them out of logs). Returning undefined
    // (not null) lets the caller retry once without the query_id.
    void err;
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), type: "tracking_event_error", event: input.type }),
    );
    return undefined;
  }
}
