#!/usr/bin/env node
/**
 * Merge-freeze announce/honor check (THI-2651; ADR 0007 THI-2649 rules).
 *
 * Encodes the two standing merge-order rules (THI-2649, codified in
 * AGENTS.md / ADR 0007 by THI-2650) as repo-level automation, so sweeps do
 * not depend on couriers reading tickets:
 *
 *   Rule 1 — gated-PR-first merge order: while a PR is under an active
 *   bot-approval merge gate (a decisional `thingery-review-bot` verdict
 *   pinned to a specific head, ADR 0007 Decision 7 / THI-1989 pin format),
 *   other main-side merges hold until it lands. An explicitly authorized
 *   freeze window (the `ops/merge-freeze.json` state file on branch
 *   `ops/merge-freeze`, e.g. the THI-2643 one-shot freeze for PR #508)
 *   supersedes the default ordering; the PR it names is allow-listed.
 *
 *   Rule 2 — BEHIND is blocking under strict up-to-date branch protection:
 *   `mergeStateStatus: BEHIND` is a blocking state, not informational — the
 *   merge will be refused; run the update-merge first and re-verify at the
 *   refreshed head.
 *
 * Read-only signals only (THI-2651 hard constraint): PR/review reads, the
 * maintained freeze-window state file, and `mergeStateStatus`. No branch-
 * protection reads or changes, no admin bypass, no write path beyond the
 * tracking-issue announce (same class as gate-integrity). This check is NOT
 * a required status check — it never gates a merge technically; enforcement
 * is the standing merge SOP plus this loud, mechanical signal. Two modes:
 *
 *   `--verify-pr <n>`  per-PR verdict for the merge SOP (companion to
 *      `check-merge-gate.mjs --verify-pr`, which remains the approval-
 *      COVERAGE authority; this script owns merge-ORDER):
 *      announce-only mode (default): exits 0 always, prints HOLD reasons
 *        with `::warning` annotations — advisory signal;
 *      enforcing mode (env MERGE_FREEZE_ENFORCE=true): HOLD exits nonzero
 *        (1 rule-1 hold, 3 rule-2 BEHIND) — loud refusal signal for the
 *        SOP ("run it right before merging; do not trust a stale green").
 *      Enforcement activates only after Security sign-off (THI-2651
 *      acceptance criterion): the repo variable flip or the workflow env
 *      default is the activation switch, owned post-sign-off.
 *
 *   `--announce`       scheduled/push sweep that publishes the current
 *      gate/freeze state to the "Merge-freeze state" tracking issue (only
 *      on state transitions — window open/close, gate appear/clear, mode
 *      flip — fingerprint-deduplicated like gate-integrity) and always to
 *      the run summary. The BEHIND list is informational in the announce
 *      (it changes with every main-side merge; including it would spam).
 *
 * Gate detection (per open PR): the reviewer's latest decisional review
 * (PENDING/COMMENTED are transparent) must be APPROVED by a bot reviewer
 * login AND its body must pin the PR's CURRENT head (`Head <sha> pinned.`,
 * canonical THI-1989 format; loose fallback mirrors check-merge-gate).
 * An un-pinned approval does NOT arm the gate here (conservative: it can
 * only under-announce, never over-announce; the window file covers it).
 *
 * Operational errors are fail-closed: in --verify-pr an API failure or an
 * unparsable state file exits 2 (red) rather than silently passing; the
 * THI-1646 F1 precedent (an unparsable citation must never crash a scan
 * into false-OK) applied in the fail direction instead.
 *
 * Uses only the built-in GITHUB_TOKEN — no secrets, no PATs.
 *
 * Usage:
 *   node scripts/check-merge-freeze.mjs --verify-pr <n>
 *   node scripts/check-merge-freeze.mjs --announce [--dry-run]
 *
 * Exit codes --verify-pr: 0 no hold (or hold in announce-only mode, with
 * warnings), 1 rule-1 hold (gate/freeze active, this PR not allow-listed),
 * 3 rule-2 hold (mergeStateStatus BEHIND), 5 PR not open/not to main,
 * 2 operational error (API failure, unparsable state file — fail-closed).
 * Exit codes --announce: 0 state delivered (or unchanged), 2 operational
 * error.
 */

