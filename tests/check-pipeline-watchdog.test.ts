// Unit tests for the pipeline-watchdog detector's pure helpers (THI-2197).
//
// Coverage:
//   - snapshotVars: value hashing discipline (values must never appear in
//     the snapshot or findings — only SHA-256 digests; a drill can inject a
//     comparison value but the saved state must track reality only);
//   - varFindings: added/removed/changed classification, critical arm-switch
//     detection (name ends in ENABLED), fingerprint stability;
//   - driftDecision: not-ancestor / drift / expected-lag matrix, including
//     fail-toward-alerting on truncated compares;
//   - billingFindings: overage, read-failed, drill, canary liveness, and the
//     documented "unconfigured billing token" degradation (never a finding);
//   - collectMarkers/selectNewFindings: fingerprint dedup on the tracking
//     issue (bot-authored entries only — quotes by humans never seed
//     suppression), same machinery as gate-integrity.
//
// Pure function tests: no GitHub access, no DB.

import { describe, expect, it } from "vitest";
import {
  billingFindings,
  collectMarkers,
  deployFindings,
  driftDecision,
  fetchTimeoutMs,
  hashShort,
  isDeployablePath,
  parseArgs,
  pickDeployedRun,
  selectNewFindings,
  sha256hex,
  snapshotVars,
  varFindings,
} from "../scripts/check-pipeline-watchdog.mjs";

const SHA_A = sha256hex("true");
const SHA_B = sha256hex("false");
const SHA_C = sha256hex("deploy");

describe("snapshotVars", () => {
  it("hashes every value and sorts keys; values never leak", () => {
    const snap = snapshotVars('{"DEPLOY_ENABLED":"true","DEPLOY_HOST":"203.0.113.9"}');
    expect(Object.keys(snap)).toEqual(["DEPLOY_ENABLED", "DEPLOY_HOST"]);
    expect(snap.DEPLOY_ENABLED).toBe(sha256hex("true"));
    expect(JSON.stringify(snap)).not.toContain("203.0.113.9");
    expect(JSON.stringify(snap)).not.toContain("true");
  });

  it("handles an empty vars context", () => {
    expect(snapshotVars("{}")).toEqual({});
    expect(snapshotVars("")).toEqual({});
  });

  it("throws on malformed JSON (operational, not a silent empty baseline)", () => {
    expect(() => snapshotVars("{oops")).toThrow(/not valid JSON/);
  });
});

