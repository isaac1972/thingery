// Rule v2 companion tests (THI-2394) — semantics mirrored from platform
// scripts/approval-validity.mjs (THI-2318, Security sign-off THI-2328).
//
// Coverage:
//   S1 freshness  — submitted_at >= earliest check-run created_at on the tip
//                   (incident shapes #461/#485/#488: a pre-rewrite approval
//                   whose commit_id GitHub repainted onto the new head must
//                   REFUSE; a fresh post-push approval must PASS).
//   S2 body pin   — bot approvals keep the THI-1989 pin requirement under the
//                   maximal-hex-token matcher (12–40 hex, token boundaries).
//   S0 desync     — merge tip != recorded PR head (pull-ref staleness).
//   --verify-pr   — single-PR pre-merge verdict end-to-end over a stubbed
//                   fetch seam (exit codes 0/2/3/5/7, drill watermark).
//   Watermark     — ACTIVATED (THI-3078, 2026-12-06): merges AT/AFTER
//                   RULE_V2_SINCE are judged by v2 (production default);
//                   pre-watermark merges keep v1 verdicts (no retro false
//                   positives). The drill flag only moves the boundary
//                   earlier (strengthen-only clamp).
//   Retired       — the retired identity is scoped by merge time on the v2
//                   path (THI-2774 + THI-3078): post-as-of or open-PR =
//                   counts as nothing; proven pre-as-of = bot pin path.
//
// Pure tests + fetch-seam stubbing: no GitHub access, no DB.

import { afterEach, describe, expect, it, vi } from "vitest";

process.env.GITHUB_REPOSITORY = "thingery/thingery";
process.env.GITHUB_TOKEN = "test-token";

const gate = await import("../scripts/check-merge-gate.mjs");
const {
  RULE_V2_SINCE,
  RULE_V2_SINCE_MS,
  RETIRED_SINCE_MS,
  isFullSha,
  bodyPinsHead,
  earliestCheckRunAt,
  v2ApprovalVerdict,
  desyncFinding,
  latestDecisional,
  validApprovals,
  headCoverageViolation,
  collectMarkers,
  selectNewFindings,
  parseArgs,
  verifyPullRequest,
} = gate as Record<string, any>;

// ---- fixtures: the 2026-12-01 incident shape (thingery#485, class #461/#488)
// 15:16:20Z approval on the pre-rewrite head -> force-push rewrites the head
// at 16:34:40Z (check runs created server-side) -> GitHub repaints commit_id
// -> merged 17:36:19Z.

const OLD_SHA = "9ba70f5e1d2c3b4a5f6e7d8c9a0b1c2d3e4f5a6b";
const TIP = "036f0299fd12560adcee799687716c951b532686";
const TIP_12 = "036f0299fd12";

const CHECK_RUNS_TIP = [
  { name: "test", head_sha: TIP, created_at: "2026-12-01T16:40:00Z" },
  { name: "build", head_sha: TIP, created_at: "2026-12-01T16:34:40Z" }, // earliest
  { name: "test", head_sha: OLD_SHA, created_at: "2026-12-01T15:00:00Z" }, // other head — ignored
];

// Live REST API shape (verified against thingery/thingery, THI-2394): check
// runs expose `started_at`, NOT `created_at`. Platform's literal
// implementation reads only `created_at` — its fixtures would never match the
// live API (latent platform bug, reported upstream; see the S1 field note).
const CHECK_RUNS_TIP_LIVE_SHAPE = [
  { name: "ci", head_sha: TIP, started_at: "2026-12-01T16:38:12Z" },
  { name: "markers", head_sha: TIP, started_at: "2026-12-01T16:36:05Z" }, // earliest started_at
  { name: "neither-field", head_sha: TIP }, // ignored — unparsable
];

const incidentHumanReview = {
  state: "APPROVED",
  user: { login: "alice" },
  submitted_at: "2026-12-01T15:16:20Z", // pre-rewrite
  commit_id: TIP, // repainted by GitHub (the incident)
  body: "LGTM",
};

const incidentBotReview = {
  state: "APPROVED",
  user: { login: "thingery-review-machine" },
  submitted_at: "2026-12-01T15:16:20Z",
  commit_id: TIP, // repainted
  body: `Approved. Head ${OLD_SHA.slice(0, 12)} pinned. Verdict: THI-2287 @ 2026-12-01T15:10:00Z`, // pins the OLD head
};

const freshHumanReview = {
  state: "APPROVED",
  user: { login: "bob" },
  submitted_at: "2026-12-01T16:50:00Z", // post-push
  commit_id: TIP,
  body: "LGTM",
};

const freshBotReview = {
  state: "APPROVED",
  user: { login: "thingery-review-machine" },
  submitted_at: "2026-12-01T16:50:00Z",
  commit_id: TIP,
  body: `Approved. Head ${TIP_12} pinned. Verdict: THI-2287 @ 2026-12-01T16:45:00Z`,
};

