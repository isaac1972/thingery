#!/bin/bash
# thingery-weekly-tool-calls — weekly MCP tool-call counter (program KPI §11, THI-2043).
#
# Counts MCP tool calls for an ISO week (Mon 00:00 UTC → Mon 00:00 UTC) from
# the THI-371 `tool_call` dispatch lines in the host journal, with a per-tool
# breakdown. This is the number for the Secretary weekly digest: how many
# tool calls did the deployed MCP server actually serve this week?
#
# Fixture handling (acceptance: ops-smoke/E2E calls excluded or separately
# tagged): any call whose resolved sellerId matches the canonical
# synthetic-seller predicate (scripts/synthetic-sellers.sql,
# docs/ops-smoke-policy.md "Audit") is counted under `fixture_calls` /
# `by_tool_fixture` and EXCLUDED from the organic headline. Anonymous public
# reads (sellerId null) are real interest and stay organic; they are also
# reported separately (`anon_calls`) because they cannot be classified
# (docs/metrics.md limitation — ops-smoke-policy rule 1 keeps smoke calls
# authenticated so this exclusion can see them).
#
# Sources (all read-only, same as scripts/daily-metrics.sh — no new infra,
# no new credentials, no schema change):
#   - app stdout via the host journal (journalctl -t thingery-app; falls back
#     to `docker compose logs` for deployments still on the json-file driver)
#   - Postgres for the synthetic seller ids (canonical predicate)
#
# Output: a digest-ready stdout block AND a rolling snapshot JSON overwritten
# in place per ISO week — $THINGERY_METRICS_DIR/week-<G-Www>.json (default
# ./metrics). Re-running the same week overwrites that week's snapshot
# (idempotent); the latest file is always the current week so far.
#
# Run on the VPS from /opt/thingery (compose stack up):
#   scripts/weekly-tool-calls.sh           # current ISO week so far (rolling)
#   scripts/weekly-tool-calls.sh --last    # previous full ISO week
# Cron on the VPS (deploy user, daily 00:20 UTC — install steps in
# docs/deploy-vps.md §6b) refreshes the rolling current-week snapshot daily:
#   20 0 * * * deploy cd /opt/thingery && scripts/weekly-tool-calls.sh >> /var/log/thingery-weekly-tool-calls.log 2>&1
#
# Privacy: aggregate counts only. The tool_call lines carry no arguments,
# queries, item data or IPs (docs/metrics.md "Privacy & retention"); the
# snapshot stores the same counts, so no PII is persisted by this script.

set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
OUT_DIR="${THINGERY_METRICS_DIR:-./metrics}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Canonical synthetic-seller predicate (WHERE fragment, sellers aliased `s`),
# shared with scripts/daily-metrics.sh and scripts/check-fixture-leaks.sh.
# Strip full-line comments and blank lines, join to one line for splicing.
PRED="$(sed -e '/^--/d' -e '/^$/d' "$SCRIPT_DIR/synthetic-sellers.sql" | tr '\n' ' ')"

# psql against the compose db service, tuples-only/unaligned (read-only use).
db_psql() {
  docker compose -f "$COMPOSE_FILE" exec -T db psql -X -U "${POSTGRES_USER:-thingery}" \
    -d "${POSTGRES_DB:-thingery}" -t -A "$@"
}

# --- Window: current ISO week (Mon 00:00 UTC → now) or the previous one ------
MODE="current"
case "${1:-}" in
  "") ;;
  --last) MODE="last" ;;
  *) echo "unknown arg: $1 (usage: $0 [--last])" >&2; exit 2 ;;
esac

DOW=$(date -u +%u) # 1=Mon .. 7=Sun (GNU date; %G/%V need a full date anyway)
if [ "$DOW" = "1" ]; then
  WEEK_START=$(date -u +%F)
else
  WEEK_START=$(date -u -d "last monday" +%F)
fi
if [ "$MODE" = "last" ]; then
  WEEK_START=$(date -u -d "$WEEK_START - 7 days" +%F)
fi
# Exclusive end: Monday 00:00 after the window (next Monday from WEEK_START).
NEXT_MONDAY=$(date -u -d "$WEEK_START + 7 days" +%F)
WEEK_LABEL="$(date -u -d "$WEEK_START" +%G-W%V)"
# Explicit UTC on every source (journalctl takes a timezone suffix; docker
# wants RFC3339 with Z) so the ISO-week boundary is TZ-independent.
SINCE_J="${WEEK_START} 00:00:00 UTC"
SINCE_D="${WEEK_START}T00:00:00Z"
CLOSED=$([ "$MODE" = "last" ] && echo yes || echo no)
if [ "$CLOSED" = "yes" ]; then
  UNTIL_J="${NEXT_MONDAY} 00:00:00 UTC"
  UNTIL_D="${NEXT_MONDAY}T00:00:00Z"
fi

# --- Synthetic-seller ids (fixture exclusion, THI-1506 predicate) -----------
# Fault-tolerant like daily-metrics.sh: a down DB must not abort the count.
# On failure the exclusion is disabled ([] = exclude nothing) and the snapshot
# says so (`fixture_exclusion: disabled_db_unavailable`) — the headline then
# over-counts by the fixture calls; the daily snapshot's synthetic strip still
# surfaces fixture presence.
FIXTURE_EXCLUSION="seller_predicate"
SYNTH_IDS=$(db_psql -c "SELECT coalesce(json_agg(s.id), '[]'::json) FROM sellers s WHERE $PRED" | head -1) \
  || { SYNTH_IDS="[]"; FIXTURE_EXCLUSION="disabled_db_unavailable"; }