import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const REPO = process.env.GITHUB_REPOSITORY ?? "";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const BASE_BRANCH = "main";
const STATE_BRANCH = "ops/merge-freeze";
const STATE_PATH = "ops/merge-freeze.json";
const TRACKING_TITLE = "Merge-freeze state";
const MAX_PAGES = 20;
const BOT_REVIEWER_LOGINS = new Set(["thingery-review-bot", "thingery-review-bot[bot]"]);

// THI-1989 B1 pin extraction — kept in sync with scripts/check-merge-gate.mjs
// (canonical helper emission first, loose legacy fallback second).
const CANONICAL_PIN_RE = /^Head ([0-9a-f]{7,40}) pinned\.$/gm;
const LOOSE_PIN_RE = /(?<![A-Za-z0-9])[Hh][Ee][Aa][Dd](?![A-Za-z])[^A-Za-z0-9]{1,8}([0-9a-f]{7,40})(?![0-9a-f])/g;

const FP_MARKER_RE = /merge-freeze-fp=([0-9a-f]{64})/g;

// ---------------------------------------------------------------- CLI args

function parseArgs(argv) {
  const args = { verifyPr: null, announce: false, dryRun: false, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--verify-pr") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`--verify-pr needs a PR number, got: ${argv[i]}`);
      args.verifyPr = n;
    } else if (a === "--announce") args.announce = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--verbose") args.verbose = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (args.verifyPr !== null && args.announce) throw new Error("--verify-pr and --announce are mutually exclusive");
  if (args.verifyPr === null && !args.announce) throw new Error("one of --verify-pr <n> or --announce is required");
  if (process.env.ANNOUNCE_DRY_RUN === "true" || process.env.ANNOUNCE_DRY_RUN === "1") args.dryRun = true;
  return args;
}

function enforcing() {
  return process.env.MERGE_FREEZE_ENFORCE === "true";
}

// ---------------------------------------------------------------- GitHub API

function api(path) {
  return fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  }).then(async (res) => ({ ok: res.ok, status: res.status, json: await res.json().catch(() => null) }));
}

async function paged(path, pick) {
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await api(`${path}${sep}per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
    const items = pick(res.json);
    if (!Array.isArray(items)) throw new Error(`GET ${path} -> malformed page body (expected an array)`);
    if (!items.length) return out;
    out.push(...items);
    if (items.length < 100) return out;
  }
  console.error(
    `merge-freeze: warning: GET ${path} truncated at MAX_PAGES=${MAX_PAGES} (${out.length} items) — results may be incomplete`,
  );
  return out;
}

// ---------------------------------------------------------------- pure core

/** THI-1989 B1: pinned head SHAs declared by a review body (canonical line
 * first, loose legacy fallback). Pure; exported for tests. */
export function pinHeadShas(body) {
  const out = new Set();
  const add = (m) => m[1] && out.add(m[1]);
  for (let m = null; (m = CANONICAL_PIN_RE.exec(body ?? "")) !== null; ) add(m);
  if (!out.size) for (let m = null; (m = LOOSE_PIN_RE.exec(body ?? "")) !== null; ) add(m);
  return out;
}

function isBotReviewer(review) {
  return BOT_REVIEWER_LOGINS.has(review?.user?.login ?? "");
}

/** The reviewer's latest decisional review (PENDING/COMMENTED transparent).
 * Returns null when no decisional review exists. Pure. */
export function latestDecisionalReview(reviews) {
  let latest = null;
  for (const r of reviews ?? []) {
    if (!r?.user?.login || !r.submitted_at) continue;
    if (r.state === "PENDING" || r.state === "COMMENTED") continue;
    if (!latest || Date.parse(latest.submitted_at) <= Date.parse(r.submitted_at)) latest = r;
  }
  return latest;
}

/** Rule 1 gate detection for one PR: active iff the bot reviewer's latest
 * decisional review is APPROVED and pins the CURRENT head. An un-pinned or
 * stale-pinned verdict does not arm the gate (under-announce by design).
 * Pure. */
export function gateFromReviews(reviews, headSha) {
  const latest = latestDecisionalReview(reviews);
  if (!latest || latest.state !== "APPROVED") return { active: false, reason: "latest decisional review is not an approval" };
  if (!isBotReviewer(latest)) return { active: false, reason: "latest decisional approval is not from the bot reviewer" };
  const pins = pinHeadShas(latest.body ?? "");
  if (!pins.has((headSha ?? "").toLowerCase())) {
    return { active: false, reason: pins.size ? "approval pins another head" : "approval has no body pin" };
  }
  return { active: true, submittedAt: latest.submitted_at, reviewId: latest.id };
}

/** Neutralize a free-text state-file field (THI-2654 F1 defense-in-depth,
 * THI-2655 F2): collapse CR/LF (annotation line-forgery), neutralize `%`
 * (workflow-command `%0A` decoding) to a form that renders as `%` in
 * markdown and is inert in `::warning::` payloads, defuse a leading `::`,
 * and backslash-escape the punctuation that could forge markdown structure
 * in rendered bodies. Pure. */
export function sanitizeReason(s) {
  return s
    .replace(/[\r\n]+/g, " ")
    .replace(/%/g, "&#37;")
    .replace(/^::+/, ": : ")
    .replace(/[\\`*_\[\]<>|]/g, (c) => `\\${c}`);
}