describe("varFindings", () => {
  const prev = { DEPLOY_ENABLED: SHA_A, DEPLOY_HOST: SHA_C, GONE_VAR: SHA_B };

  it("reports changed/added/removed with critical classification for arm switches", () => {
    const next = { DEPLOY_ENABLED: SHA_B, DEPLOY_HOST: SHA_C, NEW_VAR: SHA_A };
    const findings = varFindings(prev, next);
    const byName = Object.fromEntries(findings.map((f) => [f.name, f]));
    expect(findings).toHaveLength(3);
    expect(byName.DEPLOY_ENABLED).toMatchObject({ change: "changed", critical: true, from: SHA_A, to: SHA_B });
    expect(byName.NEW_VAR).toMatchObject({ change: "added", critical: false });
    expect(byName.GONE_VAR).toMatchObject({ change: "removed", critical: false });
  });

  it("reports nothing when snapshots match", () => {
    expect(varFindings(prev, { DEPLOY_ENABLED: SHA_A, DEPLOY_HOST: SHA_C, GONE_VAR: SHA_B })).toHaveLength(0);
  });

  it("fingerprints are stable per event and distinct across events", () => {
    const flipOff = varFindings({ DEPLOY_ENABLED: SHA_A }, { DEPLOY_ENABLED: SHA_B })[0].fingerprint;
    const flipOn = varFindings({ DEPLOY_ENABLED: SHA_B }, { DEPLOY_ENABLED: SHA_A })[0].fingerprint;
    expect(flipOff).toBe(varFindings({ DEPLOY_ENABLED: SHA_A }, { DEPLOY_ENABLED: SHA_B })[0].fingerprint);
    expect(flipOff).not.toBe(flipOn);
  });

  // THI-2271 (THI-2263 Finding 2): drill findings used to compute PRODUCTION
  // fingerprints, so a drill burned the exact marker a later real event of the
  // same shape would need to alert — an alert-suppression primitive.
  // THI-2285: fingerprints carry an unconditional `|${occurrence}` suffix, so a
  // direct (occurrence-less) call hashes a trailing empty segment (`…|TO|`).
  it("THE THI-2271 regression: drill findings are namespaced and never collide with production fingerprints", () => {
    const prev = { DEPLOY_ENABLED: SHA_A, GONE: SHA_B };
    const next = { DEPLOY_ENABLED: SHA_B, NEW: SHA_C };
    const prod = varFindings(prev, next);
    const drill = varFindings(prev, next, { drill: true });
    const expectedFp = (ns) => (f) =>
      f.change === "added"
        ? sha256hex(`${ns}|${f.name}|added||${f.to}|`)
        : f.change === "removed"
          ? sha256hex(`${ns}|${f.name}|removed|${f.from}|`)
          : sha256hex(`${ns}|${f.name}|changed|${f.from}|${f.to}|`);
    for (const f of drill) expect(f.fingerprint).toBe(expectedFp("drill|var")(f));
    for (const f of prod) expect(f.fingerprint).toBe(expectedFp("var")(f));
    const prodSet = new Set(prod.map((f) => f.fingerprint));
    for (const f of drill) expect(prodSet.has(f.fingerprint)).toBe(false);
  });

  // THI-2635 (byte-identity sync with the platform half): the third argument is
  // the options object `{ drill, occurrence }`; a bare string is accepted as the
  // occurrence. With a NON-EMPTY occurrence id both shapes must produce the
  // identical fingerprint (this is what keeps saved markers meaningful across
  // the public/platform halves — production always passes occurrenceId()).
  it("fingerprint parity: options-object and bare-string occurrence shapes agree for a non-empty occurrence", () => {
    const viaOpts = varFindings({ DEPLOY_ENABLED: SHA_A }, { DEPLOY_ENABLED: SHA_B }, { occurrence: "run-42" })[0];
    expect(viaOpts.fingerprint).toBe(sha256hex(`var|DEPLOY_ENABLED|changed|${SHA_A}|${SHA_B}|run-42`));
    expect(viaOpts.critical).toBe(true);
    const bareString = varFindings({ DEPLOY_ENABLED: SHA_A }, { DEPLOY_ENABLED: SHA_B }, "run-42")[0];
    expect(bareString.fingerprint).toBe(viaOpts.fingerprint);
    // and the drill namespace composes with an explicit occurrence the same way
    const drillOpts = varFindings({ DEPLOY_ENABLED: SHA_A }, { DEPLOY_ENABLED: SHA_B }, { drill: true, occurrence: "run-42" })[0];
    expect(drillOpts.fingerprint).toBe(sha256hex(`drill|var|DEPLOY_ENABLED|changed|${SHA_A}|${SHA_B}|run-42`));
  });

  it("THE burn scenario: a reported drill marker does not suppress the later real alert", () => {
    const drillFp = varFindings({ DEPLOY_ENABLED: SHA_A }, { DEPLOY_ENABLED: SHA_B }, { drill: true })[0].fingerprint;
    const markers = collectMarkers([`<!-- watchdog-fp=${drillFp} -->`]);
    const realFinding = varFindings({ DEPLOY_ENABLED: SHA_A }, { DEPLOY_ENABLED: SHA_B })[0];
    expect(selectNewFindings(markers, [realFinding])).toHaveLength(1);
  });
});

