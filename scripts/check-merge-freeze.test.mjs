import { describe, expect, test } from "vitest";

import {
  classifyPr,
  gateFromReviews,
  latestDecisionalReview,
  parseWindowFile,
  pinHeadShas,
  stateFingerprint,
  windowState,
} from "./check-merge-freeze.mjs";

const HEAD = "a12abc9e34bc7ca7f5e19947718f7473886ba05a";
const OLDER = "1111111111111111111111111111111111111111";

const botApproval = (body, overrides = {}) => ({
  user: { login: "thingery-review-bot" },
  state: "APPROVED",
  submitted_at: "2026-12-04T02:08:27Z",
  body,
  id: 1,
  ...overrides,
});

describe("pinHeadShas (THI-1989 pin format, kept in sync with check-merge-gate)", () => {
  test("canonical line parses", () => {
    expect(pinHeadShas(`Rationale.\n\nHead ${HEAD} pinned.`)).toEqual(new Set([HEAD]));
  });

  test("loose legacy fallback parses", () => {
    expect(pinHeadShas(`Merging from head: ${HEAD} only.`)).toEqual(new Set([HEAD]));
  });

  test("word look-alikes and uppercase hex do not match", () => {
    expect(pinHeadShas(`header ${HEAD} ahead`)).toEqual(new Set());
    expect(pinHeadShas(`Head ${HEAD.toUpperCase()} pinned.`)).toEqual(new Set());
  });
});

