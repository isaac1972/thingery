# ADR 0009 — Bulk backfills must preserve `updated_at` (forensic history)

**Status:** Accepted (2026-11-13) · **Related:** THI-692 (investigation that motivated it), THI-694 (this ADR), ADR 0005 / THI-308 (the grandfather backfill), THI-366 (the deploy that carried it), THI-36 (protected-path gate)

## Context

The THI-308 grandfather backfill (`UPDATE items SET photo_required = false WHERE photo_required IS NULL`, deployed 2026-10-27T14:31:27Z) rewrote every pre-existing `items` row. The `items_set_updated_at` trigger (`db/schema.sql`) stamped them all with one transaction timestamp. Benign for users — but it **erased `updated_at` history for every row**: a week of "when did this listing really last change" signal became unverifiable. That is exactly what turned a simple fact ("the seed fixtures never had photos") into a suspected data-loss incident (THI-692) and a multi-hour investigation.

Facts that shape the decision:

- `items.updated_at` is **forensic signal today**: no MCP tool exposes it (only `orders.updated_at` is exposed, `src/tools.ts`) and no application logic reads it. Its value is diagnostic truth — and whatever future "listings updated since X" feature comes along will need to trust it.
- Backfills are recurring, not exceptional. `db/schema.sql` re-applies on every deploy (`npm run db:migrate`, `docs/deploy-vps.md` §5) and NULL-guarded one-time backfills are a house pattern inside it (THI-114 hash backfill, THI-308 grandfather). One-shot scripts exist too: `scripts/backfill-embeddings.ts` rewrites `embedding` — derived, content-neutral data — row by row, re-stamping `updated_at` each time.
- The trigger family covers three tables: `items`, `wanted_items`, `buyer_intents`. All three triggers call the single shared `set_updated_at()` function (`CREATE OR REPLACE`d once in the file).

## Decision

Two parts.

**1. Rule — effective immediately, docs-only, no gate.** A bulk `UPDATE` against a trigger-bearing table (`items`, `wanted_items`, `buyer_intents`) that does **not semantically change item content** must preserve `updated_at`. Recorded here and enforced by review in `docs/db-migrations.md`. Applies equally to inline `schema.sql` backfills and `scripts/` one-shot backfills. Interim, until the guard below ships: a content-neutral bulk backfill on those tables must either be **deferred** or ship with an explicit `updated_at`-preservation plan (snapshot + restore) reviewed in the PR.

**2. Mechanism — gated follow-up.** Adopt a session-GUC guard in `set_updated_at()`: the trigger stamps unless the backfill transaction opts out.

```sql
IF coalesce(current_setting('app.preserve_updated_at', true), 'off') <> 'on' THEN
  NEW.updated_at := now();
END IF;
```

Backfill side: `SET LOCAL app.preserve_updated_at = 'on'` inside the migration transaction. `schema.sql` applies as one multi-statement query — a single implicit transaction — so a bare `SET LOCAL` mid-file scopes to the remainder of that apply and cannot leak into any other connection. One-shot scripts set it on their own dedicated connection/transaction.

This edits `db/schema.sql`, a **protected path**: per THI-36 it ships only behind a written spec plus Security review and CEO sign-off stated in the PR. Tracked in a follow-up issue; nothing in this ADR's docs PR touches the trigger.

**Rider for the implementation spec (NULL-safety).** The naive sketch `current_setting('app.preserve_updated_at', true) <> 'on'` evaluates `NULL <> 'on'` → `NULL` when the GUC is unset, so the `IF` would not fire and the trigger would silently **stop stamping all normal traffic**. The guard must be written `coalesce(..., 'off') <> 'on'` (or `IS DISTINCT FROM 'on'`) so that unset = stamp = today's behavior. The fail-safe default is the whole point of the design.

## Alternatives rejected

- **Post-backfill restore from a temp-table snapshot.** The restore `UPDATE` itself fires the same unconditional trigger and is re-stamped, so a *correct* restore needs the GUC guard anyway — or a trigger disable (`ALTER TABLE ... DISABLE TRIGGER` is table-global and stops stamping concurrent live updates too; `session_replication_role = replica` additionally suspends FK enforcement — both unacceptable on live tables). Even with a guard in place, the pattern is double-write (WAL, bloat, longer locks on large tables) and mistake-shaped: forget the restore and history is erased silently — the exact failure this ADR exists to prevent. Rejected as a standing mechanism; remains valid only as a one-off forensic recovery tool.
- **Drop the trigger; set `updated_at` in application code.** Every write path (MCP tools, web routes, chat, scripts) must remember to stamp; one miss leaves a silently stale `updated_at`. Strictly weaker forensic guarantee than a DB-enforced default, across a much larger blast radius (several protected `src/` paths), for zero gain.
- **Do nothing — accept history loss on backfills.** THI-692 demonstrated the cost: a multi-hour investigation that intact `updated_at` history would have closed in minutes.

## Consequences

- The rule is in force now via this ADR + `docs/db-migrations.md`; this PR touches docs only and needs no gate.
- The GUC guard is opt-in per transaction and fail-safe: unset → stamp (current behavior). `SET LOCAL` cannot escape its transaction, so pooled app connections are unaffected.
- One `CREATE OR REPLACE FUNCTION set_updated_at()` edit covers all three trigger-bearing tables and any future table that adopts the shared function.
- **Not a tamper-proof boundary** (input for the Security review): a session that deliberately sets `app.preserve_updated_at = 'on'` can freeze `updated_at`. `updated_at` is not a security artifact today (not MCP-exposed, not read by auth), so the GUC is an anti-footgun for migrations, not a defense against a hostile DB session. Standing rule: no application code path may ever set this GUC.
- The history lost to THI-308 is unrecoverable (THI-692 conclusion); no restore attempt is planned.
- Numbering note: drafted as 0008, but 0008 went to the category-taxonomy ADR while this sat unmerged; filed into the 0009 gap instead (0010 was already merged). Future ADR numbering must check `docs/adr/` on current `main` for collisions first — including duplicate numbers, which this directory already has two of at 0007.