const mergedPr = (overrides: Record<string, unknown> = {}) => ({
  number: 485,
  merged_at: "2026-12-01T17:36:19Z",
  head: { sha: TIP, ref: "ops/thi-2287-canary-wording" },
  ...overrides,
});

const v2DrillSince = Date.parse("2026-12-01T00:00:00Z");

// ---------------------------------------------------------------- watermark

describe("RULE_V2_SINCE — activation boundary (THI-3078 gated flip)", () => {
  it("is the declared activation instant — the same instant as platform's activation (THI-3071); flip gated: Security review + CEO sign-off", () => {
    expect(RULE_V2_SINCE).toBe("2026-12-06T12:00:00Z");
    expect(RULE_V2_SINCE_MS).toBe(Date.parse("2026-12-06T12:00:00Z"));
  });
});

// ---------------------------------------------------------------- S2 grammar

describe("bodyPinsHead — maximal-hex-token matcher (platform rule v2 R1)", () => {
  it("accepts a canonical 40-hex token", () => {
    expect(bodyPinsHead(`Approved. Head ${TIP} pinned.`, TIP)).toBe(true);
  });

  it("accepts a 12-hex prefix as a standalone token", () => {
    expect(bodyPinsHead(`approved ${TIP_12}`, TIP)).toBe(true);
  });

  it("accepts 13–39 hex prefixes and is case-insensitive on both sides", () => {
    const upper = TIP.toUpperCase();
    expect(bodyPinsHead(`head ${upper.slice(0, 20)} verified`, TIP)).toBe(true);
    expect(bodyPinsHead(`head ${TIP.slice(0, 20).toUpperCase()} verified`, upper)).toBe(true);
  });

  it("accepts tokens of every length 12–40", () => {
    expect(bodyPinsHead(`approved ${TIP.slice(0, 12)}`, TIP)).toBe(true);
    expect(bodyPinsHead(`approved ${TIP.slice(0, 20)}`, TIP)).toBe(true);
    expect(bodyPinsHead(`approved ${TIP.slice(0, 39)}`, TIP)).toBe(true);
    expect(bodyPinsHead(`approved ${TIP}`, TIP)).toBe(true);
  });

  it("rejects tokens shorter than 12 hex chars", () => {
    expect(bodyPinsHead(`approved ${TIP.slice(0, 11)}`, TIP)).toBe(false);
    // Legacy 7-hex short forms (pre-v2 detector fixtures) do NOT satisfy the
    // platform R1 floor — the review helper emits the full 40-hex sha.
    expect(bodyPinsHead(`Head ${TIP.slice(0, 7)} pinned.`, TIP)).toBe(false);
  });

  it("rejects a 12-hex fragment embedded in a longer token (no token boundary)", () => {
    // A 64-hex tree hash that happens to start with the tip prefix is not a pin.
    const treeHash = TIP_12 + "c".repeat(52);
    expect(treeHash.startsWith(TIP_12)).toBe(true);
    expect(bodyPinsHead(`tree ${treeHash}`, TIP)).toBe(false);
  });

  it("rejects tokens longer than 40 hex chars even when equal to the tip", () => {
    expect(bodyPinsHead(`${TIP}${"ab".repeat(20)}`, TIP)).toBe(false);
  });

  it("rejects non-prefix tokens and non-string bodies", () => {
    expect(bodyPinsHead(`approved ${"123456789abc"}`, TIP)).toBe(false);
    expect(bodyPinsHead(null, TIP)).toBe(false);
    expect(bodyPinsHead(undefined, TIP)).toBe(false);
  });

  it("rejects a malformed tip", () => {
    expect(bodyPinsHead(`approved ${TIP_12}`, "036f0299")).toBe(false);
    expect(bodyPinsHead(`approved ${TIP_12}`, null)).toBe(false);
  });

  it("still accepts the review helper's canonical emission (review-submit.mjs: full 40-hex `Head <sha> pinned.`)", () => {
    expect(bodyPinsHead(`Approved. Head ${TIP} pinned. Verdict: THI-2287 @ 2026-12-01T16:45:00Z`, TIP)).toBe(true);
  });
});

// ---------------------------------------------------------------- S1 evidence

describe("earliestCheckRunAt — server-side push evidence", () => {
  it("returns the earliest created_at among runs on the tip (ISO)", () => {
    expect(earliestCheckRunAt(CHECK_RUNS_TIP, TIP)).toBe("2026-12-01T16:34:40Z");
  });

  it("falls back to started_at — the field the REST API actually returns (live shape)", () => {
    expect(earliestCheckRunAt(CHECK_RUNS_TIP_LIVE_SHAPE, TIP)).toBe("2026-12-01T16:36:05Z");
  });

  it("prefers created_at over started_at when both exist", () => {
    const both = [{ head_sha: TIP, created_at: "2026-12-01T16:34:40Z", started_at: "2026-12-01T16:59:00Z" }];
    expect(earliestCheckRunAt(both, TIP)).toBe("2026-12-01T16:34:40Z");
  });

  it("ignores runs on other heads and unparsable created_at", () => {
    expect(earliestCheckRunAt([{ head_sha: TIP, created_at: "garbage" }, ...CHECK_RUNS_TIP], TIP)).toBe(
      "2026-12-01T16:34:40Z",
    );
  });

  it("returns null when no runs exist on that head or the tip is malformed", () => {
    expect(earliestCheckRunAt(CHECK_RUNS_TIP, OLD_SHA)).toBe("2026-12-01T15:00:00Z"); // filters to the queried head
    expect(earliestCheckRunAt(CHECK_RUNS_TIP, "f".repeat(40))).toBeNull();
    expect(earliestCheckRunAt([], TIP)).toBeNull();
    expect(earliestCheckRunAt(null, TIP)).toBeNull();
    expect(earliestCheckRunAt(CHECK_RUNS_TIP, TIP_12)).toBeNull();
  });
});

