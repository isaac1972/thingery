// THI-614: the `?profile=directory` subset pin. The Claude Connectors
// Directory rejects connectors that transfer money or other financial assets
// (claude.com/docs/connectors/building/review-criteria, verified 2026-11-11),
// so the directory listing is served a fixed include list (board product
// decision: card ce4cd554 on THI-613, 2026-11-11, "Option A"). These tests
// FAIL on any add or remove:
//
//   1. The literal 18-name list below is the pin — editing it is a deliberate,
//      reviewed act (it changes what the Claude listing can do).
//   2. `?profile=directory` must register exactly those 18 tools — a new
//      money-touching tool added to src/tools.ts cannot silently leak into
//      the directory listing because it is not on the include list.
//   3. The canonical /mcp (no param) is unchanged: the full surface (43//      registered tools for anonymous/API-key/OAuth callers, plus 3 more
//      session-only account tools under the web session — #249/#250), with
//      every excluded order/payment/payout/intent/address/account tool still
//      present.
//
// Also covers the profile plumbing: parseToolProfile semantics, the fail-closed
// 400 on unknown profile values, and — over real HTTP — that the method-aware
// 401 gate (spec THI-11 §2.10c) still challenges anonymous calls to included
// seller tools on the profile URL while public reads stay anonymous. The HTTP
// block is DB-free (anonymous initialize/tools/list never reach Postgres).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import crypto from "node:crypto";
import pg from "pg";
import { mcpRoutes, TOOL_NAMES } from "../src/mcp-gate.js";
import { RateLimiter } from "../src/rate-limit.js";
import { registerTools, parseToolProfile, DIRECTORY_PROFILE_TOOLS, FLAG_CONDITIONAL_TOOLS, PROTECTED_TOOLS, SESSION_ONLY_TOOLS } from "../src/tools.js";
import { apiKeyHash } from "../src/auth.js";

/** THE PIN (THI-614 include list). Sorted alphabetically. Any change here is
 *  a product decision, not a drive-by — it edits the Claude directory
 *  listing's capabilities and needs the same board-lane review as this one. */
const DIRECTORY_PIN: readonly string[] = [
  "add_item_image",
  "create_listing",
  "create_wanted",
  "describe_category",
  "draft_listing",
  "expire_wanted",
  "format_listing",
  "get_item",
  // THI-923: public seller summary — a pure public read; on the include list
  // by spec v2 (same review lane as this pin).
  "get_seller_summary",
  "get_wanted",
  "my_listings",
  "my_wanted",
  "renew_wanted",
  "respond_to_wanted",
  "search_items",
  "search_wanted",
  "update_listing",
  "update_wanted",
];

/** THI-769: the annotations.title pin for the same 18 tools (Anthropic
 *  directory review criteria — every tool's annotations must carry a title).
 *  Keys mirror DIRECTORY_PIN; a tool added to the profile without a pinned
 *  title fails the tests below. Same reviewed-edit policy as the name pin. */
const DIRECTORY_TITLE_PIN: Readonly<Record<string, string>> = {
  add_item_image: "Add item image",
  create_listing: "Create a listing",
  create_wanted: "Create wanted post",
  describe_category: "Describe category",
  draft_listing: "Draft a listing",
  expire_wanted: "Expire wanted post",
  format_listing: "Format listing for another platform",
  get_item: "Get item details",
  get_seller_summary: "Get seller summary",
  get_wanted: "Get wanted post",
  my_listings: "My listings",
  my_wanted: "My wanted posts",
  renew_wanted: "Renew wanted post",
  respond_to_wanted: "Respond to a wanted listing",
  search_items: "Search second-hand listings",
  search_wanted: "Search wanted posts",
  update_listing: "Update listing",
  update_wanted: "Update wanted post",
};

/** The money/order/PII/intent/account surface that must NEVER appear in
 *  the directory listing (THI-614 exclude list — everything except the 18;
 *  grew 19→22 when #249/#250 added session-only account tools, which stay *  excluded here deliberately). */
