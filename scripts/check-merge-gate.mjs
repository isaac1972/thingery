#!/usr/bin/env node
/**
 * Merge-gate integrity check for the `main` branch (ADR 0007, Decision 2).
 *
 * Point-in-time reads of branch protection cannot prove the 1-review gate was
 * live at every merge: an owner can flip the requirement off, merge, and flip
 * it back, leaving no trace in the current config. This control reconstructs
 * the gate state at each merge instead:
 *
 *   1. Lists PRs merged to `main` in the check window — since the last
 *      successful run of this workflow (state fallback: last 24h).
 *   2. Counts approvals that were valid at merge time per PR: state APPROVED,
 *      submitted at or before merge time, not superseded by that reviewer's
 *      later review, and attached to the merged head commit (bot approvals
 *      submitted after HEAD_COVERAGE_EFFECTIVE_MS instead require a
 *      body-pinned merged head — see 6).
 *   3. Reads branch protection on `main` and compares it to the ADR 0007
 *      baseline: required_approving_review_count = 1, dismiss_stale_reviews,
 *      require_last_push_approval, enforce_admins — all enabled.
 *   4. Reports zero-valid-approval merges and baseline drift on a dedicated
 *      tracking issue ("Merge-gate integrity alerts"), deduplicated per PR
 *      and per drift fingerprint so repeated runs never double-report.
 *   5. Since ADR 0007 Decision 7 (THI-1641, effective 2026-11-27T00:00:00Z):
 *      a counted `thingery-review-machine` approval must cite the verdict on the
 *      review issue (`Verdict: THI-<n> @ <ISO-8601 UTC>`), the cited
 *      timestamp must not postdate the approval, and every citation in the
 *      body must be parsable (kind `malformed` otherwise — THI-1646 F1: a
 *      regex-valid but unparsable timestamp must never crash the scan).
 *      Violations are reported on the same tracking issue with their own
 *      dedup marker. GitHub-side only: whether the cited verdict actually
 *      exists on the review tracker is an agent-audit control (Decision 7),
 *      not a check this script can make.
 *   6. Since THI-1989 (head coverage, ADR 0007 Decision 7, effective
 *      HEAD_COVERAGE_EFFECTIVE_MS): a post-effective bot approval counts
 *      only when its body pins the merged head (`Head <sha> pinned.`) —
 *      GitHub's `commit_id` is re-anchored on head movement and the
 *      staleness machinery keys on PR-diff change, so a base-sync push can
 *      move the merged head past every approved commit without a dismissal
 *      (the #450 blind spot; commit_id cannot prove which commit was
 *      approved). Independently, the merged head must be covered by the
 *      union of body-pinned SHAs over ALL pre-merge decisional bot reviews
 *      (existential, not latest-per-reviewer); otherwise a finding is
 *      reported — `uncovered` (approvals pin other SHAs) or `unpinned`
 *      (a post-effective bot approval with no parsable pin; fail-closed).
 *      Head-coverage findings get their own alert section and dedup marker
 *      (`gate-head-coverage pr=<n>`), and a flagged PR is suppressed from
 *      the zero-valid-approval table (one alert per PR — Security-confirmed;
 *      PRs with no bot reviews at all still land in that table).
 *   7. Rule v2 (THI-2394, watermark-gated): semantics mirrored from platform
 *      `scripts/approval-validity.mjs` (THI-2318, PRs #379/#380/#381,
 *      Security sign-off THI-2328) — re-implemented here on purpose; the
 *      repos are separate and nothing imports across them. For merges at or
 *      after RULE_V2_SINCE a counted approval — bot AND human — additionally
 *      requires S1 freshness (`submitted_at` >= the earliest check-run
 *      timestamp on the recorded head — server-side push evidence; the API
 *      exposes `started_at`, see earliestCheckRunAt — commit
 *      dates are forgeable, GraphQL pushedDate is null in practice, and the
 *      2026-12-01 incident dropped push/timeline events for 3 of 5 pushes;
 *      no check runs on the head => unverifiable => refuse), and bot
 *      approvals keep the THI-1989 body-pin requirement under the
 *      maximal-hex-token matcher (a 12–40 hex token case-insensitively
 *      prefixing the head). The incident shape (2026-12-01: GitHub repainted
 *      existing reviews' commit_id onto rewritten heads while preserving
 *      submitted_at — thingery#461/#485/#488) refuses under S1 even though
 *      the repainted commit_id matches the merged head. A desync finding
 *      (S0-equivalent, mirrors the platform exit-7 guard as a detector
 *      finding, marker `gate-desync pr=<n>`) flags merges whose merge
 *      commit's second parent differs from the PR's recorded head.sha — the
 *      pull-ref staleness signature. ACTIVATED (THI-3078 gated flip,
 *      2026-12-06; trigger incident THI-3057, public #556): merges AT/AFTER
 *      RULE_V2_SINCE (2026-12-06T12:00:00Z — the same declared instant as
 *      platform's activation, THI-3071) are judged by the v2 rules; merges
 *      BEFORE it keep the v1 verdict they ran under (retro-flagging them
 *      would be false positives). The flip was gated: Security review +
 *      CEO sign-off recorded on the change PR, per the THI-2318 step-4
 *      sequence and ADR 0007's activation amendment.
 *   8. `--verify-pr <n>` (THI-2394): single-PR pre-merge coverage verdict —
 *      the mechanical pre-merge step of the public raw-merge SOP (ADR 0007;
 *      THI-2385 scope ruling: on the public repo the sanctioned path is
 *      branch protection + pre-merge coverage verification, raw `gh pr
 *      merge` included). S0 guard first: the branch ref must agree with the
 *      PR head ref (exit 7 otherwise — the THI-2318 stale-pull-ref
 *      signature; never merge through a stale sha). Coverage at the live
 *      branch tip is proven when at least one reviewer's latest decisional
 *      approval satisfies the validity rules — v2 (ACTIVATED 2026-12-06,
 *      THI-3078: the production default; `--rule-v2-since` may only move
 *      the boundary EARLIER, for drills): S1 freshness plus a body pin
 *      at the tip (bots: pin mandatory — commit_id is never consulted on
 *      the bot path) or, for human approvals, commit_id == tip ("approval
 *      postdating the last push with commit_id == live head", the THI-2385
 *      coaching rule). Exit 0 = coverage proven; nonzero refuses with the
 *      failed check and observed values per reviewer. This is not a CI
 *      check: branch protection owns CI and identity; this verifies approval
 *      COVERAGE at the exact head about to merge. mergeStateStatus CLEAN and
 *      the displayed commit_id are not coverage proof (THI-2385).
 *
 *   9. Reviewer-identity retirement + grandfather (THI-2774, ADR 0007
 *      amendment 2026-12-04): `thingery-review-bot` is retired (mailbox
 *      unrecoverable, PAT unrotatable). Retrospective reconstruction only —
 *      the merged-PR scan below — judges a retired-identity approval by the
 *      rule live at merge time: it counts for merges before RETIRED_SINCE
 *      (2026-12-04T20:10:14Z, the #522 cutover instant) under the normal
 *      watermarks, and counts as nothing at/after that instant, where its
 *      appearance is itself an anomaly (citation-family finding kind
 *      `retired-identity`). Open-PR paths (`--verify-pr`, item 8) never
 *      grandfather — a retired identity never satisfies a live gate. The
 *      retired set lives only in this file; the gate/freeze ACTIVE sets stay
 *      byte-identical (check-merge-freeze.mjs untouched).
 *
 * Uses only the workflow's built-in GITHUB_TOKEN — no secrets, no PATs.
 *
 * Usage:
 *   node scripts/check-merge-gate.mjs [--from ISO --to ISO] [--dry-run]
 *       [--fail-on-findings] [--verbose]
 *   node scripts/check-merge-gate.mjs --verify-pr <n> [--rule-v2-since ISO]
 *       [--verbose]
 *
 * Exit codes: 0 ok (findings delivered or none, or --verify-pr coverage
 * proven), 1 findings found with --fail-on-findings, 2 operational error
 * (bad args, API failure), and for --verify-pr: 3 no valid coverage, 5 PR
 * not open or not to main, 7 S0 desync (branch ref vs pull ref).
 */

import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const REPO = process.env.GITHUB_REPOSITORY ?? "";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const BASE_BRANCH = "main";
const WORKFLOW_FILE = "gate-integrity.yml";
const TRACKING_TITLE = "Merge-gate integrity alerts";
const OVERLAP_MS = 10 * 60 * 1000; // re-scan margin between consecutive runs
const FALLBACK_WINDOW_H = 24; // used when no prior successful run exists
const MAX_PAGES = 20;
const BOT_LOGINS = new Set(["github-actions[bot]"]);

// ADR 0007, Decision 7 (THI-1641): bot approvals submitted at or after this
// time must cite the verdict on the review issue; the cited timestamp must
// not postdate the approval. Earlier approvals are grandfathered. Keep in
// sync with the effective time written in docs/adr/0007-merge-gate-review-bot.md
// (Decision 7).
const VERDICT_CITATION_EFFECTIVE_MS = Date.parse("2026-11-27T00:00:00Z");
const BOT_REVIEWER_LOGINS = new Set(["thingery-review-machine", "thingery-review-bot[bot]"]);
const VERDICT_CITATION_RE = /verdict\s*:\s*THI-(\d+)\s*@\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/gi;

