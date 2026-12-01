import { describe, expect, test } from "vitest";

import {
  collectMarkers,
  isBotAuthor,
  occurrenceId,
  selectNewFindings,
  sha256hex,
  snapshotVars,
  varFindings,
} from "./check-pipeline-watchdog.mjs";

const RUN1 = "1775190000"; // workflow run ids as occurrence identities
const RUN2 = "1775193601";

const prev = snapshotVars(JSON.stringify({ DEPLOY_ENABLED: "true" }));
const next = snapshotVars(JSON.stringify({ DEPLOY_ENABLED: "false" }));

describe("pipeline watchdog dedupe", () => {
  test("regression: a repeat of the same flip alerts — every occurrence has its own fingerprint", () => {
    const f1 = varFindings(prev, next, RUN1)[0];
    const f2 = varFindings(prev, next, RUN2)[0];
    expect(f1.change).toBe("changed");
    expect(f1.fingerprint).not.toBe(f2.fingerprint);
    // Tracking issue already carries run-1's alert marker plus the legacy
    // occurrence-less fingerprint shape: run-2's real change must still alert.
    const legacy = sha256hex(`var|DEPLOY_ENABLED|changed|${prev.DEPLOY_ENABLED}|${next.DEPLOY_ENABLED}`);
    const markers = { fps: new Set([f1.fingerprint, legacy]) };
    expect(selectNewFindings(markers, [f2])).toEqual([f2]);
  });

  test("a rerun of the same run dedupes against its own posted marker", () => {
    const f = varFindings(prev, next, RUN1)[0];
    const botComment = {
      author: { login: "github-actions[bot]", type: "Bot" },
      text: `alert <!-- watchdog-fp=${f.fingerprint} -->`,
    };
    const markers = collectMarkers([botComment]);
    expect(selectNewFindings(markers, varFindings(prev, next, RUN1))).toHaveLength(0);
  });

  test("added and removed transitions are per-occurrence too", () => {
    const empty = snapshotVars("{}");
    const withVar = snapshotVars(JSON.stringify({ DEPLOY_ENABLED: "true" }));
    const a1 = varFindings(empty, withVar, RUN1)[0];
    const a2 = varFindings(empty, withVar, RUN2)[0];
    expect(a1.change).toBe("added");
    expect(a1.fingerprint).not.toBe(a2.fingerprint);
    const r1 = varFindings(withVar, empty, RUN1)[0];
    const r2 = varFindings(withVar, empty, RUN2)[0];
    expect(r1.change).toBe("removed");
    expect(r1.fingerprint).not.toBe(r2.fingerprint);
  });

  test("only bot-authored markers count toward dedupe", () => {
    const f = varFindings(prev, next, RUN1)[0];
    const human = { author: { login: "fedealconada", type: "User" }, text: `fixed; see <!-- watchdog-fp=${f.fingerprint} -->` };
    const nonBotLogin = { author: { login: "triage-agent", type: "User" }, text: `quote: <!-- watchdog-fp=${f.fingerprint} -->` };
    const noAuthor = { author: null, text: `<!-- watchdog-fp=${f.fingerprint} -->` };
    expect(collectMarkers([human, nonBotLogin, noAuthor]).fps.size).toBe(0);
    expect(selectNewFindings(collectMarkers([human, nonBotLogin, noAuthor]), [f])).toHaveLength(1);

    expect(isBotAuthor({ login: "github-actions[bot]", type: "User" })).toBe(true); // login fallback
    expect(isBotAuthor({ login: "other-app", type: "Bot" })).toBe(true); // any app bot
    expect(isBotAuthor(null)).toBe(false);
    expect(isBotAuthor({ login: "someone", type: "User" })).toBe(false);

    // a bot-authored comment with the same fingerprint suppresses (rerun case)
    const bot = { author: { login: "github-actions[bot]", type: "Bot" }, text: `<!-- watchdog-fp=${f.fingerprint} -->` };
    expect(selectNewFindings(collectMarkers([bot]), [f])).toHaveLength(0);
  });

  test("occurrenceId prefers the workflow run id, falls back to a timestamp", () => {
    const saved = process.env.GITHUB_RUN_ID;
    try {
      process.env.GITHUB_RUN_ID = "12345";
      expect(occurrenceId()).toBe("12345");
      delete process.env.GITHUB_RUN_ID;
      expect(occurrenceId()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    } finally {
      if (saved === undefined) delete process.env.GITHUB_RUN_ID;
      else process.env.GITHUB_RUN_ID = saved;
    }
  });
});
