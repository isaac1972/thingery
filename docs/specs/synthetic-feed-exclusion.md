# Spec: Synthetic-seller exclusion on public feed surfaces (`sellers.is_synthetic`)

Related: ADR 0005 (visibility-is-a-predicate), ADR 0009 (updated_at preservation), the FEED_VISIBLE feed-choke-point rule, the ops smoke policy (same-run cleanup + identity rules), the standing purge runbook task, and the metrics-side synthetic-seller strip (deployed 2026-11-25).
Status: DECIDED (Architect, 2026-11-30) — pending Security review + CEO sign-off before implementation (protected path; see AGENTS.md for the sign-off those changes require).

---

## 1. Problem

Synthetic ops sellers keep leaking into the **public** feed: 7 active fixture items are browsable on thingery.dev / MCP `search_items` right now, and 28 synthetic sellers + 15 items appeared in the 4 days after the metrics-side strip (deployed Nov 25 22:31 UTC), which excluded synthetic rows from **metrics reads only**; the public feed has no exclusion. Same-run cleanup discipline (ops-smoke-policy rule 2) is demonstrably not holding — the logged rule-2 deviation recurred across multiple operators, including identities that violated rule 1 (`@euploading.com`, outside the canonical predicate).

Decision requested: **A** (API-level exclusion on the feed choke point), **B** (same-run cleanup gate in the policy), or both.

## 2. Decision

**Both — B now, A as the mechanical safety net.**

- **B (DevOps lane, same-day):** amend `docs/ops-smoke-policy.md` — every run that creates fixtures soft-deletes them in the same run, verified against `scripts/check-fixture-leaks.sh` before the run is done. Discipline layer; stops pollution at the source.
- **A (this spec):** a maintained, exact classification — a `sellers.is_synthetic` boolean set at creation by a DB trigger (reserved identities only) and by explicit ops action (purge/cleanup) — excluded from the public feed surfaces at read time. **Rejected: read-time email heuristics at the public surface.** `example.com` is registrable; a real user there would be silently invisible. At the metrics layer false positives are tolerable; at the public surface they are not.

A alone does **not** hide the current 15 leaked items: rows on registrable domains (`@euploading.com` etc.) are never auto-flagged (they could be real users) and remain purge scope (standing purge runbook; destructive purges are gated). A prevents **future** flagged rows from showing even when cleanup fails; existing leaks die by purge.

## 3. Proposed design

### 3.1 Two named predicates (never conflate them)

| Predicate | Where | Scope | Over-breadth OK? |
|---|---|---|---|
| **Audit predicate** | `scripts/synthetic-sellers.sql` (unchanged) | ops scripts only (metrics strip, leak sweep) | Yes — heuristics incl. registrable domains; ops lane |
| **Auto-flag predicate** | new: INSERT trigger + backfill in `db/schema.sql` | sets `sellers.is_synthetic` | **No** — reserved, non-registrable identities only |

**Auto-flag predicate** (a real user can never legitimately hold these — `.test` is a reserved TLD, RFC 6761; the two subdomains are ours):

```sql
email LIKE 'ops+%'
OR email LIKE '%@thingery.test'
OR email LIKE '%@test.thingery.dev'
OR email LIKE '%@demo.thingery.dev'
```

Note: rule-1-compliant ops identities (`ops+…@thingery.test`) are auto-flagged mechanically — compliance with policy rule 1 is what makes your fixtures invisible. Violating rule 1 (real-looking domains) keeps rows publicly visible and is exactly what B's gate + audit sweep + purge catch. The policy now enforces itself.

### 3.2 Data model changes (protected: `db/schema.sql`)

Expand-only, replay-safe (file re-runs as one implicit transaction on every deploy):

```sql
-- Synthetic-account flag. Set at INSERT by trigger (reserved
-- identities only); set post-hoc only by ops/purge SQL. Read path: public
-- feed surfaces exclude is_synthetic rows. No contract step ever — the
-- column is permanent state.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS is_synthetic BOOLEAN NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION sellers_flag_synthetic_email() RETURNS trigger AS $$
BEGIN
  IF NEW.email IS NOT NULL AND (
       NEW.email LIKE 'ops+%'
       OR NEW.email LIKE '%@thingery.test'
       OR NEW.email LIKE '%@test.thingery.dev'
       OR NEW.email LIKE '%@demo.thingery.dev') THEN
    NEW.is_synthetic := true;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS sellers_flag_synthetic_email ON sellers;
CREATE TRIGGER sellers_flag_synthetic_email BEFORE INSERT ON sellers
  FOR EACH ROW EXECUTE FUNCTION sellers_flag_synthetic_email();

-- One-time backfill (replay-safe: matches nothing new on re-run). Reserved
-- identities only — registrable-domain rows stay organic and visible; they
-- are purge scope (standing purge runbook), never silently hidden. sellers has no
-- updated_at and no set_updated_at trigger (ADR 0009 not implicated).
UPDATE sellers SET is_synthetic = true
WHERE is_synthetic = false
  AND (email LIKE 'ops+%' OR email LIKE '%@thingery.test'
       OR email LIKE '%@test.thingery.dev' OR email LIKE '%@demo.thingery.dev');
```