// THI-2774 (ADR 0007 amendment 2026-12-04): reviewer-identity retirement +
// historical-approval grandfather. `thingery-review-bot` is RETIRED (mailbox
// unrecoverable, PAT unrotatable — THI-2214): it left the ACTIVE reviewer set
// above with #522 (merged RETIRED_SINCE). Judged by the rule live at merge
// time (HEAD_COVERAGE / RULE_V2 precedent): for merges BEFORE the retirement
// instant, approvals by a retired login count exactly as they counted when the
// merge landed, under their own watermarks (bot-path body pin per
// submitted_at vs HEAD_COVERAGE_EFFECTIVE_MS; citations per
// VERDICT_CITATION_EFFECTIVE_MS). Grandfathered counting exists ONLY in this
// retrospective detector — the pre-merge paths (--verify-pr, open PRs) never
// grandfather: an approval by a retired identity never satisfies a live gate.
// For merges at/after RETIRED_SINCE a retired login counts as nothing, and
// such an approval is itself an anomaly (verdictCitationViolation kind
// "retired-identity"). The inert `thingery-review-bot[bot]` App entry
// (exact-match, THI-449) is a different identity and stays in the active set;
// check-merge-freeze.mjs keeps the same active set byte-identically — the
// retired set lives only in this file.
export const RETIRED_REVIEWER_LOGINS = new Set(["thingery-review-bot"]);
export const RETIRED_SINCE = "2026-12-04T20:10:14Z";
export const RETIRED_SINCE_MS = Date.parse(RETIRED_SINCE);

// Pinned verdict-citation exemptions, keyed by PR number. THI-2608
// adjudication (2026-12-04): the thingery-review-machine approval on #522
// (review id 6196036052, submitted 2026-12-04T20:08:33Z) cites its verdict in
// prose ("verdict of record in THI-2608, comment createdAt
// 2026-12-04T16:13:31.885Z") but not the canonical `Verdict: THI-<n> @ <ISO>`
// line. Substance is verified — the verdict exists on THI-2608 and precedes
// the approval (independently confirmed by DevOps pre-merge verification and
// Security) — and reviews are immutable, so the informational flag is
// permanently unfixable on that PR. This is NOT a regex loosening: the strict
// VERDICT_CITATION_RE is what catches racing/fabricated approvals, so it
// stays untouched; a review is exempt only when BOTH the PR number and the
// review id match the pinned entry.
const VERDICT_CITATION_EXEMPT = new Map([
  [522, { reviewId: 6196036052, reason: "THI-2608 adjudication 2026-12-04: citation substance verified; prose form; reviews immutable" }],
]);

/** Is `login` on the decisional mechanical-reviewer path for a merge at
 * `mergedMs`? Active set always; a retired login only for a PROVEN pre-as-of
 * merge (mergedMs a valid timestamp strictly before RETIRED_SINCE_MS).
 * Unknown merge times (null/undefined/NaN) fail closed: no grandfather. */
export function isDecisionalReviewer(login, mergedMs = null) {
  if (BOT_REVIEWER_LOGINS.has(login)) return true;
  return (
    RETIRED_REVIEWER_LOGINS.has(login) &&
    mergedMs != null &&
    !Number.isNaN(mergedMs) &&
    mergedMs < RETIRED_SINCE_MS
  );
}

// ADR 0007, Decision 7 (THI-1989, head coverage): bot approvals submitted at
// or after this time are valid only when their body pins the merged head, and
// merged heads must be covered by approval body pins. Earlier approvals are
// grandfathered (THI-1646 F3 pattern: inclusive UTC-midnight boundary on the
// ship day; the constant is the head-coverage PR's merge time rounded to that
// boundary — nothing merges to main between it and the actual merge).
export const HEAD_COVERAGE_EFFECTIVE_MS = Date.parse("2026-11-29T00:00:00Z");

// Rule v2 activation boundary (THI-2394, mirrored from platform
// scripts/approval-validity.mjs). ACTIVATED (THI-3078 gated flip,
// 2026-12-06; trigger incident THI-3057 — public #556, 2026-12-06Z: a
// commit-id repaint accepted under v1 by the platform driver, where S2
// alone would have refused; outcome benign). RULE_V2_SINCE is the DECLARED
// instant 2026-12-06T12:00:00Z — the same instant the platform flip
// (THI-3071, platform PR #448) declared, fixed at this flip PR's authoring
// time: shortly after its planned merge and before the instant itself, so
// no v1-run merge is retro-judged (the exact merge instant is unknowable
// pre-merge and a branch-push instant would retro-flag v1-run merges in
// the sign-off window — both rejected). Merges were held while this gated
// PR was open (gated-PR-first merge order, ADR 0007), so no merge can land
// between the instant and this flip. One activation instant across both
// repos — already Security-reviewed and CEO-signed on the platform change.
// Merges before the instant keep the v1 verdict they ran under (retro-
// flagging them would be false positives). The retrospective detector
// reads ONLY this constant — no env override, so a drill can never
// retro-flag history (--verify-pr takes --rule-v2-since for drills; it is
// clamped strengthen-only in main()).
export const RULE_V2_SINCE = "2026-12-06T12:00:00Z";
export const RULE_V2_SINCE_MS = RULE_V2_SINCE === null ? null : Date.parse(RULE_V2_SINCE);

// THI-1989 B1 pin extraction. Canonical form first: the review helper emits
// exactly one `Head <sha> pinned.` line (kept in sync with that emission).
// Loose fallback covers legacy THI-957-style bodies: a case-insensitive
// `head` token, optional backticks/punctuation (bounded gap), then a 7–40
// LOWERCASE-hex SHA. Boundaries reject word look-alikes (`ahead`, `header`)
// and hex runs longer than 40 chars (no partial match); the lowercase class
// rejects uppercase look-alikes. `[Hh][Ee][Aa][Dd]` keeps the SHA class
// case-sensitive despite the case-insensitive token.
const CANONICAL_PIN_RE = /^Head ([0-9a-f]{7,40}) pinned\.$/gm;
const LOOSE_PIN_RE = /(?<![A-Za-z0-9])[Hh][Ee][Aa][Dd](?![A-Za-z])[^A-Za-z0-9]{1,8}([0-9a-f]{7,40})(?![0-9a-f])/g;

// ADR 0007, Decision 2 + unchanged strict settings.
const BASELINE = {
  "required_pull_request_reviews.required_approving_review_count": 1,
  "required_pull_request_reviews.dismiss_stale_reviews": true,
  "required_pull_request_reviews.require_last_push_approval": true,
  "enforce_admins.enabled": true,
};

// ---------------------------------------------------------------- CLI args

function parseArgs(argv) {
  const args = {
    from: null,
    to: null,
    dryRun: false,
    failOnFindings: false,
    verbose: false,
    verifyPr: null,
    ruleV2Since: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--from") args.from = requireIso(argv[++i], a);
    else if (a === "--to") args.to = requireIso(argv[++i], a);
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--fail-on-findings") args.failOnFindings = true;
    else if (a === "--verbose") args.verbose = true;
    else if (a === "--verify-pr") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`--verify-pr needs a PR number, got: ${argv[i]}`);
      args.verifyPr = n;
    } else if (a === "--rule-v2-since") args.ruleV2Since = requireIso(argv[++i], a);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (args.verifyPr !== null && (args.from || args.to || args.dryRun)) {
    throw new Error("--verify-pr is a single-PR mode: it takes no --from/--to/--dry-run");
  }
  if (args.to && !args.from) throw new Error("--to requires --from");
  if (process.env.DRY_RUN === "true" || process.env.DRY_RUN === "1") args.dryRun = true;
  if (!args.from && process.env.GATE_FROM) args.from = requireIso(process.env.GATE_FROM, "--from");
  if (!args.to && process.env.GATE_TO) args.to = requireIso(process.env.GATE_TO, "--to");
  if (args.from && args.to && Date.parse(args.from) >= Date.parse(args.to)) {
    throw new Error("--from must be earlier than --to");
  }
  return args;
}

function requireIso(value, flag) {
  const t = Date.parse(value ?? "");
  if (Number.isNaN(t)) throw new Error(`${flag} needs an ISO 8601 timestamp, got: ${value}`);
  return new Date(t).toISOString();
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
    // A 200 with a malformed body is an operational error, not an empty
    // list: treating it as empty would fabricate "no findings" instead of
    // failing the run.
    if (!Array.isArray(items)) throw new Error(`GET ${path} -> malformed page body (expected an array)`);
    if (!items.length) return out;
    out.push(...items);
    if (items.length < 100) return out;
  }
  console.error(
    `gate-integrity: warning: GET ${path} truncated at MAX_PAGES=${MAX_PAGES} (${out.length} items) — results may be incomplete`,
  );
  return out;
}

// ---------------------------------------------------------------- window

/** Incremental window: since the last successful run of this workflow
 * (minus a re-scan margin); fallback: last FALLBACK_WINDOW_H hours. */