describe("deployFindings", () => {
  const HEAD = "a".repeat(40);
  const DRILL_SHA = "c".repeat(40);

  it("maps a not-ancestor decision to a production fingerprint, carrying the ancestor fact", () => {
    const [f] = deployFindings({ kind: "deploy-sha-not-on-main", ancestor: "not-ancestor" }, {
      drill: false,
      deployedSha: DRILL_SHA,
      head: HEAD,
    });
    expect(f).toMatchObject({ kind: "deploy-sha-not-on-main", ancestor: "not-ancestor" });
    expect(f.fingerprint).toBe(sha256hex(`deploy-sha|${DRILL_SHA}|${HEAD}`));
  });

  it("THI-2271: SHA drills are namespaced (drill|deploy-sha / drill|deploy-drift) and never equal the production fingerprint", () => {
    const drillRewrite = deployFindings({ kind: "deploy-sha-not-on-main", ancestor: "not-ancestor" }, {
      drill: true,
      deployedSha: DRILL_SHA,
      head: HEAD,
    })[0];
    expect(drillRewrite.fingerprint).toBe(sha256hex(`drill|deploy-sha|${DRILL_SHA}|${HEAD}`));
    const prodRewrite = deployFindings({ kind: "deploy-sha-not-on-main", ancestor: "not-ancestor" }, {
      drill: false,
      deployedSha: DRILL_SHA,
      head: HEAD,
    })[0];
    expect(prodRewrite.fingerprint).toBe(sha256hex(`deploy-sha|${DRILL_SHA}|${HEAD}`));
    expect(drillRewrite.fingerprint).not.toBe(prodRewrite.fingerprint);

    const drillDrift = deployFindings({ kind: "deploy-drift" }, { drill: true, deployedSha: DRILL_SHA, head: HEAD })[0];
    expect(drillDrift.fingerprint).toBe(sha256hex(`drill|deploy-drift|${DRILL_SHA}|${HEAD}`));
  });

  it("a null decision yields no findings", () => {
    expect(deployFindings(null, { drill: true, deployedSha: DRILL_SHA, head: HEAD })).toHaveLength(0);
  });
});

describe("pickDeployedRun", () => {
  // THI-2861: GitHub's filtered listing (`status=success`) dropped a
  // completed-success run (47370749221) for 9h+, so the watchdog now lists runs
  // unfiltered and applies the client-side filter below.
  const run = (over = {}) => ({
    id: 1,
    status: "completed",
    conclusion: "success",
    event: "push",
    head_sha: SHA_A,
    html_url: "https://example.invalid/run/1",
    run_started_at: "2026-12-04T10:00:00Z",
    ...over,
  });

  it("selects a completed/success push run from an unfiltered listing", () => {
    expect(pickDeployedRun([run()])?.head_sha).toBe(SHA_A);
    expect(pickDeployedRun([run({ head_sha: SHA_B, id: 2 }), run()])?.id).toBe(2);
  });

  it("excludes non-success conclusions and non-completed statuses", () => {
    const listing = [
      run({ id: 2, conclusion: "failure" }),
      run({ id: 3, conclusion: "cancelled" }),
      run({ id: 4, conclusion: "timed_out" }),
      run({ id: 5, status: "in_progress" }),
      run({ id: 6, status: "queued" }),
      run({ id: 7, status: "completed", conclusion: "startup_failure" }),
    ];
    expect(pickDeployedRun(listing)).toBeNull();
    // ...but a success run later in the same listing is still found
    expect(pickDeployedRun([...listing, run({ id: 8 })])?.id).toBe(8);
  });

  it("excludes non-deploy events", () => {
    expect(pickDeployedRun([run({ event: "schedule" }), run({ event: "repository_dispatch" })])).toBeNull();
    expect(pickDeployedRun([run({ event: "workflow_dispatch", id: 9 })])?.id).toBe(9);
  });

  it("takes the newest by run_started_at, not list order", () => {
    const older = run({ id: 1, run_started_at: "2026-12-04T09:00:00Z" });
    const newer = run({ id: 2, run_started_at: "2026-12-04T11:00:00Z" });
    expect(pickDeployedRun([older, newer])?.id).toBe(2);
    expect(pickDeployedRun([newer, older])?.id).toBe(2);
    // runs without run_started_at sort oldest (treated as epoch 0)
    expect(pickDeployedRun([run({ id: 3 }), run({ id: 4, run_started_at: "2026-12-04T11:00:00Z" })])?.id).toBe(4);
  });

  it("returns null for empty or missing listings", () => {
    expect(pickDeployedRun([])).toBeNull();
    expect(pickDeployedRun(undefined)).toBeNull();
  });
});

