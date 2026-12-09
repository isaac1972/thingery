// Unit tests for the gate-integrity detector's pure helpers (ADR 0007,
// Decision 7).
//
// THI-1641 verdict-citation rule — regression coverage for security review
// THI-1646 F1: a citation whose timestamp is regex-valid but unparsable must
// produce a `malformed` finding — never a thrown RangeError — and must not
// defeat a well-formed citation elsewhere in the body.
//
// THI-1989 head coverage — body-pinned SHAs replace `commit_id` trust for bot
// approvals: GitHub re-anchors `commit_id` on head movement and the staleness
// machinery keys on PR-diff change, so a base-sync push can move the merged
// head past every approved commit without a dismissal (the #450 blind spot).
//
// THI-2003 NaN hardening — a bot review whose submitted_at parses to NaN must
// fail closed (non-counting), never fall through to the legacy `commit_id`
// rule (follow-up from the THI-1999 security verdict).
//
// Pure function tests: no GitHub access, no DB.

import { describe, expect, it } from "vitest";
import {
  HEAD_COVERAGE_EFFECTIVE_MS,
  alertBody,
  collectMarkers,
  headCoverageViolation,
  pinnedHeadShas,
  selectNewFindings,
  validApprovals,
  verdictCitationExempt,
  verdictCitationViolation,
} from "../scripts/check-merge-gate.mjs";

const botApproval = (overrides: Record<string, unknown> = {}) => ({
  state: "APPROVED",
  user: { login: "thingery-review-machine" },
  submitted_at: "2026-11-27T12:00:00Z",
  body: "Approved. Head 9ba70f5 pinned. Verdict: THI-1634 @ 2026-11-27T11:00:00Z",
  ...overrides,
});

// ---- THI-1989 fixtures: timestamps are relative to the effective constant so
// the tests survive any future bump of HEAD_COVERAGE_EFFECTIVE_MS.

const EFFECTIVE_ISO = new Date(HEAD_COVERAGE_EFFECTIVE_MS).toISOString();
const postEffectiveIso = (offsetMin: number) => new Date(HEAD_COVERAGE_EFFECTIVE_MS + offsetMin * 60_000).toISOString();
const preEffectiveIso = (offsetMin: number) => new Date(HEAD_COVERAGE_EFFECTIVE_MS - offsetMin * 60_000).toISOString();

const mergedPr = (overrides: Record<string, unknown> = {}) => ({
  number: 450,
  merged_at: postEffectiveIso(60),
  head: { sha: "902b191" },
  ...overrides,
});

const botReview = (overrides: Record<string, unknown> = {}) => ({
  state: "APPROVED",
  user: { login: "thingery-review-machine" },
  submitted_at: postEffectiveIso(30),
  body: "Head 902b191 pinned.",
  ...overrides,
});

const FULL_SHA = "0123456789abcdef0123456789abcdef01234567";

describe("pinnedHeadShas — canonical anchor", () => {
  it("parses the exact canonical line", () => {
    expect(pinnedHeadShas("Head 9ba70f5 pinned.")).toEqual(new Set(["9ba70f5"]));
  });

  it("canonical anchor takes precedence: loose mentions elsewhere in the body are ignored", () => {
    expect(pinnedHeadShas("Head 9ba70f5 pinned.\nsee also head 51124df in the log")).toEqual(new Set(["9ba70f5"]));
  });

  it("accepts full-length canonical SHAs and dedupes repeated canonical lines", () => {
    expect(pinnedHeadShas(`Head ${FULL_SHA} pinned.\nHead ${FULL_SHA} pinned.`)).toEqual(new Set([FULL_SHA]));
  });

  it("rejects a 41+ char token even in canonical position (no partial match)", () => {
    expect(pinnedHeadShas(`Head ${"c".repeat(41)} pinned.`)).toEqual(new Set());
  });
});

