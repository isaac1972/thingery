#!/usr/bin/env node
/**
 * Pipeline watchdog (THI-2197) — cheap detection layer for silent pipeline
 * failure modes. Companion to `gate-integrity` (which watches the merge
 * gate); this script watches the DEPLOY path and the Actions platform:
 *
 *   mode `watchdog` (hourly):
 *     1. Deploy-variable change alert — snapshots every repo variable as a
 *        SHA-256 map (values are NEVER stored or printed) and diffs it
 *        against the last known snapshot. Any change to a variable is a
 *        finding; variables whose name ends in `ENABLED` (the deploy arm
 *        switches, e.g. DEPLOY_ENABLED / WEB_DEPLOY_ENABLED) are critical.
 *        Precedent: the 2026-11-29 flip of both arm switches with no audit
 *        trail.
 *     2. Deployed-SHA ancestry alert — resolves the last successfully
 *        deployed SHA (newest successful run of the deploy workflow on
 *        main) and checks it against main HEAD:
 *          a. not an ancestor of main HEAD (or unknown to git) → history
 *             rewrite / force-push signature; alert immediately;
 *          b. main HEAD ahead with no in-flight deploy run and the oldest
 *             undeployed commit older than the grace window → THI-640-style
 *             "merge shipped without deploy" drift alert. On repos whose
 *             deploy workflow runs only for path-filtered changes
 *             (DEPLOY_PATHS), a gap with no deployable changes is expected
 *             lag and never alerts.
 *     3. Actions-liveness canary — if the repo has scheduled workflows,
 *     their success recency and any startup_failure/stuck runs in the last
 *     24h are checked: an org-wide Actions outage (billing failure kills
 *     every job at startup, THI-640) shows up as a stale schedule plus
 *     startup failures.
 *
 *   mode `billing` (weekly, public repo only — billing is org-level):
 *     Actions billing API probe when an `ACTIONS_BILLING_TOKEN` secret
 *     exists (classic PAT with admin:billing): alerts on overage or on a
 *     failed read. Without the token it degrades to the canary-only probe
 *     (logged, never alerted — that is the documented posture until the
 *     token is provisioned).
 *
 * State lives in `pipeline-watchdog-state.json` on branch
 * `ops/watchdog-state` (created on first run), updated ONLY when the
 * snapshot actually changes — the branch's commit history doubles as the
 * change log. The file contains hashes, never values.
 *
 * Alerts are appended to a "Pipeline watchdog alerts" tracking issue,
 * deduplicated per fingerprint marker (same machinery as gate-integrity):
 * variable-change findings carry a per-run occurrence in their fingerprint,
 * so a repeat of the same change re-alerts while a rerun of the same run
 * never double-reports; other findings report once per change/cycle/day;
 * only bot-authored markers count toward dedupe. Internal-ops visibility: a
 * scheduled ops triage routine reads the tracking issue + run history; see
 * docs/pipeline-watchdog.md.
 *
 * Uses only the workflow's built-in GITHUB_TOKEN — no secrets, no PATs
 * (except the optional org-billing read token described above).
 *
 * Usage:
 *   node scripts/check-pipeline-watchdog.mjs --mode watchdog [--dry-run]
 *       [--drill-var NAME=VALUE]... [--drill-deployed-sha SHA]
 *       [--fail-on-findings] [--verbose]
 *   node scripts/check-pipeline-watchdog.mjs --mode billing [--dry-run]
 *       [--drill-billing-failure] [--fail-on-findings] [--verbose]
 *
 * Drill inputs exist ONLY to prove the alert path end-to-end without
 * touching production state: --drill-var compares an injected value against
 * the stored snapshot; --drill-deployed-sha substitutes a chosen "deployed"
 * SHA (an old main commit → drift path, a side-branch commit → rewrite
 * path); --drill-billing-failure forces the billing-read failure branch.
 * Drill findings are fingerprint-namespaced (drill|var|…, drill|deploy-sha|…,
 * drill|deploy-drift|…; billing drills were already billing-drill|…) so a
 * drill can never burn a production dedupe marker and suppress the later
 * real alert of the same shape (THI-2271, THI-2263 Finding 2).
 *
 * Exit codes: 0 ok (findings delivered or none), 1 findings with
 * --fail-on-findings, 2 operational error (bad args, API failure).
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const REPO = process.env.GITHUB_REPOSITORY ?? "";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const OWNER = REPO.split("/")[0] ?? "";
const DEPLOY_WORKFLOW = process.env.DEPLOY_WORKFLOW ?? "deploy.yml";
const GATE_WORKFLOW = process.env.GATE_WORKFLOW ?? ""; // canary: scheduled workflow proving Actions liveness
const DRIFT_GRACE_MS = Number(process.env.DRIFT_GRACE_MIN ?? 120) * 60 * 1000;
const DEPLOY_PATHS = (process.env.DEPLOY_PATHS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean); // empty → the deploy workflow runs on every main push
const STATE_BRANCH = "ops/watchdog-state";
const STATE_PATH = "pipeline-watchdog-state.json";
const TRACKING_TITLE = "Pipeline watchdog alerts";
// Liveness staleness threshold. GitHub generates `schedule` events best-effort
// with no SLA: observed 2026-11-24..12-01 on this script's repos' */30 cron,
// only ~2-3 events/day materialize (quiet gaps median ~8.8h, max 13.8h, ~79%
// of gaps >6h) at any minute offset, and a run starts instantly when an event
// does arrive — the drop is scheduler-side, not runner-side (THI-2287). A 6h
// threshold paged on healthy pipelines. 24h clears every observed healthy gap
// with margin; the canary measures the last success of ANY trigger, so
// merge-driven days stay fresh. This is a staleness threshold evaluated when a
// watchdog run executes — not an end-to-end page-time bound: with dropped
// schedule events the next run (and so the alert) can land well after 24h of
// silence, and if the runner is offline or Actions itself is down no watchdog
// run happens at all, so nothing pages from Actions until runs resume. The
// Mon/Thu ops triage routine (reads run history via the API) is the
// Actions-independent backstop for those gaps (THI-2287).
const CANARY_MAX_AGE_MS = 24 * 60 * 60 * 1000; // scheduled workflow staleness threshold
const STARTUP_SCAN_H = 24; // startup_failure/stuck scan window
const ORG_BILLING_PATH = `/orgs/${OWNER}/settings/billing/actions`;

