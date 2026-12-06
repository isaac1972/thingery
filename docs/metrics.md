# Metrics: activation funnel, search success, listing funnel (THI-371/THI-394)

How Thingery measures adoption with **no new infrastructure**: structured stdout
JSON lines per MCP call — dispatch-time `tool_call` lines (THI-371, shipped in
`src/mcp-gate.ts`) and outcome-time `tool_result` lines (THI-394, shipped in
`src/analytics.ts`) — aggregated from Docker logs plus SQL over tables we
already have, by `scripts/daily-metrics.sh` (daily snapshot) and the weekly
metrics routine. Same JSON-line discipline as `src/security-events.ts`.

## Funnel metrics (THI-394) — activation / search success / listing funnel

The weekly funnel report tracks three numbers. All are computable from real
events via **`scripts/daily-metrics.sh`** (run on the VPS from `/opt/thingery`;
cron-daily per docs/deploy-vps.md §6b) or ad-hoc with the jq below.

**Organic-only by default (THI-1506):** every listings/sellers count
(`sql_*`, `liquidity.*`) and `activated_callers` excludes synthetic ops
fixtures — sellers matching the canonical predicate in
`scripts/synthetic-sellers.sql` (`ops+`-tagged accounts + test mail domains;
NULL-email sellers are legacy API-key-era accounts and stay organic).
The snapshot's `synthetic` strip (`sellers_total` / `items_open` /
`items_active`) reports exactly what was excluded, so raw = organic +
synthetic and fixture leaks surface in the daily cron output; identities via
`scripts/check-fixture-leaks.sh`. Definitions in
[ops-smoke-policy.md](ops-smoke-policy.md) "Audit".

| Metric | Definition | Source |
|---|---|---|
| `activated_callers` | Sellers with ≥ 1 **successful** (`ok:true`) tool call in window — first useful action; per-seller first-useful timestamps are derivable from the same lines | `tool_result` lines |
| `anon_useful_calls` | Successful anonymous calls (public reads) | `tool_result` lines |
| `searches` / `with_results` | Successful `search_items` calls; share returning ≥ 1 result (**query → results**) | `tool_result` `.results` |
| `click_through` | Searches followed ≤ 10 min later by a successful `get_item` from the same caller bucket (**query → click**) | `tool_result` lines |
| `log_attempts → created → visible` | Listing funnel from events: `create_listing` calls (any outcome) → `ok:true` → visible at create; `first_photo_publishes` = `add_item_image` ok with `visible:true` | `tool_result` lines |
| `sql_created / sql_published / sql_pending_photo` | Funnel truth from the items table (covers web-page photo uploads too, not just MCP) — **cite these in reports** | SQL |

**Daily snapshot:** `scripts/daily-metrics.sh` writes
`$THINGERY_METRICS_DIR/daily-YYYY-MM-DD.json` (default `/opt/thingery/metrics/`)
and prints a 4-line summary. Snapshots are the durable record — container logs
rotate; snapshots survive. Definitions live in the JSON itself
(`ctr_window_seconds` etc.).

**Known limitations (documented, accepted):**

- Anonymous callers share one coarse `"anon"` bucket — anonymous click-through
correlates the bucket, not an individual caller. Authenticated sellers
(sellerId) correlate exactly. Anonymous calls also cannot be classified
organic/synthetic (the log line carries no seller identity) — ops runs that
call anonymously inflate `anon_useful_calls`; keep smoke calls authenticated
(ops-smoke-policy rule 1) so the synthetic exclusion can see them.
- Synthetic-caller exclusion of `activated_callers` joins on the seller row
still existing: a fixture whose seller row was already hard-deleted counts as
organic in windows predating the deletion. SQL-truth metrics (`sql_*`,
`liquidity.*`) classify live rows and are exact; the `synthetic` strip is the
truth for the current state.
- `first_photo_publishes` counts every successful `add_item_image` whose item
is visible afterwards, including second photos of already-visible items; the
exact publish count is `sql_published`.
- `tool_result` measures tool execution, not buyer conversion; `create_order`
success is available in `by_tool` if needed later.

## Sharing attribution (THI-396)

