// Unit tests for the THI-2774 reviewer-retirement + historical-approval
// grandfather in check-merge-gate.mjs (ADR 0007 amendment 2026-12-04).
//
// Fixtures are shaped after the real thingery#520 merge (merged
// 2026-12-04T15:18:19Z, head e89422c…, two APPROVED reviews by the since-
// retired `thingery-review-bot`): the motivating false-positive case — without
// the grandfather, the next detector backfill or deploy-rerun over #520 would
// report a zero-valid-approval violation.
//
// Scope rule under test: the grandfather exists ONLY on the retrospective
// reconstruction paths (merged-PR scan / deploy-rerun equivalents). The
// pre-merge predicate (verify-pr, which runs approvalCounts against the
// CURRENT time) never grandfathers — a retired identity never satisfies a
// live gate.

import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

import {
  HEAD_COVERAGE_EFFECTIVE_MS,
  RETIRED_REVIEWER_LOGINS,
  RETIRED_SINCE,
  RETIRED_SINCE_MS,
  RULE_V2_SINCE,
  RULE_V2_SINCE_MS,
  headCoverageViolation,
  isDecisionalReviewer,
  latestDecisional,
  validApprovals,
  verdictCitationViolation,
} from "./check-merge-gate.mjs";

// #520 shape (public record): author fedealconada, merged head e89422c…,
// merged 15:18:19Z — before the 20:10:14Z cutover (#522).
const HEAD_520 = "e89422c536838fbbb5cba0043a4fdc54d1bb12a4";
const PR_520 = { number: 520, user: { login: "fedealconada" }, head: { sha: HEAD_520 }, base: { ref: "main" } };
const MERGED_PRE = Date.parse("2026-12-04T15:18:19Z"); // real #520 merged_at (pre-as-of)
const MERGED_AT_CUTOVER = Date.parse("2026-12-04T20:10:14Z"); // == RETIRED_SINCE (#522's instant)
const MERGED_POST = Date.parse("2026-12-04T23:00:00Z"); // strictly after the cutover

const botApproval520 = (over = {}) => ({
  user: { login: "thingery-review-bot" },
  state: "APPROVED",
  submitted_at: "2026-12-04T14:54:09Z",
  commit_id: HEAD_520,
  body: `Security review — PR #520 @ head ${HEAD_520}\n\nVerdict: THI-2773 @ 2026-12-04T14:50:00Z\n\nHead ${HEAD_520} pinned.`,
  id: 1,
  ...over,
});
const machineApproval = (over = {}) =>
  botApproval520({ user: { login: "thingery-review-machine" }, submitted_at: "2026-12-04T14:56:00Z", id: 2, ...over });

// ------------------------------------------------------------ constants

describe("retirement constants (THI-2774)", () => {
  test("RETIRED_SINCE is the #522 cutover instant", () => {
    expect(RETIRED_SINCE).toBe("2026-12-04T20:10:14Z");
    expect(RETIRED_SINCE_MS).toBe(Date.parse("2026-12-04T20:10:14Z"));
  });

  test("the retired set is exactly the retired user login — the inert [bot] App entry is NOT retired", () => {
    expect([...RETIRED_REVIEWER_LOGINS]).toEqual(["thingery-review-bot"]);
    expect(RETIRED_REVIEWER_LOGINS.has("thingery-review-bot[bot]")).toBe(false);
    expect(RETIRED_REVIEWER_LOGINS.has("thingery-review-machine")).toBe(false);
  });

  test("isDecisionalReviewer: active logins always; retired only strictly pre-as-of; unknown merge times fail closed", () => {
    expect(isDecisionalReviewer("thingery-review-machine", MERGED_POST)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-machine", null)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-bot[bot]", MERGED_POST)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-bot", MERGED_PRE)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-bot", MERGED_PRE - 1)).toBe(true);
    // at/after RETIRED_SINCE (inclusive boundary — #522 itself), or unknown:
    expect(isDecisionalReviewer("thingery-review-bot", RETIRED_SINCE_MS)).toBe(false);
    expect(isDecisionalReviewer("thingery-review-bot", MERGED_POST)).toBe(false);
    expect(isDecisionalReviewer("thingery-review-bot", null)).toBe(false);
    expect(isDecisionalReviewer("thingery-review-bot", undefined)).toBe(false);
    expect(isDecisionalReviewer("thingery-review-bot", Number.NaN)).toBe(false);
  });
});

// ------------------------------------------------------------ (a) pre-as-of grandfather

