// THI-842: discoverability drift pins. public/llms.txt (now the two SB-10
// variants llms.txt.express / llms.txt.balance — served flag-selected from
// src/llms-txt.ts) and public/.well-known/agents.json are hand-maintained —
// nothing regenerates them (`docs:tools` only rebuilds the docs site), so a new MCP tool can ship
// invisible to every discoverability surface. That was THI-814 finding F1
// (draft_listing shipped missing from both; buy_shipping_label and several
// later tools drifted the same way until this test landed). Both files are
// pinned here against the registered tool set (TOOL_NAMES, src/mcp-gate.ts)
// and the auth lanes pinned in src/tools.ts (PROTECTED_TOOLS,
// SESSION_ONLY_TOOLS), same exact-set posture as tests/tool-docs.test.ts and
// tests/protected-tools.test.ts: adding a tool without updating the surfaces
// fails CI, and so does removing a surface line.
//
// Scope: the externally discoverable surface = every registered tool except
// SESSION_ONLY_TOOLS — the first-party account-settings tools register only
// for a thgs_ login-session bearer and are not advertised to external agents
// (the same exclusion tests/mcp-directory-profile.test.ts applies).
//
// llms.txt documents tools across topical sections ("## MCP tools",
// "## Buyer alerts", "## Wanted board", "## Order flow", "## Account"),
// so the pin is file-wide: every discoverable tool exactly once, with an
// auth label matching the src lane — (public) for the anonymous lane,
// (auth)/(auth, buyer)/(seller auth) for the 401-challenge lane.
// THI-2294 SB-10 (§S7): llms.txt is served at runtime from TWO repo
// variants (llms.txt.express / llms.txt.balance, selected by the
// SELLER_MANUAL_PAYOUTS flag in src/llms-txt.ts) — both are pinned here:
// express covers the flag-off discoverable set, balance covers it plus the
// flag-conditional tools (get_seller_balance).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOOL_NAMES } from "../src/mcp-gate.js";
import { FLAG_CONDITIONAL_TOOLS, PROTECTED_TOOLS, SESSION_ONLY_TOOLS, registerTools } from "../src/tools.js";

const llmsExpress = readFileSync(new URL("../public/llms.txt.express", import.meta.url), "utf8");
const llmsBalance = readFileSync(new URL("../public/llms.txt.balance", import.meta.url), "utf8");
const agentsJson = JSON.parse(
  readFileSync(new URL("../public/.well-known/agents.json", import.meta.url), "utf8"),
) as {
  capabilities: Array<{
    type: string;
    auth: { required_for: string[] };
    public_tools: string[];
    seller_tools: string[];
    required_for: string[];
    order_tools: Record<string, string>;
    buyer_alert_tools: Record<string, string>;
    wanted_tools: Record<string, string>;
    notification_tools: Record<string, string>;
    address_tools: Record<string, string>;
  }>;
};

const sorted = (names: Iterable<string>) => [...names].sort().join("\n");

/** Live registration capture — the tool-annotations test pattern. Keeps the
 *  lanes below honest if the src pins and registerTools ever diverge. */
function registeredTools(): Set<string> {
  const registered = new Set<string>();
  registerTools(
    {
      registerTool(name: string) {
        registered.add(name);
      },
    },
    // A login-session context registers every tool, session-only included.
    { seller: { id: "11111111-1111-4111-8111-111111111111", display_name: "Web User" }, credential: "session" },
  );
  return registered;
}

/** Anonymous lane: registered, not 401-challenged, not session-only. Flag-
 *  conditional tools (THI-2294 SB-8) are carved out like session-only ones:
 *  they do not exist on flag-off deployments, and their registry surfaces
 *  (llms.txt bullets / agents.json groups) land with SB-9/SB-10's
 *  flag-selected variants — not drive-by edits here. */
const ANONYMOUS_TOOLS = new Set(
  [...TOOL_NAMES].filter(
    (n) => !PROTECTED_TOOLS.has(n) && !SESSION_ONLY_TOOLS.has(n) && !FLAG_CONDITIONAL_TOOLS.has(n),
  ),
);
/** The 401-challenge (seller/account) lane, pinned in src/tools.ts. */
const SELLER_TOOLS = PROTECTED_TOOLS;
/** Everything an external agent can discover (session-only and flag-
 *  conditional excluded — same rationale as the anonymous lane above). */
const DISCOVERABLE_TOOLS = new Set(
  [...TOOL_NAMES].filter((n) => !SESSION_ONLY_TOOLS.has(n) && !FLAG_CONDITIONAL_TOOLS.has(n)),
);

