# Inventory sync & auto-delist engine (THI-3122)

Thingery keeps its availability claims honest by checking each shop's own
source of truth and hiding anything that looks sold — **fail-closed**: one
failed check hides the item, a second confirmation (or a staleness deadline)
removes it, and the shop's next healthy check brings it back. Spec: THI-3122
v1.1 (rev `79889ecc`), approved Security THI-3163 + CEO THI-3164.

## State machine

Every synced item has a row in `item_availability`; transitions are named and
each real transition writes one `availability_events` row (same transaction):

```
            check OK / reappearance
  (absent row) ────────────────────► live
  live ──signal──► verify ──signal──► delisted
  live ──signal──► verify ──ttl─────► delisted      (72 h without confirmation)
  verify ──OK / reappearance──► live
  delisted ──reappearance──► live
  delisted ──admin item-reset──► live               (manual_reset, audited)
  live ──admin item-reset──► live (no-op, still audited as manual_reset)
```

- **Signal** = the shop's own source says the item is gone: tier 1 `qty_zero`,
  `deleted_product`; tier 2 `deleted_feed`; tier 3 `http_404`, `http_410`,
  `schema_oos`, `sold_out_marker`.
- **ERROR** = we could not determine anything (network, robots forbids, 5xx,
  malformed data). Errors never transition state — they only count toward the
  shop's `consecutive_errors` and, past `SYNC_SUSPEND_AFTER_ERRORS`, suspend
  the shop (status `suspended`; nothing is checked until ops resets).
- **Visibility fence:** public/agent reads (`search_items`, `get_item`, browse,
  category counts) exclude `verify` and `delisted`. Owner surfaces (`myItems`,
  owner updates) still see them. No row = never synced = visible, so the fence
  is a no-op until a shop first syncs.

## Shop enrollment & config

The scheduler enrolls any seller whose profile has a `shop.sync` block (ops
writes these; never seller-writable):

```jsonc
{
  "shop": {
    "url": "https://shop.example/",
    "sync": {
      "tier": 2,                          // 1 | 2 | 3
      "cadence_minutes": 540,             // clamped 30..1440; defaults 180/540/1080
      "feed_url": "https://shop.example/products.csv",  // tier 2 (or sitemap_url)
      "stock_api_url": "https://shop.example/stock.json", // tier 1 (required there)
      "markers": ["esaurito"],            // optional tier-3 marker override (≤20 × ≤60 chars)
      "stock_api_key": "...",             // optional basic-auth pair, both-or-none
      "stock_api_secret": "..."
    }
  }
}
```

Every URL must be https **on the shop origin** (same WHATWG parser and
invariant as the `/go` redirect fence). Item identity: tier 1/2 use
`attributes.external_sku`; tier 3 uses `attributes.external_url`.

| Tier | Connector | Signal sources |
|---|---|---|
| 1 | Woo (`/wc/v3` stock endpoint) or generic JSON map | `out-of-stock` flag, `stock_quantity <= 0`, product missing from response |
| 2 | CSV product feed or sitemap snapshot (diff vs previous snapshot) | SKU/URL present before, gone now → `deleted_feed` |
| 3 | Per-item page health check on `external_url` | 404/410, JSON-LD `OutOfStock`/`SoldOut`, sold-out text markers |

All outbound fetches go through the SSRF-fenced fetcher: scheme/host allow-list,
IP blocklists (loopback, RFC1918, link-local, ULA, cloud metadata, CGNAT,
`0.0.0.0/8`, multicast, IPv4-mapped forms), ≤2 redirects same-https-origin,
response caps, timeouts, robots.txt honored for tier 3 (a robots failure or
disallow is an ERROR, never a signal).

## Scheduling

`startSyncScheduler` runs in-process every `SYNC_TICK_MINUTES` (default 5):
verify-TTL sweep → click-404 hook → enrollment → due shops (batch
`SYNC_DUE_BATCH`, global concurrency `SYNC_MAX_CONCURRENCY`, per-shop
single-flight, ±20 % cadence jitter, earliest-`next_check_at` first). Dark
unless `SYNC_ENABLED=true` — the timers do not even start otherwise.

**Click-404 hook:** buyer-redirect 404s (post-hoc `tracking_events`, P1)
re-check the item immediately; a confirming 404 absorbs the row's cooldown and
does not re-signal inside `SYNC_RECHECK_COOLDOWN_MINUTES`.

## Import CLI interplay