describe("(a) pre-as-of merges: retired-identity approvals count as they did at merge time", () => {
  test("#520-shaped PR: the pre-as-of bot approval counts, head coverage holds — zero violations", () => {
    const valid = validApprovals(PR_520, MERGED_PRE, [botApproval520()]);
    expect(valid.length).toBe(1);
    expect(valid[0].user.login).toBe("thingery-review-bot");
    // head-coverage reconstruction sees the same review (merged_at >= the
    // head-coverage watermark) and the body pin covers the merged head.
    const reviews = [botApproval520()];
    expect(headCoverageViolation(PR_520, reviews)).toBeNull();
  });

  test("grandfathered reviews keep the FULL validity chain: unpinned post-effective bot body still refuses", () => {
    const unpinned = botApproval520({ body: "LGTM, no pin", commit_id: HEAD_520 });
    expect(validApprovals(PR_520, MERGED_PRE, [unpinned]).length).toBe(0);
  });

  test("supersede still applies: a later CHANGES_REQUESTED by the retired identity kills the approval", () => {
    const reviews = [
      botApproval520(),
      botApproval520({ state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T15:00:00Z", id: 3 }),
    ];
    expect(validApprovals(PR_520, MERGED_PRE, reviews).length).toBe(0);
  });
});

// ------------------------------------------------------------ (b) post-as-of

describe("(b) merges at/after RETIRED_SINCE: retired logins count as nothing + anomaly", () => {
  test("same review, merged_at nudged to the cutover instant: zero valid approvals", () => {
    expect(validApprovals(PR_520, MERGED_AT_CUTOVER, [botApproval520()]).length).toBe(0);
    expect(validApprovals(PR_520, MERGED_POST, [botApproval520()]).length).toBe(0);
  });

  test("the post-as-of retired approval surfaces as a retired-identity anomaly naming the login", () => {
    const finding = verdictCitationViolation(botApproval520(), MERGED_AT_CUTOVER);
    expect(finding).toEqual({ kind: "retired-identity", submitted: "2026-12-04T14:54:09Z", login: "thingery-review-bot" });
    expect(verdictCitationViolation(botApproval520(), MERGED_POST).kind).toBe("retired-identity");
  });

  test("unparsable merge time never grandfathers (fail closed, no anomaly flip side: known-post only)", () => {
    expect(validApprovals(PR_520, Number.NaN, [botApproval520()]).length).toBe(0);
    // with no merge context the anomaly kind is not produced (pre-as-of cannot
    // be proven either way); the login simply does not count.
    expect(verdictCitationViolation(botApproval520(), null)).toBeNull();
  });

  test("the anomaly is scoped to APPROVED reviews (a dismissed/changes-requested retired review is not)", () => {
    expect(verdictCitationViolation(botApproval520({ state: "DISMISSED" }), MERGED_POST)).toBeNull();
    expect(verdictCitationViolation(botApproval520({ state: "CHANGES_REQUESTED" }), MERGED_POST)).toBeNull();
  });
});

// ------------------------------------------------------------ (c) live gates never grandfather

describe("(c) pre-merge paths never grandfather (verify-pr predicate)", () => {
  // verifyPullRequest evaluates every candidate with approvalCounts(r, pr,
  // nowMs) — i.e. validApprovals against the CURRENT time. A retired-identity
  // approval (even commit-attached) must never satisfy that gate.
  test("a retired-identity approval does not satisfy the gate at the current time", () => {
    const now = Date.now();
    expect(now).toBeGreaterThanOrEqual(RETIRED_SINCE_MS);
    expect(validApprovals(PR_520, now, [botApproval520()]).length).toBe(0);
    // the fall-through guard: commit_id == head must not rescue the retired login
    expect(validApprovals(PR_520, now, [botApproval520({ commit_id: HEAD_520 })]).length).toBe(0);
    expect(latestDecisional([botApproval520()], null).get("thingery-review-bot")).toBeTruthy();
  });
});

// ------------------------------------------------------------ (d) machine approvals unaffected

describe("(d) thingery-review-machine approvals are unaffected by the retirement", () => {
  test("machine approval counts pre- and post-as-of", () => {
    expect(validApprovals(PR_520, MERGED_PRE, [machineApproval()]).length).toBe(1);
    expect(validApprovals(PR_520, MERGED_POST, [machineApproval()]).length).toBe(1);
    expect(verdictCitationViolation(machineApproval(), MERGED_POST)).toBeNull();
  });

  test("machine + retired approval: only the machine one counts post-as-of", () => {
    const valid = validApprovals(PR_520, MERGED_POST, [botApproval520(), machineApproval()]);
    expect(valid.map((r) => r.user.login)).toEqual(["thingery-review-machine"]);
  });
});

// ------------------------------------------------------------ (e) inert App entry unchanged

describe("(e) the inert thingery-review-bot[bot] App entry keeps its active-set behavior", () => {
  test("the [bot]-suffix login stays on the active bot path (body-pin rule) pre- and post-as-of", () => {
    const appApproval = botApproval520({ user: { login: "thingery-review-bot[bot]" }, id: 4 });
    expect(validApprovals(PR_520, MERGED_PRE, [appApproval]).length).toBe(1);
    expect(validApprovals(PR_520, MERGED_POST, [appApproval]).length).toBe(1);
    // and the retirement does not leak onto the similar-looking App login:
    expect(isDecisionalReviewer("thingery-review-bot[bot]", MERGED_POST)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-bot", MERGED_POST)).toBe(false);
  });

  test("exact-match semantics: a retired-login review never counts as the App entry", () => {
    expect(validApprovals(PR_520, MERGED_POST, [botApproval520({ user: { login: "thingery-review-bot" }, id: 5 })]).length).toBe(0);
  });
});

// ------------------------------------------------------------ gate/freeze byte-sync

describe("gate+freeze active reviewer sets stay byte-identical (THI-2774 invariant)", () => {
  test("check-merge-gate.mjs and check-merge-freeze.mjs declare the same active set; the retired set lives only in the gate", () => {
    const readSet = (path) => {
      const m = readFileSync(new URL(path, import.meta.url), "utf8").match(/const BOT_REVIEWER_LOGINS = new Set\((\[[\s\S]*?\])\);/);
      if (!m) throw new Error(`${path}: BOT_REVIEWER_LOGINS declaration not found`);
      return m[1].replace(/\s+/g, " ");
    };
    expect(readSet("./check-merge-gate.mjs")).toBe(readSet("./check-merge-freeze.mjs"));
    // and it is the ACTIVE set — no retired login inside
    expect(readSet("./check-merge-gate.mjs")).not.toContain('"thingery-review-bot"');
    // head-coverage watermark untouched by this change
    expect(HEAD_COVERAGE_EFFECTIVE_MS).toBe(Date.parse("2026-11-29T00:00:00Z"));
  });
});

// ------------------------------------------------------------ rule v2 activation boundary (THI-3078)

describe("RULE_V2_SINCE — production-default boundary (THI-3078 activation; trigger incident THI-3057, public #556)", () => {
  const V2_PR_HEAD = "036f0299fd12560adcee799687716c951b532686";
  const V2_PR = { number: 556, user: { login: "fedealconada" }, head: { sha: V2_PR_HEAD }, base: { ref: "main" } };
  const CHECK_RUNS = [
    { name: "ci", head_sha: V2_PR_HEAD, created_at: "2026-12-06T10:00:00Z" },
  ];
  // Fresh, commit_id-pinned human approval — v1-valid AND v2-valid.
  const freshHuman = {
    state: "APPROVED",
    user: { login: "isaacrallo-dev" },
    submitted_at: "2026-12-06T11:00:00Z",
    commit_id: V2_PR_HEAD,
    body: "LGTM",
    id: 11,
  };
  // Pre-push approval with GitHub-repainted commit_id — v1-valid, v2-REFUSED
  // (the THI-3057 incident class: v1 alone cannot see it).
  const repainted = {
    state: "APPROVED",
    user: { login: "isaacrallo-dev" },
    submitted_at: "2026-12-06T09:00:00Z",
    commit_id: V2_PR_HEAD,
    body: "LGTM",
    id: 12,
  };

  test("the watermark is the declared activation instant (same instant as platform THI-3071; gated flip, never unilateral)", () => {
    expect(RULE_V2_SINCE).toBe("2026-12-06T12:00:00Z");
    expect(RULE_V2_SINCE_MS).toBe(Date.parse("2026-12-06T12:00:00Z"));
  });

  test("pre-watermark merges keep the v1 verdict under the production default — the repaint blind spot stays as it was at merge time (no retro-judging)", () => {
    const merged = Date.parse("2026-12-06T09:30:00Z");
    const valid = validApprovals(V2_PR, merged, [repainted], CHECK_RUNS);
    expect(valid).toHaveLength(1); // v1 counts it: commit_id == head
  });

  test("at the watermark (inclusive >=) the production default judges v2 — the repainted pre-push approval refuses", () => {
    const valid = validApprovals(V2_PR, RULE_V2_SINCE_MS, [repainted], CHECK_RUNS);
    expect(valid).toHaveLength(0); // S1 stale: 09:00 < 10:00 earliest run
  });

  test("post-watermark merges require v2 under the production default — fresh approvals count, stale ones refuse", () => {
    const merged = Date.parse("2026-12-06T12:30:00Z");
    expect(validApprovals(V2_PR, merged, [freshHuman], CHECK_RUNS)).toHaveLength(1);
    expect(validApprovals(V2_PR, merged, [repainted], CHECK_RUNS)).toHaveLength(0);
  });
});