# --- Capture tool_call lines for the window ---------------------------------
# Prefer the persistent host journal (driver journald, tag thingery-app —
# THI-1330/THI-1730); absolute --since/--until (no relative-window pitfalls).
# Fall back to docker compose logs for deployments still on json-file
# (history resets on every recreate there — noted in the snapshot).
app_log_lines() {
  local drv=""
  drv=$(docker inspect --format '{{.HostConfig.LogConfig.Type}}' \
    "$(docker compose -f "$COMPOSE_FILE" ps -q app)" 2>/dev/null || true)
  if [ "$drv" = "journald" ] && command -v journalctl >/dev/null 2>&1; then
    if [ "$CLOSED" = "yes" ]; then
      journalctl -t "${THINGERY_APP_LOG_TAG:-thingery-app}" -o cat --since "$SINCE_J" --until "$UNTIL_J" 2>/dev/null || true
    else
      journalctl -t "${THINGERY_APP_LOG_TAG:-thingery-app}" -o cat --since "$SINCE_J" 2>/dev/null || true
    fi
  else
    if [ "$CLOSED" = "yes" ]; then
      docker compose -f "$COMPOSE_FILE" logs --no-log-prefix --since "$SINCE_D" --until "$UNTIL_D" app 2>/dev/null || true
    else
      docker compose -f "$COMPOSE_FILE" logs --no-log-prefix --since "$SINCE_D" app 2>/dev/null || true
    fi
  fi
}

CALLS_JSONL=$(app_log_lines \
  | jq -Rr 'fromjson? // empty' | jq -c 'select(.type == "tool_call")' || true)

# --- Aggregate: organic headline + separately-tagged fixture calls ----------
METRICS=$(printf '%s\n' "$CALLS_JSONL" | jq -s --argjson synth_ids "${SYNTH_IDS:-[]}" '
  def organic: .sellerId as $sid | ($sid == null or ($synth_ids | index($sid) | not));
  (map(select(organic))) as $org
  | (map(select(.sellerId as $sid | $sid != null and (($synth_ids | index($sid)) != null)))) as $fix
  | {
      calls_organic: ($org | length),
      anon_calls: ([$org[] | select(.sellerId == null)] | length),
      fixture_calls: ($fix | length),
      calls_including_fixture: length,
      by_tool_organic: ($org | group_by(.tool) | map({key: .[0].tool, value: length}) | from_entries),
      by_tool_fixture: ($fix | group_by(.tool) | map({key: .[0].tool, value: length}) | from_entries),
      by_credential_organic: ($org | group_by(.credential) | map({key: .[0].credential, value: length}) | from_entries)
    }')

# --- Snapshot + digest-ready stdout ------------------------------------------
mkdir -p "$OUT_DIR"
SNAP="$OUT_DIR/week-$WEEK_LABEL.json"

jq -n \
  --arg week "$WEEK_LABEL" \
  --arg start "$WEEK_START" \
  --arg next_monday "$NEXT_MONDAY" \
  --arg mode "$MODE" \
  --arg fixture_exclusion "$FIXTURE_EXCLUSION" \
  --argjson m "$METRICS" \
  '{
      week: $week,
      mode: $mode,
      window: { start_utc: ($start + "T00:00:00Z"),
                end_exclusive_utc: (if $mode == "last" then ($next_monday + "T00:00:00Z") else null end),
                open_ended: ($mode == "current") },
      generated_at: (now | todateiso8601),
      kpi_weekly_mcp_tool_calls: $m.calls_organic,
      calls_organic: $m.calls_organic,
      anon_calls: $m.anon_calls,
      fixture_calls: $m.fixture_calls,
      calls_including_fixture: $m.calls_including_fixture,
      by_tool_organic: $m.by_tool_organic,
      by_tool_fixture: $m.by_tool_fixture,
      by_credential_organic: $m.by_credential_organic,
      fixture_exclusion: $fixture_exclusion,
      definition: "THI-371 tool_call dispatch lines, ISO week Mon 00:00 UTC; organic = synthetic-seller predicate excluded (scripts/synthetic-sellers.sql); anonymous public reads included and counted separately"
    }' > "$SNAP"

WINDOW_DESC="$WEEK_LABEL, since ${WEEK_START}T00:00:00Z"
if [ "$CLOSED" = "yes" ]; then WINDOW_DESC="$WINDOW_DESC, until ${NEXT_MONDAY}T00:00:00Z"; fi
echo "== Thingery weekly MCP tool calls ($WINDOW_DESC) — saved to $SNAP =="
jq -r '"KPI weekly MCP tool calls (organic): \(.calls_organic)  | anonymous: \(.anon_calls)  | fixture (ops-smoke/E2E, tagged): \(.fixture_calls)  | incl. fixture: \(.calls_including_fixture)",
       "by tool (organic): " + (.by_tool_organic | to_entries | sort_by(-.value) | map("\(.key)=\(.value)") | if length > 0 then join(", ") else "none" end),
       "by credential (organic): " + (.by_credential_organic | to_entries | sort_by(-.value) | map("\(.key)=\(.value)") | if length > 0 then join(", ") else "none" end),
       "fixture exclusion: \(.fixture_exclusion) (nonzero fixture_calls = ops runs ran in-window; raw = organic + fixture)"' "$SNAP"