/** Parse the freeze-window state file body (raw JSON text). Pure.
 * active windows require a parsable `until`; gatedPr is optional;
 * `reason` null (the shipped seed shape, f2e52166) is treated as absent.
 * `reason` carrying a fingerprint marker is rejected fail-closed (THI-2654 F1:
 * it would be harvested by collectMarkers and suppress a future announce).
 * Returns { ok, error?, window? } with window fields when ok. */
export function parseWindowFile(text) {
  let raw;
  try {
    raw = JSON.parse(text ?? "");
  } catch {
    return { ok: false, error: "state file is not valid JSON" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, error: "state file is not a JSON object" };
  if (typeof raw.active !== "boolean") return { ok: false, error: "state file has no boolean `active` field" };
  const win = { active: raw.active, untilMs: null, until: null, reason: null, gatedPr: null };
  if (raw.active) {
    const t = Date.parse(raw.until ?? "");
    if (Number.isNaN(t)) return { ok: false, error: "active window has no parsable `until` timestamp" };
    win.untilMs = t;
    win.until = new Date(t).toISOString();
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== "string") return { ok: false, error: "`reason` must be a string" };
    if (raw.reason.includes("merge-freeze-fp=")) {
      return { ok: false, error: "`reason` must not contain announce fingerprint markers (merge-freeze-fp=)" };
    }
    win.reason = sanitizeReason(raw.reason);
  }
  if (raw.gatedPr !== undefined && raw.gatedPr !== null) {
    if (!Number.isInteger(raw.gatedPr) || raw.gatedPr <= 0) return { ok: false, error: "`gatedPr` must be a positive integer" };
    win.gatedPr = raw.gatedPr;
  }
  return { ok: true, window: win };
}

/** Window state at nowMs: open (active + until in the future), expired
 * (active + until passed — hygiene warning to close it), or closed. Pure. */
export function windowState(win, nowMs) {
  if (!win) return { open: false, expired: false };
  if (!win.active) return { open: false, expired: false };
  if (win.untilMs !== null && win.untilMs <= nowMs) return { open: false, expired: true };
  return { open: true, expired: false };
}

/** Rule 1 + rule 2 classification for PR `n` against the swept state.
 * Pure; the caller decides advisory vs enforcing exit behavior.
 * - allowToLand: this PR is the gated one (its own bot verdict is pinned to
 *   its live head) or the window file names it — rule 1's whole point is
 *   that IT lands.
 * - holdReasons: rule-1 holds (another gate active / window open for
 *   someone else) and rule-2 holds (BEHIND; blocking even for the gated
 *   PR — the update-merge must happen first, THI-2650 actionable form). */