const EXCLUDED_PIN: readonly string[] = [
  "buy_shipping_label",
  "cancel_order",
  "confirm_payment",
  "confirm_receipt",
  "create_order",
  "delete_address",
  "delete_intent",
  "get_api_key_info",
  "get_order",
  "get_payout_setup",
  // THI-2294 SB-8: the seller's own balance snapshot — account-scoped payout
 // data, never in the directory listing. Flag-conditional (registered only
 // on SELLER_MANUAL_PAYOUTS deployments; see the flag-conditional test).
  "get_seller_balance",
  "list_addresses",
  "list_connected_apps",
  "list_notifications",
  "list_order_messages",
  "my_intents",
  "my_matches",
  "my_orders",
  "open_dispute",
  "quote_shipping",
  "record_tracking",
  "release_funds",
  "revoke_connected_app",
  "save_address",
  "save_intent",
  "send_order_message",
  "share_shipping_address",
  "update_intent",
];

interface Captured {
  config: { description?: string; title?: string; annotations?: Record<string, boolean | string> };
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

function captureServer(): { server: { registerTool: Function }; registered: Map<string, Captured> } {
  const registered = new Map<string, Captured>();
  const server = {
    registerTool(name: string, config: Captured["config"], handler: Captured["handler"]) {
      registered.set(name, { config, handler });
    },
  };
  return { server, registered };
}

describe("parseToolProfile (query-value semantics, THI-614)", () => {
  it("absent / null / empty / 'full' → the canonical full profile", () => {
    expect(parseToolProfile(undefined)).toBe("full");
    expect(parseToolProfile(null)).toBe("full");
    expect(parseToolProfile("")).toBe("full");
    expect(parseToolProfile("   ")).toBe("full");
    expect(parseToolProfile("full")).toBe("full");
  });

  it("'directory' (whitespace-tolerant) → the directory subset", () => {
    expect(parseToolProfile("directory")).toBe("directory");
    expect(parseToolProfile(" directory ")).toBe("directory");
  });

  it("anything else → null (caller must fail closed with 400)", () => {
    expect(parseToolProfile("Directory")).toBe(null); // case-sensitive
    expect(parseToolProfile("directoryy")).toBe(null);
    expect(parseToolProfile("claude")).toBe(null);
    expect(parseToolProfile("0")).toBe(null);
    expect(parseToolProfile(["directory"])).toBe(null); // repeated ?profile=
    expect(parseToolProfile({})).toBe(null);
  });
});

describe("directory profile pin (registration-time gating)", () => {
  it("DIRECTORY_PROFILE_TOOLS is exactly the pinned 18-name include list", () => {
    expect([...DIRECTORY_PROFILE_TOOLS].sort()).toEqual([...DIRECTORY_PIN]);
    expect(DIRECTORY_PIN.length).toBe(18);
  });

  it("profile 'directory' registers exactly the pinned 18 tools — no add, no remove", () => {
    const { server, registered } = captureServer();
    registerTools(server, { seller: null }, "directory");
    expect([...registered.keys()].sort()).toEqual([...DIRECTORY_PIN]);
  });

  // THI-769: the directory review criteria require annotations.title on
  // every tool — pin the 18 exact strings, their mirror of the tool-level
  // title, and the ≤64-char cap.
  it("every directory tool carries its pinned annotations.title (THI-769)", () => {
    expect(Object.keys(DIRECTORY_TITLE_PIN).sort()).toEqual([...DIRECTORY_PIN]);
    const { server, registered } = captureServer();
    registerTools(server, { seller: null }, "directory");
    for (const [name, entry] of registered) {
      const { config } = entry;
      const title = config.annotations?.title;
      expect(typeof title, `${name} annotations.title`).toBe("string");
      expect(title, `${name} annotations.title matches the pin`).toBe(DIRECTORY_TITLE_PIN[name]);
      expect(config.title, `${name} annotations.title mirrors the tool title`).toBe(title);
      expect((title ?? "").length, `${name} title within 64 chars`).toBeLessThanOrEqual(64);
    }
  });

  it("no excluded tool leaks into the directory registration", () => {
    const { server, registered } = captureServer();
    registerTools(server, { seller: null }, "directory");
    for (const name of EXCLUDED_PIN) {
      expect(registered.has(name)).toBe(false);
    }
  });

  it("default registration (no profile arg) is unchanged: all 40 base tools incl. every excluded one", () => {
    const { server, registered } = captureServer();
    registerTools(server, { seller: null });
    expect(registered.size).toBe(43);    // The base surface carries every non-session excluded tool; the 3
    // session-only ones join only under a web session (next test).
    const baseExcluded = EXCLUDED_PIN.filter(
      (n) => !SESSION_ONLY_TOOLS.has(n) && !FLAG_CONDITIONAL_TOOLS.has(n),
    );
    expect(baseExcluded.length).toBe(24);
    for (const name of baseExcluded) {
      expect(registered.has(name)).toBe(true);
    }
    // Cross-drift with the funnel instrumentation set (same invariant as
    // tests/tool-call-events.test.ts, from the directory side): the anonymous
    // registration is exactly TOOL_NAMES minus the session-only and
    // flag-conditional tools (flag off in this suite — O5 byte-identical).
    expect([...registered.keys()].sort()).toEqual(
      [...TOOL_NAMES].filter(
        (n) => !SESSION_ONLY_TOOLS.has(n) && !FLAG_CONDITIONAL_TOOLS.has(n),
      ).sort(),
    );
  });

  it("the directory subset is a strict subset of the full surface", () => {
    const full = captureServer();
    registerTools(full.server, { seller: null });
    for (const name of DIRECTORY_PROFILE_TOOLS) {
      expect(full.registered.has(name)).toBe(true);
    }
  });

  it("session-only account tools (#249/#250) register on full but NEVER on directory", () => {
    // The web session adds 3 account-settings tools to the full profile (43
    // → 46); on the directory profile the same session still gets exactly
    // the 18 — account management cannot leak into the directory listing.
    const fakeSeller = { id: "11111111-1111-1111-1111-111111111111" } as import("../src/db.js").SellerRow;
    const full = captureServer();
    registerTools(full.server, { seller: fakeSeller, credential: "session" });
    expect(full.registered.size).toBe(46);
    for (const name of SESSION_ONLY_TOOLS) {
      expect(full.registered.has(name)).toBe(true);
    }
    const dir = captureServer();
    registerTools(dir.server, { seller: fakeSeller, credential: "session" }, "directory");
    expect([...dir.registered.keys()].sort()).toEqual([...DIRECTORY_PIN]);
    // And the full session surface (flag off) is the funnel set minus the
    // flag-conditional tool.
    expect([...full.registered.keys()].sort()).toEqual(
      [...TOOL_NAMES].filter((n) => !FLAG_CONDITIONAL_TOOLS.has(n)).sort(),
    );
  });

  it("flag-conditional balance tool (THI-2294 SB-8): full surface only, flag on; never directory", () => {
    const fakeSeller = { id: "11111111-1111-1111-1111-111111111111" } as import("../src/db.js").SellerRow;
    process.env.SELLER_MANUAL_PAYOUTS = "1";
    try {
      const full = captureServer();
      registerTools(full.server, { seller: fakeSeller, credential: "session" });
      expect(full.registered.size).toBe(47);
      expect(full.registered.has("get_seller_balance")).toBe(true);
      // Anonymous full surface also gains it (handler 401s without a seller,
      // same parity as get_payout_setup).
      const anon = captureServer();
      registerTools(anon.server, { seller: null });
      expect(anon.registered.size).toBe(44);
      expect(anon.registered.has("get_seller_balance")).toBe(true);
      // The directory profile NEVER lists it — account-scoped payout data,
 // with or without a session, with or without the flag.
      const dir = captureServer();
      registerTools(dir.server, { seller: fakeSeller, credential: "session" }, "directory");
      expect(dir.registered.has("get_seller_balance")).toBe(false);
    } finally {
      delete process.env.SELLER_MANUAL_PAYOUTS;
    }
  });

  it("included per-account tools keep their 401-gate annotation (THI-11 §2.10c)", () => {
    // The gate challenges on PROTECTED_TOOLS regardless of profile; every
    // included tool that carries per-account data must be in that set so the
    // OAuth onboarding path survives on the profile URL.
    for (const name of ["create_listing", "update_listing", "my_listings", "add_item_image",
      "create_wanted", "respond_to_wanted", "my_wanted", "update_wanted", "expire_wanted", "renew_wanted"]) {
      expect(PROTECTED_TOOLS.has(name)).toBe(true);
    }
    // And the public reads stay anonymous — not in the challenge set.
    for (const name of ["describe_category", "search_items", "get_item", "search_wanted", "get_wanted"]) {
      expect(PROTECTED_TOOLS.has(name)).toBe(false);
    }
  });
});

describe("/mcp?profile=directory (HTTP, DB-free)", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(
      mcpRoutes({ authedLimiter: new RateLimiter(1000, 60_000), anonLimiter: new RateLimiter(1000, 60_000) }),
    );
    server = app.listen(0);
    const address = server.address();
    if (typeof address === "object" && address) baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function rpc(method: string, params: Record<string, unknown> = {}, id: number | string = 1): string {
    return JSON.stringify({ jsonrpc: "2.0", id, method, params });
  }

  async function post(path: string, body: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body,
    });
  }

  /** Extracts the first JSON-RPC message from a (possibly SSE) response body. */
  function rpcBody(text: string): any {
    const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text);
  }

  async function toolNames(path: string): Promise<string[]> {
    const res = await post(path, rpc("tools/list"));
    expect(res.status).toBe(200);
    const body = rpcBody(await res.text());
    expect(body.error).toBeUndefined();
    return (body.result?.tools as { name: string }[]).map((t) => t.name);
  }

  it("?profile=directory serves exactly the pinned 18 tools over tools/list", async () => {
    const names = await toolNames("/mcp?profile=directory");
    expect(names.sort()).toEqual([...DIRECTORY_PIN]);
  });

  // THI-769: end-to-end through the real MCP SDK serialization — every tool
  // on the directory listing must reach the wire with annotations.title set
  // to its pinned string (the Claude portal flags tools missing it).
  it("directory tools/list carries annotations.title on every tool, matching the pin (THI-769)", async () => {
    const res = await post("/mcp?profile=directory", rpc("tools/list"));
    expect(res.status).toBe(200);
    const body = rpcBody(await res.text());
    expect(body.error).toBeUndefined();
    const tools = body.result?.tools as { name: string; title?: string; annotations?: { title?: string } }[];
    expect(tools.map((t) => t.name).sort()).toEqual([...DIRECTORY_PIN]);
    for (const tool of tools) {
      expect(tool.annotations?.title, `${tool.name} wire annotations.title`).toBe(DIRECTORY_TITLE_PIN[tool.name]);
      expect(tool.title, `${tool.name} wire tool title mirrors annotations.title`).toBe(tool.annotations?.title);
    }
  });

  it("default /mcp (no param) still serves the full surface (43 tools for a non-session caller)", async () => {
    const names = await toolNames("/mcp");
    expect(names.length).toBe(43);
    for (const name of EXCLUDED_PIN.filter(
      (n) => !SESSION_ONLY_TOOLS.has(n) && !FLAG_CONDITIONAL_TOOLS.has(n),
    )) {
      expect(names).toContain(name);
    }
  });

  it("?profile=full is the same canonical full surface", async () => {
    const names = await toolNames("/mcp?profile=full");
    expect(names.length).toBe(43);
  });

  it("empty ?profile= value falls back to the full surface", async () => {
    const names = await toolNames("/mcp?profile=");
    expect(names.length).toBe(43);
  });

  it("initialize works anonymously on the profile URL (public reads stay free)", async () => {
    const res = await post("/mcp?profile=directory", rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
    expect(res.status).toBe(200);
    const body = rpcBody(await res.text());
    expect(body.result?.serverInfo?.name).toBe("thingery");
  });

  it("anonymous create_listing on the profile URL → 401 Bearer challenge (gate intact, THI-11 §2.10c)", async () => {
    const res = await post("/mcp?profile=directory", rpc("tools/call", { name: "create_listing", arguments: { title: "x", price_cents: 1 } }));
    expect(res.status).toBe(401);
    const www = res.headers.get("www-authenticate") ?? "";
    expect(www).toContain("Bearer");
    expect(www).toContain("resource_metadata=");
    expect(www).not.toContain("invalid_token");
  });

  it("anonymous create_wanted on the profile URL → 401 Bearer challenge (included per-account tool)", async () => {
    const res = await post("/mcp?profile=directory", rpc("tools/call", { name: "create_wanted", arguments: { title: "Vintage watch" } }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("unknown profile value → 400 fail-closed, never the full surface", async () => {
    const res = await post("/mcp?profile=claude", rpc("tools/list"));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string; supported_profiles?: string[] };
    expect(body.error).toContain("unknown profile");
    expect(body.supported_profiles).toEqual(["full", "directory"]);
  });

  it("repeated ?profile= params → 400 (array is not a valid profile)", async () => {
    const res = await post("/mcp?profile=directory&profile=full", rpc("tools/list"));
    expect(res.status).toBe(400);
  });
});

// Authenticated behavior on the profile URL needs Postgres (a real seller
// row for the thg_ key) — same skip-if-unavailable pattern as
// tests/mcp-auth.http.test.ts. Verifies the security-relevant edge: a valid
// credential must NOT resurrect an excluded tool on the profile URL — the
// call is rejected as unknown, cleanly, never executed.
const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => {});
    return false;
  }
}