Every successful public item-page render (`GET /item/:id`, 200 only) emits one
`page_view` line with the visit origin classified **at request time** —
canonical listing URLs are query-string-free (SEO/unfurl stability), so the
Referer header and `utm_*` params are the only origin signals and they cannot
be reconstructed later. The snapshot's `sharing` section and the 5th output
line of `scripts/daily-metrics.sh` carry:

| Metric | Definition | Source |
|---|---|---|
| `item_views` / `item_views_human` | All item-page renders; human = non-unfurler User-Agent | `page_view` lines |
| `unfurl_bot_views` | Card-unfurl fetches (facebookexternalhit, twitterbot, …) — share *evidence*, not visits | `page_view` `.bot` |
| `human_by_origin` | Human views by origin: `direct` (no/blocked referrer) / `internal` (own host) / `external` (referrer host = sharing platform) | `page_view` `.origin` |
| `top_ref_hosts` | Top 5 external referrer hosts among human views | `page_view` `.refHost` |
| `utm_tagged_views` | Human views carrying valid `utm_*` params (a sharer tagged the link) | `page_view` `.utm` |
| `share_attributable_views` | Human views with `external` origin **or** utm params — the "share-clicks" number for share-attribution reporting | `page_view` lines |

Owner self-views carry `owner:true` and can be filtered out (jq: `select(.owner != true)`).

### Privacy & retention

What is collected per tool call — and nothing else:

dispatch line: timestamp, tool name (registered names only), credential kind,
seller UUID-or-null. result line: timestamp, tool name, seller UUID-or-null,
ok boolean, duration ms, plus at most one results count (search) or two
booleans (created/visible). **Never collected in stdout:** tool arguments,
search query text, item titles/attributes, user content, IPs, tokens, error
messages. `src/analytics.ts` reads payload fields by fixed name only and
clamps them.

**One durable exception since THI-3117 (click-out tracking):** a successful
`search_items` also writes a `query` event row to the durable
`tracking_events` table (next section) storing the results count and up to
50 matched item UUIDs (`matched_item_ids`). Stdout lines still never carry
item ids; the durable event store is where matched item ids now persist.

page_view line (THI-396): timestamp, public listing UUID, owner boolean,
origin (`direct`/`internal`/`external`), optional external referrer **host
only** (never the full Referer URL — third-party referrer paths can identify
users), optional utm values (kept only when they match a conservative clamped
charset; anything else dropped), unfurler boolean from a fixed User-Agent
substring list. **Never collected for views:** full referrer URLs, arbitrary
query strings beyond the five utm params, viewer identity or IPs — not even
the owner flag resolves to a logged seller UUID.

Storage (THI-312, THI-1330, THI-1730): the app writes stdout to the **host
journal** — compose `logging: driver: journald`, `tag: thingery-app` — because
json-file is per-container and every deploy recreate starts an empty file
(wiping log-based metrics and forensics). Read it with `journalctl -t
thingery-app`; entries survive recreations and the journal vacuums itself at
`SystemMaxUse=200M` (/etc/systemd/journald.conf.d, docs/deploy-vps.md §7).
`db` and `caddy` keep the Docker `json-file` driver, rotation `max-size: 10m`,
`max-file: 3`. Raw lines are transient and are not part of offsite backups.
The daily snapshot files store aggregate counts only (no identifiers).
Retention of snapshots: manual/undefined — they are a handful of KB per day;
clean up when stale.

Availability-sync stores (THI-3122): `item_availability`, `shop_sync_state`,
`sync_runs`, `availability_events` carry shop/item UUIDs, timestamps, tier
numbers and HTTP/parse outcomes (counts, truncated fetch results) only —
no buyer data, no IPs, no request content, no credential-bearing URLs
(query strings are redacted at the source before anything is stored).
`sync_runs.details` is fixed-shape engine bookkeeping capped at 4 KB;
`availability_events.signal_detail` fixed-shape capped at 1 KB.
### Durable event store: `tracking_events` (THI-3117)

