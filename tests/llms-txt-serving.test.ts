// THI-2294 SB-10 (seller-balance spec §S7): /llms.txt is served at runtime
// from one of two repo variants — llms.txt.express (flag off, Stripe-managed
// payouts) or llms.txt.balance (flag on, seller balances) — selected by the
// deployment's SELLER_MANUAL_PAYOUTS env. Three layers, mirroring the
// website-static-dotfiles posture:
//   1. selection behavior — the handler serves the variant file byte-identical
//      for the CURRENT env (flag off default, "1"/"true" flag on);
//   2. variant parity — both repo variants are distinct and non-empty (a
//      copy-paste drift to two identical files fails here);
//   3. wiring pin — src/index.ts registers the route before the static mount
//      (a revert to plain static serving of a single llms.txt fails CI;
//      THI-1197 pattern).

import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import express from "express";

import { llmsTxtHandler, llmsTxtMode } from "../src/llms-txt.js";

const expressVariant = () => readFileSync(new URL("../public/llms.txt.express", import.meta.url), "utf8");
const balanceVariant = () => readFileSync(new URL("../public/llms.txt.balance", import.meta.url), "utf8");

const FLAG = "SELLER_MANUAL_PAYOUTS";

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  app.get("/llms.txt", llmsTxtHandler);
  const server: Server = app.listen(0);
  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(() => {
  delete process.env[FLAG];
});

describe("GET /llms.txt flag-selected variant (SB-10 §S7)", () => {
  it("flag off (default) serves the express variant byte-identical", async () => {
    delete process.env[FLAG];
    expect(llmsTxtMode()).toBe("express");
    await withServer(async (base) => {
      const res = await fetch(`${base}/llms.txt`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/plain");
      expect(await res.text()).toBe(expressVariant());
    });
  });

  it("flag on (\"1\" / \"true\") serves the balance variant byte-identical", async () => {
    for (const value of ["1", "true"]) {
      process.env[FLAG] = value;
      expect(llmsTxtMode()).toBe("balance");
      await withServer(async (base) => {
        const res = await fetch(`${base}/llms.txt`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/plain");
        expect(await res.text()).toBe(balanceVariant());
      });
      delete process.env[FLAG];
    }
  });

  it("keeps both repo variants distinct (no copy-paste drift)", () => {
    const express = expressVariant();
    const balance = balanceVariant();
    expect(express.length).toBeGreaterThan(0);
    expect(balance.length).toBeGreaterThan(0);
    expect(express).not.toBe(balance);
    // The express variant is the legacy single file's content — the payout
    // sentences each variant carries are pinned for mode truthfulness in
    // tests/discoverability-drift.test.ts.
    expect(express).toContain("a Stripe Express onboarding URL");
    expect(balance).toContain("payout activation page");
  });
});

// Mount-wiring drift pin (THI-1197 pattern): /llms.txt must come from the
// flag-selected route, registered before the static mount — not from a static
// file (a repo llms.txt again would freeze one mode's copy for both modes).
const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

describe("production wiring pin (SB-10)", () => {
  it("src/index.ts registers the llms.txt route before the static mount", () => {
    const routeAt = indexSrc.indexOf('app.get("/llms.txt", llmsTxtHandler);');
    const staticAt = indexSrc.indexOf("app.use(express.static(publicDir,");
    expect(routeAt).toBeGreaterThan(-1);
    expect(staticAt).toBeGreaterThan(-1);
    expect(routeAt).toBeLessThan(staticAt);
  });
});