describe("pinnedHeadShas — loose fallback", () => {
  it("extracts a short SHA", () => {
    expect(pinnedHeadShas("approved head 51124df")).toEqual(new Set(["51124df"]));
  });

  it("extracts a full 40-char SHA", () => {
    expect(pinnedHeadShas(`head ${FULL_SHA}`)).toEqual(new Set([FULL_SHA]));
  });

  it("extracts backticked pins", () => {
    expect(pinnedHeadShas("`head` `51124df`")).toEqual(new Set(["51124df"]));
  });

  it("extracts punctuation-separated pins", () => {
    expect(pinnedHeadShas("head: 51124df")).toEqual(new Set(["51124df"]));
    expect(pinnedHeadShas("head = abcdef1")).toEqual(new Set(["abcdef1"]));
    expect(pinnedHeadShas("(head) abcdef1")).toEqual(new Set(["abcdef1"]));
  });

  it("is case-insensitive on the head token and lowercases results", () => {
    expect(pinnedHeadShas("HEAD 51124df\nHeAd 902b191")).toEqual(new Set(["51124df", "902b191"]));
  });

  it("collects multiple distinct pins, deduped", () => {
    expect(pinnedHeadShas("head 51124df\nre-pinned head 902b191\nhead 51124df")).toEqual(
      new Set(["51124df", "902b191"]),
    );
  });

  it("rejects uppercase-hex look-alikes (SHA must be lowercase)", () => {
    expect(pinnedHeadShas("head ABCDEF0")).toEqual(new Set());
  });

  it("rejects non-hex look-alikes", () => {
    expect(pinnedHeadShas("head 9ba70g5")).toEqual(new Set());
  });

  it("rejects too-short tokens (6 hex)", () => {
    expect(pinnedHeadShas("head 9ba70f")).toEqual(new Set());
  });

  it("rejects 41+ char hex runs without matching a 40-char prefix", () => {
    expect(pinnedHeadShas(`head ${"d".repeat(41)}`)).toEqual(new Set());
  });

  it("does not match word look-alikes", () => {
    expect(pinnedHeadShas("header 51124df")).toEqual(new Set());
    expect(pinnedHeadShas("ahead 51124df")).toEqual(new Set());
    expect(pinnedHeadShas("overhead 51124df")).toEqual(new Set());
  });

  it("returns empty for pin-less, empty, and null bodies", () => {
    expect(pinnedHeadShas("LGTM")).toEqual(new Set());
    expect(pinnedHeadShas("")).toEqual(new Set());
    expect(pinnedHeadShas(null)).toEqual(new Set());
  });
});

describe("headCoverageViolation", () => {
  it("returns null when a bot approval pins the merged head (covered)", () => {
    expect(headCoverageViolation(mergedPr(), [botReview()])).toBeNull();
  });

  it("coverage is existential over ALL pre-merge bot reviews, not each reviewer's latest only", () => {
    const earlier = botReview({ submitted_at: postEffectiveIso(10), body: "Head 902b191 pinned." });
    const later = botReview({ submitted_at: postEffectiveIso(30), body: "Head 51124df pinned." });
    // Same reviewer supersedes, but the earlier approval's pin still covers the merged head.
    expect(headCoverageViolation(mergedPr(), [earlier, later])).toBeNull();
  });

  it("replays #450: bodies pin 51124df, merged head 902b191 → uncovered", () => {
    const finding = headCoverageViolation(mergedPr(), [botReview({ body: "Head 51124df pinned." })]);
    expect(finding).toEqual({ kind: "uncovered", number: 450, head: "902b191", pinned: ["51124df"] });
  });

  it("unpinned: a post-effective bot approval with no parsable pin fails closed", () => {
    const finding = headCoverageViolation(mergedPr(), [botReview({ body: "LGTM" })]);
    expect(finding).toEqual({ kind: "unpinned", number: 450, head: "902b191", pinned: [] });
  });

  it("returns null for pre-effective merges (grandfathered)", () => {
    const pr = mergedPr({ merged_at: preEffectiveIso(60) });
    const review = botReview({ body: "LGTM", submitted_at: preEffectiveIso(90) });
    expect(headCoverageViolation(pr, [review])).toBeNull();
  });

  it("the boundary instant itself is inclusive", () => {
    const pr = mergedPr({ merged_at: EFFECTIVE_ISO });
    const review = botReview({ body: "Head 51124df pinned.", submitted_at: EFFECTIVE_ISO });
    expect(headCoverageViolation(pr, [review])?.kind).toBe("uncovered");
  });

  it("ignores non-bot reviews: they never provide coverage", () => {
    const human = botReview({ user: { login: "a-human" }, body: "Head 902b191 pinned." });
    // A human pin alone is no coverage — and with no qualifying bot approvals there is no finding.
    expect(headCoverageViolation(mergedPr(), [human])).toBeNull();
    // With a bot approval present, the human pin cannot rescue an uncovered head.
    const bot = botReview({ body: "Head 51124df pinned." });
    expect(headCoverageViolation(mergedPr(), [human, bot])?.kind).toBe("uncovered");
  });

  it("returns null with no approved pre-merge bot reviews (zero-valid is the other detector's job)", () => {
    expect(headCoverageViolation(mergedPr(), [])).toBeNull();
    expect(headCoverageViolation(mergedPr(), [botReview({ state: "COMMENTED" })])).toBeNull();
    // Submitted after the merge → not a pre-merge review.
    expect(headCoverageViolation(mergedPr(), [botReview({ submitted_at: postEffectiveIso(90) })])).toBeNull();
  });

  it("returns null for a non-merged PR", () => {
    expect(headCoverageViolation(mergedPr({ merged_at: null }), [botReview()])).toBeNull();
  });
});

