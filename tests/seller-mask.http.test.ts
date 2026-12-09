// THI-3481 R3 regression (HTTP level): THI-3462's L2 seller mask was covered
// only at unit level (sellerToPublic direct calls). This suite exercises the
// real publishing boundary — an anonymous `get_seller_summary` call over the
// HTTP /mcp surface — and asserts a LEGACY contact-bearing display_name (a
// row written before any write-path screen existed) renders as the neutral
// mask, with no contact content anywhere in the response body.
//
// Verified to FAIL against pre-THI-3462 code (40fc891, main before PR #597):
// the tool published the raw contact-bearing name there. The suite is
// test-only: it pins existing behavior, no src change.
//
// DB-backed (skips without a reachable Postgres); seeds its own rows and
// deletes exactly those — no TRUNCATE, no interference with other suites.

import express from "express";
import type { Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpRoutes } from "../src/mcp-gate.js";
import { RateLimiter } from "../src/rate-limit.js";
import { MASKED_DISPLAY_NAME } from "../src/sellers.js";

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

const available = await dbAvailable();

const CONTACT_NAME = "Jane — WhatsApp +44 7700 900123";
const CONTACT_EMAIL = "legacy-scrub-r3@example.com";

function rpc(method: string, params: Record<string, unknown>, id: number): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

/** Extracts the first JSON-RPC message from a (possibly SSE) response body. */
function rpcBody(text: string): any {
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text);
}

describe.skipIf(!available)("seller display_name mask over HTTP /mcp (THI-3481 R3)", () => {
  let server: Server;
  let baseUrl: string;
  let db: pg.Client;
  const seededSellerIds: string[] = [];

  async function seedSeller(displayName: string, email: string): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO sellers (display_name, email) VALUES ($1, $2) RETURNING id`,
      [displayName, email],
    );
    seededSellerIds.push(rows[0].id);
    return rows[0].id;
  }

  async function getSellerSummary(sellerId: string): Promise<{ status: number; bodyText: string; body: any }> {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: rpc("tools/call", { name: "get_seller_summary", arguments: { seller_id: sellerId } }, 1),
    });
    const bodyText = await res.text();
    return { status: res.status, bodyText, body: rpcBody(bodyText) };
  }

  beforeAll(async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.use(
      mcpRoutes({ authedLimiter: new RateLimiter(1000, 60_000), anonLimiter: new RateLimiter(1000, 60_000) }),
    );
    app.use(express.json({ limit: "256kb" }));
    server = app.listen(0);
    const address = server.address();
    if (typeof address === "object" && address) baseUrl = `http://127.0.0.1:${address.port}`;
    db = new pg.Client({ connectionString });
    await db.connect();
    // Idempotent across crashed runs: emails are UNIQUE, so clear any
    // leftovers from a previous aborted attempt before seeding.
    await db.query("DELETE FROM sellers WHERE email IN ($1, $2)", [CONTACT_EMAIL, "alice-attic-r3@example.com"]);
  });

  afterAll(async () => {
    for (const id of seededSellerIds) {
      await db.query("DELETE FROM sellers WHERE id = $1", [id]);
    }
    await db.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("a legacy contact-bearing display_name renders masked on the seller surface (fails on pre-#597 code)", async () => {
    const sellerId = await seedSeller(CONTACT_NAME, CONTACT_EMAIL);
    const { status, bodyText, body } = await getSellerSummary(sellerId);
    expect(status).toBe(200);
    const seller = body.result?.content?.[0]?.text ? JSON.parse(body.result.content[0].text).seller : undefined;
    expect(seller?.display_name).toBe(MASKED_DISPLAY_NAME);
    // No contact content anywhere in the response — not just the name field.
    expect(bodyText).not.toContain("WhatsApp");
    expect(bodyText).not.toContain("7700 900123");
    expect(bodyText).not.toContain(CONTACT_EMAIL.split("@")[0]);
    // The mask never leaks the seller's email either (allowlist invariant).
    expect(bodyText).not.toContain(CONTACT_EMAIL);
  });

  it("a clean chosen name keeps publishing verbatim (FP guard at the HTTP boundary)", async () => {
    const sellerId = await seedSeller("Alice's Attic", "alice-attic-r3@example.com");
    const { status, body } = await getSellerSummary(sellerId);
    expect(status).toBe(200);
    const seller = body.result?.content?.[0]?.text ? JSON.parse(body.result.content[0].text).seller : undefined;
    expect(seller?.display_name).toBe("Alice's Attic");
  });

  it("an email-local-part display_name (signup default) masks via F1 too", async () => {
    // Signup names accounts after the email local-part; the read-time F1
    // mask must hold on the HTTP surface for such legacy rows as well.
    const sellerId = await seedSeller("ghost1", "ghost1@example.com");
    const { status, body } = await getSellerSummary(sellerId);
    expect(status).toBe(200);
    const seller = body.result?.content?.[0]?.text ? JSON.parse(body.result.content[0].text).seller : undefined;
    expect(seller?.display_name).toBe(MASKED_DISPLAY_NAME);
  });
});