async function resolveWindow(explicitFrom, explicitTo) {
  if (explicitFrom) return { from: explicitFrom, to: explicitTo ?? new Date().toISOString(), source: "explicit" };
  let from = null;
  const res = await api(`/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/runs?status=success&per_page=1`);
  if (res.ok && res.json?.workflow_runs?.length) {
    const started = res.json.workflow_runs[0].run_started_at ?? res.json.workflow_runs[0].created_at;
    const t = Date.parse(started);
    if (!Number.isNaN(t)) from = new Date(t - OVERLAP_MS).toISOString();
  }
  if (!from) from = new Date(Date.now() - FALLBACK_WINDOW_H * 3600 * 1000).toISOString();
  return { from, to: new Date().toISOString(), source: "incremental" };
}

// ---------------------------------------------------------------- merged PRs

async function listMergedPRs(fromMs, toMs) {
  const out = [];
  let truncated = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await api(`/repos/${REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`GET pulls -> HTTP ${res.status}`);
    // A 200 with a malformed body is an operational error, not an empty list.
    if (!Array.isArray(res.json)) throw new Error("GET pulls -> malformed page body (expected an array)");
    const batch = res.json;
    if (!batch.length) break;
    for (const pr of batch) {
      const merged = pr.merged_at ? Date.parse(pr.merged_at) : NaN;
      if (!Number.isNaN(merged) && merged >= fromMs && merged <= toMs && pr.base?.ref === BASE_BRANCH) out.push(pr);
    }
    // merged_at <= updated_at always holds for merged PRs, so once a whole
    // page is older than the window start, everything further is too.
    const allOld = batch.every((pr) => !pr.updated_at || Date.parse(pr.updated_at) < fromMs);
    if (allOld) break;
    if (page === MAX_PAGES) truncated = true;
  }
  if (truncated) {
    console.error(
      `gate-integrity: warning: pull list truncated at MAX_PAGES=${MAX_PAGES} (${out.length} PRs in window) — results may be incomplete`,
    );
  }
  return out;
}

/** Latest decisional review per reviewer (PENDING/COMMENTED are transparent;
 * decisions are APPROVED / CHANGES_REQUESTED / DISMISSED). `cutoffMs` drops
 * reviews submitted after it (the detector's merge-time cutoff); null keeps
 * everything (--verify-pr has no merge time yet). Ties keep the FIRST-seen
 * review (`prev.submitted_at <= t` strictly-later wins, equal timestamps keep
 * the earlier entry) — preserved byte-identically from the pre-v2 loop so v1
 * verdicts cannot shift. Reviews with unparsable submitted_at pass this
 * selection and fail closed later in the counting rules (THI-2003 pattern). */
export function latestDecisional(reviews, cutoffMs = null) {
  const latest = new Map();
  for (const r of reviews ?? []) {
    if (!r.user?.login || !r.submitted_at) continue;
    if (r.state === "PENDING" || r.state === "COMMENTED") continue;
    const t = Date.parse(r.submitted_at);
    if (cutoffMs !== null && t > cutoffMs) continue;
    const prev = latest.get(r.user.login);
    if (!prev || Date.parse(prev.submitted_at) <= t) latest.set(r.user.login, r);
  }
  return latest;
}

/** Approvals valid at merge time: per reviewer, their latest pre-merge
 * decisional review (COMMENTED/PENDING are transparent) counts only if it
 * satisfies the attachment rule — see validApprovals/approvalCounts. */
async function countValidApprovals(pr, mergedMs) {
  const reviews = await paged(`/repos/${REPO}/pulls/${pr.number}/reviews`, (j) => j);
  // v2 needs the push evidence on the recorded head (S1); v1 windows skip the
  // extra read (pre-watermark merges were gated by v1).
  const v2Active = RULE_V2_SINCE_MS !== null && mergedMs >= RULE_V2_SINCE_MS;
  const checkRuns = v2Active
    ? await paged(`/repos/${REPO}/commits/${pr.head?.sha}/check-runs`, (j) => j.check_runs)
    : null;
  return validApprovals(pr, mergedMs, reviews, checkRuns);
}

/** Pure core of countValidApprovals (testability, verdictCitationViolation
 * pattern): the latest-per-reviewer selection over an already-fetched review
 * list, filtered by the attachment rule. Rule v2 (mergedMs >= v2SinceMs;
 * default RULE_V2_SINCE_MS, null until the gated activation): S1 freshness
 * plus S2/body-pin-or-attachment per v2ApprovalVerdict — mirrored from
 * platform rule v2 (THI-2318); `checkRuns` is the check runs observed on
 * pr.head.sha (S1 evidence; pass [] only alongside a null watermark).
 * Pre-watermark merges keep the v1 rule — they were gated by v1 and
 * retro-flagging them would be false positives. */
export function validApprovals(pr, mergedMs, reviews, checkRuns = null, v2SinceMs = RULE_V2_SINCE_MS) {
  const latest = latestDecisional(reviews, mergedMs);
  const v2Active = v2SinceMs !== null && mergedMs >= v2SinceMs;
  return [...latest.values()].filter((r) =>
    v2Active
      ? v2ApprovalVerdict(r, { tip: pr.head?.sha ?? null, checkRuns: checkRuns ?? [] }).ok
      : approvalCounts(r, pr, mergedMs),
  );
}

/** Attachment rule for a latest-per-reviewer approval. Bot approvals
 * submitted at or after HEAD_COVERAGE_EFFECTIVE_MS (THI-1989): GitHub's
 * `commit_id` is no longer consulted — it is re-anchored by GitHub on head
 * movement, so it cannot prove which commit was approved; the approval
 * counts only when its body pins the merged head (pinnedHeadShas), keeping
 * the valid-approval stat in agreement with head coverage. Non-bot reviewers
 * and pre-effective approvals keep the legacy rule: counts when attached to
 * the merged head commit (or when commit_id/head is unknown). A bot review
 * whose submitted_at is unparsable counts never (THI-2003, fail-closed):
 * pre-effective grandfathering cannot be proven, so it must not fall through
 * to the legacy commit_id rule — the last commit_id read on the bot path. */
function approvalCounts(review, pr, mergedMs) {
  if (review.state !== "APPROVED") return false;
  const login = review.user?.login ?? "";
  const isBot = isDecisionalReviewer(login, mergedMs);
  // THI-2774: a retired identity counts only for proven pre-as-of merges;
  // post-as-of (or unknown merge time) it counts as NOTHING — it must never
  // fall through to the human commit_id rule below.
  if (!isBot && RETIRED_REVIEWER_LOGINS.has(login)) return false;
  const submittedMs = Date.parse(review.submitted_at ?? "");
  if (isBot) {
    if (Number.isNaN(submittedMs)) return false; // THI-2003: fail closed, never commit_id
    if (submittedMs >= HEAD_COVERAGE_EFFECTIVE_MS) {
      const head = pr.head?.sha?.toLowerCase();
      return !!head && pinnedHeadShas(review.body ?? "").has(head);
    }
  }
  return !review.commit_id || !pr.head?.sha || review.commit_id === pr.head.sha;
}

/** THI-1989 B1: pinned head SHAs declared by a review body. Anchored first on
 * the exact canonical `Head <sha> pinned.` line — helper emission is
 * canonical (exactly one such line), so canonical hits are authoritative and
 * the rest of the body is not scanned. Loose fallback: legacy THI-957-style
 * bodies (see LOOSE_PIN_RE). Returns the normalized set: lowercase, deduped;
 * empty for bodies with no parsable pin. */
export function pinnedHeadShas(body) {
  const text = body ?? "";
  const out = new Set();
  const canonical = [...text.matchAll(CANONICAL_PIN_RE)];
  if (canonical.length) {
    for (const m of canonical) out.add(m[1].toLowerCase());
    return out;
  }
  for (const m of text.matchAll(LOOSE_PIN_RE)) out.add(m[1].toLowerCase());
  return out;
}

// ---------------------------------------------------------------- rule v2
// Semantics mirrored from platform scripts/approval-validity.mjs (THI-2318,
// PRs #379/#380/#381; Security sign-off THI-2328). Re-implemented, not
// imported: separate repos by design (THI-2394), so any semantic change on
// platform must be mirrored here in the same gated change, and vice versa.

const HEX_TOKEN_RE = /[0-9a-fA-F]+/g;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/** True iff `sha` is a full 40-hex SHA. */
export const isFullSha = (sha) => FULL_SHA_RE.test(sha ?? "");

/** S2 — does `body` carry a hex token of 12–40 chars that is a
 * case-insensitive prefix of `tip`? (40 chars = exact equality.) Tokens are
 * maximal runs of hex characters: a 12-hex fragment embedded in a longer
 * token (e.g. a 64-hex tree hash) is not on a token boundary and never
 * counts; tokens longer than 40 hex chars are excluded entirely. The
 * reviewer helper's canonical `Head <sha> pinned.` line carries a full
 * 40-hex token, so existing helper-emitted pins satisfy this matcher. */
export function bodyPinsHead(body, tip) {
  if (typeof body !== "string" || !isFullSha(tip)) return false;
  const t = tip.toLowerCase();
  for (const m of body.matchAll(HEX_TOKEN_RE)) {
    const tok = m[0];
    if (tok.length >= 12 && tok.length <= 40 && t.startsWith(tok.toLowerCase())) return true;
  }
  return false;
}

/** S1 evidence — earliest server-side timestamp (ISO) among check runs with
 * head_sha == tip, or null when no runs exist on the tip (unverifiable —
 * callers must refuse). Check runs are server-created on push, so their
 * earliest timestamp lower-bounds the tip's arrival. Field note (recorded
 * divergence from platform's literal implementation, THI-2394): the REST
 * check-runs API exposes `started_at`, NOT `created_at` — platform's
 * earliestCheckRunAt reads `created_at` (matched by its fixtures, never by
 * the live API), which would make S1 unverifiable for every approval; this
 * mirror prefers `created_at` and falls back to `started_at`, preserving
 * platform's semantics against the real API. `started_at` >= push time, so
 * the lower-bound property holds. Rejected primitives, with THI-2318
 * evidence: GraphQL pushedDate — null on every probe; PR timeline events /
 * repo PushEvents — dropped for 3 of 5 incident pushes; commit
 * author/committer dates — forgeable (THI-1856 precedent); review
 * commit_id — repaintable (the incident itself). Runs without a parsable
 * timestamp are ignored; if none parsable remains, the tip is unverifiable
 * like the empty case. */
export function earliestCheckRunAt(checkRuns, tip) {
  if (!isFullSha(tip)) return null;
  const t = tip.toLowerCase();
  let earliestMs = null;
  for (const r of checkRuns ?? []) {
    if ((r?.head_sha ?? "").toLowerCase() !== t) continue;
    const ms = Date.parse(r?.created_at ?? r?.started_at ?? "");
    if (Number.isNaN(ms)) continue;
    if (earliestMs === null || ms < earliestMs) earliestMs = ms;
  }
  return earliestMs === null ? null : new Date(earliestMs).toISOString().replace(/\.000Z$/, "Z");
}

/** Rule v2 verdict for one review against `tip` — the recorded merged head
 * in the retrospective detector, the live branch-ref tip in --verify-pr.
 * ONE function serves both call sites so the rules cannot drift. Validity:
 *   state APPROVED; S1 freshness — submitted_at >= earliestCheckRunAt on the
 *   tip (bot AND human; no runs on the tip => unverifiable => refuse);
 *   S2 body pin — bot approvals must body-pin the tip (maximal-hex-token
 *   matcher; THI-1989's requirement, upgraded grammar; commit_id is never
 *   consulted on the bot path — THI-2003);
 *   attachment — human approvals additionally accept commit_id == tip
 *   ("approval postdating the last push with commit_id == live head", the
 *   THI-2385 coaching rule); a body pin plus S1 verifies without commit_id,
 *   which is corroborating only (repaintable, the incident).
 * Every failure names the failed check and the observed values; callers
 * print `failures` verbatim per reviewer. */
export function v2ApprovalVerdict(review, { tip, checkRuns = null, mergedMs = null }) {
  const failures = [];
  const login = review?.user?.login ?? "(none)";
  const submitted = review?.submitted_at ?? "(none)";
  const tipShort = isFullSha(tip) ? tip.slice(0, 12) : String(tip ?? "(none)");
  const cid = review?.commit_id ? String(review.commit_id) : "(none)";

  if (review?.state !== "APPROVED") failures.push(`state=${review?.state ?? "(none)"} is not APPROVED`);

  // S1 — freshness against server-side push evidence (bot AND human).
  const earliest = earliestCheckRunAt(checkRuns, tip);
  if (earliest === null) {
    failures.push(
      `S1 unverifiable: no check runs on head ${tipShort} — no server-side push evidence for this tip (sync the branch with ${BASE_BRANCH} so CI covers the exact head, then request fresh review)`,
    );
  } else {
    const subMs = Date.parse(review?.submitted_at ?? "");
    if (Number.isNaN(subMs)) {
      failures.push(`S1 unverifiable: review submitted_at missing/unparsable (${submitted})`);
    } else if (subMs < Date.parse(earliest)) {
      failures.push(
        `S1 stale: submitted ${submitted} predates the earliest check run on head ${tipShort} (${earliest}) — approval predates the tip`,
      );
    }
  }

  // Retired identities (THI-2774, scoped by merge time at the THI-3078
  // activation — the flip note recorded below-activation, now satisfied):
  // at/after RETIRED_SINCE (inclusive) — or with no merge time at all, the
  // open-PR posture (verify-pr) — a retired identity counts as NOTHING and
  // must never fall through to the human commit_id path. Proven pre-as-of
  // merges (retrospective scan, pre-watermark drill) take the bot pin path.
  if (RETIRED_REVIEWER_LOGINS.has(login) && !isDecisionalReviewer(login, mergedMs)) {
    failures.push(
      `retired identity: ${login} approvals count as nothing at/after RETIRED_SINCE (THI-2774) — coverage must come from the active reviewer set`,
    );
    return { ok: false, failures };
  }
  const isBot = isDecisionalReviewer(login, mergedMs);
  if (isBot) {
    // S2 — bot body pin (repaint-proof; commit_id never decides the bot path).
    if (!bodyPinsHead(review?.body, tip)) {
      failures.push(`S2 unpinned: bot review body carries no 12–40 hex token that prefixes head ${tipShort}`);
    }
  } else {
    const pinned = bodyPinsHead(review?.body, tip);
    const cidMatch = !!tip && isFullSha(tip) && review?.commit_id === tip;
    if (!pinned && !cidMatch) {
      failures.push(
        `attachment: review neither body-pins head ${tipShort} nor carries commit_id == head (commit_id ${cid.slice(0, 12)})`,
      );
    }
  }

  return { ok: failures.length === 0, failures };
}

/** S0-equivalent detector finding (THI-2394): mirrors the platform exit-7
 * guard as a retrospective finding. Post-merge the branch may be deleted, so
 * there is no branch truth left to compare; the detector instead compares
 * the PR's recorded head.sha (the pulls-API view at merge time) with the
 * merge commit's second parent — the branch tip that actually entered
 * `main`. A disagreement is the desync signature: the pull ref went stale
 * (dropped for 3 of 5 THI-2318 incident pushes) and the merge shipped an
 * input the PR's reviews may never have covered. Returns null when the merge
 * shape cannot carry the comparison (no merge commit, or != 2 parents — the
 * public SOP is `gh pr merge --merge`, so squash/rebase merges are out of
 * scope here) or when the SHAs agree. */
export function desyncFinding(pr, mergeCommit) {
  if (!pr?.merged_at) return null;
  const parents = mergeCommit?.parents;
  if (!Array.isArray(parents) || parents.length !== 2) return null;
  const recorded = pr.head?.sha;
  const mergedTip = parents[1]?.sha;
  if (!isFullSha(recorded) || !isFullSha(mergedTip)) return null;
  if (recorded.toLowerCase() === mergedTip.toLowerCase()) return null;
  return { kind: "desync", recorded, mergedTip };
}

/** THI-1989 B2: head-coverage check for a merged PR. Applicable to merged PRs
 * with merged_at >= HEAD_COVERAGE_EFFECTIVE_MS (inclusive; earlier merges are
 * grandfathered → null). Coverage is existential over ALL pre-merge decisional
 * bot reviews (state APPROVED, submitted_at <= merged_at) in `botReviews` —
 * not just each reviewer's latest: covered iff pr.head.sha ∈ ∪ pinnedHeadShas
 * of those bodies → null. Otherwise a finding: kind `uncovered` (approvals
 * exist and pin other SHAs — the #450 signature) or `unpinned` (no approved
 * body has a parsable pin at all — fail-closed, evidence chain broken).
 * Returns null when the check does not apply: not merged, pre-effective, no
 * merged head SHA, or no qualifying bot approvals (PRs with no bot reviews
 * are the zero-valid-approval detector's job, not this one). Non-bot reviews
 * never provide coverage even when passed in. */
export function headCoverageViolation(pr, botReviews, v2 = false) {
  const mergedMs = Date.parse(pr?.merged_at ?? "");
  if (Number.isNaN(mergedMs) || mergedMs < HEAD_COVERAGE_EFFECTIVE_MS) return null;
  const head = pr.head?.sha?.toLowerCase();
  if (!head) return null;
  const approved = (botReviews ?? []).filter((r) => {
    // THI-2774: decisional by the rule live at merge time — active logins
    // always, retired logins for pre-as-of merges only.
    if (!r || !isDecisionalReviewer(r.user?.login ?? "", mergedMs)) return false;
    if (r.state !== "APPROVED") return false;
    const t = Date.parse(r.submitted_at ?? "");
    return !Number.isNaN(t) && t <= mergedMs;
  });
  if (!approved.length) return null;
  const pinned = new Set();
  for (const r of approved) {
    for (const sha of pinnedHeadShas(r.body ?? "")) pinned.add(sha);
  }
  if (pinned.has(head)) return null;
  // Rule v2 window (v2 = true): a body pin in the v2 grammar (12–40 hex
  // token prefixing the head, no `head` keyword) also proves coverage —
  // without this, a v2-counted approval would still be reported `uncovered`
  // by the v1-grammar extraction, contradicting the valid-approval stat.
  if (v2 && approved.some((r) => bodyPinsHead(r.body ?? "", head))) return null;
  return {
    kind: pinned.size ? "uncovered" : "unpinned",
    number: pr.number,
    head,
    pinned: [...pinned].sort(),
  };
}

/** ADR 0007, Decision 7 (THI-1641): a counted bot approval is valid only if it
 * cites the verdict on the review issue and the cited verdict timestamp does
 * not postdate the approval. Returns null when the check does not apply (not a
 * bot review, not APPROVED, submitted before the Decision-7 effective time) or
 * when at least one citation is parsable and correctly ordered; otherwise
 * returns a finding descriptor with kind `missing` (no citation in the body),
 * `malformed` (citation matches the pattern but its timestamp is unparsable —
 * reported with the raw captured string; never normalized, never a crash:
 * THI-1646 F1), or `postdates` (parsable citation newer than the approval).
 * Every citation in the body is scanned: one bad line does not defeat a
 * well-formed citation elsewhere. GitHub-side only: whether the cited verdict
 * actually exists on the review tracker is an agent-audit control, not
 * checkable here.
 *
 * THI-2774: `mergedMs` (the PR's merge instant) scopes the decisional set —
 * retired-identity approvals are decisional only for pre-as-of merges (they
 * then go through the SAME citation rules). For merges at/after RETIRED_SINCE
 * a retired-identity approval counts as nothing AND is itself an anomaly:
 * this function reports it as kind `retired-identity`, naming the retired
 * login, so a post-as-of approval by a retired credential can never be
 * silent. `mergedMs` null/NaN (no merge context, e.g. open-PR paths) never
 * grandfathers — retired logins yield the retired-identity finding only when
 * the merge instant is known and at/after RETIRED_SINCE. */

/** THI-2608 adjudication: true only when BOTH the PR number and the review id
 * match the pinned VERDICT_CITATION_EXEMPT entry. A different review on #522,
 * or the same review id on a different PR, stays subject to the citation
 * check — the pin exempts exactly one (pr, review) pair, nothing more. */
export function verdictCitationExempt(prNumber, review) {
  const pin = VERDICT_CITATION_EXEMPT.get(prNumber);
  return pin !== undefined && pin.reviewId === review?.id;
}

export function verdictCitationViolation(review, mergedMs = null) {
  if (!review || review.state !== "APPROVED") return null;
  const login = review.user?.login ?? "";
  if (
    RETIRED_REVIEWER_LOGINS.has(login) &&
    mergedMs != null &&
    !Number.isNaN(mergedMs) &&
    mergedMs >= RETIRED_SINCE_MS
  ) {
    return { kind: "retired-identity", submitted: review.submitted_at, login };
  }
  if (!isDecisionalReviewer(login, mergedMs)) return null;
  const submittedMs = Date.parse(review.submitted_at ?? "");
  if (Number.isNaN(submittedMs) || submittedMs < VERDICT_CITATION_EFFECTIVE_MS) return null;
  const matches = [...(review.body ?? "").matchAll(VERDICT_CITATION_RE)];
  if (!matches.length) return { kind: "missing", submitted: review.submitted_at };
  const malformed = [];
  const postdating = [];
  let hasValid = false;
  for (const m of matches) {
    const citedMs = Date.parse(m[2]);
    if (Number.isNaN(citedMs)) malformed.push({ issue: `THI-${m[1]}`, cited: m[2] });
    else if (citedMs > submittedMs) postdating.push({ issue: `THI-${m[1]}`, cited: new Date(citedMs).toISOString() });
    else hasValid = true;
  }
  if (hasValid) return null;
  if (malformed.length) {
    return { kind: "malformed", submitted: review.submitted_at, cited: malformed[0].cited, issue: malformed[0].issue };
  }
  return { kind: "postdates", submitted: review.submitted_at, cited: postdating[0].cited, issue: postdating[0].issue };
}

/** The PR list endpoint returns merged_by: null for merged PRs; the single
 * PR fetch has it. Called only for flagged PRs so windows stay cheap. */
async function enrichMergedBy(number, details) {
  const res = await api(`/repos/${REPO}/pulls/${number}`);
  if (res.ok && res.json?.merged_by?.login) {
    const d = details.find((x) => x.number === number);
    if (d) d.merged_by = res.json.merged_by.login;
  }
}

// ---------------------------------------------------------------- protection

/** Reads branch protection on `main`. Degrades gracefully when the token
 * cannot read it: merge detection still runs, drift check reports why. */
async function readProtection() {
  const res = await api(`/repos/${REPO}/branches/${BASE_BRANCH}/protection`);
  if (res.ok) {
    const p = res.json ?? {};
    const rpr = p.required_pull_request_reviews ?? {};
    return {
      state: "read",
      actual: {
        "required_pull_request_reviews.required_approving_review_count": rpr.required_approving_review_count,
        "required_pull_request_reviews.dismiss_stale_reviews": rpr.dismiss_stale_reviews ?? rpr.dismiss_stale_reviews_enabled,
        "required_pull_request_reviews.require_last_push_approval": rpr.require_last_push_approval ?? rpr.require_last_push_approval_enabled,
        "enforce_admins.enabled": p.enforce_admins?.enabled ?? p.enforce_admins,
      },
    };
  }
  if (res.status === 404) return { state: "unprotected" };
  return { state: "unavailable", detail: `HTTP ${res.status}` };
}

function driftEntries(protection) {
  if (protection.state === "unprotected") {
    return Object.keys(BASELINE).map((field) => ({ field, expected: BASELINE[field], actual: "<branch not protected>" }));
  }
  if (protection.state !== "read") return [];
  return Object.keys(BASELINE)
    .filter((field) => protection.actual[field] !== BASELINE[field])
    .map((field) => ({ field, expected: BASELINE[field], actual: protection.actual[field] }));
}

// ---------------------------------------------------------------- verify-pr

/** --verify-pr <n>: single-PR pre-merge coverage verdict (item 8 of the
 * header). S0 first (always on — a live guard, active before the rule-v2
 * flip exactly like the platform driver's), then coverage at the live
 * branch tip under the validity rules. `v2SinceMs` defaults to the module
 * watermark — ACTIVATED (THI-3078), so the default verdict is rule v2;
 * `--rule-v2-since` is the drill override, clamped to never postdate the
 * production watermark (strengthen-only), and it never touches the
 * retrospective detector. Exit codes: 0 coverage proven, 3 no valid
 * coverage, 5 PR not open / not to main, 7 S0 desync, 2 usage/API error. */
export async function verifyPullRequest(number, { verbose = false, v2SinceMs = RULE_V2_SINCE_MS } = {}) {
  const prRes = await api(`/repos/${REPO}/pulls/${number}`);
  if (!prRes.ok) {
    console.error(`gate-integrity: --verify-pr: GET pulls/${number} -> HTTP ${prRes.status}`);
    return 2;
  }
  const pr = prRes.json;
  if (pr?.state !== "open" || pr?.merged_at || pr?.base?.ref !== BASE_BRANCH) {
    console.error(
      `gate-integrity: REFUSED — PR #${number} is ${pr?.state ?? "?"}${pr?.merged_at ? ` (merged ${pr.merged_at})` : ""}, base ${pr?.base?.ref ?? "?"} — nothing to pre-merge-verify (exit 5)`,
    );
    return 5;
  }
  const pullHeadSha = pr.head?.sha;
  if (!isFullSha(pullHeadSha)) {
    console.error(`gate-integrity: --verify-pr: PR #${number} head SHA missing/malformed (${pullHeadSha ?? "none"})`);
    return 2;
  }

  // S0 desync guard (THI-2318): the branch ref must agree with the PR head
  // ref before anything else is trusted. The pulls API head went stale for
  // 3 of 5 incident pushes; the branch ref is the merge ground truth —
  // everything below keys on `tip`, never on pullHeadSha.
  const headBranch = pr.head?.ref;
  const brRes = await api(`/repos/${REPO}/branches/${encodeURIComponent(headBranch ?? "")}`);
  if (brRes.status === 404) {
    console.error(`gate-integrity: REFUSED (S0 desync, exit 7) — head branch '${headBranch}' is gone (HTTP 404) — nothing to merge`);
    return 7;
  }
  const tip = brRes.ok ? brRes.json?.commit?.sha : null;
  if (!isFullSha(tip)) {
    console.error(`gate-integrity: REFUSED (S0 desync, exit 7) — branch '${headBranch}' returned a malformed head (${tip ?? "none"})`);
    return 7;
  }
  if (tip.toLowerCase() !== pullHeadSha.toLowerCase()) {
    console.error(
      `gate-integrity: REFUSED (S0 desync, exit 7) — branch '${headBranch}' is at ${tip.slice(0, 12)} but the PR head ref serves ${pullHeadSha.slice(0, 12)} — GitHub pull-ref tracking is stale (THI-2318 incident). Remedy: wait for self-heal or nudge with an empty commit to resync refs/pull/${number}/head, then re-run. Never merge through a stale sha; never admin-override.`,
    );
    return 7;
  }

  const reviews = await paged(`/repos/${REPO}/pulls/${number}/reviews`, (j) => j);
  const v2Active = v2SinceMs !== null;
  const checkRuns = v2Active ? await paged(`/repos/${REPO}/commits/${tip}/check-runs`, (j) => j.check_runs) : null;
  const nowMs = Date.now();
  const candidates = [...latestDecisional(reviews, null).values()].filter(
    (r) => r.state === "APPROVED" && !Number.isNaN(Date.parse(r.submitted_at ?? "")) && Date.parse(r.submitted_at) <= nowMs,
  );
  if (verbose) {
    const earliest = v2Active ? earliestCheckRunAt(checkRuns, tip) : null;
    console.log(`gate-integrity: verify-pr #${number} — live tip ${tip.slice(0, 12)}, rules ${v2Active ? `rule v2 (since ${new Date(v2SinceMs).toISOString()})` : "v1 (rule v2 not activated)"}${earliest ? `, earliest push evidence on tip ${earliest}` : ""}, ${candidates.length} decisional approval(s) on record`);
  }
  const verdicts = candidates.map((r) => {
    if (v2Active) {
      // mergedMs: null — open-PR paths never grandfather (THI-2774): a
      // retired identity refuses here regardless of the retirement instant.
      const verdict = v2ApprovalVerdict(r, { tip, checkRuns, mergedMs: null });
      return { login: r.user?.login ?? "(none)", submitted: r.submitted_at, ok: verdict.ok, failures: verdict.failures };
    }
    const ok = approvalCounts(r, pr, nowMs);
    const cid = r.commit_id ? String(r.commit_id).slice(0, 12) : "(none)";
    const headSha = String(pr.head?.sha ?? tip);
    const subMs = Date.parse(r.submitted_at ?? "");
    const botPostEffective =
      BOT_REVIEWER_LOGINS.has(r.user?.login ?? "") && !Number.isNaN(subMs) && subMs >= HEAD_COVERAGE_EFFECTIVE_MS;
    // Name the ACTUAL failed v1 check: post-THI-1989 bot approvals are decided
    // by body pin alone (commit_id is never consulted — GitHub re-anchors it
    // on head movement, so printing a commit_id/head comparison can show two
    // identical values and mislead the operator; live-observed on PR #495).
    const reason = botPostEffective
      ? `v1 bot attachment rule not met: review body does not pin head ${headSha.slice(0, 12)} (THI-1989: commit_id is never consulted for post-effective bot approvals — GitHub re-anchors it on head movement; observed commit_id ${cid})`
      : `v1 attachment rule not met: commit_id ${cid} != head ${headSha.slice(0, 12)} and no body pin`;
    return {
      login: r.user?.login ?? "(none)",
      submitted: r.submitted_at,
      ok,
      failures: ok ? [] : [`${reason} — request fresh review (drills: re-run with --rule-v2-since <ISO> to move the boundary earlier)`],
    };
  });
  for (const v of verdicts) {
    console.log(
      v.ok
        ? `  ${v.login}: PASS (${v2Active ? "rule v2" : "v1"} — submitted ${v.submitted})`
        : `  ${v.login}: REFUSE —
${v.failures.map((f) => `    ${f}`).join("\n")}`,
    );
  }
  const valid = verdicts.filter((v) => v.ok);
  if (!valid.length) {
    console.error(
      `gate-integrity: REFUSED (exit 3) — PR #${number} has NO approval covering live head ${tip.slice(0, 12)}. Request fresh review at the exact head, then re-run. mergeStateStatus CLEAN and the displayed commit_id are not coverage proof (THI-2385): after any force-push or base-sync push, request fresh review.`,
    );
    return 3;
  }
  console.log(
    `gate-integrity: PROVEN (exit 0) — PR #${number} coverage at live head ${tip.slice(0, 12)} by ${valid.map((v) => v.login).join(", ")}. Merge only this head (gh pr merge --merge --match-head-commit ${tip}); any push before merge voids this verdict — re-run.`,
  );
  return 0;
}