/** Hard fetch timeout in ms. WATCHDOG_FETCH_TIMEOUT_MS override; zero,
 * garbage or negative → 30s fallback / abort, fail-closed either way
 * (house pattern: review-submit's REVIEW_SUBMIT_FETCH_TIMEOUT_MS). */
export function fetchTimeoutMs() {
  const n = Number(process.env.WATCHDOG_FETCH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

// ---------------------------------------------------------------- helpers

/** Pure: SHA-256 hex of a string (values are hashed, never stored/printed). */
export function sha256hex(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** GitHub API GET with a hard timeout (THI-2271 Finding 3, same hang class
 * as the #354 review-submit fix): a hung connection must fail the run fast
 * (exit 2, retried by the next schedule) instead of stalling blind until
 * timeout-minutes kills the run. Exported for tests. Body-read failures are
 * fail-closed (THI-2271 review round 2): a timeout that hits AFTER the
 * headers must not look like a successful-but-empty response — that shape
 * silently skipped the deploy-ancestry checks and exited 0 (fail-open,
 * CWE-754 class). ok + unreadable body → throw; only a non-ok body tolerates
 * a null json (error bodies may be non-JSON). */
export function api(path, opts = {}) {
  return fetch(`${API}${path}`, {
    ...opts,
    signal: AbortSignal.timeout(fetchTimeoutMs()),
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    },
  }).then(async (res) => {
    const json = await res.json().catch(() => {
      if (res.ok) throw new Error(`API body read failed after HTTP ${res.status}: ${path}`);
      return null;
    });
    return { ok: res.ok, status: res.status, json };
  });
}

async function paged(path, pick) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await api(`${path}${sep}per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
    const items = pick(res.json);
    if (!Array.isArray(items)) throw new Error(`GET ${path} -> malformed page body`);
    if (!items.length) return out;
    out.push(...items);
    if (items.length < 100) return out;
  }
  console.error(`pipeline-watchdog: warning: GET ${path} truncated at MAX_PAGES`);
  return out;
}

// ---------------------------------------------------------------- args

/** Short display form of a value hash. Values are never printed — and the
 * short form exists because hashes of low-entropy values ("true") are
 * trivially reversible, so the human-readable alert shows a prefix only. */
export function hashShort(h) {
  return h ? `\`${h.slice(0, 12)}…\`` : "—";
}

export function parseArgs(argv) {
  const args = { mode: "watchdog", dryRun: false, failOnFindings: false, verbose: false };
  const drillVars = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode") args.mode = argv[++i] ?? "";
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--fail-on-findings") args.failOnFindings = true;
    else if (a === "--verbose") args.verbose = true;
    else if (a === "--drill-var") drillVars.push(argv[++i] ?? "");
    else if (a === "--drill-deployed-sha") args.drillDeployedSha = argv[++i] ?? "";
    else if (a === "--drill-billing-failure") args.drillBillingFailure = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (args.mode !== "watchdog" && args.mode !== "billing") throw new Error(`--mode must be watchdog|billing (got ${args.mode})`);
  for (const dv of drillVars) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(dv)) throw new Error(`--drill-var must be NAME=VALUE (got ${dv})`);
  }
  args.drillVars = Object.fromEntries(drillVars.map((dv) => [dv.slice(0, dv.indexOf("=")), dv.slice(dv.indexOf("=") + 1)]));
  if (args.drillDeployedSha && !/^[0-9a-f]{7,40}$/i.test(args.drillDeployedSha)) throw new Error("--drill-deployed-sha must be a git SHA");
  return args;
}

// ---------------------------------------------------------------- pure core

/** Pure: per-run occurrence identity for variable-change fingerprints — the
 * workflow run id (stable across attempts of one run, so a rerun dedupes
 * against its own posted marker), or a timestamp for manual/local runs. */
export function occurrenceId(now = new Date()) {
  const run = process.env.GITHUB_RUN_ID ?? "";
  return run || now.toISOString();
}

/** Pure: {name: sha256(value)} over the repo variables JSON (the workflow
 * passes `${{ toJSON(vars) }}`). Values never leave this function unhashed. */
export function snapshotVars(varsJson) {
  let vars;
  try {
    vars = JSON.parse(varsJson || "{}");
  } catch {
    throw new Error("VARS_JSON is not valid JSON");
  }
  const snap = {};
  for (const name of Object.keys(vars).sort()) snap[name] = sha256hex(String(vars[name]));
  return snap;
}

/** Pure: diff two snapshots. `drill` overrides the CURRENT values (drill
 * only — production variables are untouched). Critical = deploy arm switch.
 * Drill findings carry their own fingerprint namespace (`drill|var|…`): a
 * drill must never produce the marker a later REAL change of the same shape
 * would compute, or the drill's alert would permanently dedupe it away
 * (alert-suppression primitive, THI-2271 / THI-2263 Finding 2).
 * `occurrence` (see occurrenceId) is mixed into every fingerprint: each
 * occurrence of a change alerts once — a later repeat of the same flip gets
 * a fresh fingerprint and alerts again — while a rerun of the same run
 * reuses the fingerprint and stays deduplicated. The third argument is an
 * options object `{ drill, occurrence }`; a bare string is accepted as the
 * occurrence (pre-drill-namespace call shape, kept for compatibility). */
export function varFindings(prev, next, opts = {}) {
  const { drill = false, occurrence = "" } = typeof opts === "string" ? { occurrence: opts } : opts ?? {};
  const fpns = drill ? "drill|var" : "var";
  const out = [];
  const names = [...new Set([...Object.keys(prev), ...Object.keys(next)])].sort();
  for (const name of names) {
    const from = prev[name];
    const to = next[name];
    const critical = /ENABLED$/i.test(name);
    if (from === undefined && to !== undefined) {
      out.push({ kind: "var-change", name, critical, change: "added", from: null, to, fingerprint: sha256hex(`${fpns}|${name}|added||${to}|${occurrence}`) });
    } else if (from !== undefined && to === undefined) {
      out.push({ kind: "var-change", name, critical, change: "removed", from, to: null, fingerprint: sha256hex(`${fpns}|${name}|removed|${from}|${occurrence}`) });
    } else if (from !== to) {
      out.push({ kind: "var-change", name, critical, change: "changed", from, to, fingerprint: sha256hex(`${fpns}|${name}|changed|${from}|${to}|${occurrence}`) });
    }
  }
  return out;
}

export function isDeployablePath(file, prefixes) {
  if (!prefixes.length) return true;
  return prefixes.some((p) => file === p.replace(/\/+$/, "") || file.startsWith(p));
}

/** Pure: decide the deployed-SHA finding from pre-gathered facts.
 * ancestor: 'ok' | 'not-ancestor' | 'unknown-sha'. Fail direction: when facts
 * are missing (truncated compare, unknown age) prefer alerting over silence. */
export function driftDecision({ ancestor, aheadBy, oldestAgeMs, inFlight, deployable, truncated, graceMs }) {
  if (ancestor !== "ok") return { kind: "deploy-sha-not-on-main", ancestor };
  if (!(aheadBy > 0)) return null;
  if (inFlight) return null;
  if (!deployable && !truncated) return null; // expected lag: no deployable changes in the gap
  if (oldestAgeMs === null || oldestAgeMs >= graceMs || truncated) return { kind: "deploy-drift" };
  return null;
}

/** Pure: deploy-check findings from a driftDecision, drill-namespaced
 * (`drill|deploy-sha|…` / `drill|deploy-drift|…`) so a SHA drill can never
 * burn the production fingerprint a real rewrite/drift of the same shape
 * would later compute (THI-2271, THI-2263 Finding 2). */
export function deployFindings(decision, { drill = false, deployedSha, head }) {
  if (!decision) return [];
  const ns = drill ? "drill|" : "";
  if (decision.kind === "deploy-sha-not-on-main") {
    return [{ kind: decision.kind, ancestor: decision.ancestor, fingerprint: sha256hex(`${ns}deploy-sha|${deployedSha}|${head}`) }];
  }
  return [{ kind: decision.kind, fingerprint: sha256hex(`${ns}deploy-drift|${deployedSha}|${head}`) }];
}

/** Pure: billing/canary findings. Billing states: 'ok' | 'read-failed' |
 * 'unconfigured'; canary: {gateAgeMs|null, watchdogAgeMs|null,
 * startupFailures: number, windowKey: YYYY-MM-DD}. A persistent non-ok state
 * re-alerts daily/weekly via windowKey in the fingerprint. */
export function billingFindings({ billingStatus, billingJson, drill, canary }) {
  const out = [];
  if (drill) {
    out.push({
      kind: "billing-read-failed",
      drill: true,
      http: 401,
      fingerprint: sha256hex(`billing-drill|${canary.windowKey}`),
    });
  } else if (billingStatus === "read-failed") {
    out.push({
      kind: "billing-read-failed",
      http: billingJson?.http ?? 0,
      fingerprint: sha256hex(`billing-read-failed|${canary.windowKey}`),
    });
  } else if (billingStatus === "ok" && billingJson) {
    const { total_minutes_used: used, included_minutes: included, days_left_in_billing_cycle: daysLeft } = billingJson;
    if (typeof used === "number" && typeof included === "number" && used > included) {
      out.push({
        kind: "billing-overage",
        used,
        included,
        daysLeft: typeof daysLeft === "number" ? daysLeft : null,
        fingerprint: sha256hex(`billing-overage|${canary.windowKey}`),
      });
    }
  } // 'unconfigured' → documented degradation, never a finding
  const gateStale = canary.gateAgeMs !== null && canary.gateAgeMs > CANARY_MAX_AGE_MS;
  const watchdogStale = canary.watchdogAgeMs !== null && canary.watchdogAgeMs > CANARY_MAX_AGE_MS;
  if (gateStale || watchdogStale || canary.startupFailures > 0) {
    out.push({
      kind: "actions-liveness",
      gateStale,
      watchdogStale,
      startupFailures: canary.startupFailures,
      fingerprint: sha256hex(`actions-liveness|${canary.windowKey}`),
    });
  }
  return out;
}

/** Pure: is this tracking-issue author the workflow bot? */
export function isBotAuthor(author) {
  return Boolean(author) && (author.type === "Bot" || author.login === "github-actions[bot]");
}

/** Pure: marker extraction from tracking-issue texts (same machinery as
 * gate-integrity). `entries` are `{author, text}`; only bot-authored entries
 * contribute markers — follow-up prose by anyone else (quotes, receipts,
 * triage notes) must never seed suppression of a future alert. The tracking
 * issue body counts: the issue is bot-created (see findTrackingIssue). */
export function collectMarkers(entries) {
  const fps = new Set();
  for (const { author, text } of entries) {
    if (!isBotAuthor(author)) continue;
    for (const m of String(text ?? "").matchAll(/watchdog-fp=([0-9a-f]{64})/g)) fps.add(m[1]);
  }
  return { fps };
}

/** Pure: keep only findings whose fingerprint was never reported. */
export function selectNewFindings(markers, findings) {
  return findings.filter((f) => !markers.fps.has(f.fingerprint));
}

// ---------------------------------------------------------------- git

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 'ok' | 'not-ancestor' | 'unknown-sha' | 'shallow' (operational). */
function ancestry(deployed, head) {
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  if (shallow === "true") return "shallow";
  try {
    git(["cat-file", "-e", `${deployed}^{commit}`]);
  } catch {
    return "unknown-sha"; // deployed SHA absent from (possibly rewritten) history
  }
  try {
    git(["merge-base", "--is-ancestor", deployed, head]);
    return "ok";
  } catch {
    return "not-ancestor";
  }
}

// ---------------------------------------------------------------- GitHub IO

// GitHub's server-side filtered run listing has been observed to omit runs that
// exist and completed successfully (2026-12-04: run 47370749221 vanished from
// `status=success` for 9h+ while a direct run GET returned it — THI-2861), so we
// list recent runs unfiltered and apply the success filter client-side.
export function pickDeployedRun(runs) {
  const candidates = (runs ?? []).filter(
    (r) => r.status === "completed" && r.conclusion === "success" && ["push", "workflow_dispatch"].includes(r.event),
  );
  if (candidates.length === 0) return null;
  return candidates.reduce((newest, r) =>
    Date.parse(r.run_started_at ?? 0) > Date.parse(newest.run_started_at ?? 0) ? r : newest,
  );
}

async function resolveDeployedSha() {
  const res = await api(`/repos/${REPO}/actions/workflows/${DEPLOY_WORKFLOW}/runs?branch=main&per_page=15`);
  if (!res.ok) throw new Error(`deploy runs -> HTTP ${res.status}`);
  const run = pickDeployedRun(res.json?.workflow_runs);
  return run ? { sha: run.head_sha, runId: run.id, runUrl: run.html_url, at: run.run_started_at } : null;
}

async function headSha() {
  const res = await api(`/repos/${REPO}/git/ref/heads/main`);
  if (!res.ok) throw new Error(`main ref -> HTTP ${res.status}`);
  return res.json.object.sha;
}

async function compareGap(base, head) {
  const res = await api(`/repos/${REPO}/compare/${base}...${head}`);
  if (res.status === 404) return null; // base unknown to the repo → ancestry check reports it
  if (!res.ok) throw new Error(`compare -> HTTP ${res.status}`);
  const files = res.json.files ?? [];
  return {
    aheadBy: res.json.ahead_by ?? 0,
    oldestIso: (res.json.commits?.[0]?.commit?.committer?.date) ?? null,
    deployable: files.length ? files.some((f) => isDeployablePath(f.filename, DEPLOY_PATHS)) : DEPLOY_PATHS.length === 0,
    truncated: (res.json.commits?.length ?? 0) < (res.json.ahead_by ?? 0) || files.length >= 300,
  };
}

async function hasInFlight(head) {
  const res = await api(`/repos/${REPO}/actions/workflows/${DEPLOY_WORKFLOW}/runs?branch=main&head_sha=${head}&per_page=100`);
  if (!res.ok) throw new Error(`deploy runs head_sha -> HTTP ${res.status}`);
  return (res.json?.workflow_runs ?? []).some((r) => ["queued", "in_progress", "waiting"].includes(r.status));
}

// ------------------------------------------------------------- state branch

async function ensureStateBranch() {
  const ref = await api(`/repos/${REPO}/git/ref/heads/${STATE_BRANCH}`);
  if (ref.ok) return;
  if (ref.status !== 404) throw new Error(`state ref -> HTTP ${ref.status}`);
  const mainRef = await api(`/repos/${REPO}/git/ref/heads/main`);
  if (!mainRef.ok) throw new Error(`main ref -> HTTP ${mainRef.status}`);
  const created = await api(`/repos/${REPO}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${STATE_BRANCH}`, sha: mainRef.json.object.sha }),
  });
  if (!created.ok && created.status !== 422) throw new Error(`state branch create -> HTTP ${created.status}`);
  console.log(`pipeline-watchdog: created state branch ${STATE_BRANCH}`);
}