const dbUp = await dbAvailable();

describe.skipIf(!dbUp)("/mcp?profile=directory with a valid seller key (HTTP + DB)", () => {
  let server: Server;
  let baseUrl: string;
  let db: pg.Client;
  let apiKey: string;
  let sellerId: string;

  beforeAll(async () => {
    const app = express();
    app.use(
      mcpRoutes({ authedLimiter: new RateLimiter(1000, 60_000), anonLimiter: new RateLimiter(1000, 60_000) }),
    );
    server = app.listen(0);
    const address = server.address();
    if (typeof address === "object" && address) baseUrl = `http://127.0.0.1:${address.port}`;

    db = new pg.Client({ connectionString });
    await db.connect();
    const runTag = crypto.randomBytes(4).toString("hex");
    apiKey = `thg_dir_${runTag}`;
    const seller = await db.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email, password_hash)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [apiKeyHash(apiKey), "Directory Tester", `dir-test-${runTag}@example.com`, "x"],
    );
    sellerId = seller.rows[0].id;
  });

  afterAll(async () => {
    await db.query(`DELETE FROM items WHERE seller_id = $1`, [sellerId]);
    await db.query(`DELETE FROM sellers WHERE id = $1`, [sellerId]);
    await db.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function rpc(method: string, params: Record<string, unknown> = {}, id: number | string = 1): string {
    return JSON.stringify({ jsonrpc: "2.0", id, method, params });
  }

  async function postAuthed(path: string, body: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${apiKey}`,
      },
      body,
    });
  }

  function rpcBody(text: string): any {
    const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text);
  }

  it("an included tool stays callable with a valid key on the profile URL", async () => {
    const res = await postAuthed("/mcp?profile=directory", rpc("tools/list"));
    expect(res.status).toBe(200);
    const body = rpcBody(await res.text());
    expect((body.result?.tools as { name: string }[]).map((t) => t.name).sort()).toEqual([...DIRECTORY_PIN]);
  });

  it("a valid key must NOT resurrect an excluded tool: clean unknown-tool rejection, no execution", async () => {
    for (const excluded of ["release_funds", "create_order", "get_payout_setup"]) {
      const res = await postAuthed(
        "/mcp?profile=directory",
        rpc("tools/call", { name: excluded, arguments: { order_id: "00000000-0000-0000-0000-000000000000" } }),
      );
      expect(res.status).toBe(200); // JSON-RPC level rejection, not an HTTP failure
      const body = rpcBody(await res.text());
      // The SDK's unknown-tool rejection: a CallToolResult with isError and a
      // message naming the tool — never a handler execution, never a 500.
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain(`Tool ${excluded} not found`);
      expect(body.error).toBeUndefined();
    }
  });

  it("the same excluded tool still resolves on the canonical /mcp (unchanged surface)", async () => {
    const res = await postAuthed("/mcp", rpc("tools/list"));
    expect(res.status).toBe(200);
    const body = rpcBody(await res.text());
    expect((body.result?.tools as { name: string }[]).map((t) => t.name)).toContain("release_funds");
  });
});