// ---------------------------------------------------------------- rule v2 verdicts

describe("v2ApprovalVerdict — incident shapes", () => {
  it("REFUSES the #485/#461/#488 shape: pre-rewrite approval + repainted commit_id (human)", () => {
    const v = v2ApprovalVerdict(incidentHumanReview, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("S1 stale"))).toBe(true);
    expect(v.failures.join(" ")).toContain("2026-12-01T15:16:20Z");
    expect(v.failures.join(" ")).toContain("2026-12-01T16:34:40Z");
    // The repaint alone must not rescue it: no attachment failure may appear…
    expect(v.failures.some((f: string) => f.startsWith("attachment"))).toBe(false);
    // …S1 is the refusing check.
    expect(v.failures).toHaveLength(1);
  });

  it("REFUSES the bot variant: pre-rewrite approval + repainted commit_id + stale pin", () => {
    const v = v2ApprovalVerdict(incidentBotReview, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("S1 stale"))).toBe(true);
    expect(v.failures.some((f: string) => f.startsWith("S2 unpinned"))).toBe(true);
  });

  it("PASSES a fresh post-push human approval with commit_id == tip", () => {
    const v = v2ApprovalVerdict(freshHumanReview, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(true);
    expect(v.failures).toEqual([]);
  });

  it("PASSES against live-shape check runs (started_at only) — the incident shape still refuses", () => {
    expect(v2ApprovalVerdict(freshHumanReview, { tip: TIP, checkRuns: CHECK_RUNS_TIP_LIVE_SHAPE }).ok).toBe(true);
    const v = v2ApprovalVerdict(incidentHumanReview, { tip: TIP, checkRuns: CHECK_RUNS_TIP_LIVE_SHAPE });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("S1 stale"))).toBe(true);
  });

  it("PASSES a fresh post-push bot approval with the canonical pin", () => {
    const v = v2ApprovalVerdict(freshBotReview, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(true);
  });
});

describe("v2ApprovalVerdict — S2 body pin (bots)", () => {
  it("refuses a fresh bot approval without a pin even though commit_id == tip (THI-2003: commit_id never decides the bot path)", () => {
    const v = v2ApprovalVerdict({ ...freshBotReview, body: "LGTM, no pin" }, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("S2 unpinned"))).toBe(true);
  });

  it("accepts a fresh bot approval pinned by a bare 12-hex token (v2 grammar, no keyword)", () => {
    const v = v2ApprovalVerdict({ ...freshBotReview, body: `ok ${TIP_12}` }, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(true);
  });
});