async function loadState() {
  const res = await api(`/repos/${REPO}/contents/${STATE_PATH}?ref=${STATE_BRANCH}`);
  if (res.status === 404) return { prior: null, fileSha: null };
  if (!res.ok) throw new Error(`state load -> HTTP ${res.status}`);
  const json = res.json;
  if (json?.encoding !== "base64" || typeof json.content !== "string") throw new Error("state load -> malformed body");
  const prior = JSON.parse(Buffer.from(json.content, "base64").toString("utf8"));
  return { prior, fileSha: json.sha };
}

/** Idempotent: writes only when the snapshot core actually changed, so the
 * state branch commit history is a change log, not run noise. */
async function saveState(state, fileSha) {
  const body = JSON.stringify(state, null, 2) + "\n";
  const res = await api(`/repos/${REPO}/contents/${STATE_PATH}`, {
    method: "PUT",
    body: JSON.stringify({
      message: `watchdog state ${state.updatedAt}`,
      content: Buffer.from(body, "utf8").toString("base64"),
      branch: STATE_BRANCH,
      ...(fileSha ? { sha: fileSha } : {}),
    }),
  });
  if (!res.ok) throw new Error(`state save -> HTTP ${res.status} ${JSON.stringify(res.json?.message ?? "")}`);
  console.log(`pipeline-watchdog: state saved on ${STATE_BRANCH}`);
}