describe("gateFromReviews (rule 1: decisional verdict pinned to a head)", () => {
  test("active when the bot's latest decisional review approves the current head", () => {
    const g = gateFromReviews([botApproval(`Verdict ok.\n\nHead ${HEAD} pinned.`)], HEAD);
    expect(g.active).toBe(true);
    expect(g.submittedAt).toBe("2026-12-04T02:08:27Z");
  });

  test("inactive when the pin targets an older head (stale approval treadmill)", () => {
    const g = gateFromReviews([botApproval(`Head ${OLDER} pinned.`)], HEAD);
    expect(g.active).toBe(false);
    expect(g.reason).toBe("approval pins another head");
  });

  test("inactive when the latest decisional review rejects", () => {
    const g = gateFromReviews(
      [botApproval(`Head ${HEAD} pinned.`), botApproval("Changes requested.", { state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T03:00:00Z" })],
      HEAD,
    );
    expect(g.active).toBe(false);
    expect(g.reason).toBe("latest decisional review is not an approval");
  });

  test("inactive when the approval carries no body pin (under-announce by design)", () => {
    const g = gateFromReviews([botApproval("Looks good.")], HEAD);
    expect(g.active).toBe(false);
    expect(g.reason).toBe("approval has no body pin");
  });

  test("a non-bot reviewer approval never arms the gate", () => {
    const g = gateFromReviews([botApproval(`Head ${HEAD} pinned.`, { user: { login: "isaac1972" } })], HEAD);
    expect(g.active).toBe(false);
    expect(g.reason).toBe("latest decisional approval is not from the bot reviewer");
  });

  test("COMMENTED reviews are transparent for latest-selection", () => {
    const reviews = [
      botApproval(`Head ${HEAD} pinned.`, { submitted_at: "2026-12-04T02:08:27Z" }),
      botApproval("Note only.", { state: "COMMENTED", submitted_at: "2026-12-04T02:30:00Z" }),
    ];
    expect(latestDecisionalReview(reviews).id).toBe(1);
    expect(gateFromReviews(reviews, HEAD).active).toBe(true);
  });
});

describe("parseWindowFile + windowState (authorized freeze window)", () => {
  test("open window parses with until, reason, gatedPr", () => {
    const p = parseWindowFile(JSON.stringify({ active: true, until: "2026-12-04T02:25:00Z", reason: "landing PR #508", gatedPr: 508 }));
    expect(p.ok).toBe(true);
    expect(p.window.until).toBe("2026-12-04T02:25:00.000Z"); // ISO-normalized
    expect(p.window.gatedPr).toBe(508);
  });

  test("active window without a parsable until is an error (fail-closed upstream)", () => {
    expect(parseWindowFile(JSON.stringify({ active: true })).ok).toBe(false);
    expect(parseWindowFile("not json").ok).toBe(false);
    expect(parseWindowFile(JSON.stringify({ until: "2026-12-04T02:25:00Z" })).ok).toBe(false);
  });

  test("closed window is valid without until", () => {
    const p = parseWindowFile(JSON.stringify({ active: false }));
    expect(p.ok).toBe(true);
    expect(windowState(p.window, Date.now()).open).toBe(false);
  });

  test("expired window is closed-but-expired (hygiene warning)", () => {
    const p = parseWindowFile(JSON.stringify({ active: true, until: "2026-01-01T00:00:00Z" }));
    const ws = windowState(p.window, Date.parse("2026-12-04T03:00:00Z"));
    expect(ws.open).toBe(false);
    expect(ws.expired).toBe(true);
  });
});

describe("classifyPr (rule 1 hold + rule 2 BEHIND)", () => {
  const win = parseWindowFile(JSON.stringify({ active: true, until: "2026-12-04T02:25:00Z", reason: "landing #508", gatedPr: 508 })).window;
  const now = Date.parse("2026-12-04T02:10:00Z");
  const otherGate = { prNumber: 508, headSha: HEAD, gate: gateFromReviews([botApproval(`Head ${HEAD} pinned.`)], HEAD) };
  const pr = (mergeable_state) => ({ mergeable_state });

  test("a non-gated PR holds while another gate is active", () => {
    const v = classifyPr(509, { pr: pr("clean"), gate: { active: false }, gatesOnOtherPrs: [otherGate], win: null, nowMs: now });
    expect(v.holdReasons.map((r) => r.kind)).toEqual(["rule1-gate"]);
    expect(v.allowToLand).toBe(false);
  });

  test("a non-named PR holds while an authorized window is open", () => {
    const v = classifyPr(509, { pr: pr("clean"), gate: { active: false }, gatesOnOtherPrs: [], win, nowMs: now });
    expect(v.holdReasons.map((r) => r.kind)).toEqual(["rule1-window"]);
  });

  test("the window-named PR is allow-listed (a window supersedes the default ordering)", () => {
    const v = classifyPr(508, { pr: pr("blocked"), gate: { active: false }, gatesOnOtherPrs: [], win, nowMs: now });
    expect(v.holdReasons).toHaveLength(0);
    expect(v.allowToLand).toBe(true);
  });

  test("BEHIND blocks even the gated/named PR (rule 2, THI-2650 actionable form)", () => {
    const v = classifyPr(508, { pr: pr("behind"), gate: { active: false }, gatesOnOtherPrs: [], win, nowMs: now });
    expect(v.holdReasons.map((r) => r.kind)).toEqual(["rule2-behind"]);
    expect(v.behind).toBe(true);
  });

  test("BEHIND combines with a rule-1 hold", () => {
    const v = classifyPr(509, { pr: pr("behind"), gate: { active: false }, gatesOnOtherPrs: [otherGate], win: null, nowMs: now });
    expect(v.holdReasons.map((r) => r.kind)).toEqual(["rule1-gate", "rule2-behind"]);
  });

  test("no gate, no window, clean state → no hold", () => {
    const v = classifyPr(509, { pr: pr("clean"), gate: { active: false }, gatesOnOtherPrs: [], win: null, nowMs: now });
    expect(v.holdReasons).toHaveLength(0);
  });

  test("an unknown mergeable_state is not treated as BEHIND", () => {
    const v = classifyPr(509, { pr: pr(null), gate: { active: false }, gatesOnOtherPrs: [], win: null, nowMs: now });
    expect(v.behind).toBe(false);
  });
});

describe("stateFingerprint (transitions only — BEHIND churn must not spam)", () => {
  const gates = [{ prNumber: 508, headSha: HEAD, gate: { active: true, submittedAt: "2026-12-04T02:08:27Z" } }];
  const win = parseWindowFile(JSON.stringify({ active: true, until: "2026-12-04T02:25:00Z", gatedPr: 508 })).window;

  test("identical state → identical fingerprint", () => {
    expect(stateFingerprint({ win, gates, enforce: false })).toBe(stateFingerprint({ win, gates, enforce: false }));
  });

  test("gate appear/clear, window change, and mode flip each change the fingerprint", () => {
    const base = stateFingerprint({ win: null, gates: [], enforce: false });
    expect(stateFingerprint({ win: null, gates, enforce: false })).not.toBe(base);
    expect(stateFingerprint({ win, gates: [], enforce: false })).not.toBe(base);
    expect(stateFingerprint({ win: null, gates: [], enforce: true })).not.toBe(base);
  });

  test("a BEHIND-only change does not change the fingerprint", () => {
    const a = { win: null, gates: [], enforce: false };
    expect(stateFingerprint(a)).toBe(stateFingerprint(a));
  });
});