describe("v2ApprovalVerdict — human attachment + fail-closed evidence", () => {
  it("accepts a pin alone (commit_id absent — corroborating only)", () => {
    const v = v2ApprovalVerdict({ ...freshHumanReview, commit_id: null, body: `reviewed ${TIP.slice(0, 20)}` }, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(true);
  });

  it("refuses a fresh human approval with neither pin nor commit_id == tip", () => {
    const v = v2ApprovalVerdict({ ...freshHumanReview, commit_id: OLD_SHA, body: "LGTM" }, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("attachment"))).toBe(true);
  });

  it("refuses when no check runs exist on the tip (S1 unverifiable — bot and human)", () => {
    for (const review of [freshHumanReview, freshBotReview]) {
      const v = v2ApprovalVerdict(review, { tip: TIP, checkRuns: [] });
      expect(v.ok).toBe(false);
      expect(v.failures.some((f: string) => f.startsWith("S1 unverifiable"))).toBe(true);
    }
  });

  it("refuses when runs exist but carry no parsable timestamp (fail closed)", () => {
    const v = v2ApprovalVerdict(freshHumanReview, { tip: TIP, checkRuns: [{ head_sha: TIP }] });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("S1 unverifiable"))).toBe(true);
  });

  it("refuses unparsable submitted_at (fail closed, THI-2003 pattern)", () => {
    const v = v2ApprovalVerdict({ ...freshHumanReview, submitted_at: "not-a-date" }, { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("S1 unverifiable"))).toBe(true);
  });

  it("refuses non-APPROVED states and malformed tips", () => {
    expect(v2ApprovalVerdict({ ...freshHumanReview, state: "DISMISSED" }, { tip: TIP, checkRuns: CHECK_RUNS_TIP }).ok).toBe(false);
    expect(v2ApprovalVerdict({ ...freshHumanReview, state: "CHANGES_REQUESTED" }, { tip: TIP, checkRuns: CHECK_RUNS_TIP }).ok).toBe(false);
    expect(v2ApprovalVerdict(freshHumanReview, { tip: TIP_12, checkRuns: CHECK_RUNS_TIP }).ok).toBe(false);
  });

  it("refuses an approval submitted after a LATER push than the evidence window start — freshness is vs the tip's earliest run, not merge time", () => {
    // submitted between the two runs on the tip: still >= earliest -> PASS.
    const between = { ...freshHumanReview, submitted_at: "2026-12-01T16:37:00Z" };
    expect(v2ApprovalVerdict(between, { tip: TIP, checkRuns: CHECK_RUNS_TIP }).ok).toBe(true);
    // submitted before the earliest run: stale, even though before merge too.
    expect(v2ApprovalVerdict(incidentHumanReview, { tip: TIP, checkRuns: CHECK_RUNS_TIP }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------- S0 desync

describe("desyncFinding — merged tip vs recorded PR head", () => {
  it("flags a two-parent merge whose second parent differs from the recorded head", () => {
    const d = desyncFinding(mergedPr(), { parents: [{ sha: "1111" }, { sha: OLD_SHA }] });
    expect(d).toEqual({ kind: "desync", recorded: TIP, mergedTip: OLD_SHA });
  });

  it("returns null when the SHAs agree, for non-merge shapes, or missing data", () => {
    expect(desyncFinding(mergedPr(), { parents: [{ sha: "1111" }, { sha: TIP.toUpperCase() }] })).toBeNull();
    expect(desyncFinding(mergedPr(), { parents: [{ sha: "1111" }] })).toBeNull(); // squash/rebase — out of scope
    expect(desyncFinding(mergedPr(), { parents: [] })).toBeNull();
    expect(desyncFinding(mergedPr(), null)).toBeNull();
    expect(desyncFinding(mergedPr({ merged_at: null }), { parents: [{ sha: "1" }, { sha: OLD_SHA }] })).toBeNull();
    expect(desyncFinding(mergedPr({ head: { sha: "short" } }), { parents: [{ sha: "1" }, { sha: OLD_SHA }] })).toBeNull();
  });
});

// ---------------------------------------------------------------- selection + watermark

describe("latestDecisional — merge-time cutoff selection", () => {
  const t = (iso: string) => Date.parse(iso);

  it("keeps the latest decisional review per reviewer; PENDING/COMMENTED are transparent", () => {
    const reviews = [
      { state: "APPROVED", user: { login: "a" }, submitted_at: "2026-12-01T10:00:00Z" },
      { state: "APPROVED", user: { login: "a" }, submitted_at: "2026-12-01T11:00:00Z" },
      { state: "COMMENTED", user: { login: "a" }, submitted_at: "2026-12-01T12:00:00Z" },
      { state: "PENDING", user: { login: "b" }, submitted_at: "2026-12-01T12:00:00Z" },
      { state: "CHANGES_REQUESTED", user: { login: "b" }, submitted_at: "2026-12-01T09:00:00Z" },
    ];
    const latest = latestDecisional(reviews, t("2026-12-01T23:00:00Z"));
    expect([...latest.keys()].sort()).toEqual(["a", "b"]);
    expect(latest.get("a")!.submitted_at).toBe("2026-12-01T11:00:00Z");
    expect(latest.get("b")!.state).toBe("CHANGES_REQUESTED");
  });

  it("drops reviews after the cutoff; null cutoff keeps everything", () => {
    const reviews = [{ state: "APPROVED", user: { login: "a" }, submitted_at: "2026-12-01T12:00:00Z" }];
    expect(latestDecisional(reviews, t("2026-12-01T11:00:00Z")).size).toBe(0);
    expect(latestDecisional(reviews, null).size).toBe(1);
  });
});

describe("validApprovals — watermark boundary (expand-only activation)", () => {
  const mergedMs = Date.parse("2026-12-01T17:36:19Z");
  const WATERMARK = Date.parse("2026-12-02T00:00:00Z");

  it("pre-watermark merges keep the v1 verdict — the repainted-commit_id incident approval still counts (the documented blind spot, unchanged until the flip)", () => {
    const valid = validApprovals(mergedPr(), mergedMs, [incidentHumanReview, incidentBotReview], null, null);
    expect(valid).toHaveLength(1);
    expect(valid[0].user.login).toBe("alice");
  });

  it("post-watermark merges are judged by rule v2 — the incident shape refuses, fresh approvals count", () => {
    const checkRuns = CHECK_RUNS_TIP;
    const refused = validApprovals(mergedPr({ merged_at: "2026-12-02T09:00:00Z" }), Date.parse("2026-12-02T09:00:00Z"), [incidentHumanReview], checkRuns, WATERMARK);
    expect(refused).toHaveLength(0);
    const passed = validApprovals(mergedPr({ merged_at: "2026-12-02T09:00:00Z" }), Date.parse("2026-12-02T09:00:00Z"), [freshHumanReview, freshBotReview], checkRuns, WATERMARK);
    expect(passed).toHaveLength(2);
  });

  it("production default (ACTIVATED, THI-3078) — a merge BEFORE the watermark keeps the v1 verdict: the incident approval still counts (no retro-flagging)", () => {
    // Merged 2026-12-05, before RULE_V2_SINCE: v1 judged. Check runs are
    // passed but v1 semantics never consult them — v1-unpinned-bot refsusals
    // etc. stay exactly as they were at merge time.
    const valid = validApprovals(
      mergedPr({ merged_at: "2026-12-05T00:00:00Z" }),
      Date.parse("2026-12-05T00:00:00Z"),
      [incidentHumanReview],
      CHECK_RUNS_TIP,
    );
    expect(valid).toHaveLength(1);
    expect(valid[0].user.login).toBe("alice");
  });

  it("production default — a merge exactly AT the watermark is judged by v2 (inclusive >= boundary): the incident shape refuses", () => {
    const refused = validApprovals(
      mergedPr({ merged_at: RULE_V2_SINCE }),
      RULE_V2_SINCE_MS,
      [incidentHumanReview],
      CHECK_RUNS_TIP,
    );
    expect(refused).toHaveLength(0);
  });

  it("production default — a merge AFTER the watermark requires v2 with no injected watermark: the incident shape refuses, fresh approvals count", () => {
    const mergedAfter = Date.parse("2026-12-06T13:00:00Z");
    const refused = validApprovals(mergedPr({ merged_at: "2026-12-06T13:00:00Z" }), mergedAfter, [incidentHumanReview], CHECK_RUNS_TIP);
    expect(refused).toHaveLength(0);
    const passed = validApprovals(mergedPr({ merged_at: "2026-12-06T13:00:00Z" }), mergedAfter, [freshHumanReview, freshBotReview], CHECK_RUNS_TIP);
    expect(passed).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- retired identity under v2

describe("v2ApprovalVerdict — retired identity scoped by merge time (THI-2774 + THI-3078)", () => {
  // Fresh, pinned, commit_id == tip: would PASS the v2 bot path if the
  // identity were active. The only thing under test is the identity scoping.
  const retiredApproval = (over: Record<string, unknown> = {}) => ({
    state: "APPROVED",
    user: { login: "thingery-review-bot" },
    submitted_at: "2026-12-06T13:10:00Z", // postdates the earliest tip run
    commit_id: TIP,
    body: `Approved. Head ${TIP_12} pinned. Verdict: THI-3078 @ 2026-12-06T13:05:00Z`,
    id: 9,
    ...over,
  });

  it("open-PR posture (no merge time): a retired identity NEVER satisfies the live gate — even fresh + pinned + commit_id == tip", () => {
    const v = v2ApprovalVerdict(retiredApproval(), { tip: TIP, checkRuns: CHECK_RUNS_TIP });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("retired identity"))).toBe(true);
  });

  it("post-as-of merge: retired identity counts as nothing (inclusive RETIRED_SINCE boundary)", () => {
    const v = v2ApprovalVerdict(retiredApproval(), { tip: TIP, checkRuns: CHECK_RUNS_TIP, mergedMs: RETIRED_SINCE_MS });
    expect(v.ok).toBe(false);
    expect(v.failures.some((f: string) => f.startsWith("retired identity"))).toBe(true);
  });

  it("proven pre-as-of merge (retrospective): the retired identity takes the bot pin path — S1 + S2 as for the active machine reviewer", () => {
    const mergedPreAsOf = Date.parse("2026-12-04T15:10:00Z");
    const fresh = v2ApprovalVerdict(retiredApproval({ submitted_at: "2026-12-04T15:00:00Z" }), {
      tip: TIP,
      checkRuns: CHECK_RUNS_TIP,
      mergedMs: mergedPreAsOf,
    });
    expect(fresh.ok).toBe(true);
    const unpinned = v2ApprovalVerdict(retiredApproval({ submitted_at: "2026-12-04T15:00:00Z", body: "LGTM" }), {
      tip: TIP,
      checkRuns: CHECK_RUNS_TIP,
      mergedMs: mergedPreAsOf,
    });
    expect(unpinned.ok).toBe(false);
    expect(unpinned.failures.some((f: string) => f.startsWith("S2 unpinned"))).toBe(true);
  });

  it("validApprovals with the production default: a post-watermark merge does not count a retired-identity approval — it cannot ride the human path", () => {
    const mergedAfter = Date.parse("2026-12-06T13:10:00Z");
    const pr = mergedPr({ merged_at: "2026-12-06T13:10:00Z" });
    expect(validApprovals(pr, mergedAfter, [retiredApproval()], CHECK_RUNS_TIP)).toHaveLength(0);
    // The ACTIVE machine reviewer's otherwise-identical approval counts:
    const active = retiredApproval({ user: { login: "thingery-review-machine" }, id: 10 });
    expect(validApprovals(pr, mergedAfter, [active], CHECK_RUNS_TIP)).toHaveLength(1);
  });
});

describe("headCoverageViolation — v2 grammar counts as coverage in the v2 window", () => {
  const effective = (gate as Record<string, any>).HEAD_COVERAGE_EFFECTIVE_MS;
  const merged = new Date(effective + 60 * 60_000).toISOString();

  it("v1 (default): a bare 12-hex token without the `head` keyword does NOT count as coverage", () => {
    const pr = mergedPr({ merged_at: merged });
    const bot = { state: "APPROVED", user: { login: "thingery-review-machine" }, submitted_at: merged, body: `ok ${TIP_12}` };
    expect(headCoverageViolation(pr, [bot])).not.toBeNull();
  });

  it("v2 window: the same bare token DOES count as coverage (no contradiction with v2ApprovalVerdict)", () => {
    const pr = mergedPr({ merged_at: merged });
    const bot = { state: "APPROVED", user: { login: "thingery-review-machine" }, submitted_at: merged, body: `ok ${TIP_12}` };
    expect(headCoverageViolation(pr, [bot], true)).toBeNull();
    // unpinned bots still flag in the v2 window
    expect(headCoverageViolation(pr, [{ ...bot, body: "LGTM" }], true)).not.toBeNull();
  });
});

// ---------------------------------------------------------------- dedupe family

describe("collectMarkers/selectNewFindings — desync family", () => {
  it("collects gate-desync markers", () => {
    const m = collectMarkers([
      "<!-- gate-violation pr=446 -->",
      "<!-- gate-desync pr=485 -->",
      "<!-- gate-head-coverage pr=450 -->",
    ]);
    expect([...m.desync]).toEqual([485]);
    expect([...m.prs]).toEqual([446]);
    expect([...m.headCoverage]).toEqual([450]);
  });

  it("dedupes previously reported desync PRs and suppresses them from zero-valid", () => {
    const markers = { prs: new Set(), fingerprints: new Set(), citations: new Set(), headCoverage: new Set(), desync: new Set([485]) };
    const out = selectNewFindings(
      markers,
      [485, 490],
      [],
      [],
      [{ number: 485, recorded: OLD_SHA, mergedTip: TIP }, { number: 500, recorded: OLD_SHA, mergedTip: TIP }],
    );
    expect(out.desync.map((d: any) => d.number)).toEqual([500]);
    expect(out.violations).toEqual([490]); // 485 suppressed: already reported desync
  });

  it("a desync flagged in this run suppresses the same PR from the zero-valid table (one alert per PR)", () => {
    const markers = { prs: new Set(), fingerprints: new Set(), citations: new Set(), headCoverage: new Set(), desync: new Set() };
    const out = selectNewFindings(markers, [455, 500], [], [], [{ number: 500, recorded: OLD_SHA, mergedTip: TIP }]);
    expect(out.violations).toEqual([455]);
    expect(out.desync).toHaveLength(1);
  });

  it("tolerates marker objects without a desync family (pre-existing call sites)", () => {
    const markers = { prs: new Set(), fingerprints: new Set(), citations: new Set(), headCoverage: new Set() };
    const out = selectNewFindings(markers, [455], [], [], [{ number: 500, recorded: OLD_SHA, mergedTip: TIP }]);
    expect(out.violations).toEqual([455]);
    expect(out.desync).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- parseArgs

describe("parseArgs — verify-pr mode", () => {
  it("parses --verify-pr and --rule-v2-since (requireIso normalization applies)", () => {
    const args = parseArgs(["--verify-pr", "485", "--rule-v2-since", "2026-12-01T00:00:00Z", "--verbose"]);
    expect(args.verifyPr).toBe(485);
    expect(args.ruleV2Since).toBe("2026-12-01T00:00:00.000Z");
    expect(args.verbose).toBe(true);
  });

  it("rejects a non-numeric PR number and unknown args", () => {
    expect(() => parseArgs(["--verify-pr", "abc"])).toThrow(/PR number/);
    expect(() => parseArgs(["--verify-pr"])).toThrow(/PR number/);
    expect(() => parseArgs(["--nope"])).toThrow(/unknown argument/);
  });

  it("rejects window/dry-run flags in single-PR mode", () => {
    expect(() => parseArgs(["--verify-pr", "5", "--from", "2026-12-01T00:00:00Z"])).toThrow(/single-PR/);
    expect(() => parseArgs(["--verify-pr", "5", "--dry-run"])).toThrow(/single-PR/);
  });
});

// ---------------------------------------------------------------- verify-pr end-to-end

type Route = { pattern: RegExp; status?: number; body: unknown };

function installFetch(routes: Route[]) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String((input as Request)?.url ?? input);
      calls.push(url);
      for (const r of routes) {
        if (r.pattern.test(url)) {
          const status = r.status ?? 200;
          return { ok: status >= 200 && status < 300, status, json: async () => r.body } as Response;
        }
      }
      return { ok: false, status: 404, json: async () => ({ message: "Not Found" }) } as Response;
    }),
  );
  return calls;
}

const OPEN_PR = {
  number: 485,
  state: "open",
  merged_at: null,
  base: { ref: "main" },
  head: { ref: "ops/thi-2287-canary-wording", sha: TIP },
};

function capture(fns: ("log" | "error")[]): string[] {
  const out: string[] = [];
  for (const f of fns) {
    vi.spyOn(console, f).mockImplementation((...a: unknown[]) => out.push(a.map(String).join(" ")));
  }
  return out;
}

describe("verifyPullRequest — end-to-end over the stubbed fetch seam", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("exit 0 — coverage proven under the ACTIVATED default (rule v2, no drill flag): fresh human approval with commit_id == tip and check runs on the tip", async () => {
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\/ops%2Fthi-2287-canary-wording$/, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [freshHumanReview] },
      { pattern: new RegExp(`/commits/${TIP}/check-runs\\?`), body: { check_runs: CHECK_RUNS_TIP, total_count: 3 } },
    ]);
    const logs = capture(["log"]);
    const code = await verifyPullRequest(485);
    expect(code).toBe(0);
    const all = logs.join("\n");
    expect(all).toContain("PROVEN");
    expect(all).toContain("rule v2");
    expect(all).toContain(TIP.slice(0, 12));
    expect(all).toContain("--match-head-commit");
  });

  it("exit 3 in the DEFAULT path (post-activation, no drill flag) — the #485 incident shape refuses with S1 stale: the THI-3057 class is closed by default", async () => {
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [incidentHumanReview] },
      { pattern: new RegExp(`/commits/${TIP}/check-runs\\?`), body: { check_runs: CHECK_RUNS_TIP, total_count: 3 } },
    ]);
    const out = capture(["log", "error"]);
    const code = await verifyPullRequest(485);
    expect(code).toBe(3);
    const all = out.join("\n");
    expect(all).toContain("S1 stale");
    expect(all).toContain("2026-12-01T15:16:20Z");
  });

  it("exit 3 — no approvals on record refuses with the THI-2385 guidance", async () => {
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [] },
      { pattern: new RegExp(`/commits/${TIP}/check-runs\\?`), body: { check_runs: CHECK_RUNS_TIP, total_count: 3 } },
    ]);
    const errs = capture(["error"]);
    const code = await verifyPullRequest(485);
    expect(code).toBe(3);
    const all = errs.join("\n");
    expect(all).toContain("NO approval covering");
    expect(all).toContain("not coverage proof");
  });

  it("exit 3 under the drill watermark — the #485 incident shape refuses with S1 + observed values, fresh approval passes", async () => {
    const crRoute = { pattern: new RegExp(`/commits/${TIP}/check-runs\\?`), body: { check_runs: CHECK_RUNS_TIP, total_count: 3 } };
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [incidentHumanReview] },
      crRoute,
    ]);
    const out = capture(["log", "error"]);
    const code = await verifyPullRequest(485, { v2SinceMs: v2DrillSince });
    expect(code).toBe(3);
    const all = out.join("\n");
    expect(all).toContain("S1 stale");
    expect(all).toContain("2026-12-01T15:16:20Z");
    expect(all).toContain("2026-12-01T16:34:40Z");

    // Same PR, fresh post-push approval: the drill proves PASS too.
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [freshHumanReview] },
      crRoute,
    ]);
    const logs = capture(["log"]);
    const code2 = await verifyPullRequest(485, { v2SinceMs: v2DrillSince });
    expect(code2).toBe(0);
    expect(logs.join("\n")).toContain("rule v2");
  });

  it("exit 3 under the ACTIVATED default — repainted-bot shape (live-observed on #495, THI-2394): commit_id repaint never rescues a bot; the refusal names the S2 pin miss", async () => {
    // GitHub repainted the bot review's commit_id onto the new merge head, so
    // a naive commit_id-vs-head message would print two identical values with
    // a "!=" between them. Under v2 (the default post-THI-3078) bots are
    // decided by body pin alone; S1 passes (approval postdates the tip's
    // earliest run) and S2 refuses on the stale pin.
    const repaintedBotReview = { ...incidentBotReview, submitted_at: "2026-12-02T02:17:59Z" };
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [repaintedBotReview] },
      { pattern: new RegExp(`/commits/${TIP}/check-runs\\?`), body: { check_runs: CHECK_RUNS_TIP, total_count: 3 } },
    ]);
    const out = capture(["log", "error"]);
    const code = await verifyPullRequest(485);
    expect(code).toBe(3);
    const all = out.join("\n");
    expect(all).toContain("S2 unpinned");
    expect(all).not.toContain(`commit_id ${TIP_12} != head ${TIP_12}`);
  });

  it("exit 3 on the rollback-only v1 branch (explicit null watermark) — the repainted-bot refusal keeps the v1 message discipline: body-pin miss, never an equal-values comparison", async () => {
    // Post-THI-3078 the v1 verdict path is reachable only via an explicit
    // null/drill watermark (gated rollback re-nulls RULE_V2_SINCE). The v1
    // message precision stays protected for that path.
    const repaintedBotReview = { ...incidentBotReview, submitted_at: "2026-12-02T02:17:59Z" };
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [repaintedBotReview] },
    ]);
    const out = capture(["log", "error"]);
    const code = await verifyPullRequest(485, { v2SinceMs: null });
    expect(code).toBe(3);
    const all = out.join("\n");
    expect(all).toContain("v1 bot attachment rule not met: review body does not pin head");
    expect(all).toContain("GitHub re-anchors it on head movement");
    expect(all).toContain("observed commit_id");
    expect(all).not.toContain(`commit_id ${TIP_12} != head ${TIP_12}`);
  });

  it("exit 3 under the ACTIVATED default — human approval with foreign commit_id and no pin: the attachment failure names both the pin miss and the commit_id", async () => {
    const legacyHuman = { ...freshHumanReview, commit_id: OLD_SHA, body: "LGTM" };
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [legacyHuman] },
      { pattern: new RegExp(`/commits/${TIP}/check-runs\\?`), body: { check_runs: CHECK_RUNS_TIP, total_count: 3 } },
    ]);
    const out = capture(["log", "error"]);
    const code = await verifyPullRequest(485);
    expect(code).toBe(3);
    const all = out.join("\n");
    expect(all).toContain(`attachment: review neither body-pins head ${TIP_12} nor carries commit_id == head (commit_id ${OLD_SHA.slice(0, 12)})`);
  });

  it("exit 3 on the rollback-only v1 branch (explicit null watermark) — legacy human approval keeps the commit_id/head message", async () => {
    const legacyHuman = { ...freshHumanReview, commit_id: OLD_SHA, body: "LGTM" };
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [legacyHuman] },
    ]);
    const out = capture(["log", "error"]);
    const code = await verifyPullRequest(485, { v2SinceMs: null });
    expect(code).toBe(3);
    const all = out.join("\n");
    expect(all).toContain(`commit_id ${OLD_SHA.slice(0, 12)} != head ${TIP_12} and no body pin`);
  });

  it("exit 3 under the drill watermark — S2: a fresh unpinned bot approval refuses even with repainted commit_id", async () => {
    const freshButUnpinnedBot = { ...incidentBotReview, submitted_at: "2026-12-01T16:50:00Z", body: "LGTM" };
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: TIP } } },
      { pattern: /\/pulls\/485\/reviews\?/, body: [freshButUnpinnedBot] },
      { pattern: new RegExp(`/commits/${TIP}/check-runs\\?`), body: { check_runs: CHECK_RUNS_TIP, total_count: 3 } },
    ]);
    const out = capture(["log", "error"]);
    const code = await verifyPullRequest(485, { v2SinceMs: v2DrillSince });
    expect(code).toBe(3);
    expect(out.join("\n")).toContain("S2 unpinned");
  });

  it("exit 7 — S0 desync: branch ref disagrees with the pull ref", async () => {
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, body: { commit: { sha: OLD_SHA } } },
    ]);
    const errs = capture(["error"]);
    const code = await verifyPullRequest(485);
    expect(code).toBe(7);
    const all = errs.join("\n");
    expect(all).toContain("S0 desync");
    expect(all).toContain("Never merge through a stale sha");
  });

  it("exit 7 — S0: head branch deleted", async () => {
    installFetch([
      { pattern: /\/pulls\/485$/, body: OPEN_PR },
      { pattern: /\/branches\//, status: 404, body: { message: "Not Found" } },
    ]);
    const errs = capture(["error"]);
    expect(await verifyPullRequest(485)).toBe(7);
    expect(errs.join("\n")).toContain("is gone");
  });

  it("exit 5 — merged / closed / wrong-base PRs refuse to pre-merge-verify", async () => {
    const errs = capture(["error"]);
    installFetch([
      { pattern: /\/pulls\/485$/, body: { ...OPEN_PR, state: "closed", merged_at: "2026-12-01T17:36:19Z" } },
    ]);
    expect(await verifyPullRequest(485)).toBe(5);
    installFetch([
      { pattern: /\/pulls\/486$/, body: { ...OPEN_PR, number: 486, base: { ref: "develop" } } },
    ]);
    expect(await verifyPullRequest(486)).toBe(5);
    expect(errs.join("\n")).toContain("nothing to pre-merge-verify");
  });

  it("exit 2 — API failure on the PR fetch", async () => {
    installFetch([{ pattern: /\/pulls\/485$/, status: 500, body: { message: "boom" } }]);
    const errs = capture(["error"]);
    expect(await verifyPullRequest(485)).toBe(2);
    expect(errs.join("\n")).toContain("HTTP 500");
  });
});

// ---------------------------------------------------------------- misc

describe("isFullSha", () => {
  it("accepts exactly 40 hex chars, rejects anything else", () => {
    expect(isFullSha(TIP)).toBe(true);
    expect(isFullSha(TIP.toUpperCase())).toBe(true);
    expect(isFullSha(TIP_12)).toBe(false);
    expect(isFullSha(`${"g".repeat(40)}`)).toBe(false);
    expect(isFullSha(null)).toBe(false);
    expect(isFullSha(undefined)).toBe(false);
  });
});
