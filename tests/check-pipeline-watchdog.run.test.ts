// Full-run regression tests for the pipeline-watchdog detector (THI-2205).
//
// These exercise the exported main() end to end with a stubbed GitHub API
// (global fetch router) and a stubbed git binary, and pin the invariants
// that pure-function tests cannot see at the composition level:
//
//   1. Drill substitution never reaches persisted state — the state PUT
//      carries the REAL variable snapshot (no drill-injected names) and the
//      API-resolved deployed SHA, never the drill-substituted one
//      (regression for the THI-2197 deployedSha fix).
//   2. Drill findings still fire — a drill run alerts (var-change + SHA
//      rewrite) with the DRILL banner, proving detection → alert end to end.
//   3. Dry runs never write — no state PUT, no issue writes, even with
//      findings on the table.
//   4. Non-drill runs are idempotent — when reality matches the prior state
//      there is no state write and no duplicate alert.
//
// Every fetch goes through the router; an unknown URL throws, so any
// unexpected write surface fails the test (fail-closed harness).
//
// NOTE: the script reads GITHUB_REPOSITORY/GITHUB_TOKEN/VARS_JSON at module
// evaluation, so the env is set before the (dynamic) import below.

process.env.GITHUB_REPOSITORY = "thingery/thingery";
process.env.GITHUB_TOKEN = "test-token";
process.env.VARS_JSON = '{"DEPLOY_ENABLED":"true"}';
delete process.env.GATE_WORKFLOW;
delete process.env.DEPLOY_WORKFLOW;

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gitBehavior = vi.hoisted(() => ({ impl: (_args: string[]) => "" }));

vi.mock("node:child_process", () => ({
  execFileSync: (...args: unknown[]) => gitBehavior.impl(args[1] as string[]),
}));

const HEAD = "a".repeat(40);
const DEPLOYED_REAL = "b".repeat(40); // API-resolved deployed SHA (reality)
const DEPLOYED_DRILL = "c".repeat(40); // side-branch SHA substituted by the drill
const STATE_FILE_SHA = "f".repeat(40);

type Call = { method: string; url: string; body?: unknown };
let calls: Call[] = [];

function jsonResponse(ok: boolean, json: unknown, status = ok ? 200 : 500) {
  return { ok, status, json: async () => json };
}

function b64(s: string) {
  return Buffer.from(s, "utf8").toString("base64");
}

/** State file contents as the Contents API returns them. */
function stateFile(state: Record<string, unknown>) {
  return { encoding: "base64", content: b64(JSON.stringify(state)), sha: STATE_FILE_SHA };
}

const TRACKING_ISSUE = {
  number: 7,
  title: "Pipeline watchdog alerts",
  user: { type: "Bot", login: "github-actions[bot]" },
  body: "",
};

/** Install the fail-closed fetch router for one run. */
function installRouter(priorState: Record<string, unknown> | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: { method?: string; body?: string }) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const call: Call = { method, url: u };
      if (init?.body) {
        try {
          call.body = JSON.parse(init.body);
        } catch {
          call.body = init.body;
        }
      }
      calls.push(call);

      // -- reads ------------------------------------------------------------
      if (u.includes("/contents/pipeline-watchdog-state.json?ref=")) {
        if (!priorState) return jsonResponse(false, null, 404);
        return jsonResponse(true, stateFile(priorState));
      }
      if (u.includes("/git/ref/heads/ops/watchdog-state")) return jsonResponse(true, { object: { sha: HEAD } });
      if (u.includes("/git/ref/heads/main")) return jsonResponse(true, { object: { sha: HEAD } });
      if (u.includes("/workflows/deploy.yml/runs?branch=main&per_page=15")) {
        // THI-2861: unfiltered listing; the client-side filter must skip the
        // in-flight run (43) and the failed run (41) and pick run 42.
        return jsonResponse(true, {
          workflow_runs: [
            { id: 43, head_sha: HEAD, event: "push", status: "in_progress", conclusion: null, run_started_at: "2026-12-01T00:00:00Z", html_url: "https://example/run/43" },
            { id: 42, head_sha: DEPLOYED_REAL, event: "push", status: "completed", conclusion: "success", run_started_at: "2026-11-30T00:00:00Z", html_url: "https://example/run/42" },
            { id: 41, head_sha: DEPLOYED_REAL, event: "push", status: "completed", conclusion: "failure", run_started_at: "2026-11-29T00:00:00Z", html_url: "https://example/run/41" },
          ],
        });
      }
      if (u.includes("/compare/")) return jsonResponse(true, { ahead_by: 0, files: [], commits: [] });
      if (u.includes("/actions/runs?created=")) return jsonResponse(true, { workflow_runs: [] });
      if (u.includes("/issues?state=open")) return jsonResponse(true, [TRACKING_ISSUE]);
      if (u.includes("/issues/7/comments")) return jsonResponse(true, []);

      // -- writes (captured; anything unexpected fails the test) -------------
      if (u.includes("/contents/pipeline-watchdog-state.json") && method === "PUT") {
        return jsonResponse(true, { content: { sha: STATE_FILE_SHA } });
      }
      if (u.includes("/issues/7/comments") && method === "POST") {
        return jsonResponse(true, { number: 7 });
      }
      throw new Error(`unexpected fetch in test harness: ${method} ${u}`);
    }),
  );
}