/** llms.txt tool bullets: `- `name` (auth label): …` in every section. */
function llmsToolBullets(txt: string): Array<{ name: string; label: string }> {
  return [...txt.matchAll(/^- `([a-z_]+)` \(([^)]*)\):/gm)].map((m) => ({ name: m[1], label: m[2] }));
}

function mcpCapability() {
  const cap = agentsJson.capabilities.find((c) => c.type === "mcp");
  if (!cap) throw new Error("agents.json has no { type: \"mcp\" } capability");
  return cap;
}

describe("registry lanes (src/mcp-gate.ts + src/tools.ts pins)", () => {
  it("live registration matches the TOOL_NAMES pin", () => {
    // Flag off in this suite: the flag-conditional tool is absent (O5
    // byte-identical). The flag-on equality is pinned in
    // tests/tool-call-events.test.ts.
    expect(sorted(registeredTools())).toBe(
      sorted([...TOOL_NAMES].filter((n) => !FLAG_CONDITIONAL_TOOLS.has(n))),
    );
  });

  it("anonymous/seller/session lanes partition TOOL_NAMES", () => {
    const union = new Set([
      ...ANONYMOUS_TOOLS,
      ...SELLER_TOOLS,
      ...SESSION_ONLY_TOOLS,
      ...FLAG_CONDITIONAL_TOOLS, // THI-2294 SB-8: handler self-challenges (see the lane comment)
    ]);
    expect(sorted(union)).toBe(sorted(TOOL_NAMES)); // complete, no unknowns
    expect(ANONYMOUS_TOOLS.size + SELLER_TOOLS.size + SESSION_ONLY_TOOLS.size + FLAG_CONDITIONAL_TOOLS.size).toBe(union.size); // disjoint
    expect(ANONYMOUS_TOOLS.size).toBeGreaterThan(0);
  });
});