const fingerprint = (drift) =>
  createHash("sha256")
    .update(JSON.stringify([...drift].sort((a, b) => a.field.localeCompare(b.field))))
    .digest("hex")
    .slice(0, 16);

// ---------------------------------------------------------------- reporting

function printReport(window_, prs, violations, details, protection, drift, args, citations, headCoverage, desync) {
  const lines = [];
  lines.push(`gate-integrity: window ${window_.from} → ${window_.to} (${window_.source})`);
  lines.push(`gate-integrity: scanned ${prs.length} merged PRs on ${BASE_BRANCH}`);
  if (args.verbose) {
    for (const d of details) {
      lines.push(
        `  #${d.number} merged=${d.merged_at} by=${d.merged_by} author=${d.author} valid_approvals=${d.valid}` +
          (d.valid ? ` [${d.validBy.join(", ")}]` : "  <-- FLAGGED"),
      );
    }
  }
  lines.push(
    violations.length
      ? `gate-integrity: FLAGGED ${violations.length} merge(s) with zero valid approvals: ${violations.map((n) => `#${n}`).join(", ")}`
      : "gate-integrity: no zero-valid-approval merges",
  );
  lines.push(
    citations.length
      ? `gate-integrity: FLAGGED ${citations.length} bot approval(s) without valid verdict citation (ADR 0007 Decision 7): ${citations.map((c) => `#${c.number}`).join(", ")}`
      : "gate-integrity: no verdict-citation violations",
  );
  lines.push(
    headCoverage.length
      ? `gate-integrity: FLAGGED ${headCoverage.length} merge(s) whose merged head is not covered by an approval body pin (ADR 0007 Decision 7): ${headCoverage.map((h) => `#${h.number}`).join(", ")}`
      : "gate-integrity: no head-coverage violations",
  );
  lines.push(
    desync.length
      ? `gate-integrity: FLAGGED ${desync.length} merge(s) with a pull-ref desync signature — merged tip != recorded PR head (rule v2 S0-equivalent): ${desync.map((d) => `#${d.number}`).join(", ")}`
      : "gate-integrity: no desync-signature merges",
  );
  if (protection.state === "read") {
    lines.push(drift.length ? `gate-integrity: branch protection DRIFTED from ADR 0007 baseline` : "gate-integrity: branch protection matches ADR 0007 baseline");
  } else if (protection.state === "unprotected") {
    lines.push("gate-integrity: branch `main` is NOT PROTECTED (baseline drift)");
  } else {
    lines.push(`gate-integrity: branch protection unreadable (${protection.detail}) — drift check skipped`);
  }
  const summary = lines.join("\n");
  console.log(summary);
  const ghSummary = process.env.GITHUB_STEP_SUMMARY;
  if (ghSummary) {
    try {
      appendFileSync(ghSummary, `## Merge-gate integrity check\n\n\`\`\`\n${summary}\n\`\`\`\n`);
    } catch {
      /* summary file is best-effort */
    }
  }
}

