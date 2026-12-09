// Tier-3 universal listing health check (spec THI-3122 §3.2): periodic GET of
// the item's public listing URL (attributes.external_url). HTTP 404/410 →
// http_404/http_410 SIGNAL; JSON-LD schema.org availability OutOfStock/
// SoldOut → schema_oos; sold-out text markers → sold_out_marker. robots.txt
// disallow, non-2xx/404/410 statuses, network failures → ERROR (cannot-
// determine never hides an item — SIGNAL vs ERROR split, spec §3.1).
// The "missing add-to-cart" heuristic is off by default (spec §3.2).

import { assertUrlSafe } from "../fetch-safe.js";
import type { CheckResult, ShopSyncConfig, SyncDeps, SyncItemRef } from "../types.js";

const DEFAULT_MARKERS = ["sold out", "out of stock"];
const MAX_BYTES = 1_048_576; // page cap (spec §3.3)
const UA_TOKEN = "thingeryavailabilitybot"; // robots.txt token match (lowercase)

// --- robots.txt (RFC 9309 subset): explicit group for our token wins, else
// the "*" group; longest Allow/Disallow path match, Allow wins ties; empty
// Disallow = allow all. Wildcards: only the common `Disallow: /path*` tail
// form (treated as a prefix match).
export function robotsAllows(robotsTxt: string, path: string): boolean {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let current: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let lastWasUa = false;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) {
      lastWasUa = false;
      continue;
    }
    const m = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "user-agent") {
      // Consecutive UA lines share one group (RFC 9309 §2.2.1); a UA line
      // after a rule line starts a new group.
      if (!lastWasUa || current === null) {
        current = { agents: [], allow: [], disallow: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasUa = true;
      continue;
    }
    lastWasUa = false;
    if (current === null || current.agents.length === 0) continue;
    if (key === "allow" && value) current.allow.push(value);
    if (key === "disallow" && value) current.disallow.push(value);
  }
  const g = groups.find((x) => x.agents.includes(UA_TOKEN)) ?? groups.find((x) => x.agents.includes("*"));
  if (!g || g.disallow.length === 0) return true;
  const matches = (rule: string) => path.startsWith(rule.replace(/\*.*$/, ""));
  const maxDis = Math.max(...g.disallow.filter(matches).map((r) => r.length), -1);
  if (maxDis < 0) return true;
  return g.allow.some((r) => matches(r) && r.length >= maxDis);
}

/** Recursive walk for a schema.org `availability` value inside parsed JSON-LD. */
function findAvailability(v: unknown): string | null {
  if (Array.isArray(v)) {
    for (const x of v) {
      const f = findAvailability(x);
      if (f) return f;
    }
    return null;
  }
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (k === "availability" && typeof x === "string") return x;
      const f = findAvailability(x);
      if (f) return f;
    }
  }
  return null;
}

export async function checkItem(item: SyncItemRef, cfg: ShopSyncConfig, deps: SyncDeps): Promise<CheckResult> {
  if (!item.external_url) return { kind: "error", detail: "item lacks external_url (tier 3)" };
  const safe = assertUrlSafe(item.external_url, cfg.shopOrigin);
  if (!safe.ok) return { kind: "error", detail: `listing url unsafe: ${safe.detail}` };

  // robots.txt first (same shop origin, same fence): 401/403 or a matching
  // Disallow → ERROR; fetch failure → ERROR; 404 / no rules → allowed.
  const origin = new URL(item.external_url).origin;
  const robots = await deps.fetch(`${origin}/robots.txt`, { shopOrigin: cfg.shopOrigin, maxBytes: 65_536 });
  if (robots.kind === "error") return { kind: "error", detail: "robots.txt fetch failed" };
  if (robots.status === 401 || robots.status === 403) return { kind: "error", detail: "robots.txt forbidden" };
  if (robots.status === 200) {
    const path = new URL(item.external_url).pathname;
    if (!robotsAllows(robots.body.toString("utf8"), path)) return { kind: "error", detail: "robots.txt disallows listing path" };
  }

  const res = await deps.fetch(item.external_url, { shopOrigin: cfg.shopOrigin, maxBytes: MAX_BYTES });
  if (res.kind === "error") return { kind: "error", detail: res.detail };
  if (res.status === 404) return { kind: "signal", reason: "http_404" };
  if (res.status === 410) return { kind: "signal", reason: "http_410" };
  if (res.status !== 200) return { kind: "error", detail: `listing http ${res.status}` };

  const html = res.body.toString("utf8");
  // JSON-LD Product offers availability (OutOfStock / SoldOut → SIGNAL).
  for (const m of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(m[1]);
    } catch {
      continue; // malformed block: skip, don't fail the check
    }
    const availability = findAvailability(parsed);
    if (availability && /OutOfStock|SoldOut/i.test(availability)) {
      return { kind: "signal", reason: "schema_oos", detail: { source: "json-ld" } };
    }
  }
  // Sold-out text markers (ops-overridable; default EN list).
  const markers = cfg.markers ?? DEFAULT_MARKERS;
  const lower = html.toLowerCase();
  if (markers.some((mk) => lower.includes(mk.toLowerCase()))) {
    return { kind: "signal", reason: "sold_out_marker" };
  }
  return { kind: "ok" };
}