describe("public/llms.txt.express (flag-off variant, SB-10) vs the registered tool set", () => {
  it("documents every discoverable tool exactly once, with no stale entries", () => {
    const names = llmsToolBullets(llmsExpress).map((b) => b.name);
    expect(new Set(names).size, "duplicate tool bullet in llms.txt.express").toBe(names.length);
    const unknown = names.filter((n) => !DISCOVERABLE_TOOLS.has(n));
    expect(unknown, "llms.txt.express lists tools that are not registered").toEqual([]);
    // Missing coverage fails here with a sorted diff — e.g. a new tool that
    // never got an llms.txt bullet (the THI-814 F1 failure mode).
    expect(sorted(names), "llms.txt.express tool bullets vs the discoverable registered set").toBe(
      sorted(DISCOVERABLE_TOOLS),
    );
  });

  it("labels auth posture per bullet exactly as pinned in src/tools.ts", () => {
    for (const { name, label } of llmsToolBullets(llmsExpress)) {
      if (ANONYMOUS_TOOLS.has(name)) {
        expect(label, `${name} is anonymous in src/tools.ts and must be labelled (public)`).toBe("public");
      } else {
        expect(label, `${name} is 401-challenged in src/tools.ts and must carry an (auth…)/(seller auth) label`).toMatch(
          /^(auth|seller auth)/,
        );
      }
    }
  });

  it("keeps the ## MCP tools section and the express-mode payout wording", () => {
    expect(llmsExpress).toMatch(/^## MCP tools$/m);
    // Mode truthfulness (§S7/O5): the flag-off variant describes the Stripe
    // Express surface and has no balance page/tool to advertise.
    expect(llmsExpress).toContain("a Stripe Express onboarding URL");
    expect(llmsExpress).toContain("single-use link");
    expect(llmsExpress).not.toContain("get_seller_balance");
    expect(llmsExpress).not.toContain("/account/balance");
  });
});

describe("public/llms.txt.balance (manual-payouts variant, SB-10 §S7) vs the registered tool set", () => {
  it("documents every discoverable tool plus the flag-conditional balance tool, exactly once", () => {
    const names = llmsToolBullets(llmsBalance).map((b) => b.name);
    expect(new Set(names).size, "duplicate tool bullet in llms.txt.balance").toBe(names.length);
    const expected = new Set([...DISCOVERABLE_TOOLS, ...FLAG_CONDITIONAL_TOOLS]);
    const unknown = names.filter((n) => !expected.has(n));
    expect(unknown, "llms.txt.balance lists tools that are not registered").toEqual([]);
    expect(sorted(names), "llms.txt.balance tool bullets vs the flag-on discoverable set").toBe(
      sorted(expected),
    );
  });

  it("labels auth posture per bullet exactly as pinned in src/tools.ts", () => {
    for (const { name, label } of llmsToolBullets(llmsBalance)) {
      if (ANONYMOUS_TOOLS.has(name)) {
        expect(label, `${name} is anonymous in src/tools.ts and must be labelled (public)`).toBe("public");
      } else {
        // Flag-conditional tools (get_seller_balance) self-challenge at the
        // handler like the 401 lane — the (auth) label is their posture.
        expect(label, `${name} is 401-challenged in src/tools.ts and must carry an (auth…)/(seller auth) label`).toMatch(
          /^(auth|seller auth)/,
        );
      }
    }
  });

  it("keeps the ## MCP tools section and the balance-mode payout wording", () => {
    expect(llmsBalance).toMatch(/^## MCP tools$/m);
    // Mode truthfulness (§S7/O5): the flag-on variant describes the payout
    // activation page + balance page, never a minted single-use Stripe link.
    expect(llmsBalance).toContain("payout activation page");
    expect(llmsBalance).toContain("get_seller_balance");
    expect(llmsBalance).toContain("agents cannot move money");
    expect(llmsBalance).not.toContain("single-use link");
    expect(llmsBalance).not.toContain("a Stripe Express onboarding URL");
  });
});

describe("public/.well-known/agents.json vs the registered tool set", () => {
  it("public_tools is exactly the anonymous lane", () => {
    expect(sorted(mcpCapability().public_tools)).toBe(sorted(ANONYMOUS_TOOLS));
  });

  it("required_for is exactly the 401-challenge (seller) lane", () => {
    expect(sorted(mcpCapability().required_for)).toBe(sorted(SELLER_TOOLS));
  });

  it("auth.required_for is exactly the 401-challenge (seller) lane", () => {
    expect(sorted(mcpCapability().auth.required_for)).toBe(sorted(SELLER_TOOLS));
  });

  it("seller_tools is a curated subset of the seller lane, covered by both required_for arrays", () => {
    const cap = mcpCapability();
    expect(new Set(cap.seller_tools).size).toBe(cap.seller_tools.length);
    const strays = cap.seller_tools.filter((n) => !SELLER_TOOLS.has(n));
    expect(strays, "seller_tools entries must be 401-challenged in src/tools.ts").toEqual([]);
    for (const name of cap.seller_tools) {
      expect(cap.required_for, `seller tool ${name} missing from required_for`).toContain(name);
      expect(cap.auth.required_for, `seller tool ${name} missing from auth.required_for`).toContain(name);
    }
  });

  it("group maps describe each discoverable tool once, in the right lane", () => {
    const cap = mcpCapability();
    const groups: Array<[string, string[]]> = [
      ["seller_tools", cap.seller_tools],
      ["order_tools", Object.keys(cap.order_tools)],
      ["buyer_alert_tools", Object.keys(cap.buyer_alert_tools)],
      ["wanted_tools", Object.keys(cap.wanted_tools)],
      ["notification_tools", Object.keys(cap.notification_tools)],
      ["address_tools", Object.keys(cap.address_tools)],
    ];
    for (const [group, names] of groups) {
      for (const name of names) {
        expect(DISCOVERABLE_TOOLS.has(name), `${group} names unregistered tool ${name}`).toBe(true);
        if (group !== "wanted_tools") {
          // wanted_tools mixes public reads with account-gated writes; every
          // other group is account-gated by construction.
          expect(SELLER_TOOLS.has(name), `${group} entry ${name} must be in the seller lane`).toBe(true);
        }
      }
    }
    // Each seller-lane tool is described by exactly one group map: removing
    // its only group entry fails here, double-listing it fails too.
    const seen = new Map<string, string>();
    for (const [group, names] of groups) {
      for (const name of names) {
        if (!SELLER_TOOLS.has(name)) continue;
        expect(seen.has(name), `${name} is described by both ${seen.get(name)} and ${group}`).toBe(false);
        seen.set(name, group);
      }
    }
    const missing = [...SELLER_TOOLS].filter((n) => !seen.has(n));
    expect(missing, "seller-lane tools missing from every agents.json group map").toEqual([]);
    // Public tools may appear in at most one group map (search_wanted and
    // get_wanted live in wanted_tools); public_tools is their lane list.
    const publicSeen = groups.flatMap(([, names]) => names).filter((n) => ANONYMOUS_TOOLS.has(n));
    expect(new Set(publicSeen).size).toBe(publicSeen.length);
  });
});