function alertBody(window_, prs, violations, details, protection, drift, fp, citations, headCoverage, desync) {
  const runLink =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null;
  const out = [];
  out.push("## Merge-gate integrity alert");
  out.push("");
  out.push(`- **Run:** ${new Date().toISOString()}${runLink ? ` ([workflow run](${runLink}))` : ""}`);
  out.push(`- **Window:** ${window_.from} → ${window_.to}`);
  out.push(`- **Merges to \`${BASE_BRANCH}\` scanned:** ${prs.length}`);
  out.push(`- **Merged with zero valid approvals:** ${violations.length}`);
  out.push(`- **Merged head not covered by a body-pinned SHA:** ${headCoverage?.length ?? 0}`);
  out.push(`- **Desync-signature merges (merged tip != recorded PR head, rule v2):** ${desync?.length ?? 0}`);
  out.push(
    `- **Branch protection on \`${BASE_BRANCH}\`:** ${
      protection.state === "read"
        ? drift.length
          ? "**DRIFTED from baseline** (see below)"
          : "matches ADR 0007 baseline"
        : protection.state === "unprotected"
          ? "**NOT PROTECTED**"
          : `unreadable (${protection.detail})`
    }`,
  );
  if (protection.state !== "read" && protection.state !== "unprotected") {
    // THI-2645: state the known limitation instead of a bare 403 — the
    // Actions GITHUB_TOKEN cannot read protection config (`administration` is
    // not a valid workflow permission scope; granting it startup-failed every
    // run historically), so the detector cannot verify its own baseline. The
    // baseline is verified owner-scope out-of-band (THI-1061 pattern).
    out.push("");
    out.push(
      "> Limitation: the Actions GITHUB_TOKEN cannot read branch-protection config" +
        " (`administration` is not a valid workflow permission scope — adding it to this" +
        " workflow startup-failed every run historically), so this alert cannot verify its" +
        " own protection baseline; the baseline is verified owner-scope out-of-band" +
        " (required count 1, dismiss_stale_reviews, require_last_push_approval, enforce_admins).",
    );
  }
  if (violations.length) {
    out.push("");
    out.push(`### Merged to \`${BASE_BRANCH}\` with zero valid approvals`);
    out.push("");
    out.push("| PR | Merged (UTC) | Merged by | Author | Head at merge |");
    out.push("|---|---|---|---|---|");
    for (const d of details.filter((x) => violations.includes(x.number))) {
      out.push(`| #${d.number} | ${d.merged_at} | ${d.merged_by} | ${d.author} | \`${d.head}\` |`);
      out.push(`<!-- gate-violation pr=${d.number} -->`);
    }
    out.push("");
    out.push(
      "A **valid approval** is a review with state `APPROVED`, submitted at or before merge time, not superseded" +
        " by that reviewer's later review, and attached to the merged head commit. A zero-valid-approval merge" +
        " means the 1-review gate (ADR 0007, Decision 2) was **not in effect at merge time** — the branch-protection" +
        " requirement was bypassed, removed, or relaxed for the window. Owners can always do this; this alert makes it" +
        " visible. Grandfather rule (ADR 0007 amendment 2026-12-04, THI-2774): approvals by the retired identity" +
        " `thingery-review-bot` count only for merges before 2026-12-04T20:10:14Z, judged by the rule live at merge" +
        " time — on a post-as-of merge they count as nothing and surface as `retired-identity` anomalies below." +
        " Remediation per ADR 0007: retroactive review of the merged diffs (protected paths first) and an" +
        " incident record of the flip window (who, why, exact times, PRs merged under it).",
    );
  }
  if (headCoverage?.length) {
    out.push("");
    out.push("### Merged head not covered by an approval's body-pinned SHA (ADR 0007 Decision 7)");
    out.push("");
    out.push("| PR | Merged (UTC) | Pinned SHAs | Merged head | Kind |");
    out.push("|---|---|---|---|---|");
    for (const h of headCoverage) {
      const pins = h.pinned.length ? h.pinned.map((s) => `\`${s}\``).join(", ") : "—";
      out.push(`| #${h.number} | ${h.merged_at} | ${pins} | \`${h.head}\` | \`${h.kind}\` |`);
      out.push(`<!-- gate-head-coverage pr=${h.number} -->`);
    }
    out.push("");
    out.push(
      "A counted bot approval must pin the merged head in its body (`Head <sha> pinned.`): `commit_id` is no longer " +
        "consulted for bot reviews, because GitHub re-anchors it on head movement and the staleness machinery has a " +
        "**base-sync blind spot** — `dismiss_stale_reviews` and `require_last_push_approval` re-key when the PR **diff** " +
        "changes, not on raw head movement, so a base-branch sync push can move the merged head past every approved " +
        "commit without dismissing the approval (#450 signature). An `uncovered` row's approvals pin the SHAs in the " +
        "pinned column, all different from the merged head in the head column — formally, the merged head carried " +
        "**no approval**. An `unpinned` row is a post-effective bot approval with no parsable body pin: fail-closed, " +
        "evidence chain broken — suspect per the Decision 7 validity rule (investigate, never auto-trusted). " +
        "Remediation per THI-1065: retroactive review of the merged diff and an incident record. Alerts deduplicate " +
        "per PR marker (`gate-head-coverage pr=<n>`, one alert per PR); PRs flagged here are suppressed from the " +
        "zero-valid-approval table — PRs with no bot reviews at all still land there.",
    );
  }
  if (desync?.length) {
    out.push("");
    out.push("### Desync-signature merges — merged tip differs from the PR's recorded head (rule v2 S0-equivalent)");
    out.push("");
    out.push("| PR | Merged (UTC) | Recorded PR head | Actually merged into main |");
    out.push("|---|---|---|---|");
    for (const d of desync) {
      out.push(`| #${d.number} | ${d.merged_at} | \`${d.recorded}\` | \`${d.mergedTip}\` |`);
      out.push(`<!-- gate-desync pr=${d.number} -->`);
    }
    out.push("");
    out.push(
      "The merge commit's second parent (the branch tip that actually entered `main`) differs from the PR's recorded " +
        "`head.sha` — the pull-ref staleness signature of the 2026-12-01 incident (GitHub dropped the pull-ref update for " +
        "3 of 5 same-batch pushes, THI-2318), mirrored from the platform driver's exit-7 guard as a detector finding. " +
        "The merge shipped an input the PR's reviews may never have covered: treat like the THI-2385 class — verify " +
        "coverage at the actually-merged tip (body pin or approval postdating the tip's first check run), request fresh " +
        "review when absent, and record the incident. Remediation per THI-1065: retroactive review of the merged diff " +
        "and an incident record. Alerts deduplicate per PR marker (`gate-desync pr=<n>`); PRs flagged here are " +
        "suppressed from the zero-valid-approval table (one alert per PR).",
    );
  }
  if (citations.length) {
    out.push("");
    out.push("### Bot approvals without a valid verdict citation (ADR 0007, Decision 7)");
    out.push("");
    out.push("| PR | Approval submitted (UTC) | Cited verdict | Problem |",
    );
    out.push("|---|---|---|---|");
    for (const c of citations) {
      const problem = c.findings
        .map((f) =>
          f.kind === "missing"
            ? "no `Verdict: THI-<n> @ <UTC>` citation in the approval body"
            : f.kind === "malformed"
              ? `cites ${f.issue} @ ${f.cited} — not a parsable timestamp`
              : f.kind === "retired-identity"
                ? `approval by retired reviewer identity \`${f.login}\` on a merge at/after the retirement instant (2026-12-04T20:10:14Z) — retired logins count as nothing post-as-of (ADR 0007 amendment, THI-2774); treat as an anomaly: the retired credential must submit no new approvals`
                : `cites ${f.issue} @ ${f.cited}, which postdates the approval`,
        )
        .join("; ");
      out.push(
        `| #${c.number} | ${c.findings.map((f) => f.submitted).join(", ")} | ${c.findings.map((f) => f.cited ?? "—").join(", ")} | ${problem} |`,
      );
      out.push(`<!-- gate-verdict-citation pr=${c.number} -->`);
    }
    out.push("");
    out.push(
      "A **valid bot approval** (ADR 0007, Decision 7) cites the verdict on its review issue — " +
        "`Verdict: THI-<n> @ <ISO-8601 UTC>` — with the cited timestamp at or before the approval's `submitted_at`. " +
        "These violations are the signature of a racing duplicate review run (approving before any verdict existed) or, " +
        "worse, an approval with no review behind it. **Treat the approval as suspect: investigate, never auto-trusted.** " +
        "Distinguish a racing duplicate (both records exist, ordering inverted) from a fabricated approval (no verdict " +
        "record anywhere); re-anchor the approval by an explicit investigation record naming both timestamps and the " +
        "verifying agent. `retired-identity` rows (THI-2774) are the post-as-of signature of the retired " +
        "`thingery-review-bot` credential — no valid approval can carry that login after the retirement instant, so a " +
        "row here means the retired credential (or a name-squatter) submitted an approval: treat as an anomaly. " +
        "Found after merge, the THI-1065 remediation applies: retroactive review of the merged diff and " +
        "an incident record. Alerts deduplicate per PR marker (`gate-verdict-citation pr=<n>`): a remediation that " +
        "changes the violation kind on the same PR will not raise a second alert — re-check a reported PR directly " +
        "when auditing. The detector reads GitHub only — authenticity of the cited verdict on the review tracker is " +
        "an agent-audit control (Decision 7).",
    );
  }
  if (drift.length) {
    out.push("");
    out.push("### Branch protection drift on `main` vs ADR 0007 baseline");
    out.push("");
    out.push("| Field | Baseline | Actual |");
    out.push("|---|---|---|");
    for (const d of drift) out.push(`| \`${d.field}\` | ${d.expected} | ${d.actual} |`);
    out.push("");
    out.push(`<!-- gate-config-drift fingerprint=${fp} -->`);
    out.push("");
    out.push(
      `Restore the ADR 0007 baseline immediately and record the flip window (who, why, exact times,` +
        ` PRs merged under it). Merges made while the gate was relaxed are individually detectable by this control.`,
    );
  }
  return out.join("\n");
}