A client that explicitly inserts `is_synthetic = true` still passes through the trigger harmlessly. **No index** on `is_synthetic`: reads exclude `true` rows and `true` is rare — an index helps nothing.

### 3.3 Flag state machine (explicit transitions)

| From | Transition | Who | How |
|---|---|---|---|
| INSERT | → `false` | default | any creation path |
| INSERT | → `true` | DB trigger | email matches auto-flag predicate (all creation paths: signup, API-key era, future OAuth — app code cannot bypass it) |
| `false` → `true` | flag post-hoc | ops/purge only | documented runbook SQL inside a purge/cleanup task (the standing purge runbook pattern; gated when destructive); never via app code or public API |
| `true` → `false` | un-flag (discouraged) | ops only | documented runbook SQL with written rationale in an issue (e.g. mis-flagged real user); no app path |

No public API, MCP tool, or app route reads or writes this flag.

### 3.4 Read-path exclusion (none of these files are protected)

One concept, applied at each **public feed surface**; **direct reads stay unfiltered everywhere** (same philosophy as FEED_VISIBLE, the feed-choke-point rule: "getItem/myItems stay unfiltered"):

1. **Item feed choke point** — `searchItems()` (`src/items.ts` ~402): add `AND NOT s.is_synthetic` to the shared `where` array → covers all three query paths (semantic, keyword fallback, browse-no-q). The `LEFT JOIN sellers s` already exists in all three; `items.seller_id` is NOT NULL FK so `s` is never NULL. ADR-0005 precedent: visibility is a predicate, never stored per-transition.
2. **Category count surfaces** — `listCategories()`, `categoryChildren()` (`src/items.ts`), `undeclaredKeyUsage()` (`src/items.ts`): no sellers join exists; add `AND NOT EXISTS (SELECT 1 FROM sellers fs WHERE fs.id = i.seller_id AND fs.is_synthetic)` to the items-side JOIN/WHERE so counts stay consistent with the feed (no "3 items" chips over an empty grid).
3. **Wanted board choke point** — `searchWanted()` (`src/wanted.ts`): same exclusion keyed on `wanted_items.buyer_id` → `sellers` (sellers IS the accounts table, so synthetic **buyer** accounts — created by E2E trade rehearsals — are covered too). Same EXISTS fragment.
4. **Wanted demand strip** — `wantedDemandByCategory()` (`src/wanted-feed.ts`): same EXISTS fragment (public counts, `/wanted/demand.json`).
5. **Unchanged on purpose:** `getItem`/item pages, `myItems`, `getWantedById`/`/wanted/:id`, `listMyWanted`, all owner surfaces, ops scripts (`daily-metrics.sh`, `check-fixture-leaks.sh` stay on the audit predicate — unchanged).

`check-fixture-leaks.sh` optionally gains an `is_synthetic` output column (cosmetic, PR 4).

### 3.5 Security properties (for Security review)

- **No false-positive exposure:** only reserved non-registrable identities are auto-flagged; registrable-domain rows require explicit, issue-documented ops action. A real user cannot be silently hidden by A.
- **No privilege gain from self-flagging:** the flag only hides the flagged account's own rows from public feeds; an attacker gains nothing by matching the pattern, and loses reach by using a reserved identity.
- **App code cannot bypass the trigger** (BEFORE INSERT, DB-level); no app/API path sets or clears the flag.
- **Post-hoc flagging is a moderation-adjacent action:** gated by ops policy + issue documentation; destructive purges stay gated by the standing purge runbook pattern.
- **Rollback re-exposure:** reverting the code commit re-shows flagged rows — identical to today's behavior, acceptable.

## 4. API / MCP tool changes