describe("validApprovals — head-pin attachment rule (THI-1989)", () => {
  it("does not count a post-effective bot approval pinning a different head, even with a matching commit_id", () => {
    const pr = mergedPr();
    const review = botReview({ body: "Head 51124df pinned.", commit_id: "902b191" });
    expect(validApprovals(pr, Date.parse(pr.merged_at), [review])).toEqual([]);
  });

  it("counts a post-effective bot approval by body pin alone — commit_id is not consulted", () => {
    const pr = mergedPr();
    const review = botReview({ body: "Head 902b191 pinned.", commit_id: "0000000" });
    expect(validApprovals(pr, Date.parse(pr.merged_at), [review])).toHaveLength(1);
  });

  it("does not count a post-effective bot approval with a correct commit_id but no pin", () => {
    const pr = mergedPr();
    const review = botReview({ body: "LGTM", commit_id: "902b191" });
    expect(validApprovals(pr, Date.parse(pr.merged_at), [review])).toEqual([]);
  });

  it("keeps the legacy commit_id rule for pre-effective bot approvals", () => {
    const pr = mergedPr({ merged_at: preEffectiveIso(60) });
    const attached = botReview({ body: "LGTM", commit_id: "902b191", submitted_at: preEffectiveIso(90) });
    const pinnedButStale = botReview({
      body: "Head 902b191 pinned.",
      commit_id: "0000000",
      submitted_at: preEffectiveIso(90),
    });
    expect(validApprovals(pr, Date.parse(pr.merged_at), [attached])).toHaveLength(1);
    expect(validApprovals(pr, Date.parse(pr.merged_at), [pinnedButStale])).toEqual([]);
  });

  it("keeps the legacy commit_id rule for non-bot reviewers", () => {
    const pr = mergedPr();
    const attached = {
      state: "APPROVED",
      user: { login: "a-human" },
      submitted_at: postEffectiveIso(30),
      commit_id: "902b191",
      body: "LGTM",
    };
    const stale = { ...attached, commit_id: "0000000" };
    expect(validApprovals(pr, Date.parse(pr.merged_at), [attached])).toHaveLength(1);
    expect(validApprovals(pr, Date.parse(pr.merged_at), [stale])).toEqual([]);
  });

  it("still applies latest-per-reviewer selection", () => {
    const pr = mergedPr();
    const earlier = {
      state: "APPROVED",
      user: { login: "a-human" },
      submitted_at: postEffectiveIso(10),
      commit_id: "902b191",
      body: "",
    };
    const later = { ...earlier, submitted_at: postEffectiveIso(20), commit_id: "0000000" };
    expect(validApprovals(pr, Date.parse(pr.merged_at), [earlier, later])).toEqual([]);
  });
});

