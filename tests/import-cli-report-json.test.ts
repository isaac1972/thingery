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

// --- main.ts call-site coverage (THI-3064) ------------------------------------------------
//
// The unit tests above pin the builder; they cannot catch the defect class
// that actually shipped twice (PR #556 / THI-3064 F1): a call site in main.ts
// that parses a flag but never wires it into the options object. The tests
// below drive runMain() end-to-end — the real argv → parseArgs → cmdDryRun /
// cmdSync path — so an unwired flag fails them.
//
// THI-3064 F2 pins the exit-code contract: a failed --report-json write must
// exit 4 (run completed, report missing), never 2 (usage) — the command line
// was valid and, on apply, rows + state are already written when the report
// write fires.

import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface StubMcp {
  server: Server;
  url: string;
  calls: Map<string, number>;
  items: Map<string, Record<string, unknown>>;
  close: () => Promise<void>;
}

/** Minimal stateless MCP-over-HTTP stub (same envelope as the fixtures suite). */
async function startStubMcp(): Promise<StubMcp> {
  const calls = new Map<string, number>();
  const items = new Map<string, Record<string, unknown>>();
  let nextId = 1;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const req1 = JSON.parse(body) as { id: number; params?: { name?: string; arguments?: Record<string, unknown> } };
      const name = req1.params?.name ?? "";
      const args = req1.params?.arguments ?? {};
      calls.set(name, (calls.get(name) ?? 0) + 1);
      let payload: unknown;
      if (name === "my_listings") {
        payload = { items: [] };
      } else if (name === "describe_category") {
        payload = { category: { name: args.category, attribute_definitions: [] } };
      } else if (name === "create_listing") {
        const item = { id: `itm_${String(nextId++).padStart(4, "0")}`, title: args.title };
        items.set(String(item.id), item);
        payload = { item };
      } else {
        payload = {};
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: req1.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    server,
    url: `http://127.0.0.1:${addr.port}/mcp`,
    calls,
    items,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

/** runMain with console captured (the CLI logs to console directly). */
async function runCli(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  // Dynamic import: a pre-fix main.ts (no exported runMain) must fail only
  // these regression tests, not the whole file including the THI-822 units.
  const { runMain } = await import("../src/import-cli/main.js");
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (s: string) => out.push(s);
  console.error = (s: string) => err.push(s);
  try {
    const code = await runMain(argv);
    return { code, out, err };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

async function writeFeed(dir: string): Promise<{ csv: string; mapping: string }> {
  const csv = join(dir, "feed.csv");
  await writeFile(csv, "Titolo,SKU,Prezzo\nSedia usata,SKU-1,\"€ 12,50\"\n", "utf-8");
  const mapping = join(dir, "mapping.json");
  await writeFile(
    mapping,
    JSON.stringify({ version: 1, columns: { title: { from: "Titolo" }, external_sku: { from: "SKU" }, price_cents: { from: "Prezzo", via: "money" } } }),
    "utf-8",
  );
  return { csv, mapping };
}

describe("runMain — dry-run wires --report-json (THI-3064 F1)", () => {
  it("dry-run --report-json writes the machine-readable report (fails pre-fix: flag was parsed but never wired)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thi3064-dry-"));
    try {
      const { csv, mapping } = await writeFeed(dir);
      const report = join(dir, "report.json");
      // Unreachable loopback server: dry-run degrades to an offline plan and
      // still must write the report — no network needed to pin the wiring.
      const { code } = await runCli(["dry-run", csv, "--mapping", mapping, "--report-json", report, "--server", "http://127.0.0.1:9/mcp"]);
      expect(code).toBe(0);
      const { readFile } = await import("node:fs/promises");
      const parsed = JSON.parse(await readFile(report, "utf-8")) as { counts: { create: number } };
      expect(parsed.counts.create).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("runMain — report-write failure exit code (THI-3064 F2)", () => {
  it("dry-run with an unwritable --report-json exits 4 (report missing), never 2 (usage)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thi3064-dry-fail-"));
    try {
      const { csv, mapping } = await writeFeed(dir);
      const badReport = join(dir, "no-such-dir", "report.json");
      const { code, out } = await runCli(["dry-run", csv, "--mapping", mapping, "--report-json", badReport, "--server", "http://127.0.0.1:9/mcp"]);
      expect(code).toBe(4); // pre-fix this was 2 (EXIT_USAGE) via main's catch
      expect(code).not.toBe(2);
      expect(out.some((l) => l.includes("could not be written") && l.includes(badReport))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sync --apply with an unwritable --report-json exits 4 AFTER rows applied and state written", async () => {
    const mcp = await startStubMcp();
    const dir = await mkdtemp(join(tmpdir(), "thi3064-apply-"));
    try {
      const { csv, mapping } = await writeFeed(dir);
      const state = join(dir, "state.json");
      const badReport = join(dir, "no-such-dir", "report.json");
      const { code, out } = await runCli([
        "sync", csv, "--mapping", mapping, "--apply", "--yes", "--key", "thg_test",
        "--server", mcp.url, "--state", state, "--report-json", badReport, "--delay-ms", "5",
      ]);
      expect(code).toBe(4); // pre-fix this was 2, hiding an APPLIED run behind a usage code
      expect(code).not.toBe(2);
      expect(mcp.calls.get("create_listing")).toBe(1); // rows were applied
      const { readFile } = await import("node:fs/promises");
      const stateJson = JSON.parse(await readFile(state, "utf-8")) as Record<string, unknown>;
      expect(Object.keys(stateJson)).toContain("SKU-1"); // state persisted before the report write
      expect(out.some((l) => l.includes("could not be written"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await mcp.close();
    }
  });

  it("sync --apply with a writable --report-json exits 0, writes the report atomically (no .tmp leftover)", async () => {
    const mcp = await startStubMcp();
    const dir = await mkdtemp(join(tmpdir(), "thi3064-ok-"));
    try {
      const { csv, mapping } = await writeFeed(dir);
      const state = join(dir, "state.json");
      const report = join(dir, "report.json");
      const { code } = await runCli([
        "sync", csv, "--mapping", mapping, "--apply", "--yes", "--key", "thg_test",
        "--server", mcp.url, "--state", state, "--report-json", report, "--delay-ms", "5",
      ]);
      expect(code).toBe(0);
      const { readFile } = await import("node:fs/promises");
      const parsed = JSON.parse(await readFile(report, "utf-8")) as { applied?: { created: number } };
      expect(parsed.applied?.created).toBe(1);
      const leftover = (await readdir(dir)).filter((f) => f.endsWith(".tmp"));
      expect(leftover).toEqual([]); // atomic rename, no half-written artifacts
    } finally {
      await rm(dir, { recursive: true, force: true });
      await mcp.close();
    }
  });
});