describe("driftDecision", () => {
  const base = { ancestor: "ok", aheadBy: 0, oldestAgeMs: null, inFlight: false, deployable: true, truncated: false, graceMs: 120 * 60 * 1000 };

  it("alerts immediately when the deployed SHA is not an ancestor (rewrite)", () => {
    expect(driftDecision({ ...base, ancestor: "not-ancestor" })?.kind).toBe("deploy-sha-not-on-main");
    expect(driftDecision({ ...base, ancestor: "unknown-sha" })?.kind).toBe("deploy-sha-not-on-main");
  });

  it("alerts on drift past grace with no in-flight run", () => {
    expect(driftDecision({ ...base, aheadBy: 3, oldestAgeMs: 3 * 60 * 60 * 1000 })?.kind).toBe("deploy-drift");
  });

  it("stays silent inside the grace window and while a deploy is in flight", () => {
    expect(driftDecision({ ...base, aheadBy: 2, oldestAgeMs: 10 * 60 * 1000 })).toBeNull();
    expect(driftDecision({ ...base, aheadBy: 5, oldestAgeMs: 24 * 60 * 60 * 1000, inFlight: true })).toBeNull();
  });

  it("skips expected lag when the gap holds no deployable changes (path-filtered deploys)", () => {
    expect(driftDecision({ ...base, aheadBy: 9, oldestAgeMs: 48 * 60 * 60 * 1000, deployable: false })).toBeNull();
  });

  it("fails toward alerting on truncated compares or unknown ages", () => {
    expect(driftDecision({ ...base, aheadBy: 400, oldestAgeMs: null, truncated: true })?.kind).toBe("deploy-drift");
    expect(driftDecision({ ...base, aheadBy: 2, oldestAgeMs: null })?.kind).toBe("deploy-drift");
  });
});

describe("billingFindings", () => {
  const canary = { gateAgeMs: 1000, watchdogAgeMs: 1000, startupFailures: 0, windowKey: "2026-12-01" };

  it("never alerts when billing is unconfigured and the canary is healthy", () => {
    expect(billingFindings({ billingStatus: "unconfigured", billingJson: null, drill: false, canary })).toHaveLength(0);
  });

  it("alerts on overage with used/included numbers", () => {
    const f = billingFindings({
      billingStatus: "ok",
      billingJson: { total_minutes_used: 3000, included_minutes: 2000, days_left_in_billing_cycle: 5 },
      drill: false,
      canary,
    });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ kind: "billing-overage", used: 3000, included: 2000, daysLeft: 5 });
  });

  it("stays silent on healthy billing numbers", () => {
    expect(billingFindings({ billingStatus: "ok", billingJson: { total_minutes_used: 10, included_minutes: 2000 }, drill: false, canary })).toHaveLength(0);
  });

  it("alerts on a failed billing read (and on the drill branch)", () => {
    const real = billingFindings({ billingStatus: "read-failed", billingJson: { http: 403 }, drill: false, canary });
    const drill = billingFindings({ billingStatus: "unconfigured", billingJson: null, drill: true, canary });
    expect(real[0]).toMatchObject({ kind: "billing-read-failed", http: 403 });
    expect(drill[0]).toMatchObject({ kind: "billing-read-failed", drill: true });
    expect(real[0].fingerprint).not.toBe(drill[0].fingerprint);
  });

  it("alerts when the canary degrades: stale schedules or startup failures", () => {
    // 24h threshold (THI-2287): GitHub schedule events materialize at ~2-3/day
    // on the */30 cron (observed quiet gaps median ~8.8h, max 13.8h), so 10h
    // is healthy and only >24h without ANY successful run alerts.
    const stale = billingFindings({ billingStatus: "unconfigured", billingJson: null, drill: false, canary: { ...canary, gateAgeMs: 25 * 60 * 60 * 1000 } });
    const stuck = billingFindings({ billingStatus: "unconfigured", billingJson: null, drill: false, canary: { ...canary, startupFailures: 3 } });
    expect(stale[0]).toMatchObject({ kind: "actions-liveness", gateStale: true, startupFailures: 0 });
    expect(stuck[0]).toMatchObject({ kind: "actions-liveness", startupFailures: 3 });
  });

  it("stays silent on a 10h no-success gap — healthy under the 24h threshold (THI-2287)", () => {
    expect(billingFindings({ billingStatus: "unconfigured", billingJson: null, drill: false, canary: { ...canary, gateAgeMs: 10 * 60 * 60 * 1000 } })).toHaveLength(0);
  });

  it("re-alerts on a later day for a persistent condition (windowKey in fingerprint)", () => {
    const day1 = billingFindings({ billingStatus: "unconfigured", billingJson: null, drill: false, canary: { ...canary, gateAgeMs: 25 * 60 * 60 * 1000 } });
    const day2 = billingFindings({ billingStatus: "unconfigured", billingJson: null, drill: false, canary: { ...canary, gateAgeMs: 25 * 60 * 60 * 1000, windowKey: "2026-12-02" } });
    expect(day1[0].fingerprint).not.toBe(day2[0].fingerprint);
  });
});