describe("validApprovals + headCoverageViolation — unparsable submitted_at fails closed (THI-2003)", () => {
  // Defense-in-depth follow-up from the THI-1999 verdict on THI-1989 PR B:
  // a bot review whose submitted_at parses to NaN must never fall through to
  // the legacy commit_id rule — pre-effective grandfathering cannot be proven
  // from an unparsable timestamp, so the review is non-counting, full stop.
  // GitHub-side this is unreachable today (ISO-8601 always), but the
  // detector must not depend on that.

  it("does not count a bot review with a NaN submitted_at, even with a matching commit_id (the THI-1999 finding)", () => {
    const pr = mergedPr();
    const review = botReview({ body: "LGTM", commit_id: "902b191", submitted_at: "not-a-timestamp" });
    expect(validApprovals(pr, Date.parse(pr.merged_at), [review])).toEqual([]);
  });

  it("does not count a NaN-timestamp bot review even when its body pins the merged head", () => {
    // No parsable timestamp: neither rule applies, because neither the
    // grandfathering nor the post-effective branch can be established.
    const pr = mergedPr();
    const review = botReview({ body: "Head 902b191 pinned.", commit_id: "0000000", submitted_at: "not-a-timestamp" });
    expect(validApprovals(pr, Date.parse(pr.merged_at), [review])).toEqual([]);
  });

  it("a NaN-timestamp review does not supersede the reviewer's counted approval", () => {
    const pr = mergedPr();
    const counted = botReview({ body: "Head 902b191 pinned." });
    const nan = { ...botReview({ body: "LGTM", commit_id: "0000000" }), submitted_at: "not-a-timestamp" };
    expect(validApprovals(pr, Date.parse(pr.merged_at), [counted, nan])).toHaveLength(1);
  });

  it("a lone NaN-timestamp bot review is outside the coverage check's scope — the zero-valid-approval detector owns the PR", () => {
    const pr = mergedPr();
    const nan = botReview({ body: "LGTM", commit_id: "902b191", submitted_at: "not-a-timestamp" });
    // Not counted as a valid approval...
    expect(validApprovals(pr, Date.parse(pr.merged_at), [nan])).toEqual([]);
    // ...and excluded from the coverage union (unparsable time): no
    // qualifying approvals, so headCoverageViolation does not apply.
    expect(headCoverageViolation(pr, [nan])).toBeNull();
  });

  it("a NaN-timestamp review neither provides nor rescues head coverage: an unattested approval still fails (unpinned)", () => {
    const pr = mergedPr();
    const nan = botReview({ body: "LGTM", commit_id: "902b191", submitted_at: "not-a-timestamp" });
    const attestedUnattested = botReview({ body: "Looks good to me.", submitted_at: postEffectiveIso(30) });
    expect(headCoverageViolation(pr, [nan, attestedUnattested])?.kind).toBe("unpinned");
  });
});

describe("collectMarkers + selectNewFindings — dedupe and one-alert-per-PR", () => {
  it("collects gate-head-coverage markers alongside the existing families", () => {
    const markers = collectMarkers([
      "<!-- gate-violation pr=446 -->",
      "<!-- gate-config-drift fingerprint=deadbeef -->",
      "<!-- gate-verdict-citation pr=453 -->",
      "<!-- gate-head-coverage pr=450 -->",
    ]);
    expect([...markers.prs]).toEqual([446]);
    expect([...markers.fingerprints]).toEqual(["deadbeef"]);
    expect([...markers.citations]).toEqual([453]);
    expect([...markers.headCoverage]).toEqual([450]);
  });

  it("suppresses zero-valid rows for PRs flagged gate-head-coverage — prior report or this run", () => {
    const markers = { prs: new Set<number>(), fingerprints: new Set<string>(), citations: new Set<number>(), headCoverage: new Set<number>([446]) };
    const out = selectNewFindings(markers, [446, 450, 455], [], [{ number: 450 }, { number: 460 }]);
    // Zero-valid list: 446 (previously reported head-coverage) and 450 (flagged in this run) suppressed; 455 kept.
    expect(out.violations).toEqual([455]);
    // Head-coverage list: 450 is NEW (not yet reported) so it must still be delivered; only 446 is deduped.
    expect(out.headCoverage).toEqual([{ number: 450 }, { number: 460 }]);
  });

  it("still dedupes zero-valid and citation markers as before", () => {
    const markers = { prs: new Set<number>([455]), fingerprints: new Set<string>(), citations: new Set<number>([453]), headCoverage: new Set<number>() };
    const out = selectNewFindings(markers, [455, 460], [{ number: 453 }, { number: 461 }], []);
    expect(out.violations).toEqual([460]);
    expect(out.citations).toEqual([{ number: 461 }]);
    expect(out.headCoverage).toEqual([]);
  });
});