Pseudonymous event rows for the referral/attribution surface: `query` (a
search via the MCP tool or the web /browse), `impression` (item-detail page
render), `click_out` (successful `/go/{itemId}` redirect to the shop's
product page) and `click_out_404` (a `/go` click that failed closed). Stored
per event: UUIDs (event, item, seller, query), timestamps, the channel
(`web`/`mcp`/`api`), small fixed-shape counts (`results`,
`matched_item_ids` ≤ 50 on query events) and — for `click_out_404` only —
one of six fixed reason values. **Never stored:** IPs, user agents, query
text, item titles/attributes, request-supplied URLs, or any free-form
content — `details` is built only from per-type fixed shapes in
`src/tracking-events.ts` and schema CHECK guards make everything else
unrepresentable. This table is the one durable store of matched item ids;
the stdout privacy contract above is unchanged. Retention: kept indefinitely
at P1 (volume tiny); revisit retention/partitioning when P2 seller reports
need it. The sync engine (P7) consumes `click_out_404` rows via a documented
watermark query to force availability re-checks (spec §3.5).

## Weekly MCP tool-call counter (KPI §11, THI-2043)

The digest KPI "weekly MCP tool calls" — how many tool calls the deployed MCP
server actually served this week — is produced by `scripts/weekly-tool-calls.sh`
(VPS, from `/opt/thingery`): THI-371 `tool_call` dispatch lines grouped per
ISO week (Mon 00:00 UTC, UTC-explicit), total + per-tool breakdown.

- **Headline = `kpi_weekly_mcp_tool_calls` / `calls_organic`:** all tool calls
  EXCEPT ops-smoke/E2E fixture calls. Anonymous public reads (no credential)
  are real interest and count; they are also reported separately (`anon_calls`)
  because they cannot be classified organic/synthetic.
- **Fixture calls are separately tagged, not silently dropped:**
  `fixture_calls` + `by_tool_fixture` (sellers matching the canonical
  `scripts/synthetic-sellers.sql` predicate, docs/ops-smoke-policy.md
  "Audit"). `calls_organic + fixture_calls = calls_including_fixture`.
  Nonzero fixture calls mean ops runs executed in-window — keep smoke calls
  authenticated (ops-smoke-policy rule 1) or the exclusion cannot see them.
- **Reading it:** `scripts/weekly-tool-calls.sh` (rolling current week so far,
  cron-refreshed daily 00:20 UTC per deploy-vps.md §6b-2),
  `scripts/weekly-tool-calls.sh --last` (previous full ISO week). The durable
  record is the rolling snapshot `metrics/week-<ISOweek>.json`
  (`kpi_weekly_mcp_tool_calls`, `by_tool_organic`, `fixture_exclusion`).
- **`fixture_exclusion: disabled_db_unavailable`** in a snapshot means the DB
  was unreachable when it was generated: the organic headline then includes
  fixture calls — regenerate once the DB is back.

## Definitions (the weekly report)

Reported per ISO week (UTC), produced by the weekly metrics routine:

| Metric | Definition | Source |
|---|---|---|
| `installs_7d` / `installs_total` | OAuth grants created in the window / live grants ever (user × connected app) | `oauth_grants` |
| `activated_users_7d` | Distinct `sellerId`s (and/or anon IPs absent) with ≥ 1 `tool_call` line in the window | app journal (`journalctl -t thingery-app`) |
| `repeat_users_7d` | Distinct `sellerId`s with `tool_call` lines on ≥ 2 distinct UTC days in the window | app journal |
| `anon_calls_7d` | `tool_call` lines with `credential: "none"` (public reads — search-driven interest) | app journal |
| `calls_by_tool_7d` | `tool_call` count grouped by `tool` (which tools do agents actually reach for) | app journal |
| `first_call_latency` | Median hours from a seller's earliest `oauth_grants.created_at` to their first `tool_call` line | logs + SQL |
| `first_listing_within_7d` | Sellers whose first item was created ≤ 7d after their first `tool_call` | logs + SQL |
| `npm_downloads_7d` | `thingery` npm package downloads | public npm API |
| `glama_views_7d` | Glama server views/clicks | manual dashboard entry (see verdict) |

## Collecting the numbers

**1. Tool-call lines from the app** (host journal — survives deploy recreates,
7-day window; THI-1330/THI-1730). Note journalctl's relative `--since` needs
the leading dash (`-168h`; plain `168h` fails to parse), unlike docker's:

```bash
journalctl -t thingery-app -o cat --since "-168h" 2>/dev/null \
  | grep '"type":"tool_call"' > /tmp/tool_calls.jsonl
```

Deployments still on the json-file driver (no journald override yet) read the
per-container log instead — history resets on every recreate:

