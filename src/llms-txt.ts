// THI-2294 SB-10 (seller-balance spec §S7): /llms.txt is served from one of
// two repo variants, selected at request time by the deployment's
// SELLER_MANUAL_PAYOUTS flag — `llms.txt.express` (flag off, Stripe-managed
// payouts) and `llms.txt.balance` (flag on, seller balances). Each deployment
// serves the payout sentences that are TRUE for its mode: no surface is
// aspirational at any commit and no code default flip exists (O5). The
// variants are hand-maintained like llms.txt was and stay drift-pinned
// against the registered tool set in tests/discoverability-drift.test.ts.
//
// Both files are read once on first request (repo-committed statics) and
// cached; the flag itself is re-read per request (same parse as
// orderFlowConfig), so the selection follows the deployment env without a
// rebuild. Registered in src/index.ts before the static mount — the route
// owns /llms.txt; the variant files stay plain statics for byte-parity tests.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sellerManualPayoutsEnabled } from "./config.js";
import type { Request, Response } from "express";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

type LlmsMode = "express" | "balance";

let cache: Record<LlmsMode, string> | null = null;

function variants(): Record<LlmsMode, string> {
  if (!cache) {
    cache = {
      express: readFileSync(path.join(publicDir, "llms.txt.express"), "utf8"),
      balance: readFileSync(path.join(publicDir, "llms.txt.balance"), "utf8"),
    };
  }
  return cache;
}

/** Mode for the current deployment env — exported for the serving tests. */
export function llmsTxtMode(): LlmsMode {
  return sellerManualPayoutsEnabled() ? "balance" : "express";
}

/** GET /llms.txt — the flag-selected variant as text/plain. */
export function llmsTxtHandler(_req: Request, res: Response): void {
  res.type("text/plain; charset=utf-8").send(variants()[llmsTxtMode()]);
}