export function classifyPr(n, { pr, gate, gatesOnOtherPrs, win, nowMs }) {
  const allowToLand = gate.active || (win !== null && win.gatedPr === n);
  const holdReasons = [];
  const behind = (pr?.mergeable_state ?? "unknown") === "behind";

  const others = gatesOnOtherPrs.filter((g) => g.prNumber !== n);
  if (others.length && !allowToLand) {
    const names = others.map((g) => `#${g.prNumber}`).join(", ");
    holdReasons.push({
      kind: "rule1-gate",
      message:
        `HOLD (THI-2649 rule 1, gated-PR-first): PR ${names} ` +
        `${others.length === 1 ? "is" : "are"} under an active bot-approval merge gate ` +
        `(decisional verdict pinned to a head). Other main-side merges hold until it lands. ` +
        `An explicitly authorized freeze window naming this PR (ops/merge-freeze.json on branch ${STATE_BRANCH}) supersedes the ordering.`,
    });
  }
  const ws = windowState(win, nowMs);
  if (ws.open && !allowToLand) {
    holdReasons.push({
      kind: "rule1-window",
      message:
        `HOLD (THI-2649 rule 1, via authorized freeze window): window open until ${win.until}` +
        `${win.reason ? ` — ${win.reason}` : ""}${win.gatedPr ? `; it names PR #${win.gatedPr}` : ""}. ` +
        `Other main-side merges hold until the window closes or the named PR lands.`,
    });
  }
  if (behind) {
    holdReasons.push({
      kind: "rule2-behind",
      message:
        "HOLD (THI-2649 rule 2): mergeStateStatus=BEHIND is BLOCKING under strict up-to-date branch " +
        "protection, not informational — GitHub refuses the merge attempt. Run the update-merge " +
        "(merge main into this branch), wait for CI, then re-verify at the refreshed head.",
    });
  }
  return { allowToLand, behind, holdReasons, windowExpired: ws.expired };
}

/** Announce fingerprint: transitions only (window shape, active gates, mode).
 * The BEHIND list moves with every main-side merge and would spam the
 * tracking issue; it rides in the comment body, not the fingerprint. Pure. */
export function stateFingerprint({ win, gates, enforce }) {
  const shape = {
    win: win ? { active: win.active, until: win.until, gatedPr: win.gatedPr } : null,
    gates: gates.map((g) => ({ prNumber: g.prNumber, head: g.headSha, at: g.gate?.submittedAt ?? null })),
    enforce: !!enforce,
  };
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex");
}

function sha256hex(s) {
  return createHash("sha256").update(s).digest("hex");
}

// ---------------------------------------------------------------- rendering

function summary(text) {
  const p = process.env.GITHUB_STEP_SUMMARY;
  if (!p) return;
  try {
    appendFileSync(p, text);
  } catch (e) {
    console.error(`merge-freeze: warning: could not write step summary: ${e.message}`);
  }
}

function warnOnce(text) {
  console.log(`::warning::${text}`);
}