async function findTrackingIssue() {
  const issues = await paged(`/repos/${REPO}/issues?state=open`, (j) => j);
  const candidates = issues.filter(
    (i) => !i.pull_request && i.title === TRACKING_TITLE && (i.user?.type === "Bot" || BOT_LOGINS.has(i.user?.login)),
  );
  return candidates.sort((a, b) => b.number - a.number)[0] ?? null;
}

/** Pure marker extraction (testability): one Set per marker family from the
 * given texts. `gate-head-coverage pr=<n>` (THI-1989) both dedupes
 * head-coverage alerts and suppresses the same PR from the zero-valid-approval
 * table (one alert per PR — Security-confirmed). `gate-desync pr=<n>` (rule
 * v2) behaves identically for desync findings. */
export function collectMarkers(texts) {
  const markers = { prs: new Set(), fingerprints: new Set(), citations: new Set(), headCoverage: new Set(), desync: new Set() };
  for (const text of texts) {
    for (const m of text.matchAll(/gate-violation pr=(\d+)/g)) markers.prs.add(Number(m[1]));
    for (const m of text.matchAll(/gate-config-drift fingerprint=([0-9a-f]+)/g)) markers.fingerprints.add(m[1]);
    for (const m of text.matchAll(/gate-verdict-citation pr=(\d+)/g)) markers.citations.add(Number(m[1]));
    for (const m of text.matchAll(/gate-head-coverage pr=(\d+)/g)) markers.headCoverage.add(Number(m[1]));
    for (const m of text.matchAll(/gate-desync pr=(\d+)/g)) markers.desync.add(Number(m[1]));
  }
  return markers;
}