describe("alertBody — head-coverage section", () => {
  const baseArgs = [
    { from: EFFECTIVE_ISO, to: postEffectiveIso(120), source: "explicit" },
    [450],
    [],
    [],
    { state: "read", actual: {} },
    [],
    "",
    [],
  ] as const;

  it("renders the section, table row, marker, base-sync blind-spot note, and THI-1065 remediation", () => {
    const body = alertBody(
      baseArgs[0],
      baseArgs[1],
      baseArgs[2],
      baseArgs[3],
      baseArgs[4],
      baseArgs[5],
      baseArgs[6],
      baseArgs[7],
      [{ number: 450, merged_at: postEffectiveIso(60), head: "902b191", pinned: ["51124df"], kind: "uncovered" }],
    );
    expect(body).toContain("### Merged head not covered by an approval's body-pinned SHA (ADR 0007 Decision 7)");
    expect(body).toContain("| #450 |");
    expect(body).toContain("`51124df`");
    expect(body).toContain("`902b191`");
    expect(body).toContain("`uncovered`");
    expect(body).toContain("<!-- gate-head-coverage pr=450 -->");
    expect(body).toContain("base-sync blind spot");
    expect(body).toContain("PR **diff** changes");
    expect(body).toContain("THI-1065");
    expect(body).toContain("one alert per PR");
  });

  it("renders an unpinned row with an em-dash pinned column", () => {
    const body = alertBody(
      baseArgs[0],
      baseArgs[1],
      baseArgs[2],
      baseArgs[3],
      baseArgs[4],
      baseArgs[5],
      baseArgs[6],
      baseArgs[7],
      [{ number: 453, merged_at: postEffectiveIso(60), head: "902b191", pinned: [], kind: "unpinned" }],
    );
    expect(body).toContain("`unpinned`");
    expect(body).toContain("| — |");
    expect(body).toContain("fail-closed");
  });

  it("omits the section when there are no head-coverage findings (backward-compatible call)", () => {
    const body = alertBody(
      baseArgs[0],
      baseArgs[1],
      baseArgs[2],
      baseArgs[3],
      baseArgs[4],
      baseArgs[5],
      baseArgs[6],
      baseArgs[7],
    );
    expect(body).not.toContain("### Merged head not covered");
  });
});

describe("verdictCitationViolation — applicability", () => {
  it("returns null for a valid, correctly ordered citation", () => {
    expect(verdictCitationViolation(botApproval())).toBeNull();
  });

  it("accepts citations with fractional seconds", () => {
    expect(
      verdictCitationViolation(botApproval({ body: "Verdict: THI-1634 @ 2026-11-27T11:00:00.123Z" })),
    ).toBeNull();
  });

  it("ignores non-bot reviewers", () => {
    expect(verdictCitationViolation(botApproval({ user: { login: "some-human" }, body: "no citation" }))).toBeNull();
  });

  it("ignores COMMENTED reviews", () => {
    expect(verdictCitationViolation(botApproval({ state: "COMMENTED" }))).toBeNull();
  });

  it("grandfathers approvals submitted before the effective time", () => {
    expect(
      verdictCitationViolation(botApproval({ submitted_at: "2026-11-26T23:59:59.999Z", body: "no citation" })),
    ).toBeNull();
  });

  it("applies the rule at the boundary instant itself (inclusive)", () => {
    expect(
      verdictCitationViolation(
        botApproval({ submitted_at: "2026-11-27T00:00:00.000Z", body: "Verdict: THI-1634 @ 2026-11-26T23:00:00Z" }),
      ),
    ).toBeNull();
    expect(
      verdictCitationViolation(
        botApproval({ submitted_at: "2026-11-27T00:00:00.000Z", body: "no citation" }),
      )?.kind,
    ).toBe("missing");
  });
});

