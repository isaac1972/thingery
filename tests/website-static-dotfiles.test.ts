// THI-3419 / GH thingery/thingery#588 regression: /.well-known/agents.json
// returned 404 on the hosted service — the account-page static mount
// (src/index.ts) ran with serve-static's default dotfiles policy, and with
// serve-static 2.x / send 1.x the default drops every dot-directory segment
// (repro on the exact repo public/ tree: /robots.txt → 200,
// /.well-known/agents.json → 404). The mount now pins dotfiles: "allow",
// which is safe on this surface: public/ is repo-committed and its only
// dotfile content is .well-known/agents.json — the inventory pin below fails
// CI if any future dotfile lands in public/ while "allow" is in effect.
// Three layers, mirroring tests/draft-listing-body-cap.test.ts:
//   1. behavior — the static mount serves the agent manifest byte-identical
//      to the repo file (served-vs-repo parity, the THI-842 drift posture);
//   2. inventory — public/ carries no other dotfiles;
//   3. wiring pin — src/index.ts keeps the explicit dotfiles: "allow"
//      (a revert to default options fails CI; THI-1197 pattern).

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import { describe, expect, it } from "vitest";
import express from "express";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

// Same mount as src/index.ts (kept textually in sync by the wiring pin below).
function buildApp(): Server {
  const app = express();
  app.use(express.static(publicDir, { extensions: ["html"], dotfiles: "allow" }));
  return app.listen(0);
}

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const server = buildApp();
  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("well-known agents.json serving (THI-3419, GH #588)", () => {
  it("serves /.well-known/agents.json byte-identical to the repo file", async () => {
    await withServer(async (base) => {
      const repo = readFileSync(new URL("../public/.well-known/agents.json", import.meta.url), "utf8");
      const res = await fetch(`${base}/.well-known/agents.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.text()).toBe(repo);
    });
  });

  it("does not change non-dotfile serving and never lists dot-directories", async () => {
    await withServer(async (base) => {
      // robots.txt stands in for the plain statics (THI-2384 SB-10: /llms.txt
      // moved to the flag-selected route in src/llms-txt.ts, registered before
      // this mount; the variant files llms.txt.express/.balance remain plain
      // statics here, pinned byte-identical in tests/llms-txt-serving.test.ts).
      expect((await fetch(`${base}/robots.txt`)).status).toBe(200);
      expect((await fetch(`${base}/llms.txt.express`)).status).toBe(200);
      expect((await fetch(`${base}/llms.txt.balance`)).status).toBe(200);
      // "allow" serves what exists in public/ — it invents nothing.
      expect((await fetch(`${base}/.secret`)).status).toBe(404);
      // Directory requests stay unlistable (serve-static has no index here).
      expect((await fetch(`${base}/.well-known/`)).status).toBe(404);
    });
  });
});

describe("public/ dotfile inventory (dotfiles:\"allow\" blast radius)", () => {
  it("public/ carries exactly one dotfile: .well-known/agents.json", () => {
    const dotfiles: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir)) {
        const rel = prefix ? `${prefix}/${entry}` : entry;
        const abs = path.join(dir, entry);
        const isDir = statSync(abs).isDirectory();
        const dotted = rel.split("/").some((seg) => seg.startsWith("."));
        if (dotted && !isDir) dotfiles.push(rel);
        if (isDir) walk(abs, rel);
      }
    };
    walk(publicDir, "");
    expect(dotfiles).toEqual([".well-known/agents.json"]);
  });
});

// Mount-wiring drift pin (THI-1197 pattern, tests/draft-listing-body-cap.test.ts):
// index.ts reverting to default static options — the exact GH #588 drift — fails CI.
const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

describe("production wiring pin (THI-3419)", () => {
  it("src/index.ts serves the public dir with dotfiles: \"allow\"", () => {
    expect(indexSrc).toContain('express.static(publicDir, { extensions: ["html"], dotfiles: "allow" })');
  });
});