/** Markers already reported on the tracking issue — comments AND the issue
 * body itself: the create path writes the first findings batch into the
 * body, so a comment-only scan would re-report it once as a duplicate
 * comment on the next overlapping run. */
async function reportedMarkers(issue) {
  const comments = await paged(`/repos/${REPO}/issues/${issue.number}/comments`, (j) => j);
  return collectMarkers([issue.body ?? "", ...comments.map((c) => c.body ?? "")]);
}

/** Pure dedupe + one-alert-per-PR selection (testability): filters each
 * findings list against the reported markers. A PR with a head-coverage or
 * desync finding — flagged in this run or already reported — is dropped from
 * the zero-valid-approval list (THI-1989: one alert per PR; the coverage/
 * desync alert is strictly more informative). Drift is filtered by the
 * caller (fingerprint). */
export function selectNewFindings(markers, violations, citations, headCoverage, desync = []) {
  const flaggedNow = new Set([...headCoverage.map((h) => h.number), ...desync.map((d) => d.number)]);
  const noDesync = markers.desync ?? new Set();
  return {
    violations: violations.filter((n) => !markers.prs.has(n) && !markers.headCoverage.has(n) && !noDesync.has(n) && !flaggedNow.has(n)),
    citations: citations.filter((c) => !markers.citations.has(c.number)),
    headCoverage: headCoverage.filter((h) => !markers.headCoverage.has(h.number)),
    desync: desync.filter((d) => !noDesync.has(d.number)),
  };
}

