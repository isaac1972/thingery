// THI-2296 / seller-balance spec §S8 (THI-2294 rev 6; canonical spec text lives outside the public repo — company-private sections) — board-decision guard: NO money-moving transfer tool may
// exist on the MCP surface. Board decision of 2026-12-01 (THI-2289 comments
// 13:17–13:18, recorded normatively in the spec's "Board inputs"): agents
// return the link to the seller's balance page and the person confirms the
// transfer there — agents never move money themselves. The spec records this
// as a standing constraint, not a TODO: any future proposal for a transfer
// tool goes back to the board FIRST. This test is that conversation's tripwire:
// a future PR that registers a money-moving tool fails CI here, and the only
// way forward is the board decision (update this file in a reviewed spec
// change, never casually).
//
// Pure registration test — no DB, no Stripe, same pattern as
// tests/tool-annotations.test.ts. Covers both the anonymous registration and
// the session-only tool set, so no registration path can slip a mover in.

import { describe, expect, it } from "vitest";
import { registerTools } from "../src/tools.js";

interface Captured {
  title?: string;
  description?: string;
}

function captureNames(seller: Parameters<typeof registerTools>[1]): Set<string> {
  const names = new Set<string>();
  registerTools(
    {
      registerTool(name: string) {
        names.add(name);
      },
    },
    seller,
  );
  return names;
}

// Exact names a future money-moving tool would plausibly reach for. The
// pattern screen below is the real net; this list documents the board
// decision's intent in words.
const BANNED_NAMES: ReadonlySet<string> = new Set([
  "transfer_funds",
  "transfer_to_bank",
  "transfer_balance",
  "create_transfer",
  "create_payout",
  "send_payout",
  "payout_funds",
  "payout_balance",
  "withdraw_funds",
  "withdraw_balance",
  "send_money",
  "move_money",
]);

// Every tool whose name carries a money-movement root must be one of these
// audited exceptions. Adding to this allowlist = adding money movement to the
// MCP surface = a board decision first (seller-balance spec §S8). Never
// extend this set on a drive-by PR.
const ALLOWED_MOVEMENT_NAMES: ReadonlySet<string> = new Set([
  // Returns payout SETUP information (onboarding status / activation +
  // balance page links after SB-7). It never moves money; the 10/hour
  // limiter covers the link minting, not a transfer.
  "get_payout_setup",
  // Order-escrow release (buyer → seller within a confirmed order), audited
  // behaviour table THI-296, Security verdict THI-297 (destructiveHint).
  // It moves escrow inside an order, not the seller's Stripe balance.
  "release_funds",
]);

// Name roots that imply money movement. Deliberately broad: a read-only
// tool that trips this (say payout_history) must justify itself on this
// allowlist in a reviewed change — noise is the price of the tripwire.
const MOVEMENT_PATTERN = /(transfer|withdraw|payout|pay_?out|funds|send_money|move_money)/i;

function collectAll(): { anon: Set<string>; session: Set<string> } {
  return {
    anon: captureNames({ seller: null }),
    session: captureNames({
      seller: { id: "22222222-2222-4222-8222-222222222222", display_name: "Web User" },
      credential: "session",
    }),
  };
}

describe("no money-moving transfer tool on the MCP surface (THI-2296 board guard)", () => {
  const { anon, session } = collectAll();
  const all = new Set([...anon, ...session]);
  it("sanity: tools are actually registered (test cannot silently pass on an empty list)", () => {
    expect(anon.size).toBeGreaterThan(10);
    expect(session.size).toBeGreaterThanOrEqual(anon.size);
  });

  it("none of the banned money-moving tool names is registered", () => {
    const offenders = [...all].filter((n) => BANNED_NAMES.has(n));
    expect(offenders, `money-moving tool(s) registered: ${offenders.join(", ")} — board decision §S8: agents never move money; any transfer tool needs a board decision FIRST`).toEqual([]);
  });

  it("every registered name with a money-movement root is an audited exception", () => {
    const offenders = [...all].filter(
      (n) => MOVEMENT_PATTERN.test(n) && !ALLOWED_MOVEMENT_NAMES.has(n),
    );
    expect(offenders, `tool name(s) look money-moving but are not on the audited allowlist: ${offenders.join(", ")} — adding them (or allowing these names) requires the board decision recorded in seller-balance spec §S8; update tests/no-transfer-tool.test.ts only via a reviewed spec change`).toEqual([]);
  });

  // SB-8 flag-on variant (THI-2294 §S8): the balance snapshot tool exists
  // only on manual-payouts deployments — the default-mode screens above
  // never see it, so this pins it directly: registered, read-only (the
  // standing board decision — the tool is the READ side; the person moves
  // money on the balance page), and clean against the movement screen.
  it("flag on: get_seller_balance registers read-only and trips no movement screen", () => {
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    try {
      const cap = new Map<string, { readOnlyHint?: boolean }>();
      registerTools(
        {
          registerTool(name: string, config: { annotations?: { readOnlyHint?: boolean } }) {
            cap.set(name, { readOnlyHint: config.annotations?.readOnlyHint });
          },
        },
        { seller: { id: "22222222-2222-4222-8222-222222222222", display_name: "Web User" }, credential: "session" },
      );
      expect(cap.has("get_seller_balance"), "flag-on deployments must register the balance read side").toBe(true);
      expect(cap.get("get_seller_balance")?.readOnlyHint, "§S8: the balance tool is read-only — no money movement").toBe(true);
      expect(BANNED_NAMES.has("get_seller_balance")).toBe(false);
      expect(MOVEMENT_PATTERN.test("get_seller_balance")).toBe(false);
    } finally {
      delete process.env.SELLER_MANUAL_PAYOUTS;
    }
  });
});