/** git binary stubs: shallow check, object existence, ancestry decision. */
function gitAncestry(ancestor: boolean) {
  gitBehavior.impl = (args: string[]) => {
    if (args[0] === "rev-parse") return "false";
    if (args[0] === "cat-file") return "";
    if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
      if (ancestor) return "";
      throw Object.assign(new Error("not an ancestor"), { status: 1 });
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
}

const script = await import("../scripts/check-pipeline-watchdog.mjs");
const { sha256hex } = script;

// Prior state whose DEPLOY_ENABLED hash is stale vs reality ("false" stored,
// "true" real) — so a non-dry watchdog run performs exactly one state write.
const PRIOR_STATE = {
  version: 1,
  updatedAt: "2026-11-30T00:00:00.000Z",
  vars: { DEPLOY_ENABLED: sha256hex("false") },
  deployedSha: DEPLOYED_REAL,
};

beforeEach(() => {
  calls = [];
  gitAncestry(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("watchdog full runs (state-write discipline)", () => {
  it("drill run: saves REALITY (real snapshot + resolved SHA), alerts with the DRILL banner", async () => {
    installRouter(PRIOR_STATE);
    // Pin the occurrence id (per-run fingerprints, #482) so the drill-namespace
    // hash expectations below are exact. Save/restore mirrors the unit-test pattern.
    const savedRunId = process.env.GITHUB_RUN_ID;
    process.env.GITHUB_RUN_ID = "run-thi2271-1";
    const code = await script.main([
      "--mode", "watchdog",
      "--drill-var", "OTHER=drill-secret-value",
      "--drill-deployed-sha", DEPLOYED_DRILL,
    ]);
    if (savedRunId === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = savedRunId;
    expect(code).toBe(0);

    // The only state write carries reality: the real snapshot (no drill-injected
    // OTHER variable) and the API-resolved SHA — never the drill substitutions.
    const puts = calls.filter((c) => c.method === "PUT" && c.url.includes("pipeline-watchdog-state.json"));
    expect(puts).toHaveLength(1);
    const decoded = JSON.parse(Buffer.from(String(puts[0].body.content), "base64").toString("utf8"));
    expect(decoded).toEqual({
      version: 1,
      updatedAt: expect.any(String),
      vars: { DEPLOY_ENABLED: sha256hex("true") },
      deployedSha: DEPLOYED_REAL,
    });
    expect(puts[0].body.branch).toBe("ops/watchdog-state");

    // The alert fired despite the drill: critical var flip + rewrite signature,
    // banner marks it as a drill.
    const comments = calls.filter((c) => c.method === "POST" && c.url.includes("/issues/7/comments"));
    expect(comments).toHaveLength(1);
    const body = String(comments[0].body.body);
    expect(body).toContain("DRILL");
    expect(body).toContain("watchdog-fp=");
    expect(body).toContain("DEPLOY_ENABLED");
    expect(body).toContain("Deployed SHA is NOT an ancestor");

    // THI-2271 (THI-2263 Finding 2): the posted markers must be drill-namespace
    // hashes — never the production fingerprints an identical real event would
    // compute (a burned production marker would permanently suppress the real
    // alert: drill DEPLOY_ENABLED flip == a real false→true arm switch).
    const drillValueHash = sha256hex("drill-secret-value");
    expect(body).toContain(`watchdog-fp=${sha256hex(`drill|var|OTHER|added||${drillValueHash}|run-thi2271-1`)}`);
    expect(body).toContain(`watchdog-fp=${sha256hex(`drill|var|DEPLOY_ENABLED|changed|${sha256hex("false")}|${sha256hex("true")}|run-thi2271-1`)}`);
    expect(body).toContain(`watchdog-fp=${sha256hex(`drill|deploy-sha|${DEPLOYED_DRILL}|${HEAD}`)}`);
    expect(body).not.toContain(`watchdog-fp=${sha256hex(`var|OTHER|added||${drillValueHash}|run-thi2271-1`)}`);
    expect(body).not.toContain(`watchdog-fp=${sha256hex(`var|DEPLOY_ENABLED|changed|${sha256hex("false")}|${sha256hex("true")}|run-thi2271-1`)}`);
    expect(body).not.toContain(`watchdog-fp=${sha256hex(`deploy-sha|${DEPLOYED_DRILL}|${HEAD}`)}`);
  });

  it("dry-run drill: findings surface but NOTHING is written", async () => {
    installRouter(PRIOR_STATE);
    const code = await script.main([
      "--mode", "watchdog",
      "--dry-run",
      "--drill-var", "OTHER=drill-secret-value",
      "--drill-deployed-sha", DEPLOYED_DRILL,
    ]);
    expect(code).toBe(0);
    const writes = calls.filter((c) => c.method === "PUT" || c.method === "POST");
    expect(writes).toHaveLength(0);
  });

  it("non-drill run with unchanged reality: no state write, no duplicate alert", async () => {
    gitAncestry(true); // deployed SHA is an ancestor → healthy pipeline
    const unchanged = { ...PRIOR_STATE, vars: { DEPLOY_ENABLED: sha256hex("true") } };
    installRouter(unchanged);
    const code = await script.main(["--mode", "watchdog"]);
    expect(code).toBe(0);
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("argument errors exit 2 before any network or git access", async () => {
    installRouter(PRIOR_STATE);
    gitAncestry(false);
    expect(await script.main(["--nope"])).toBe(2);
    expect(await script.main(["--drill-var", "noequals"])).toBe(2);
    expect(calls).toHaveLength(0);
  });

  // THI-2271 Finding 3 regression (same hang class as the #354 review-submit
  // fix): a hung billing read must degrade to the read-failed ALERT within the
  // fetch timeout, never stall the run until timeout-minutes kills it blind.
  // Against the pre-fix script (no signal) this test hangs and fails on the
  // vitest timeout; with the fix the AbortSignal fires and billingProbe
  // returns read-failed (http 0).
  it("billing run with a hung billing read: read-failed alert instead of hanging forever", async () => {
    process.env.ACTIONS_BILLING_TOKEN = "test-billing-token";
    process.env.WATCHDOG_FETCH_TIMEOUT_MS = "50";
    const hangUrl = "/orgs/thingery/settings/billing/actions";
    vi.stubGlobal(
      "fetch",
      vi.fn((url, init) => {
        if (String(url).includes(hangUrl)) {
          // Compliant-fetch hang: never resolves on its own, but honors the
          // abort signal (the old script passes none → true hang → test fails
          // on timeout; the fixed script aborts at 50ms).
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")));
          });
        }
        if (String(url).includes("/actions/")) return Promise.resolve(jsonResponse(true, { workflow_runs: [] }));
        throw new Error(`unexpected fetch in test harness: ${url}`);
      }),
    );
    gitBehavior.impl = () => {
      throw new Error("unexpected git call in billing mode");
    };
    const t0 = Date.now();
    const code = await script.main(["--mode", "billing", "--dry-run", "--fail-on-findings"]);
    const elapsed = Date.now() - t0;
    delete process.env.ACTIONS_BILLING_TOKEN;
    delete process.env.WATCHDOG_FETCH_TIMEOUT_MS;
    expect(elapsed).toBeLessThan(5000);
    expect(code).toBe(1); // the read-failed finding surfaced (instead of a blind hang or exit 2)
  });
});