describe("verdictCitationViolation — finding kinds", () => {
  it("flags a body with no citation as missing", () => {
    expect(verdictCitationViolation(botApproval({ body: "LGTM" }))).toEqual({
      kind: "missing",
      submitted: "2026-11-27T12:00:00Z",
    });
  });

  it("flags a citation that postdates the approval, normalizing the timestamp", () => {
    expect(
      verdictCitationViolation(botApproval({ body: "Verdict: THI-1634 @ 2026-11-27T13:00:00Z" })),
    ).toEqual({
      kind: "postdates",
      submitted: "2026-11-27T12:00:00Z",
      cited: "2026-11-27T13:00:00.000Z",
      issue: "THI-1634",
    });
  });

  it("flags an out-of-range citation as malformed without throwing (THI-1646 F1 regression)", () => {
    // Old code called new Date(NaN).toISOString() here and threw RangeError,
    // blinding the whole scheduled scan for every window containing the PR.
    expect(() =>
      verdictCitationViolation(botApproval({ body: "Verdict: THI-123 @ 2026-13-99T99:99:99Z" })),
    ).not.toThrow();
    expect(verdictCitationViolation(botApproval({ body: "Verdict: THI-123 @ 2026-13-99T99:99:99Z" }))).toEqual({
      kind: "malformed",
      submitted: "2026-11-27T12:00:00Z",
      cited: "2026-13-99T99:99:99Z",
      issue: "THI-123",
    });
  });

  it("flags a truncated citation that satisfies the regex char class as malformed (THI-1646 F1 regression)", () => {
    expect(() =>
      verdictCitationViolation(botApproval({ body: "Verdict: THI-123 @ 2026-11-28T.Z" })),
    ).not.toThrow();
    expect(verdictCitationViolation(botApproval({ body: "Verdict: THI-123 @ 2026-11-28T.Z" }))?.kind).toBe(
      "malformed",
    );
  });

  it("a malformed citation does not defeat a well-formed one elsewhere in the body", () => {
    const body = "Verdict: THI-123 @ 2026-13-99T99:99:99Z\nVerdict: THI-1634 @ 2026-11-27T11:00:00Z";
    expect(verdictCitationViolation(botApproval({ body }))).toBeNull();
  });
});

