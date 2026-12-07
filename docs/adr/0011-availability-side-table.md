# ADR 0011: Availability side-table for the sync & auto-delist engine

- **Status:** Accepted (2026-11-XX: spec THI-3122 v1.1 — Security review THI-3163 APPROVE, CEO sign-off THI-3164 APPROVE, rev `79889ecc`; implemented via the 7-PR rollout §10)
- **Date:** 2026-11-XX
- **Implements:** THI-3122 (P7 CORE, THI-1236); consumed by P1's click-404 feed (`tracking_events`), P2's report (health contract), P5 shop onboarding

## Context

P7's job: the marketplace must stop selling things that are already sold at the
shop — a second-hand catalog with 2–3 k items where a vendor feed is the only
available truth for referral shops. The engine checks each shop's own source
(tier 1 stock API, tier 2 feed diff, tier 3 page checks) and must hide items on
one failed check, remove them on confirmation or a 72 h staleness deadline, and
bring them back on a healthy check — all audited, none of it mutating the
marketplace's own order/status machinery.

The hard constraint is that **`items.status` is owner- and order-machine-owned**
(ADR 0010): `active/reserved/sold/stored/deleted` answer "what is the owner
doing with this item", not "did the shop's feed still list it this morning".
Machine-written availability is a different axis with a different write path,
cadence, and trust anchor, and it changes many times per day per item.

## Decision

1. **Separate availability side-table, machine-owned.** `item_availability`
   (`item_id` PK/FK, `seller_id`, `status live|verify|delisted|error`,
   `signal_count`, `last_signal`, `verify_since`, timestamps) + `shop_sync_state`
   (enrollment, tier, cadence/jitter, `consecutive_errors`, `active|suspended`) +
   `sync_runs` (one row per shop run, outcome + error samples) +
   `availability_events` (append-only audit: `from_status → to_status`, reason,
   optional `run_id`, nullable `seller_id`/`run_id` for TTL sweeps). CHECKs
   encode the legal transitions at the storage layer; the pure state machine
   (`src/sync/availability.ts`) is the only writer, inside the same transaction
   as its event row. `SELECT i.*` is untouched — no MCP payload schema change.

2. **Named state machine, fail-closed on signals only.** `live → verify →
   delisted` on item-level signals (one signal hides, a second or the 72 h TTL
   removes); any OK/reappearance returns to `live`; ERROR is health, not state —
   it never hides an item (a shop's infra outage must not mass-delist its
   catalog), it only accumulates toward shop suspension. Illegal transitions
   (e.g. `live → delisted` in one hop) are rejected by the machine and the
   CHECKs; every real transition emits exactly one event row.

3. **Visibility fence, not status mutation.** Public/agent reads exclude
   `verify`/`delisted` via one shared SQL predicate (`availabilityVisibleSql`)
   applied identically to search, category counts, and item fetch — counts can
   never disagree with results. No availability row = never synced = visible,
   so the fence is a no-op until a shop first syncs (expand-only, dark-launch).

4. **In-process scheduler, no new infra.** The established sweep pattern
   (unref'd timer, DB-carried state, restart-safe): every `SYNC_TICK_MINUTES`
   a tick runs TTL sweep → click-404 hook → due shops (batched, concurrency-
   capped, per-shop single-flight, jittered cadence). Dark unless
   `SYNC_ENABLED=true`.

5. **Ops-only administration.** Health/manual-run/item-reset live behind the
   admin-key gate with rate limits; `sellers.profile.shop.sync` stays
   **ops-writable only** (carry-forward [B4]: any future seller-writable sync
   config is a trust-anchor change requiring its own Security review).

## Alternatives considered (rejected)

- **New enum values on `items.status`** — mutates a contract every existing
  query, tool, and order transition relies on; mixes owner intent with machine
  observations; fails the expand-only mandate.
- **Availability in `attributes` JSONB** — no efficient due-queue/scan indexes,
  the 500-char value cap fights timestamps, and JSONB attributes leak into
  every MCP payload by default.
- **Fail-closed on ERRORs too** — a shop outage would mass-delist a live
  catalog, hiding *checkable* items because one check failed; worse buyer harm
  than brief staleness. The SLA monitor + suspended state catches persistently
  uncheckable shops instead.
- **Click-time HEAD/GET probe before redirect** (P1) — latency plus bot-blocked
  false 404s; P7 consumes post-hoc 404 events instead.
- **External queue/worker (Redis/BullMQ) or a separate sync service** — new
  infra for a load of "≤ a handful of shops per 5-minute tick"; the in-process
  sweep pattern is established and restart-safe via DB state.

## Consequences

- Two sources of "hidden" exist (`items.status` vs availability) and the fence
  must be applied at every public read site — enforced today by one shared
  predicate in `src/items.ts` (`searchItems`, `getPublicItem`, category
  counts); any new public read must use it.
- The audit trail (`availability_events`) is the operational ground truth for
  disputes ("why was my item hidden?") — item-reset and auto-relist both land
  there, same transaction as the row change.
- Registry-listed installs see fewer (correct) search results once shops
  onboard — the intended fail-closed behavior; no payload/schema change.
- Rollback at any point: `SYNC_ENABLED=false` freezes everything; item-reset
  (or documented SQL) restores wrongly-hidden items; no destructive migration
  step anywhere.
