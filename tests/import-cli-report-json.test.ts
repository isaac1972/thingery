// THI-822 regression: `--report-json` must reach the sync/dry-run options.
//
// Live-fire finding (flagship VPS, scheduled feed pipeline): main.ts PARSED
// --report-json (it is in the valueful set, documented, accepted) but never
// wired it into the opts object handed to cmdSync — the machine-readable
// report cron contracts on (docs-site import-cli guide, "scheduled runs")
// was silently never written. The scheduled-run runner and the quality gate
// both consume that report to scope their verdicts.
//
// syncOptionsFromFlags is the single builder for that options object, so the
// assertion here is exactly the wiring that was missing.

import { describe, expect, it } from "vitest";
import { syncOptionsFromFlags } from "../src/import-cli/run.js";

function flags(entries: Array<[string, string | boolean]>): Map<string, string | boolean> {
  return new Map(entries);
}

describe("syncOptionsFromFlags — report-json wiring (THI-822)", () => {
  it("carries --report-json into reportJsonPath", () => {
    const opts = syncOptionsFromFlags(
      flags([["report-json", "/tmp/thi822/report.json"], ["apply", true], ["yes", true], ["quiet", true]]),
      "/tmp/thi822/feed.csv",
      "https://thingery.dev/mcp",
    );
    expect(opts.reportJsonPath).toBe("/tmp/thi822/report.json");
    expect(opts.apply).toBe(true);
    expect(opts.quiet).toBe(true);
  });

  it("leaves reportJsonPath undefined when the flag is absent", () => {
    const opts = syncOptionsFromFlags(flags([["apply", true]]), "/tmp/feed.csv", "https://thingery.dev/mcp");
    expect(opts.reportJsonPath).toBeUndefined();
  });

  it("passes state, require-sku and delist-missing through unchanged", () => {
    const opts = syncOptionsFromFlags(
      flags([
        ["state", "/tmp/state.json"],
        ["require-sku", true],
        ["delist-missing", true],
        ["yes", true],
        ["quiet", true],
      ]),
      "/tmp/feed.csv",
      "https://thingery.dev/mcp",
      "/tmp/mapping.json",
      "thg_test",
    );
    expect(opts.statePath).toBe("/tmp/state.json");
    expect(opts.requireSku).toBe(true);
    expect(opts.delistMissing).toBe(true);
    expect(opts.mappingPath).toBe("/tmp/mapping.json");
    expect(opts.apiKey).toBe("thg_test");
  });
});
