// The docs site's tool reference is generated from the tool registry. This fails when a tool
// changes without regenerating the pages (npm run docs:tools), or when a new tool is not
// assigned to a page. Pure registration test — no DB needed.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  collectTools,
  collectToolsManualPayouts,
  renderToolPages,
  TOOL_PAGES,
} from "../scripts/gen-tool-docs.js";

describe("docs site tool reference", () => {
  // THI-2294 SB-9 (seller-balance spec §S8): the registry is deployment-flag
  // selected, so "every registered tool" is the union of both modes' registries.
  it("documents every registered tool exactly once (both deployment modes)", () => {
    const documented = TOOL_PAGES.flatMap((page) => page.tools);
    const expected = new Set([...collectTools().keys(), ...collectToolsManualPayouts().keys()]);
    expect([...documented].sort()).toEqual([...expected].sort());
    expect(new Set(documented).size).toBe(documented.length);
  });

  // FLAG_CONDITIONAL carve, pinned explicitly (not generically): a future
  // flag-conditional tool must consciously extend this list and the docs
  // carve, mirroring the src/tools.ts FLAG_CONDITIONAL registration contract.
  it("registers exactly one flag-conditional tool: get_seller_balance", () => {
    const flagOff = new Set(collectTools().keys());
    const flagOn = new Set(collectToolsManualPayouts().keys());
    const onOnly = [...flagOn].filter((name) => !flagOff.has(name)).sort();
    expect(onOnly).toEqual(["get_seller_balance"]);
  });

  // Both-modes truthfulness of the static pages (§S7: no aspirational copy at
  // any commit): the flag-selected description renders both texts, and the
  // flag-on-only tool carries the explicit mode note.
  it("renders both deployment modes truthfully on the static pages", () => {
    const ordersPage = renderToolPages().get("docs-site/tools/orders.mdx") ?? "";
    const payoutSetupSection = ordersPage.split("## `get_payout_setup`")[1]?.split("## `")[0] ?? "";
    const balanceSection = ordersPage.split("## `get_seller_balance`")[1]?.split("## `")[0] ?? "";
    // get_payout_setup: flag-off text is the page's default, flag-on text appears as the mode note.
    expect(payoutSetupSection).toContain("Stripe Express onboarding URL");
    expect(payoutSetupSection).toContain("payout activation");
    expect(payoutSetupSection).toContain("SELLER_MANUAL_PAYOUTS=1");
    // get_seller_balance: flag-on only — section exists, says so, and shows its real auth posture
    // (needs seller auth via the handler self-challenge despite not being in PROTECTED_TOOLS).
    expect(balanceSection).toContain("Needs an account");
    expect(balanceSection).toContain("manual-payouts");
    expect(balanceSection).toContain("not offered at all");
    expect(ordersPage.indexOf("## `get_payout_setup`")).toBeLessThan(
      ordersPage.indexOf("## `get_seller_balance`"),
    );
  });

  it("matches the committed pages; run npm run docs:tools after changing a tool", () => {
    for (const [path, expected] of renderToolPages()) {
      expect(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"), path).toBe(expected);
    }
  });
});