async function deliver(window_, prs, violations, details, protection, drift, fp, citations, headCoverage, dryRun, desync) {
  if (dryRun) {
    console.log("gate-integrity: dry run — no issue writes");
    return { reported: false };
  }
  const issue = await findTrackingIssue();
  const markers = issue
    ? await reportedMarkers(issue)
    : { prs: new Set(), fingerprints: new Set(), citations: new Set(), headCoverage: new Set(), desync: new Set() };
  const { violations: newViolations, citations: newCitations, headCoverage: newHeadCoverage, desync: newDesync } =
    selectNewFindings(markers, violations, citations, headCoverage, desync);
  const newDrift = drift.length && !markers.fingerprints.has(fp) ? drift : [];
  if (!newViolations.length && !newDrift.length && !newCitations.length && !newHeadCoverage.length && !newDesync.length) {
    console.log(issue ? `gate-integrity: findings already reported on #${issue.number} — nothing to do` : "gate-integrity: nothing to report");
    return { reported: false };
  }
  const body = alertBody(window_, prs, newViolations, details, protection, newDrift, fp, newCitations, newHeadCoverage, newDesync);
  if (!issue) {
    const res = await fetch(`${API}/repos/${REPO}/issues`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      body: JSON.stringify({ title: TRACKING_TITLE, body }),
    });
    if (!res.ok) throw new Error(`issue create -> HTTP ${res.status}`);
    const created = await res.json();
    console.log(`gate-integrity: opened tracking issue #${created.number}`);
    return { reported: true, issue: created.number };
  }
  const res = await fetch(`${API}/repos/${REPO}/issues/${issue.number}/comments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
    body: JSON.stringify({ body }),
  });
  if (!res.ok) throw new Error(`issue comment -> HTTP ${res.status}`);
  console.log(`gate-integrity: appended alert to tracking issue #${issue.number}`);
  return { reported: true, issue: issue.number };
}

// ---------------------------------------------------------------- main

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`gate-integrity: ${err.message}`);
    return 2;
  }
  if (!REPO || !TOKEN) {
    console.error("gate-integrity: GITHUB_REPOSITORY and GITHUB_TOKEN are required");
    return 2;
  }
  if (args.verifyPr !== null) {
    try {
      return await verifyPullRequest(args.verifyPr, {
        verbose: args.verbose,
        // Drill override (THI-2394), strengthen-only: a drill watermark may
        // move EARLIER than the production constant, never later (??
        // Infinity keeps the clamp a no-op if a gated rollback re-nulls it).
        v2SinceMs:
          args.ruleV2Since === null
            ? RULE_V2_SINCE_MS
            : Math.min(Date.parse(args.ruleV2Since), RULE_V2_SINCE_MS ?? Infinity),
      });
    } catch (err) {
      console.error(`gate-integrity: operational error: ${err.message}`);
      return 2;
    }
  }
  try {
    const window_ = await resolveWindow(args.from, args.to);
    const fromMs = Date.parse(window_.from);
    const toMs = Date.parse(window_.to);

    const prs = await listMergedPRs(fromMs, toMs);
    const violations = [];
    const citations = [];
    const headCoverage = [];
    const desync = [];
    const details = [];
    for (const pr of prs) {
      const mergedMs = Date.parse(pr.merged_at);
      // v2 needs the push evidence on the recorded head; v1 windows skip the
      // extra reads (pre-watermark merges were gated by v1).
      const v2Active = RULE_V2_SINCE_MS !== null && mergedMs >= RULE_V2_SINCE_MS;
      const reviews = await paged(`/repos/${REPO}/pulls/${pr.number}/reviews`, (j) => j);
      const checkRuns = v2Active
        ? await paged(`/repos/${REPO}/commits/${pr.head?.sha}/check-runs`, (j) => j.check_runs)
        : null;
      const valid = validApprovals(pr, mergedMs, reviews, checkRuns);
      const botReviews = reviews.filter((r) => isDecisionalReviewer(r.user?.login ?? "", mergedMs));
      const coverage = headCoverageViolation(pr, botReviews, v2Active);
      if (coverage) headCoverage.push({ number: pr.number, merged_at: pr.merged_at, ...coverage });
      if (v2Active) {
        const mc = await api(`/repos/${REPO}/commits/${pr.merge_commit_sha}`);
        const d = desyncFinding(pr, mc.ok ? mc.json : null);
        if (d) desync.push({ number: pr.number, merged_at: pr.merged_at, ...d });
      }
      const citeFindings = valid
        .map((r) => (verdictCitationExempt(pr.number, r) ? null : verdictCitationViolation(r, mergedMs)))
        .filter(Boolean);
      // THI-2774: post-as-of approvals by retired identities are excluded from
      // `valid` (they count as nothing) — surface them as retired-identity
      // anomalies so a retired-credential approval after the cutover can never
      // be silent. Retired logins only: non-counting reviews by other logins
      // keep their existing (non-)reporting behavior.
      if (mergedMs >= RETIRED_SINCE_MS) {
        for (const r of latestDecisional(reviews, mergedMs).values()) {
          if (r.state !== "APPROVED" || !RETIRED_REVIEWER_LOGINS.has(r.user?.login ?? "")) continue;
          const f = verdictCitationViolation(r, mergedMs);
          if (f) citeFindings.push(f);
        }
      }
      if (citeFindings.length) citations.push({ number: pr.number, findings: citeFindings });
      details.push({
        number: pr.number,
        merged_at: pr.merged_at,
        merged_by: pr.merged_by?.login ?? "?",
        author: pr.user?.login ?? "?",
        head: pr.head?.sha?.slice(0, 12) ?? "?",
        valid: valid.length,
        validBy: valid.map((r) => r.user?.login),
      });
      if (!valid.length) {
        violations.push(pr.number);
        await enrichMergedBy(pr.number, details);
      }
    }
    details.sort((a, b) => a.number - b.number);
    violations.sort((a, b) => a - b);
    citations.sort((a, b) => a.number - b.number);
    headCoverage.sort((a, b) => a.number - b.number);
    desync.sort((a, b) => a.number - b.number);

    const protection = await readProtection();
    const drift = driftEntries(protection);
    const fp = drift.length ? fingerprint(drift) : "";

    printReport(window_, prs, violations, details, protection, drift, args, citations, headCoverage, desync);

    await deliver(window_, prs, violations, details, protection, drift, fp, citations, headCoverage, args.dryRun, desync);

    if (
      args.failOnFindings &&
      (violations.length || drift.length || citations.length || headCoverage.length || desync.length || protection.state !== "read")
    )
      return 1;
    return 0;
  } catch (err) {
    console.error(`gate-integrity: operational error: ${err.message}`);
    return 2;
  }
}

// ---------------------------------------------------------------- exports
// Named exports keep the helpers unit-testable; nothing here is imported by app code.
// validApprovals, pinnedHeadShas, headCoverageViolation, collectMarkers,
// selectNewFindings and HEAD_COVERAGE_EFFECTIVE_MS are exported at their
// declarations (verdictCitationViolation pattern: pure helpers exported where
// they are defined).
export { parseArgs, resolveWindow, listMergedPRs, countValidApprovals, readProtection, driftEntries, fingerprint, alertBody, reportedMarkers };

const isDirectRun = process.argv[1]?.endsWith("check-merge-gate.mjs");
if (isDirectRun) process.exitCode = await main();
