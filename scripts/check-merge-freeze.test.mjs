import { afterAll, describe, expect, test, vi } from "vitest";

// THI-2661: findTrackingIssue() reads module-level REPO/TOKEN constants from
// env at import time — pin deterministic values before the module under test
// evaluates (vi.hoisted runs ahead of static imports; CI would otherwise leak
// its own GITHUB_REPOSITORY into the fixture URLs).
vi.hoisted(() => {
  process.env.GITHUB_REPOSITORY = "thingery/thingery";
  process.env.GITHUB_TOKEN = "test-token";
});

import {
  classifyPr,
  findTrackingIssue,
  gateFromReviews,
  latestDecisionalReview,
  parseWindowFile,
  pinHeadShas,
  sanitizeReason,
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

  test("REGRESSION (THI-2655 F1): the shipped seed shape (reason: null) parses", () => {
    // Literal seed shape of ops/merge-freeze.json @ f2e52166 — the old parser
    // rejected `reason: null` and made every live run exit 2 (fail-closed).
    const seed = {
      active: false,
      until: null,
      reason: null,
      gatedPr: null,
      openedBy: null,
      openedAt: null,
      note: "Authorized merge-freeze window state (THI-2651; docs/merge-freeze.md).",
    };
    const p = parseWindowFile(JSON.stringify(seed));
    expect(p.ok).toBe(true);
    expect(p.window.reason).toBe(null);
    expect(windowState(p.window, Date.now()).open).toBe(false);
  });

  test("REGRESSION (THI-2654 F1): a reason carrying a fingerprint marker is rejected fail-closed", () => {
    // `merge-freeze-fp=<64hex>` in reason would be harvested by collectMarkers
    // from the bot-authored announce comment and suppress a future announce.
    const p = parseWindowFile(JSON.stringify({ active: true, until: "2026-12-04T02:25:00Z", reason: `land merge-freeze-fp=${"a".repeat(64)}` }));
    expect(p.ok).toBe(false);
    expect(p.error).toMatch(/fingerprint markers/);
  });

  test("REGRESSION (THI-2655 F2): reason is sanitized — no CR/LF, %, leading ::, or raw markdown structure", () => {
    const p = parseWindowFile(JSON.stringify({ active: true, until: "2026-12-04T02:25:00Z", reason: "50% off\n%0A::error::spoofed[[link]] `x` <b>|" }));
    expect(p.ok).toBe(true);
    const r = p.window.reason;
    expect(r).not.toMatch(/[\r\n]/);
    expect(r).not.toContain("%");
    expect(r).not.toMatch(/^::/);
    expect(r).not.toContain("[[");
    expect(r).toBe("50&#37; off &#37;0A::error::spoofed\\[\\[link\\]\\] \\`x\\` \\<b\\>\\|");
  });

  test("sanitizeReason: pure neutralization, plain reasons pass through unchanged", () => {
    expect(sanitizeReason("landing PR #508 under the merge gate")).toBe("landing PR #508 under the merge gate");
    expect(sanitizeReason("a\r\nb")).toBe("a b");
    expect(sanitizeReason("::warning::forged")).toBe(": : warning::forged");
    expect(sanitizeReason("%")).toBe("&#37;");
  });

  test("a non-null non-string reason is still a type error (strictness kept for real errors)", () => {
    expect(parseWindowFile(JSON.stringify({ active: false, reason: 5 })).ok).toBe(false);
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

// ------------------------------------- THI-2661 (Security F4): tracking-issue discovery pagination parity

describe("findTrackingIssue (THI-2661: discovery paginates like the sweep)", () => {
  const realFetch = globalThis.fetch;
  const trackingIssue = (n) => ({ number: n, title: "Merge-freeze state", user: { login: "github-actions[bot]", type: "Bot" } });
  const filler = (n) => ({ number: n, title: `unrelated issue ${n}`, user: { login: "isaac1972", type: "User" } });
  const prShaped = (n) => ({ number: n, title: "a pull request", pull_request: { url: "https://example.invalid/x" }, user: { login: "isaac1972", type: "User" } });

  /** Install a fetch mock serving `pages` (one array per ?page=n, 1-based)
   * and return the recorded calls for assertions. */
  function servePages(pages) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? "GET" });
      const page = Number(String(url).match(/[?&]page=(\d+)/)?.[1] ?? "1");
      return { ok: true, status: 200, json: async () => pages[page - 1] ?? [] };
    };
    return calls;
  }

  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  test("REGRESSION (Security F4): the tracking issue at index >100 (page 2) is found — no duplicate is created", async () => {
    // Pre-fix shape: a single `?state=open&per_page=100` read — a candidate
    // past page 1 was invisible and the announce sweep would POST a duplicate
    // tracking issue (split announce signal).
    const page1 = Array.from({ length: 100 }, (_, k) => (k % 10 === 0 ? prShaped(1000 + k) : filler(1000 + k)));
    const page2 = [filler(2001), trackingIssue(2002), filler(2003)];
    const calls = servePages([page1, page2]);
    const issue = await findTrackingIssue();
    expect(issue?.number).toBe(2002);
    expect(calls.some((c) => /[?&]per_page=100&page=2/.test(c.url))).toBe(true); // actually walked to page 2
    expect(calls.every((c) => c.method === "GET")).toBe(true); // discovery is read-only: no POST /issues duplicate
  });

  test("no candidate across pages → null (the caller, not discovery, owns creation)", async () => {
    const calls = servePages([Array.from({ length: 100 }, (_, k) => filler(3000 + k)), [filler(4001)]]);
    expect(await findTrackingIssue()).toBe(null);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  test("PR-shaped, non-bot, and case-mismatched look-alikes never match, on any page", async () => {
    servePages([[
      prShaped(5001),
      { ...trackingIssue(5002), user: { login: "isaac1972", type: "User" } },
      { ...trackingIssue(5003), title: "merge-freeze state" },
    ]]);
    expect(await findTrackingIssue()).toBe(null);
  });

  test("newest candidate wins if a duplicate tracking issue ever exists", async () => {
    servePages([[trackingIssue(6001), trackingIssue(6002), trackingIssue(6003)]]);
    expect((await findTrackingIssue())?.number).toBe(6003);
  });

  test("MAX_PAGES bound holds and truncation stays loud (parity with the sweep)", async () => {
    const full = Array.from({ length: 100 }, (_, k) => filler(7000 + k));
    const pages = Array.from({ length: 20 }, (_, p) => (p === 19 ? [...full, trackingIssue(7201)] : full)); // candidate at index 2001, inside the bound
    const calls = servePages(pages);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const issue = await findTrackingIssue();
      expect(issue?.number).toBe(7201);
      expect(calls.filter((c) => /[?&]page=/.test(c.url))).toHaveLength(20); // MAX_PAGES=20, not unbounded
      expect(err.mock.calls.some((args) => args.join(" ").includes("truncated at MAX_PAGES=20"))).toBe(true);
    } finally {
      err.mockRestore();
    }
  });
});