// ---------------------------------------------------------------- canary

async function lastSuccessAgeMs(workflow) {
  if (!workflow) return null;
  const res = await api(`/repos/${REPO}/actions/workflows/${workflow}/runs?branch=main&status=success&per_page=1`);
  if (res.status === 404) return Number.POSITIVE_INFINITY; // workflow gone/renamed → maximally stale, never a crash
  if (!res.ok) throw new Error(`canary ${workflow} -> HTTP ${res.status}`);
  const run = res.json?.workflow_runs?.[0];
  return run ? Date.now() - Date.parse(run.run_started_at) : null;
}

async function startupFailures24h() {
  const since = new Date(Date.now() - STARTUP_SCAN_H * 60 * 60 * 1000).toISOString().split(".")[0] + "Z";
  const created = encodeURIComponent(">=" + since);
  const runs = await paged(`/repos/${REPO}/actions/runs?created=${created}&per_page=100`, (j) => j.workflow_runs ?? []);
  return runs.filter((r) => r.conclusion === "startup_failure" || r.conclusion === "stuck");
}

// ---------------------------------------------------------------- billing

export async function billingProbe(token) {
  if (!token) return { status: "unconfigured" };
  let res;
  let json;
  try {
    res = await fetch(`${API}${ORG_BILLING_PATH}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(fetchTimeoutMs()),
    });
    // The body read is INSIDE the try (THI-2271 review round 2): a timeout
    // during the body must degrade to the read-failed alert below, not kill
    // the run with exit 2 and no alert.
    json = await res.json();
  } catch {
    // A timeout/hung read IS a failed billing read: degrade to the alerting
    // branch (http 0) instead of bubbling an abort that would kill the whole
    // run without any alert.
    console.error("pipeline-watchdog: billing read failed (timeout, unreachable, or unreadable body)");
    return { status: "read-failed", json: { http: 0 } };
  }
  if (!res.ok) {
    console.error(`pipeline-watchdog: billing read failed (HTTP ${res.status})`);
    return { status: "read-failed", json: { http: res.status } };
  }
  return { status: "ok", json };
}

// ---------------------------------------------------------------- deliver

async function findTrackingIssue() {
  const issues = await paged(`/repos/${REPO}/issues?state=open`, (j) => j);
  const candidates = issues.filter(
    (i) => !i.pull_request && i.title === TRACKING_TITLE && (i.user?.type === "Bot" || i.user?.login === "github-actions[bot]"),
  );
  return candidates.sort((a, b) => b.number - a.number)[0] ?? null;
}

function runUrl() {
  return `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID ?? "0"}`;
}

export function alertBody(findings, opts) {
  const out = [];
  out.push(`## Pipeline watchdog alert (${opts.mode})`);
  out.push("");
  out.push(`- **Run:** ${new Date().toISOString().replace("T", " ").slice(0, 19)}Z ([workflow run](${runUrl()}))`);
  if (opts.drill) out.push("- **DRILL:** triggered via a drill input — production state was NOT changed; this alert proves the detection → alert path end-to-end (THI-2197 acceptance).");
  for (const f of findings) {
    out.push("");
    const marker = `<!-- watchdog-fp=${f.fingerprint} -->`;
    if (f.kind === "var-change") {
      out.push(`### Deploy variable ${f.change}: \`${f.name}\` (${f.critical ? "**critical — deploy arm switch**" : "notice"})`);
      out.push("");
      out.push(`- old value hash: ${hashShort(f.from)}`);
      out.push(`- new value hash: ${hashShort(f.to)}`);
      out.push(marker);
      out.push("");
      out.push("First response: docs/pipeline-watchdog.md §Deploy-variable change. If this flip was intentional, record it on this issue (who/when/why) — the alert itself is the audit trail.");
    } else if (f.kind === "deploy-sha-not-on-main") {
      out.push(`### Deployed SHA is NOT an ancestor of main (${f.ancestor})`);
      out.push("");
      out.push(`- deployed: \`${opts.deployedSha}\``);
      out.push(`- main HEAD: \`${opts.headSha}\``);
      out.push(marker);
      out.push("");
      out.push("Signature of a force-push rewrite of `main`, or a deployed SHA that no longer exists on main. First response: docs/pipeline-watchdog.md §Deployed-SHA ancestry. Check `git reflog`/audit log for force-push events; treat any unreviewed rewrite as an incident.");
    } else if (f.kind === "deploy-drift") {
      out.push("### main is ahead of the deployed SHA (deploy drift)");
      out.push("");
      out.push(`- deployed: \`${opts.deployedSha}\` · main HEAD: \`${opts.headSha}\` · ahead by ${opts.aheadBy} commit(s)`);
      out.push(`- oldest undeployed commit: ${opts.oldestIso ?? "unknown"} (grace ${Math.round(DRIFT_GRACE_MS / 60000)} min)`);
      out.push(marker);
      out.push("");
      out.push("Merged commits never reached production (THI-640 signature), or deploys are paused (arm switch off — check for a variable alert on this issue). First response: docs/pipeline-watchdog.md §Deploy drift.");
    } else if (f.kind === "billing-read-failed") {
      out.push(`### Actions billing read failed (HTTP ${f.http})${f.drill ? " — [DRILL]" : ""}`);
      out.push("");
      out.push(marker);
      out.push("");
      out.push("The probe could not read org Actions billing. If unconfigured-by-design this fires only under drill; otherwise the billing token expired or the API is failing. First response: docs/pipeline-watchdog.md §Billing.");
    } else if (f.kind === "billing-overage") {
      out.push("### Actions minutes overage");
      out.push("");
      out.push(`- used ${f.used} min / included ${f.included} min · ${f.daysLeft ?? "?"} day(s) left in cycle`);
      out.push(marker);
      out.push("");
      out.push("Exceeding included minutes risks job rejection when the spending limit is hit (THI-640 signature). First response: docs/pipeline-watchdog.md §Billing.");
    } else if (f.kind === "actions-liveness") {
      out.push("### Actions liveness canary degraded");
      out.push("");
      const bits = [];
      if (f.gateStale) bits.push("scheduled workflow success is stale (>24h)");
      if (f.watchdogStale) bits.push("watchdog own success is stale (>24h)");
      if (f.startupFailures > 0) bits.push(`${f.startupFailures} startup_failure/stuck run(s) in the last 24h`);
      out.push(`- ${bits.join("; ")}`);
      out.push(marker);
      out.push("");
      out.push("An org-wide Actions outage (billing failure kills every job at startup — THI-640) or a broken schedule. First response: docs/pipeline-watchdog.md §Liveness.");
    }
  }
  out.push("");
  out.push("Alerts deduplicate per fingerprint (`watchdog-fp=…`): variable-change alerts are per-occurrence (one fingerprint per run), so a repeat of the same change re-alerts; persistent conditions report once per change/cycle/day. Only alerts posted by this workflow count toward dedupe. Runbook: docs/pipeline-watchdog.md.");
  return out.join("\n");
}

async function deliver(findings, opts, dryRun) {
  if (!findings.length) {
    console.log("pipeline-watchdog: no findings");
    return false;
  }
  if (dryRun) {
    console.log(`pipeline-watchdog: dry run — ${findings.length} finding(s), no issue writes`);
    for (const f of findings) console.log(`  - ${f.kind} ${f.name ?? ""} fp=${f.fingerprint.slice(0, 12)}`);
    return true;
  }
  const issue = await findTrackingIssue();
  const markers = issue ? await collectMarkersPaged(issue) : { fps: new Set() };
  const fresh = selectNewFindings(markers, findings);
  if (!fresh.length) {
    console.log(issue ? `pipeline-watchdog: findings already reported on #${issue.number}` : "pipeline-watchdog: nothing new to report");
    return false;
  }
  const body = alertBody(fresh, opts);
  if (!issue) {
    const res = await api(`/repos/${REPO}/issues`, { method: "POST", body: JSON.stringify({ title: TRACKING_TITLE, body }) });
    if (!res.ok) throw new Error(`issue create -> HTTP ${res.status}`);
    console.log(`pipeline-watchdog: opened tracking issue #${res.json.number}`);
  } else {
    const res = await api(`/repos/${REPO}/issues/${issue.number}/comments`, { method: "POST", body: JSON.stringify({ body }) });
    if (!res.ok) throw new Error(`issue comment -> HTTP ${res.status}`);
    console.log(`pipeline-watchdog: appended alert to tracking issue #${issue.number}`);
  }
  return true;
}

async function collectMarkersPaged(issue) {
  const comments = await paged(`/repos/${REPO}/issues/${issue.number}/comments`, (j) => j);
  return collectMarkers([
    { author: issue.user, text: issue.body ?? "" },
    ...comments.map((c) => ({ author: c.user, text: c.body ?? "" })),
  ]);
}

// ---------------------------------------------------------------- modes

async function modeWatchdog(args) {
  if (!args.dryRun) await ensureStateBranch(); // branch creation is a write — dry runs must not touch the repo
  const { prior, fileSha } = await loadState();

  // 1. variable snapshot diff (drill injection compares without touching prod)
  const realSnap = snapshotVars(process.env.VARS_JSON ?? "{}");
  const snap = { ...realSnap, ...Object.fromEntries(Object.entries(args.drillVars ?? {}).map(([k, v]) => [k, sha256hex(v)])) };
  // the drill override participates in the diff (drill findings get reported,
  // in the drill fingerprint namespace) but NEVER in the saved baseline — the
  // state must track reality only
  const findings = prior
    ? varFindings(prior.vars, snap, { drill: Object.keys(args.drillVars ?? {}).length > 0, occurrence: occurrenceId() })
    : [];
  if (!prior) console.log("pipeline-watchdog: no prior state — recording baseline (no variable alerts this run)");
  if (Object.keys(args.drillVars ?? {}).length) {
    console.log(`pipeline-watchdog: DRILL — injected ${Object.keys(args.drillVars).join(", ")} into the comparison (production variables untouched)`);
  }

  // 2. deployed-SHA ancestry — `resolvedSha` is what state stores (always the
  // real API result); `deployedSha` is the value checks run against (drill
  // substitution must never leak into the saved baseline).
  const head = await headSha();
  const resolved = await resolveDeployedSha();
  const resolvedSha = resolved?.sha ?? null;
  let deployedSha = resolvedSha;
  let deployed = resolved;
  if (args.drillDeployedSha) {
    console.log(`pipeline-watchdog: DRILL — substituting deployed SHA ${args.drillDeployedSha} (saved state keeps the resolved SHA)`);
    deployedSha = args.drillDeployedSha;
    deployed = { sha: deployedSha, runUrl: "drill" };
  }
  let ancestor = "ok";
  let gap = null;
  let inFlight = false;
  if (deployedSha) {
    ancestor = ancestry(deployedSha, head);
    if (ancestor === "shallow") throw new Error("checkout is shallow — fetch-depth: 0 required");
    if (ancestor === "ok") {
      gap = await compareGap(deployedSha, head);
      if (gap && gap.aheadBy > 0) inFlight = await hasInFlight(head);
    }
  } else {
    console.log("pipeline-watchdog: no successful deploy run found yet — skipping ancestry checks");
  }
  let oldestAgeMs = null;
  if (gap?.oldestIso) oldestAgeMs = Date.now() - Date.parse(gap.oldestIso);
  const decision = deployedSha
    ? driftDecision({
        ancestor,
        aheadBy: gap?.aheadBy ?? 0,
        oldestAgeMs,
        inFlight,
        deployable: gap?.deployable ?? true,
        truncated: gap?.truncated ?? false,
        graceMs: DRIFT_GRACE_MS,
      })
    : null;
  findings.push(...deployFindings(decision, { drill: Boolean(args.drillDeployedSha), deployedSha, head }));

  // 3. liveness canary (cheap; org-wide outage shows up here)
  const startup = await startupFailures24h();
  const canary = {
    gateAgeMs: await lastSuccessAgeMs(GATE_WORKFLOW),
    watchdogAgeMs: null, // this run proves own liveness; staleness only meaningful from billing mode's history read
    startupFailures: startup.length,
    windowKey: new Date().toISOString().slice(0, 10),
  };
  findings.push(...billingFindings({ billingStatus: "unconfigured", billingJson: null, drill: false, canary }));

  // deliver BEFORE saving state: an alerting change must not silently
  // become the new baseline even if issue delivery later retries
  const reported = await deliver(findings, { mode: "watchdog", drill: Boolean(Object.keys(args.drillVars ?? {}).length || args.drillDeployedSha), deployedSha, headSha: head, aheadBy: gap?.aheadBy ?? 0, oldestIso: gap?.oldestIso ?? null }, args.dryRun);
  if (!args.dryRun) {
    const nextCore = { vars: realSnap, deployedSha: resolvedSha };
    const priorCore = prior ? { vars: prior.vars, deployedSha: prior.deployedSha } : null;
    if (!priorCore || JSON.stringify(priorCore) !== JSON.stringify(nextCore)) {
      await saveState({ version: 1, updatedAt: new Date().toISOString(), ...nextCore }, fileSha);
    } else {
      console.log("pipeline-watchdog: state unchanged — no write");
    }
  }
  return { reported };
}

async function modeBilling(args) {
  const token = process.env.ACTIONS_BILLING_TOKEN ?? "";
  if (!token && !args.drillBillingFailure) {
    console.log("pipeline-watchdog: ACTIONS_BILLING_TOKEN not configured — canary-only probe (documented posture; provision the org billing token to enable the API probe)");
  }
  const probe = args.drillBillingFailure ? { status: "read-failed", json: { http: 401 } } : await billingProbe(token || "");
  if (probe.status === "ok") {
    const b = probe.json;
    console.log(`pipeline-watchdog: billing ok — used ${b.total_minutes_used} / included ${b.included_minutes} min, ${b.days_left_in_billing_cycle} day(s) left in cycle`);
  }
  const lastGate = await lastSuccessAgeMs(GATE_WORKFLOW);
  const lastSelf = await lastSuccessAgeMs("pipeline-watchdog.yml");
  const startup = await startupFailures24h();
  const canary = {
    gateAgeMs: lastGate,
    watchdogAgeMs: lastSelf,
    startupFailures: startup.length,
    windowKey: new Date().toISOString().slice(0, 10),
  };
  const findings = billingFindings({ billingStatus: probe.status, billingJson: probe.json, drill: Boolean(args.drillBillingFailure), canary });
  return { reported: await deliver(findings, { mode: "billing", drill: Boolean(args.drillBillingFailure) }, args.dryRun) };
}

// ---------------------------------------------------------------- main

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`pipeline-watchdog: ${e.message}`);
    return 2;
  }
  console.log(`pipeline-watchdog: ${args.mode} mode on ${REPO}${args.dryRun ? " (dry run)" : ""}`);
  if (!REPO) {
    console.error("pipeline-watchdog: GITHUB_REPOSITORY not set");
    return 2;
  }
  try {
    const { reported } = args.mode === "billing" ? await modeBilling(args) : await modeWatchdog(args);
    return args.failOnFindings && reported ? 1 : 0;
  } catch (e) {
    console.error(`pipeline-watchdog: operational error: ${e.message}`);
    return 2;
  }
}

const invokedAsMain =
  process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedAsMain) {
  process.exit(await main());
}