Shops enrolled in sync must run imports **without** `--delist-missing`. That
flag hard-sets `items.status='deleted'` for SKUs that left the export — outside
the state machine: no `availability_events` trail, no auto-relist if the SKU
reappears, and `deleted` items are skipped by sync runs entirely. A missing SKU
on an enrolled shop is the engine's `deleted_feed` signal instead: hidden on
the first check, delisted on confirmation, auto-relisted on reappearance — all
audited. (Unenrolled shops are unaffected; the flag remains their only delist
mechanism.)

Sync itself needs no cron: the in-process scheduler owns checking while
`SYNC_ENABLED=true`. Keep the import cron on its own cadence — same template as
the import CLI guide's [scheduled runs](https://docs.thingery.dev/guides/import-cli#scheduled-runs-cron)
section, never passing `--delist-missing` for enrolled shops.

## Environment variables

| Var | Default | Meaning |
|---|---|---|
| `SYNC_ENABLED` | `false` | Master switch; timers start only when `true` |
| `SYNC_TICK_MINUTES` | `5` | Tick interval |
| `SYNC_MAX_CONCURRENCY` | `2` | Parallel shop runs per tick |
| `SYNC_VERIFY_TTL_MINUTES` | `4320` (72 h) | verify→delisted staleness deadline |
| `SYNC_RECHECK_COOLDOWN_MINUTES` | `30` | Per-item re-check + click-404 absorption window |
| `SYNC_SUSPEND_AFTER_ERRORS` | `10` | Consecutive per-shop errors before `suspended` |
| `SYNC_DUE_BATCH` | `5` | Due shops per tick |

## Admin endpoints (ops only)

All three: disabled unless `ADMIN_API_KEY` is set (≥ 32 chars) — they 404
otherwise — rate-limited, `Authorization: Bearer <ADMIN_API_KEY>`, `no-store`.
POSTs are capped at 6/hour.

- `GET /api/admin/sync/health` — per-shop rollup + totals. **This JSON shape is
  the P2 report contract**; P2 reads these rows/endpoints as-is.
- `POST /api/admin/sync/run` `{ "seller_id": "…" }` — manual single run
  (single-flight; `404` unknown/not-enrolled; `already_running` reported).
- `POST /api/admin/sync/item-reset` `{ "item_id": "…" }` — rollback tool:
  forces the row to `live` via the pure state machine (`manual_reset`), row +
  audit event in one transaction; no-op stays a no-op.

Health response shape:

```jsonc
{
  "shops": [{
    "seller_id": "…", "shop_name": "…", "tier": 2, "cadence_minutes": 540,
    "status": "active",                      // active | suspended
    "consecutive_errors": 0,
    "last_success_at": "…", "last_run_at": "…", "next_check_at": "…",
    "sla_overdue": false,                    // tier 1: no success > 6 h; tiers 2–3: > 24 h
    "items": { "live": 12, "verify": 1, "delisted": 0 }
  }],
  "totals": { "shops": 3, "active": 3, "suspended": 0, "sla_overdue": 0,
              "items": { "live": 30, "verify": 1, "delisted": 0 } }
}
```

`sla_overdue` anchors on `last_success_at`, falling back to the enrollment
`updated_at`; tier 1 gets the tighter 6 h window because its cadence is short.

## Ops runbook

- **Enable:** set `SYNC_ENABLED=true` (prod enablement happens only after the
  validation demo passes and gate G2 records it), then onboard shops by adding
  `profile.shop.sync`. Restart not required beyond env pickup.
- **Freeze:** flip `SYNC_ENABLED=false` — all checks stop; existing rows freeze
  in place; the visibility fence keeps hiding whatever is already
  verify/delisted (use item-reset to restore).
- **Rollback triggers** (spec §8): mass-verify/delist anomaly (any run hiding
  > 5 % of a shop's catalog) → suspend the shop + `SYNC_ENABLED=false` +
  item-reset sweep; scheduler CPU/loop noise or admin-endpoint abuse → revert
  the offending PR. Schema has no destructive step; dark tables cost nothing.
- **Monitoring:** alert on `sla_overdue`, `suspended` shops, and
  `totals.items.verify` spikes; the health endpoint is the single feed for the
  P2 report.

## Validation demo

`tests/sync-e2e-demo.test.ts` runs the done-when scenario (spec §12) against
three in-process mock shops — tier 1 JSON stock, tier 2 CSV feed, tier 3 page
checks — driving the real tick, connectors, state machine, visibility fence,
and admin endpoints with the network swapped for a scripted depot: sold on the
shop → hidden within one cycle (`verify`, event) → second confirmation →
`delisted` (event) → TTL path delists a once-signaled item without a second
signal → restore/auto-relist (`reappearance`) → admin `item-reset`
(`manual_reset`) → health dump. Suite output + the transition log are the G2
"sync validation" evidence.