// THI-2608 adjudication (THI-2810): the #522 cutover approval (review id
// 6196036052) cites its verdict in prose, reviews are immutable, and the
// adjudication accepted the flag as informational — so the detector carries a
// pinned (pr, reviewId) exemption instead of a regex loosening. The matrix
// below proves the pin is surgical: the collection expression is
// `(verdictCitationExempt(pr.number, r) ? null : verdictCitationViolation(r))`,
// so every non-pinned approval must still produce its finding.
describe("verdictCitationExempt — pinned #522 grandfather exemption (THI-2810)", () => {
  const pinnedReview = () =>
    botApproval({
      id: 6196036052,
      user: { login: "thingery-review-machine" },
      submitted_at: "2026-12-04T20:08:33Z",
      body: "APPROVED at pinned head `40f42d6`. Citation (D7 ordering): verdict of record in THI-2608, comment createdAt `2026-12-04T16:13:31.885Z`.",
    });

  /** Mirror of the detector's collection expression (check-merge-gate.mjs). */
  const collect = (prNumber: number, reviews: Array<Record<string, unknown>>) =>
    reviews.map((r) => (verdictCitationExempt(prNumber, r) ? null : verdictCitationViolation(r))).filter(Boolean);

  it("control: a synthetic approval with no citation still produces a missing finding", () => {
    const unpinned = botApproval({ id: 12345, user: { login: "thingery-review-machine" }, body: "LGTM" });
    expect(verdictCitationExempt(522, unpinned)).toBe(false);
    expect(collect(522, [unpinned])).toEqual([{ kind: "missing", submitted: "2026-11-27T12:00:00Z" }]);
  });

  it("the pinned (522, 6196036052) shape is excluded from the collection", () => {
    expect(verdictCitationExempt(522, pinnedReview())).toBe(true);
    expect(collect(522, [pinnedReview()])).toEqual([]);
  });

  it("the pin does NOT exempt a different review id on the same PR", () => {
    const otherReview = { ...pinnedReview(), id: 6192434285 };
    expect(verdictCitationExempt(522, otherReview)).toBe(false);
    // Prose-cited body (no canonical line) still fires as missing.
    expect(collect(522, [otherReview])).toEqual([{ kind: "missing", submitted: "2026-12-04T20:08:33Z" }]);
  });

  it("the pin does NOT exempt the same review id on a different PR", () => {
    expect(verdictCitationExempt(448, pinnedReview())).toBe(false);
    expect(collect(448, [pinnedReview()])).toEqual([{ kind: "missing", submitted: "2026-12-04T20:08:33Z" }]);
  });

  it("a canonical, correctly ordered citation on the pinned PR still validates (no behavior change)", () => {
    const canonical = botApproval({
      id: 6192434285,
      user: { login: "thingery-review-machine" },
      submitted_at: "2026-12-04T16:13:45Z",
      body: "Approved. Head 528826e pinned. Verdict: THI-2608 @ 2026-12-04T16:13:31Z",
    });
    expect(verdictCitationExempt(522, canonical)).toBe(false);
    expect(collect(522, [canonical])).toEqual([]);
  });
});

describe("alertBody — malformed findings render without throwing", () => {
  it("renders the raw timestamp for a malformed citation and states the dedup scope", () => {
    const body = alertBody(
      { from: "2026-11-27T00:00:00Z", to: "2026-11-27T06:00:00Z", source: "explicit" },
      [],
      [],
      [],
      { state: "read", actual: {} },
      [],
      "",
      [
        {
          number: 401,
          findings: [
            { kind: "malformed", submitted: "2026-11-27T12:00:00Z", cited: "2026-13-99T99:99:99Z", issue: "THI-123" },
          ],
        },
      ],
    );
    expect(body).toContain("not a parsable timestamp");
    expect(body).toContain("2026-13-99T99:99:99Z");
    expect(body).toContain("gate-verdict-citation pr=401");
    expect(body).toContain("will not raise a second alert");
  });
});

describe("alertBody — protection-unavailable limitation note (THI-2645)", () => {
  const baseArgs = [
    { from: EFFECTIVE_ISO, to: postEffectiveIso(120), source: "explicit" },
    [450],
    [],
    [],
    { state: "unavailable", detail: "HTTP 403" },
    [],
    "",
    [],
  ] as const;

  it("notes the baseline limitation when protection is unreadable", () => {
    const body = alertBody(
      baseArgs[0],
      baseArgs[1],
      baseArgs[2],
      baseArgs[3],
      baseArgs[4],
      baseArgs[5],
      baseArgs[6],
      baseArgs[7],
    );
    expect(body).toContain("unreadable (HTTP 403)");
    expect(body).toContain("cannot read branch-protection config");
    expect(body).toContain("owner-scope out-of-band");
  });

  it("adds no note when protection was read", () => {
    const body = alertBody(
      baseArgs[0],
      baseArgs[1],
      baseArgs[2],
      baseArgs[3],
      { state: "read", actual: {} },
      baseArgs[5],
      baseArgs[6],
      baseArgs[7],
    );
    expect(body).not.toContain("cannot read branch-protection config");
  });
});
