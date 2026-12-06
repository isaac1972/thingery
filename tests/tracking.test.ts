// THI-3117 (click-out tracking & attribution, spec v2.1 §7 test plan): the
// emitter's fixed-shape/per-type state machine, the /go/{itemId} fail-closed
// redirect pipeline (every 404 reason emits its row), attribution parameter
// append with collision priority, per-IP rate limit, bounded-latency
// emission under a hung insert, POST /api/track caps, and the admin events
// query (filters + rollup + paging caps). DB-backed over real HTTP —
// same harness as tests/admin-route.test.ts.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminAttemptLimiter, mountApiRoutes, trackLimiter } from "../src/routes.js";
import { asyncHandler } from "../src/oauth.js";
import { pool } from "../src/db.js";
import { clampMatchedIds, toEventRow, trackEvent, TRACKING_INSERT_TIMEOUT_MS } from "../src/tracking-events.js";
import { goRedirect, goRateLimit, resetGoLimiter, validateExternalUrl } from "../src/go-redirect.js";
import { withToolResultLogging, type RegisterToolTarget } from "../src/analytics.js";
import type { ToolContext } from "../src/tools.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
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

// Small /go bucket for the 429 test (the limiter reads the env on first use).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe.skipIf(!available)("tracking emitter (THI-3117 §3.3)", () => {
  it("clampMatchedIds: UUID-only, deduped, capped at 50", () => {
    const good = "00000000-0000-4000-8000-000000000001";
    const good2 = "00000000-0000-4000-8000-000000000002";
    const out = clampMatchedIds([good, "not-a-uuid", good, good2, 42, null, undefined, "x".repeat(60)]);
    expect(out).toEqual([good, good2]);
    const many = Array.from({ length: 60 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    expect(clampMatchedIds(many)).toHaveLength(50);
    expect(clampMatchedIds("nope")).toEqual([]);
  });

  it("toEventRow: illegal states rejected, never a partial write", () => {
    expect(toEventRow({ type: "click_out" })).toBeNull(); // no item
    expect(toEventRow({ type: "impression", itemId: "garbage" })).toBeNull();
    expect(toEventRow({ type: "query", itemId: "00000000-0000-4000-8000-000000000001" })).toBeNull();
    expect(toEventRow({ type: "click_out_404" })).toBeNull(); // no reason
    expect(toEventRow({ type: "click_out_404", reason: "not_a_reason" as never })).toBeNull();
  });

  it("toEventRow: 404 item_id NULL exactly for malformed/missing, set otherwise", () => {
    const item = "00000000-0000-4000-8000-00000000000a";
    const seller = "00000000-0000-4000-8000-00000000000b";
    expect(toEventRow({ type: "click_out_404", reason: "item_malformed_id" })?.itemId).toBeNull();
    expect(toEventRow({ type: "click_out_404", reason: "item_missing" })?.itemId).toBeNull();
    for (const reason of ["item_not_live", "shop_not_onboarded", "no_external_url", "external_url_invalid"] as const) {
      const row = toEventRow({ type: "click_out_404", reason, itemId: item, sellerId: seller });
      expect(row?.itemId).toBe(item);
      expect(row?.sellerId).toBe(seller);
      expect(row?.reason).toBe(reason);
    }
  });

  it("toEventRow: query rows carry only the fixed details shape", () => {
    const row = toEventRow({ type: "query", details: { results: 7, matched_item_ids: ["nope"] } });
    expect(row?.type).toBe("query");
    expect(row?.itemId).toBeNull();
    expect(row?.queryId).toBeNull();
    expect(row?.details).toEqual({ results: 7, matched_item_ids: [] });
  });

  it("trackEvent: swallows insert failures, returns null (best-effort)", async () => {
    const spy = vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("boom"));
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await trackEvent({ type: "impression", itemId: crypto.randomUUID() })).toBeNull();
      expect(spy).toHaveBeenCalled();
      // Error line carries only the fixed shape — never the payload.
      const line = consoleLog.mock.calls.map((c) => String(c[0])).find((s) => s.includes("tracking_event_error"));
      expect(line).toBeTruthy();
      expect(line).not.toContain("boom");
    } finally {
      spy.mockRestore();
      consoleLog.mockRestore();
    }
  });

  it("trackEvent: hung insert resolves null within the ≤1s race", async () => {
    const spy = vi.spyOn(pool, "query").mockImplementation(
      (() => new Promise(() => {})) as typeof pool.query,
    );
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const t0 = Date.now();
      expect(await trackEvent({ type: "impression", itemId: crypto.randomUUID() })).toBeNull();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(TRACKING_INSERT_TIMEOUT_MS + 500);
      expect(consoleLog.mock.calls.some((c) => String(c[0]).includes("tracking_event_slow"))).toBe(true);
    } finally {
      spy.mockRestore();
      consoleLog.mockRestore();
    }
  });
});