describe("dedup machinery", () => {
  const BOT = { login: "github-actions[bot]", type: "Bot" };
  const HUMAN = { login: "triage-human", type: "User" };

  it("collectMarkers/selectNewFindings suppress already-reported fingerprints (bot-authored markers only)", () => {
    const findings = varFindings({ DEPLOY_ENABLED: SHA_A }, { DEPLOY_ENABLED: SHA_B });
    const fp = findings[0].fingerprint;
    // bot-authored entries seed suppression
    const markers = collectMarkers([{ author: BOT, text: `body text\n<!-- watchdog-fp=${fp} -->` }]);
    expect(selectNewFindings(markers, findings)).toHaveLength(0);
    const other = varFindings({ WEB_DEPLOY_ENABLED: SHA_A }, { WEB_DEPLOY_ENABLED: SHA_B });
    expect(selectNewFindings(markers, other)).toHaveLength(1);
    // markers pasted/quoted by anyone else never seed suppression
    const quoted = collectMarkers([{ author: HUMAN, text: `quoted receipt\n<!-- watchdog-fp=${fp} -->` }]);
    expect(selectNewFindings(quoted, findings)).toHaveLength(1);
  });
});

describe("drill plumbing and small helpers", () => {
  // THI-2271 Finding 3: hard fetch timeouts (house pattern: review-submit's
  // REVIEW_SUBMIT_FETCH_TIMEOUT_MS — #354).
  it("fetchTimeoutMs: 30s default, env override, zero/garbage falls back (fail-closed)", () => {
    delete process.env.WATCHDOG_FETCH_TIMEOUT_MS;
    expect(fetchTimeoutMs()).toBe(30_000);
    process.env.WATCHDOG_FETCH_TIMEOUT_MS = "1234";
    expect(fetchTimeoutMs()).toBe(1234);
    process.env.WATCHDOG_FETCH_TIMEOUT_MS = "0";
    expect(fetchTimeoutMs()).toBe(30_000);
    process.env.WATCHDOG_FETCH_TIMEOUT_MS = "garbage";
    expect(fetchTimeoutMs()).toBe(30_000);
    delete process.env.WATCHDOG_FETCH_TIMEOUT_MS;
  });
  it("parseArgs accepts repeated drill vars and rejects malformed ones", () => {
    const args = parseArgs(["--mode", "watchdog", "--drill-var", "DEPLOY_ENABLED=false", "--drill-var", "OTHER=x", "--dry-run"]);
    expect(args.drillVars).toEqual({ DEPLOY_ENABLED: "false", OTHER: "x" });
    expect(args.dryRun).toBe(true);
    expect(() => parseArgs(["--drill-var", "noequals"])).toThrow(/NAME=VALUE/);
    expect(() => parseArgs(["--mode", "nope"])).toThrow(/watchdog\|billing/);
    expect(() => parseArgs(["--drill-deployed-sha", "not-a-sha!"])).toThrow(/git SHA/);
  });

  it("hashShort shows a prefix only and never a raw value", () => {
    expect(hashShort(SHA_A)).toBe(`\`${SHA_A.slice(0, 12)}…\``);
    expect(hashShort(null)).toBe("—");
  });

  it("isDeployablePath matches deploy-path prefixes and passes everything when unfiltered", () => {
    const prefixes = ["apps/web/", ".github/workflows/deploy.yml"];
    expect(isDeployablePath("apps/web/src/page.tsx", prefixes)).toBe(true);
    expect(isDeployablePath(".github/workflows/deploy.yml", prefixes)).toBe(true);
    expect(isDeployablePath("docs/metrics.md", prefixes)).toBe(false);
    expect(isDeployablePath("anything/at/all", [])).toBe(true);
  });
});