function renderVerify({ n, pr, win, ws, gate, others, verdict }) {
  const lines = [];
  lines.push(`## merge-freeze verdict — PR #${n} (${pr?.head?.sha?.slice(0, 7) ?? "?"})`);
  lines.push("");
  lines.push(`- **Explicit window** (\`${STATE_PATH}\` on \`${STATE_BRANCH}\`): ${
    win === null
      ? "none (no state file)"
      : ws.open
        ? `OPEN until ${win.until}${win.reason ? ` — ${win.reason}` : ""}${win.gatedPr ? ` (names PR #${win.gatedPr})` : ""}`
        : ws.expired
          ? `EXPIRED (was until ${win.until}) — close it on the state branch`
          : "closed (active: false)"
  }`);
  lines.push(`- **Gate on this PR** (rule 1): ${gate.active ? `ACTIVE — bot verdict pinned to this head at ${gate.submittedAt}` : `none (${gate.reason})`}`);
  lines.push(`- **Gates on other PRs** (rule 1): ${others.length ? others.map((g) => `#${g.prNumber} @ \`${g.headSha.slice(0, 7)}\``).join(", ") : "none"}`);
  lines.push(`- **mergeStateStatus** (rule 2): \`${pr?.mergeable_state ?? "unknown"}\`${verdict.behind ? " — BEHIND is BLOCKING" : ""}`);
  lines.push(`- **Mode:** ${enforcing() ? "ENFORCING (nonzero exit on hold)" : "ANNOUNCE-ONLY (advisory; `MERGE_FREEZE_ENFORCE` unset)"}`);
  lines.push("");
  if (verdict.holdReasons.length) {
    lines.push("**VERDICT: HOLD**");
    lines.push("");
    for (const r of verdict.holdReasons) lines.push(`- ${r.message}`);
  } else {
    lines.push(`**VERDICT: ${verdict.allowToLand ? "ALLOW — this PR is the gated/named PR; it may land" : "ALLOW — no gate or freeze window active"}**`);
  }
  lines.push("");
  lines.push("_Runbook: docs/merge-freeze.md. Run this check right before merging — a stale green is not a verdict._");
  return lines.join("\n") + "\n";
}

function renderAnnounce({ nowIso, win, ws, gates, behind, openPrs, enforce, fp }) {
  const lines = [];
  lines.push(`<!-- merge-freeze-fp=${fp} -->`);
  lines.push("");
  lines.push(`## Merge-freeze state @ ${nowIso}`);
  lines.push("");
  lines.push(`- **Explicit window** (\`${STATE_PATH}\` on \`${STATE_BRANCH}\`): ${
    win === null
      ? "none (no state file)"
      : ws.open
        ? `**OPEN** until ${win.until}${win.reason ? ` — ${win.reason}` : ""}${win.gatedPr ? ` (names PR #${win.gatedPr})` : ""}`
        : ws.expired
          ? `⚠️ EXPIRED (was until ${win.until}) — close it on the state branch`
          : "closed"
  }`);
  lines.push(`- **Active gated-PR-first gate(s)** (rule 1): ${gates.length ? gates.map((g) => `PR #${g.prNumber} @ head \`${g.headSha.slice(0, 7)}\` (bot verdict pinned ${g.gate.submittedAt})`).join("; ") : "none"}`);
  lines.push(`- **Merge posture:** ${
    ws.open
      ? `**HOLD** other main-side merges until the window closes${win?.gatedPr ? ` or PR #${win.gatedPr} lands` : ""}`
      : gates.length
        ? `**HOLD** other main-side merges until ${gates.map((g) => `#${g.prNumber}`).join(", ")} land(s)`
        : "open — merges allowed (subject to the standing 1-review gate, ADR 0007)"
  }`);
  lines.push(`- **BEHIND under strict** (rule 2, blocking — update-merge first): ${behind.length ? behind.map((p) => `#${p.prNumber}`).join(", ") : "none"}`);
  lines.push(`- **Enforcement:** ${enforce ? "ENFORCING (`--verify-pr` exits nonzero on hold)" : "ANNOUNCE-ONLY (advisory; repo variable `MERGE_FREEZE_ENFORCE` unset)"}`);
  if (openPrs.length) {
    lines.push("");
    lines.push("<details><summary>Open PRs to main</summary>");
    lines.push("");
    lines.push("| PR | head | mergeStateStatus | gate |");
    lines.push("|----|------|------------------|------|");
    for (const p of openPrs) {
      lines.push(`| #${p.prNumber} | \`${(p.headSha ?? "").slice(0, 7)}\` | \`${p.mergeableState ?? "unknown"}\` | ${p.gate.active ? "ACTIVE" : "—"} |`);
    }
    lines.push("");
    lines.push("</details>");
  }
  lines.push("");
  lines.push("_Runbook: docs/merge-freeze.md. This comment appears only on state transitions; per-PR verdicts: `node scripts/check-merge-freeze.mjs --verify-pr <n>`._");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- state I/O

/** Read the freeze-window state file from the state branch via the contents
 * API. Returns { win: null } when the file/branch is absent (no window);
 * throws on unparsable content — fail-closed at the caller. */
async function readWindowFile() {
  const res = await api(`/repos/${REPO}/contents/${STATE_PATH}?ref=${encodeURIComponent(STATE_BRANCH)}`);
  if (res.status === 404) return { win: null };
  if (!res.ok) throw new Error(`GET contents/${STATE_PATH} (ref ${STATE_BRANCH}) -> HTTP ${res.status}`);
  const encoded = res.json?.content ?? "";
  const text = Buffer.from(encoded, "base64").toString("utf8");
  const parsed = parseWindowFile(text);
  if (!parsed.ok) throw new Error(`freeze-window state file unparsable: ${parsed.error} — fix ${STATE_PATH} on ${STATE_BRANCH}`);
  return { win: parsed.window };
}

async function listOpenPrsToMain() {
  const all = await paged(`/repos/${REPO}/pulls?state=open&sort=updated&direction=desc`, (j) => j);
  return all.filter((p) => p.base?.ref === BASE_BRANCH && p.state === "open");
}

/** Sweep: open PRs to main with per-PR gate detection. The list endpoint
 * often returns a null mergeable_state (GitHub computes it lazily per PR,
 * and rule 2 needs a real verdict): fetch the detail when missing. */
async function sweep() {
  const prs = await listOpenPrsToMain();
  const out = [];
  for (const pr of prs) {
    const reviews = await paged(`/repos/${REPO}/pulls/${pr.number}/reviews`, (j) => j);
    let mergeableState = pr.mergeable_state ?? null;
    if (mergeableState === null) {
      const d = await api(`/repos/${REPO}/pulls/${pr.number}`);
      if (d.ok && d.json?.number === pr.number) mergeableState = d.json.mergeable_state ?? null;
    }
    out.push({
      prNumber: pr.number,
      headSha: pr.head?.sha ?? "",
      mergeableState,
      gate: gateFromReviews(reviews, pr.head?.sha ?? ""),
    });
  }
  return out;
}

// ---------------------------------------------------------------- tracking issue

/** Tracking-issue discovery (THI-2661, Security F4): paginated via `paged`
 * like the sweep (MAX_PAGES bound, loud truncation warning) — a single-page
 * read would miss the tracking issue once it ages past 100 open issues and
 * the announce sweep would create a duplicate (split announce signal). Same
 * latent pattern gate-integrity (check-merge-gate.mjs) was hardened against.
 * Newest candidate wins if a duplicate ever exists. Read-only: the caller
 * creates only when this returns null. Exported for tests. */
export async function findTrackingIssue() {
  const issues = await paged(`/repos/${REPO}/issues?state=open`, (j) => j);
  const candidates = issues.filter(
    (i) => !i.pull_request && i.title === TRACKING_TITLE && (i.user?.type === "Bot" || i.user?.login === "github-actions[bot]"),
  );
  return candidates.sort((a, b) => b.number - a.number)[0] ?? null;
}

async function collectMarkers(issue) {
  const fps = new Set();
  const bodyFps = [...(issue.body ?? "").matchAll(FP_MARKER_RE)];
  for (const m of bodyFps) fps.add(m[1]);
  const comments = await paged(`/repos/${REPO}/issues/${issue.number}/comments`, (j) => j);
  for (const c of comments) {
    if (!(c.user?.type === "Bot" || c.user?.login === "github-actions[bot]")) continue;
    for (const m of (c.body ?? "").matchAll(FP_MARKER_RE)) fps.add(m[1]);
  }
  return fps;
}

// ---------------------------------------------------------------- modes

async function verifyPr(n) {
  const res = await api(`/repos/${REPO}/pulls/${n}`);
  if (res.status === 404) {
    console.error(`merge-freeze: PR #${n} not found`);
    process.exit(5);
  }
  if (!res.ok) throw new Error(`GET pulls/${n} -> HTTP ${res.status}`);
  const pr = res.json;
  if (pr.state !== "open" || pr.base?.ref !== BASE_BRANCH) {
    console.error(`merge-freeze: PR #${n} is not an open PR to ${BASE_BRANCH} (state=${pr.state}, base=${pr.base?.ref})`);
    process.exit(5);
  }

  const { win } = await readWindowFile();
  const nowMs = Date.now();
  const ws = windowState(win, nowMs);
  const reviews = await paged(`/repos/${REPO}/pulls/${n}/reviews`, (j) => j);
  const gate = gateFromReviews(reviews, pr.head?.sha ?? "");
  const swept = await sweep();
  const others = swept.filter((s) => s.prNumber !== n && s.gate.active);

  const verdict = classifyPr(n, { pr, gate, gatesOnOtherPrs: others, win, nowMs });
  const enforce = enforcing();
  const exit = enforce ? (verdict.holdReasons.some((r) => r.kind.startsWith("rule1")) ? 1 : verdict.holdReasons.length ? 3 : 0) : 0;

  console.log(renderVerify({ n, pr, win, ws, gate, others, verdict }));
  if (verdict.windowExpired) warnOnce(`freeze-window state file is EXPIRED (until ${win.until}) — close it on branch ${STATE_BRANCH}`);
  if (pr?.mergeable_state == null || pr.mergeable_state === "unknown") {
    // THI-2654 F2: an undetermined rule-2 state must not read as a clean ALLOW.
    warnOnce("rule-2 (BEHIND) state not computed by GitHub yet — re-run until mergeStateStatus is computed before trusting this verdict");
  }
  if (verdict.holdReasons.length && !enforce) {
    for (const r of verdict.holdReasons) warnOnce(r.message);
    console.log(`merge-freeze: advisory HOLD (announce-only mode; enforcement activates post-Security-signoff, THI-2651)`);
  } else if (verdict.holdReasons.length) {
    console.error(`merge-freeze: refusing merge order for PR #${n} (enforcing mode)`);
  } else {
    console.log(`merge-freeze: no hold for PR #${n}`);
  }
  summary(renderVerify({ n, pr, win, ws, gate, others, verdict }));
  process.exit(exit);
}

async function announce(args) {
  const nowIso = new Date().toISOString();
  const { win } = await readWindowFile();
  const nowMs = Date.now();
  const ws = windowState(win, nowMs);
  const swept = await sweep();
  const gates = swept.filter((s) => s.gate.active);
  const behind = swept.filter((s) => s.mergeableState === "behind");
  const enforce = enforcing();

  const fp = stateFingerprint({ win, gates, enforce });
  const body = renderAnnounce({ nowIso, win, ws, gates, behind, openPrs: swept, enforce, fp });
  console.log(body);
  summary(body);

  if (ws.expired) warnOnce(`freeze-window state file is EXPIRED (until ${win.until}) — close it on branch ${STATE_BRANCH}`);
  // THI-2654 F2: undetermined rule-2 states are a signal-quality gap, not a
  // hold — but they must be loud so sweeps re-run rather than read a clean table.
  const undetermined = swept.filter((s) => s.mergeableState == null || s.mergeableState === "unknown");
  if (undetermined.length) {
    warnOnce(`rule-2 (BEHIND) state not computed by GitHub for ${undetermined.length} PR(s): ${undetermined.map((p) => `#${p.prNumber}`).join(", ")} — re-run the announce/sweep until computed`);
  }

  if (args.dryRun) {
    console.log("merge-freeze: dry run — tracking issue untouched");
    return;
  }

  const issue = await findTrackingIssue();
  if (!issue) {
    const created = await api(`/repos/${REPO}/issues`, {
      method: "POST",
      body: JSON.stringify({ title: TRACKING_TITLE, body: `Tracking issue for merge-freeze / gated-PR-first state announcements (THI-2651, ADR 0007 THI-2649). One comment per state transition; read docs/merge-freeze.md first.\n\n${body}` }),
    });
    if (!created.ok) throw new Error(`POST issues -> HTTP ${created.status}`);
    console.log(`merge-freeze: opened tracking issue #${created.json.number}`);
    return;
  }
  const fps = await collectMarkers(issue);
  if (fps.has(fp)) {
    console.log(`merge-freeze: state unchanged since the last announce (fp ${fp.slice(0, 12)}…), no comment posted`);
    return;
  }
  const posted = await api(`/repos/${REPO}/issues/${issue.number}/comments`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
  if (!posted.ok) throw new Error(`POST issues/${issue.number}/comments -> HTTP ${posted.status}`);
  console.log(`merge-freeze: appended state transition to tracking issue #${issue.number}`);
}

// ---------------------------------------------------------------- main

// Exported for direct-run guard parity with check-merge-gate.mjs (imports
// from the test file must not execute the CLI). verifyPr/announce exit via
// process.exit; an operational error maps to exit 2 — fail-closed.
export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`merge-freeze: operational error (bad args): ${e.message}`);
    return 2;
  }
  if (!REPO) {
    console.error("merge-freeze: operational error: GITHUB_REPOSITORY is not set");
    return 2;
  }
  if (!TOKEN) {
    console.error("merge-freeze: operational error: GITHUB_TOKEN is not set");
    return 2;
  }
  try {
    if (args.verifyPr !== null) await verifyPr(args.verifyPr);
    else await announce(args);
    return 0;
  } catch (e) {
    console.error(`merge-freeze: operational error (fail-closed): ${e.message}`);
    return 2;
  }
}

const isDirectRun = process.argv[1]?.endsWith("check-merge-freeze.mjs");
if (isDirectRun) process.exitCode = await main();