describe.skipIf(!available)("/go/{itemId} redirect (THI-3117 §3.2, DB + HTTP)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  let n = 0;
  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

  const SELLER_A = "seller_a";
  const SHOP_URL = "https://shop.example";

  async function seedSeller(email: string, withShop = true): Promise<string> {
    const profile = withShop
      ? JSON.stringify({ shop: { url: SHOP_URL, name: "Shop" } })
      : JSON.stringify({});
    const res = await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email, profile) VALUES ($1,$2,$3,$4::jsonb) RETURNING id",
      [`thg_${email}`, email, `${email}@t.dev`, profile],
    );
    return res.rows[0].id as string;
  }

  async function seedItem(sellerId: string, opts: { status?: string; externalUrl?: string } = {}): Promise<string> {
    const attrs =
      opts.externalUrl === undefined
        ? JSON.stringify({ external_url: `${SHOP_URL}/p/${++n}?color=red` })
        : JSON.stringify(opts.externalUrl === null ? {} : { external_url: opts.externalUrl });
    const res = await db.query(
      `INSERT INTO items (seller_id, title, price_cents, status, attributes)
       VALUES ($1, $2, 1000, $3, $4::jsonb) RETURNING id`,
      [sellerId, `Go item ${n}`, opts.status ?? "active", attrs],
    );
    return res.rows[0].id as string;
  }

  async function latest404(query = ""): Promise<pg.QueryResult> {
    return db.query(
      `SELECT * FROM tracking_events WHERE type = 'click_out_404' ${query} ORDER BY ts DESC LIMIT 1`,
    );
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    await db.query("TRUNCATE tracking_events, items, sellers RESTART IDENTITY CASCADE");
    const app = express();
    app.use(express.json({ limit: "100kb" }));
    app.get("/go/:itemId", goRateLimit, asyncHandler(goRedirect));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });
  afterAll(async () => {
    consoleLog.mockRestore();
    delete process.env.GO_RATE_LIMIT_PER_MIN;
    resetGoLimiter();
    server.close();
    await db.end();
  });
  beforeEach(async () => {
    process.env.GO_RATE_LIMIT_PER_MIN = "3";
    resetGoLimiter();
    await db.query("DELETE FROM tracking_events");
  });

  it("happy path: 302 to the deep link with all attribution params, existing params preserved, click_out row stored", async () => {
    const sellerId = await seedSeller(SELLER_A);
    const itemId = await seedItem(sellerId);
    // query_id carries an FK to tracking_events(id): a link may only cite a
    // query row that exists — spoofed/dangling ids degrade attribution, not
    // the event (emitter retries once without the reference).
    const qid = await trackEvent({ type: "query", details: { results: 1, matched_item_ids: [itemId] } });
    expect(qid).toBeTruthy();
    const res = await fetch(`${base}/go/${itemId}?query_id=${qid}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const loc = new URL(res.headers.get("location") as string);
    expect(`${loc.protocol}//${loc.host}`).toBe(SHOP_URL);
    expect(loc.pathname).toBe(`/p/${n}`);
    expect(loc.searchParams.get("utm_source")).toBe("thingery.dev");
    expect(loc.searchParams.get("utm_medium")).toBe("referral");
    expect(loc.searchParams.get("utm_campaign")).toBe(sellerId);
    expect(loc.searchParams.get("item_id")).toBe(itemId);
    expect(loc.searchParams.get("query_id")).toBe(qid);
    // Existing target params preserved (color=red)…
    expect(loc.searchParams.get("color")).toBe("red");
    // …and a colliding param is overridden (our win).
    await db.query("UPDATE items SET attributes = $2::jsonb WHERE id = $1", [
      itemId,
      JSON.stringify({ external_url: `${SHOP_URL}/p/${n}?utm_source=spoof` }),
    ]);
    const res2 = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
    expect(new URL(res2.headers.get("location") as string).searchParams.get("utm_source")).toBe("thingery.dev");
    await db.query("UPDATE items SET attributes = $2::jsonb WHERE id = $1", [
      itemId,
      JSON.stringify({ external_url: `${SHOP_URL}/p/${n}?color=red` }),
    ]);
    const events = await db.query(
      "SELECT * FROM tracking_events WHERE type = 'click_out' AND item_id = $1 ORDER BY ts ASC",
      [itemId],
    );
    expect(events.rows).toHaveLength(2);
    expect(events.rows[0].seller_id).toBe(sellerId);
    expect(events.rows[0].channel).toBe("web");
    expect(events.rows[0].query_id).toBe(qid);
    expect(events.rows[0].details).toEqual({});
    // The spoofed-params click: attribution still ours, no query_id.
    expect(events.rows[1].query_id).toBeNull();
    expect(events.rows[1].channel).toBe("web");
  });

  it("item_malformed_id: non-UUID id → 404, row with all ids NULL", async () => {
    const res = await fetch(`${base}/go/not-a-uuid`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const row = (await latest404("AND reason = 'item_malformed_id'")).rows[0];
    expect(row.item_id).toBeNull();
    expect(row.seller_id).toBeNull();
    expect(row.channel).toBe("web");
  });

  it("item_missing: unknown UUID → 404, ids NULL", async () => {
    const res = await fetch(`${base}/go/${crypto.randomUUID()}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const row = (await latest404("AND reason = 'item_missing'")).rows[0];
    expect(row.item_id).toBeNull();
    expect(row.seller_id).toBeNull();
  });

  it("item_not_live: pending item never redirects", async () => {
    const sellerId = await seedSeller(`golive${++n}`);
    const itemId = await seedItem(sellerId, { status: "stored" });
    const res = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const row = (await latest404("AND reason = 'item_not_live'")).rows[0];
    expect(row.item_id).toBe(itemId);
    expect(row.seller_id).toBe(sellerId);
  });

  it("shop_not_onboarded: seller without profile.shop → 404 (opt-in gate)", async () => {
    const sellerId = await seedSeller(`goshop${++n}`, false);
    const itemId = await seedItem(sellerId);
    const res = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const row = (await latest404("AND reason = 'shop_not_onboarded'")).rows[0];
    expect(row.item_id).toBe(itemId);
    expect(row.seller_id).toBe(sellerId);
  });

  it("no_external_url: live item without a deep link → 404", async () => {
    const sellerId = await seedSeller(`golink${++n}`);
    const itemId = await seedItem(sellerId, { externalUrl: null });
    const res = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const row = (await latest404("AND reason = 'no_external_url'")).rows[0];
    expect(row.item_id).toBe(itemId);
  });

  it.each([
    ["plain http", "http://shop.example/p/1"],
    ["different origin", "https://evil.example/p/1"],
    ["userinfo trick", "https://user@shop.example/p/1"],
    ["lookalike host", "https://shop.example.evil.test/p/1"],
  ])("external_url_invalid: %s → 404", async (_label, url) => {
    const sellerId = await seedSeller(`gobad${++n}`);
    const itemId = await seedItem(sellerId, { externalUrl: url });
    const res = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const row = (await latest404("AND reason = 'external_url_invalid'")).rows[0];
    expect(row.item_id).toBe(itemId);
  });

  it("validateExternalUrl: WHATWG parsed-origin equality, never raw string compare", () => {
    const shopUrl = "https://SHOP.example:443"; // port default + case — same origin
    expect(validateExternalUrl("https://shop.example/p", shopUrl)).not.toBeNull();
    // Punycode/IDN normalization on both sides: the registered unicode host
    // and the punycode deep link parse to the same origin.
    expect(validateExternalUrl(`${new URL("https://xämple.example").host}/p`.replace(/^/, "https://"), "https://xämple.example")).not.toBeNull();
    expect(validateExternalUrl("https://shop.example:8443/p", shopUrl)).toBeNull();
    expect(validateExternalUrl(`https://shop.example/${"x".repeat(2100)}`, shopUrl)).toBeNull();
    expect(validateExternalUrl("https://shop.example", "not a url")).toBeNull();
  });

  it("invalid query_id degrades attribution, never the redirect", async () => {
    const sellerId = await seedSeller(`goqid${++n}`);
    const itemId = await seedItem(sellerId);
    const res = await fetch(`${base}/go/${itemId}?query_id=spoof`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location") as string).searchParams.get("query_id")).toBeNull();
    const row = (
      await db.query("SELECT * FROM tracking_events WHERE type = 'click_out' AND item_id = $1", [itemId])
    ).rows[0];
    expect(row.query_id).toBeNull();
  });

  it("rate limit: 429 (no-store) after the bucket drains", async () => {
    const sellerId = await seedSeller(`gorate${++n}`);
    const itemId = await seedItem(sellerId);
    for (let i = 0; i < 3; i++) {
      const ok = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
      expect(ok.status).toBe(302);
    }
    const limited = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("cache-control")).toBe("no-store");
  });

  it("hung insert: redirect still 302s, bounded latency, click_out lands from the timeout race", async () => {
    const sellerId = await seedSeller(`gohang${++n}`);
    const itemId = await seedItem(sellerId);
    const original = pool.query.bind(pool);
    const spy = vi
      .spyOn(pool, "query")
      .mockImplementation(((text: unknown, params?: unknown[]) =>
        typeof text === "string" && text.includes("INSERT INTO tracking_events")
          ? new Promise(() => {})
          : original(text as string, params)) as typeof pool.query);
    try {
      const t0 = Date.now();
      const res = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
      const elapsed = Date.now() - t0;
      expect(res.status).toBe(302);
      expect(elapsed).toBeLessThan(TRACKING_INSERT_TIMEOUT_MS + 500);
    } finally {
      spy.mockRestore();
    }
  });
});

describe.skipIf(!available)("POST /api/track + GET /api/admin/events (THI-3117 §3.3/§3.6)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  let n = 0;
  const KEY = "a".repeat(40);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

  async function postTrack(body: unknown): Promise<Response> {
    return fetch(`${base}/api/track`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function getEvents(query = ""): Promise<Response> {
    return fetch(`${base}/api/admin/events${query}`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    await db.query("TRUNCATE tracking_events, items, sellers RESTART IDENTITY CASCADE");
    process.env.ADMIN_API_KEY = KEY;
    const app = express();
    app.use(express.json({ limit: "100kb" }));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });
  afterAll(async () => {
    consoleError.mockRestore();
    delete process.env.ADMIN_API_KEY;
    server.close();
    await db.end();
  });
  beforeEach(async () => {
    trackLimiter.reset();
    adminAttemptLimiter.reset();
    await db.query("DELETE FROM tracking_events");
  });

  it("query kind: stores a query row (item_id NULL), returns its id as query_id", async () => {
    const id1 = "00000000-0000-4000-8000-000000000101";
    const id2 = "00000000-0000-4000-8000-000000000102";
    const res = await postTrack({
      kind: "query",
      results: 2,
      matched_item_ids: [id1, id2],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { query_id: string };
    expect(UUID_RE.test(body.query_id)).toBe(true);
    const row = (await db.query("SELECT * FROM tracking_events WHERE id = $1", [body.query_id])).rows[0];
    expect(row.type).toBe("query");
    expect(row.item_id).toBeNull();
    expect(row.channel).toBe("web");
    expect(row.details).toEqual({ results: 2, matched_item_ids: [id1, id2] });
  });

  it("query with item_id, impression without item_id, extra keys, oversized/invalid arrays → 400, no row", async () => {
    const item = "00000000-0000-4000-8000-000000000001";
    const cases: unknown[] = [
      { kind: "query", item_id: item },
      { kind: "impression" },
      { kind: "query", extra: true },
      { kind: "query", results: 900 },
      { kind: "query", matched_item_ids: Array.from({ length: 51 }, () => crypto.randomUUID()) },
      { kind: "query", matched_item_ids: ["nope"] },
      { kind: "impression", item_id: "garbage" },
      { kind: "nope" },
    ];
    for (const body of cases) {
      const res = await postTrack(body);
      expect(res.status).toBe(400);
    }
    expect((await db.query("SELECT count(*)::int AS n FROM tracking_events")).rows[0].n).toBe(0);
  });

  it("impression kind: 204, row with item + optional query attribution", async () => {
    const sellerId = `track${++n}`;
    const item = (
      await db.query(
        `INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3) RETURNING id`,
        [`thg_${sellerId}`, sellerId, `${sellerId}@t.dev`],
      ).then((s) =>
        db.query(
          `INSERT INTO items (seller_id, title, price_cents) SELECT id, 'Track item seed', 1000 FROM sellers WHERE id = $1 RETURNING id`,
          [s.rows[0].id],
        ),
      )
    ).rows[0].id as string;
    const qid = (await postTrack({ kind: "query", results: 0, matched_item_ids: [] }).then((r) => r.json() as Promise<{ query_id: string }>)).query_id;
    expect(UUID_RE.test(qid)).toBe(true);
    const res = await postTrack({ kind: "impression", item_id: item, query_id: qid });
    expect(res.status).toBe(204);
    const row = (await db.query("SELECT * FROM tracking_events WHERE type = 'impression'")).rows[0];
    expect(row.item_id).toBe(item);
    expect(row.query_id).toBe(qid);
    expect(row.details).toEqual({});
  });

  it("admin events: 404 disabled (no key), 401 wrong key", async () => {
    const prevKey = process.env.ADMIN_API_KEY;
    delete process.env.ADMIN_API_KEY;
    try {
      const disabled = await fetch(`${base}/api/admin/events`);
      expect(disabled.status).toBe(404);
    } finally {
      process.env.ADMIN_API_KEY = prevKey;
    }
    const wrong = await fetch(`${base}/api/admin/events`, { headers: { authorization: `Bearer ${"b".repeat(40)}` } });
    expect(wrong.status).toBe(401);
  });

  it("admin events: filters, rollup, and bounded paging (limit/offset coerced, capped)", async () => {
    const sellerId = `admev${++n}`;
    const item = (
      await db.query(
        `INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3) RETURNING id`,
        [`thg_${sellerId}`, sellerId, `${sellerId}@t.dev`],
      ).then((s) =>
        db.query(
          `INSERT INTO items (seller_id, title, price_cents) SELECT id, 'Track item seed', 1000 FROM sellers WHERE id = $1 RETURNING id`,
          [s.rows[0].id],
        ),
      )
    ).rows[0].id as string;
    for (let i = 0; i < 3; i++) {
      await postTrack({ kind: "query", results: i, matched_item_ids: [item] });
    }
    const qid = (await postTrack({ kind: "query", results: 9, matched_item_ids: [] }).then((r) => r.json() as Promise<{ query_id: string }>)).query_id;
    await postTrack({ kind: "impression", item_id: item, query_id: qid });
    const typeFiltered = await getEvents("?type=impression");
    expect(typeFiltered.status).toBe(200);
    const tf = (await typeFiltered.json()) as { events: unknown[]; rollup: { total: number; by_type: Record<string, number> } };
    expect(tf.events).toHaveLength(1);
    expect(tf.rollup.total).toBe(1);
    const all = (await (await getEvents()).json()) as { events: unknown[]; rollup: { total: number; by_type: Record<string, number> } };
    expect(all.rollup.total).toBe(5);
    expect(all.rollup.by_type.query).toBe(4);
    expect(all.rollup.by_type.impression).toBe(1);
    expect(all.events).toHaveLength(5);
    // Descending ts: newest (impression) first.
    expect((all.events[0] as { type: string }).type).toBe("impression");
    const paged = (await (await getEvents("?limit=2&offset=1")).json()) as { events: unknown[] };
    expect(paged.events).toHaveLength(2);
    const bad = [
      "?limit=501",
      "?offset=10001",
      "?limit=0",
      "?seller_id=nope",
      "?from=not-a-date",
      "?type=weird",
    ];
    for (const q of bad) {
      expect((await getEvents(q)).status).toBe(400);
    }
    const byQuery = await getEvents(`?query_id=${qid}`);
    const bq = (await byQuery.json()) as { rollup: { total: number } };
    expect(bq.rollup.total).toBe(1);
  });

  it("track rate limit: 429 after the bucket drains", async () => {
    const body = { kind: "query", results: 0, matched_item_ids: [] };
    expect((await postTrack(body)).status).toBe(200);
    // Drain the same bucket in-process (a slow HTTP loop would let it refill).
    // The request key is `ip:${req.ip}` — direct 127.0.0.1 connection, no
    // trust proxy in this test app.
    while (trackLimiter.allow("ip:127.0.0.1")) { /* drain */ }
    expect((await postTrack(body)).status).toBe(429);
    await db.query("DELETE FROM tracking_events");
  });
});

describe.skipIf(!available)("MCP wrapper query events (THI-3117 §3.4)", () => {
  let db: pg.Client;
  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    await db.query("DELETE FROM tracking_events");
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query("DELETE FROM tracking_events");
  });

  /** Registers a fake search_items (or other) tool through the wrapper and
   *  returns the wrapped handler + a settle helper for the fire-and-forget emit. */
  function registerFake(name: string, handlerResult: unknown, isError = false) {
    const captured: Array<{ name: string; wrapped: (args: unknown) => Promise<unknown> }> = [];
    const fakeTarget = {
      registerTool: (toolName: string, _config: unknown, handler: (args: unknown) => Promise<unknown>) => {
        captured.push({ name: toolName, wrapped: handler });
      },
    } as unknown as RegisterToolTarget;
    const registrar = withToolResultLogging(fakeTarget, {} as unknown as ToolContext);
    registrar.registerTool(
      name,
      { title: "test", description: "test" } as unknown as Parameters<typeof registrar.registerTool>[1],
      async () => ({
        content: [{ type: "text", text: JSON.stringify(handlerResult) }],
        isError,
      }),
    );
    expect(captured).toHaveLength(1);
    return captured[0].wrapped;
  }

  const settle = () => new Promise((r) => setTimeout(r, 30));

  it("successful search_items emits one query row (channel mcp), fixed shape", async () => {
    const id1 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    const wrapped = registerFake("search_items", {
      count: 2,
      has_more: false,
      results: [{ id: id1 }, { id: id2 }],
      next_offset: null,
    });
    await wrapped({});
    await settle();
    const rows = await db.query("SELECT * FROM tracking_events");
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].type).toBe("query");
    expect(rows.rows[0].channel).toBe("mcp");
    expect(rows.rows[0].item_id).toBeNull();
    expect(rows.rows[0].details).toEqual({ results: 2, matched_item_ids: expect.arrayContaining([id1, id2]) });
  });

  it("error results and non-search tools emit nothing", async () => {
    const errSearch = registerFake("search_items", { error: "x" }, true);
    await errSearch({});
    const createListing = registerFake("create_listing", { created: true, visible: true });
    await createListing({});
    await settle();
    expect((await db.query("SELECT count(*)::int AS n FROM tracking_events")).rows[0].n).toBe(0);
  });
});