- `search_items`, `list_categories`, `describe_category` (counts/children), undeclared-key suggestions, `search_wanted`/wanted board, `/wanted/demand.json`: **result content changes** — synthetic rows disappear. No signature, shape, or error-model change; API-evolution lens satisfied (extend behavior, don't mutate meaning — the docs update is the contract note).
- Docs: reference docs for these tools/surfaces get one line ("synthetic ops accounts are excluded from public search/browse/wanted") — Docs lane, noted for the PR.
- Blast radius: web browse grid + category chips, MCP `search_items`/`search_wanted` consumers (registry-listed installs, npm users), demand strip. Rollback = revert commit. **Ops consequence:** rehearsal legs that verify fixture creation via search must switch to `get_item`/`get_wanted` by id (create-response returns the id) — fold into B's policy amendment.

## 5. Migration plan

Single deploy, expand-only: schema block (3.2) applies in the pre-deploy implicit transaction; app code (3.4) starts immediately after. No contract step, ever. Fresh installs get column + trigger from the same file. Replays are no-ops (`IF NOT EXISTS`, `CREATE OR REPLACE`, backfill guard). Works on legacy DBs where `email` is NULL (NULL fails every LIKE → organic → correct).

## 6. Test plan

- Trigger: insert with `ops+synthetic+probe@thingery.test` → flagged; `user@example.com` → not flagged; NULL email → not flagged; explicit `is_synthetic=false` insert with ops email → trigger wins.
- `searchItems` all three paths (semantic mock + keyword + no-q): flagged seller's item absent; organic control present; `q`/category/price filters unaffected.
- Category surfaces: flagged rows absent from `listing_count`, `children[]`, undeclared-key aggregates; organic counts unchanged.
- Wanted: flagged buyer's wanted absent from `searchWanted` + demand counts; direct `getWantedById` still resolves (no existence-oracle change).
- Backfill: scratch DB with mixed rows — reserved rows flipped, registrable rows untouched; second run no-op.
- Regression: `daily-metrics.sh` + `check-fixture-leaks.sh` unchanged behavior against a stack with one flagged seller (audit predicate still finds it).

## 7. Rollout + rollback

Deploy via the standard VPS flow (`docs/deploy-vps.md` §5, DevOps on agent authority per the deploy runbook). Rollback: revert the app commit(s); the additive column/trigger/backfill are harmless residue (house pattern, `docs/db-migrations.md`). Watch: daily metrics organic counts (should not move — the audit strip is metrics-side and unaffected), browse/MCP probes for the 7 known fixture items (they disappear **if** their identities are reserved-domain; the `@euploading.com` rows only disappear via the purge runbook), error rate on feed surfaces.

## 8. Open questions

1. **Wanted-feed scope:** evidence cites the item feed; wanted surfaces are included because `sellers` is the accounts table and E2E rehearsals create synthetic buyers with wanted posts. If Security prefers a smaller first blast, PR 3 (wanted) can trail PR 2 — flag-level decision, doesn't change the schema.
2. **Category-count EXISTS perf** at scale (PK lookup per joined item row): trivial today; re-check when items > ~10⁵.
3. Should `check-fixture-leaks.sh` treat **flagged-with-items** differently from predicate-matched-with-items (stricter same-day takedown)? Default: no behavior change in this spec.
4. Backfill flips reserved-domain rows created *before* Nov 25 (pre-policy) too — intended; they are synthetic by construction.

## 9. PR-sized implementation steps (each < 300 lines, one purpose)

| PR | Content | Protected? | Gate |
|---|---|---|---|
| **B** (DevOps, parallel) | `docs/ops-smoke-policy.md` amendment: same-run cleanup gate verified by `check-fixture-leaks.sh`; fixture verification via get-by-id once A ships; rule-1 = auto-flag note | no | normal PR + CI |
| 1 | `db/schema.sql`: column + trigger + backfill (3.2) + block comment | **yes** | this spec + Security review + CEO sign-off stated in PR (AGENTS.md protected-path rule) |
| 2 | `src/items.ts`: feed + category-count exclusions + tests (3.4.1–2) | no | normal PR + CI |
| 3 | `src/wanted.ts` + `src/wanted-feed.ts` exclusions + tests (3.4.3–4) | no | normal PR + CI |
| 4 | `check-fixture-leaks.sh` flag column + docs one-liners (optional, cosmetic) | no | normal PR + CI |

PRs 1+2 deploy together (schema before read-path in one deploy flow); PR 3 may follow immediately.

**Spec output-bar check:** problem ✓ context ✓ design ✓ data model ✓ API changes ✓ migration ✓ tests ✓ rollout/rollback ✓ open questions ✓ PR breakdown ✓.