```bash
docker compose logs --since 168h app 2>/dev/null \
  | grep '"type":"tool_call"' > /tmp/tool_calls.jsonl
```

**2. Aggregates** (jq):

```bash
# activated / repeat / anon
jq -sr '
  { activated: ([.[] | select(.sellerId != null) | .sellerId] | unique | length),
    repeat:    ([.[] | select(.sellerId != null) | {s:.sellerId, d:(.ts[0:10])}] | unique | group_by(.s) | map(select(length >= 2)) | length),
    anon_calls: ([.[] | select(.credential == "none")] | length) }' /tmp/tool_calls.jsonl

# calls by tool
jq -sr 'group_by(.tool) | map({tool: .[0].tool, calls: length})' /tmp/tool_calls.jsonl
```

**3. Installs (SQL):**

```sql
SELECT count(*) FILTER (WHERE created_at > now() - interval '7 days') AS installs_7d,
       count(*) FILTER (WHERE revoked_at IS NULL)                    AS installs_total
FROM oauth_grants;
```

**4. npm downloads (public API):**

```bash
curl -s https://api.npmjs.org/downloads/point/last-week/thingery | jq .downloads
```

## Data-availability verdicts

- **Per-agent (grant-level) attribution at call time is not available without
  touching protected paths.** `authenticateRequest` resolves the seller, not
  the grant; token → grant → client attribution would require changes in
  `src/auth.ts` (protected). The funnel therefore reports **per-user**
  activation/repeat. For users with exactly one grant (the common case today)
  user ≡ agent; multi-grant users are counted once. Documented limitation,
  accepted for now.
- **No retroactive funnel exists.** `oauth_tokens.last_used_at` is throttled
  (10-min granularity), swept with expired tokens, and has no per-call
  history — history before this PR cannot be reconstructed. The funnel starts
  accumulating at deploy; no backfill.
- **Glama:** the server page exposes view/click analytics in its dashboard,
  but no public API for automated pulls → `glama_views_7d` is a **manual
  weekly entry** until an API appears.
- **Smithery / mcp.so:** not yet published → no analytics source yet; the row
  appears once listed.
- **stats.json: unchanged.** It is a public, cached homepage asset with an
  aggregate-only, no-user-data design (THI-311). The funnel ratios above are
  operational metrics for the weekly report, not homepage content — keeping
  them out avoids a data-handling change (which would require an explicit
  product decision). `stats.json` continues to serve `items` / `agents` /
  `users`.

## Log-line contract

One JSON object per line, stdout, ship path = Docker/Caddy log capture:

```json
{"ts":"2026-10-27T15:04:05.000Z","type":"tool_call","tool":"search_items","credential":"oauth","sellerId":"<uuid>|null"}
{"ts":"2026-10-27T15:04:05.030Z","type":"tool_result","tool":"search_items","sellerId":"<uuid>|null","ok":true,"ms":30,"results":3}
{"ts":"2026-11-04T10:02:00.000Z","type":"page_view","page":"item","itemId":"<uuid>","owner":false,"origin":"external","refHost":"web.whatsapp.com","utm":{"source":"wa","medium":"chat"},"bot":false}
```

- `tool_call` (THI-371): one per `tools/call` message at **dispatch** — the
  request passed every gate and reached the transport. `tool` is one of the
  21 registered names or the fixed `_unknown` slug — client-controlled
  strings are never logged raw.
- `tool_result` (THI-394): one per **executed** tool call after the handler
  ran — success, structured error (`ok:false`), or throw. `results`
  (search_items) and `created`/`visible` (create_listing, add_item_image)
  are read by fixed name from the handler's own JSON output and clamped
  (see `src/analytics.ts`).
- `page_view` (THI-396): one per successful public item-page render, emitted
  in `itemPage` (src/web-pages.ts) with the origin classified server-side in
  `classifyVisitOrigin` (src/analytics.ts). `refHost`/`utm` appear only when
  present; `owner` lets self-views be excluded from share metrics.
- `credential`: `api_key` | `oauth` | `session` | `none` (Authorization header prefix).
- `sellerId`: resolved seller UUID (security events already log this field)
  or `null` for anonymous public reads.
- No arguments, params, tokens, payloads or error text ever reach the log.
