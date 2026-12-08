// THI-3120 provenance marks — payload contract tests (spec §3.2/§3.3/§7).
//
// Two layers, mirroring the card-only-orderability test split:
//  1. No-DB `itemToPublic` unit tests — the canonical seller_*/availability_*
//     mapping, leak containment (raw shop_* keys never ride ...rest), the
//     explicit badge boolean, first-party byte-for-byte shape, and the
//     never-fabricated freshness rule.
//  2. DB-backed integration — the SQL aliases really flow through searchItems
//     and getItem for referral / opted-out / first-party sellers, the
//     item_availability join adds freshness without multiplying rows, and the
//     THI-1798 F3 payout columns survive every touched query.
// DB-backed part is skip-guarded without Postgres (CI runs it); applies
// db/schema.sql itself — all statements are idempotent CREATE ... IF NOT EXISTS.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { itemToPublic } from "../src/tools.js";
import { getItem, getPublicItem, searchItems } from "../src/items.js";
import type { ItemRow } from "../src/db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

// THI-3210 R2: frozen allowlist of every key a first-party itemToPublic
// payload may carry — the pre-THI-3120 contract. Both the no-DB unit test
// and the DB-backed integration assert against it, so any future query
// alias that escapes the destructure strip fails CI on both layers.
const PAYLOAD_KEY_ALLOWLIST = [
  "id",
  "seller_id",
  "description",
  "category",
  "condition",
  "brand",
  "location",
  "weight_grams",
  "dimensions_mm",
  "shipping_tier",
  "shipping_price_cents",
  "images",
  "attributes",
  "status",
  "photo_required",
  "created_at",
  "updated_at",
  "title",
  "price",
  "total_price_cents",
  "orderable",
  "needs_photo",
  "url",
].sort();

// Search/get rows are fetched with the payout join, so itemToPublic adds the
// pre-existing `payment_available` (§11.2) and searchItems rows carry `score`
// — both part of today's contract, both in the R2 allowlist for that surface.
const SEARCH_PAYLOAD_KEY_ALLOWLIST = [...PAYLOAD_KEY_ALLOWLIST, "payment_available", "score"].sort();

// --- itemToPublic mapping (no DB) -------------------------------------------

function row(over: Partial<Record<keyof ItemRow | "shop_name" | "shop_url" | "shop_badge_raw" | "availability_status" | "availability_checked_at", unknown>> = {}): ItemRow {
  return {
    id: "d0f18a0e-6d05-4a3f-9a11-bb2ec2b4f80a",
    seller_id: "5b7f6ba2-2c0e-4a52-8eaa-1c3a5cd2f47d",
    title: "ThinkPad X220, i5, 8GB",
    description: "",
    category: "laptops",
    condition: "good",
    brand: "Lenovo",
    price_cents: 12000,
    currency: "EUR",
    location: null,
    weight_grams: null,
    dimensions_mm: null,
    shipping_tier: "parcel",
    shipping_price_cents: 0,
    images: [],
    attributes: {},
    status: "active",
    photo_required: false,
    created_at: new Date("2026-12-01T00:00:00Z"),
    updated_at: new Date("2026-12-01T00:00:00Z"),
    embedding: null,
    ...over,
  } as ItemRow;
}

describe("itemToPublic provenance fields (THI-3120 spec §3.2)", () => {
  it("maps referral rows to canonical fields, explicit badge true", () => {
    const out = itemToPublic(
      row({
        shop_name: "Shop Example",
        shop_url: "https://shop.example",
        shop_badge_raw: null,
        availability_status: "live",
        availability_checked_at: new Date("2026-12-06T10:00:00Z"),
      }),
    ) as Record<string, unknown>;
    expect(out.seller_name).toBe("Shop Example");
    expect(out.seller_url).toBe("https://shop.example");
    expect(out.seller_image_badge).toBe(true);
    expect(out.availability_status).toBe("live");
    expect(out.availability_last_checked).toBe("2026-12-06T10:00:00.000Z");
  });

  // THI-3210 amendment A: the SQL alias decodes a real JSONB boolean, so the
  // emit rule is strict `shop_badge_raw === false ⇒ false`; absent (null)
  // and true both mean the shop allows the badge. A text comparison can never
  // appear here — a naive truthy check on a text "false" would re-badge an
  // opted-out shop.
  it("badge opt-out: raw false ⇒ seller_image_badge false; true/absent stay true", () => {
    const optedOut = itemToPublic(
      row({ shop_url: "https://shop.example", shop_badge_raw: false }),
    ) as Record<string, unknown>;
    expect(optedOut.seller_image_badge).toBe(false);
    const optedIn = itemToPublic(
      row({ shop_url: "https://shop.example", shop_badge_raw: true }),
    ) as Record<string, unknown>;
    expect(optedIn.seller_image_badge).toBe(true);
    const unset = itemToPublic(row({ shop_url: "https://shop.example" })) as Record<string, unknown>;
    expect(unset.seller_image_badge).toBe(true);
  });

  // THI-3210 R1: emit-time re-validation through the one shared origin
  // parser (shopOriginOf) — a stored value that fails the origin contract
  // drops seller_url (and the whole referral block) instead of emitting a
  // malformed origin. Fail-closed, mirroring the /go click-time gate.
  it("malformed stored shop_url ⇒ no provenance block at all (fail-closed)", () => {
    for (const bad of ["not a url", "http://insecure.example", "https://shop.example/path?q=1", "javascript:alert(1)"]) {
      const out = itemToPublic(row({ shop_name: "Shop", shop_url: bad })) as Record<string, unknown>;
      expect(out).not.toHaveProperty("seller_name", "Shop");
      expect(out).not.toHaveProperty("seller_url");
      expect(out).not.toHaveProperty("seller_image_badge");
    }
  });

  it("origin-only https url is normalized to its origin in seller_url", () => {
    const out = itemToPublic(row({ shop_url: "https://shop.example:8443" })) as Record<string, unknown>;
    expect(out.seller_url).toBe("https://shop.example:8443");
  });

  it("leak containment: raw shop_* aliases never appear in the payload", () => {
    const out = itemToPublic(
      row({
        shop_name: "Shop Example",
        shop_url: "https://shop.example",
        shop_badge_raw: false,
        availability_status: "verify",
        availability_checked_at: new Date("2026-12-06T10:00:00Z"),
      }),
    ) as Record<string, unknown>;
    expect(out).not.toHaveProperty("shop_name");
    expect(out).not.toHaveProperty("shop_url");
    expect(out).not.toHaveProperty("shop_badge_raw");
    expect(out).not.toHaveProperty("availability_checked_at");
    expect(out.availability_last_checked).toBe("2026-12-06T10:00:00.000Z");
  });

  it("first-party row: payload has no provenance keys at all (byte-for-byte contract)", () => {
    const out = itemToPublic(row()) as Record<string, unknown>;
    for (const key of [
      "seller_name",
      "seller_url",
      "seller_image_badge",
      "availability_status",
      "availability_last_checked",
      "shop_name",
      "shop_url",
      "shop_badge_raw",
      "availability_checked_at",
    ]) {
      expect(out).not.toHaveProperty(key);
    }
    // The pre-THI-3120 key set is unchanged: every key the payload carried
    // before is still the only set carried now.
    expect(Object.keys(out).sort()).toEqual(PAYLOAD_KEY_ALLOWLIST);
  });

  it("availability freshness is never fabricated: absent/garbage checked_at omit the field", () => {
    const noCheck = itemToPublic(
      row({ shop_url: "https://shop.example", availability_status: "live", availability_checked_at: null }),
    ) as Record<string, unknown>;
    expect(noCheck).not.toHaveProperty("availability_last_checked");
    const garbage = itemToPublic(
      row({
        shop_url: "https://shop.example",
        availability_status: "delisted",
        availability_checked_at: "not a timestamp",
      }),
    ) as Record<string, unknown>;
    expect(garbage.availability_status).toBe("delisted");
    expect(garbage).not.toHaveProperty("availability_last_checked");
  });

  it("string checked_at (raw pg text path) still yields ISO; seller_url present without name", () => {
    const out = itemToPublic(
      row({ shop_url: "https://shop.example", availability_checked_at: "2026-12-06T10:00:00Z" }),
    ) as Record<string, unknown>;
    expect(out).not.toHaveProperty("seller_name");
    expect(out.seller_url).toBe("https://shop.example");
    expect(out.availability_last_checked).toBe("2026-12-06T10:00:00.000Z");
  });

  it("no shop_url ⇒ not a referral row even if stray name/status aliases appear", () => {
    const out = itemToPublic(
      row({ shop_name: "Stray", availability_status: "live" }),
    ) as Record<string, unknown>;
    expect(out).not.toHaveProperty("seller_name");
    expect(out).not.toHaveProperty("seller_url");
    expect(out).not.toHaveProperty("seller_image_badge");
    expect(out).not.toHaveProperty("availability_status");
  });
});

// --- SQL aliases flow through searchItems/getItem (DB-backed) ---------------

describe.skipIf(!available)("provenance SQL aliases (THI-3120 spec §3.1/§7)", () => {
  let db: pg.Client;
  const runTag = crypto.randomBytes(4).toString("hex");
  let refSellerId = "";
  let optOutSellerId = "";
  let firstPartySellerId = "";
  let refItemId = "";
  let optOutItemId = "";
  let firstPartyItemId = "";

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));

    const mkSeller = async (profile: Record<string, unknown>): Promise<string> => {
      const s = await db.query<{ id: string }>(
        `INSERT INTO sellers (email, password_hash, display_name, profile) VALUES ($1, 'x', $2, $3) RETURNING id`,
        [`thi3120-${crypto.randomBytes(4).toString("hex")}@example.test`, "Provenance Test Shop", JSON.stringify(profile)],
      );
      return s.rows[0].id;
    };
    refSellerId = await mkSeller({ shop: { url: "https://refshop.example", name: "Ref Shop" } });
    optOutSellerId = await mkSeller({ shop: { url: "https://optout.example", name: "Opted Shop", badge: false } });
    firstPartySellerId = await mkSeller({ locale: "it" });

    const mkItem = async (sellerId: string, title: string): Promise<string> => {
      const i = await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, photo_required, status, attributes)
         VALUES ($1, $2, 100, false, 'active', $3::jsonb) RETURNING id`,
        [sellerId, title, JSON.stringify({ external_url: "https://x.example/p/1" })],
      );
      return i.rows[0].id;
    };
    refItemId = await mkItem(refSellerId, `Prov referral ${runTag}`);
    optOutItemId = await mkItem(optOutSellerId, `Prov optout ${runTag}`);
    firstPartyItemId = await mkItem(firstPartySellerId, `Prov firstparty ${runTag}`);
  });

  afterAll(async () => {
    await db.query(`DELETE FROM item_availability WHERE item_id = ANY($1::uuid[])`, [
      [refItemId, optOutItemId, firstPartyItemId],
    ]);
    await db.query(`DELETE FROM items WHERE id = ANY($1::uuid[])`, [
      [refItemId, optOutItemId, firstPartyItemId],
    ]);
    await db.query(`DELETE FROM sellers WHERE id = ANY($1::uuid[])`, [
      [refSellerId, optOutSellerId, firstPartySellerId],
    ]);
    await db.end();
  });

  it("searchItems: referral item carries seller fields; opt-out badge false; first-party none", async () => {
    const items = await searchItems({ limit: 50 });
    const ref = items.find((i) => i.id === refItemId) as unknown as Record<string, unknown>;
    const optOut = items.find((i) => i.id === optOutItemId) as unknown as Record<string, unknown>;
    const first = items.find((i) => i.id === firstPartyItemId) as unknown as Record<string, unknown>;

    // SQL layer: the raw aliases ride the row (spec §3.1).
    expect(ref.shop_name).toBe("Ref Shop");
    expect(ref.shop_url).toBe("https://refshop.example");
    expect(ref.shop_badge_raw).toBeNull(); // unset badge = allowed
    expect(ref.availability_status).toBeNull(); // no engine rows yet
    expect(optOut.shop_name).toBe("Opted Shop");
    expect(optOut.shop_badge_raw).toBe(false);
    expect(first.shop_name).toBeNull();
    expect(first.shop_url).toBeNull();

    // Payload layer (itemToPublic): canonical fields, leak-contained.
    const refPub = itemToPublic(ref as never) as Record<string, unknown>;
    expect(refPub.seller_name).toBe("Ref Shop");
    expect(refPub.seller_url).toBe("https://refshop.example");
    expect(refPub.seller_image_badge).toBe(true);
    expect(refPub).not.toHaveProperty("availability_last_checked");
    for (const key of ["shop_name", "shop_url", "shop_badge_raw", "availability_status", "availability_checked_at"]) {
      expect(refPub).not.toHaveProperty(key);
    }
    const optOutPub = itemToPublic(optOut as never) as Record<string, unknown>;
    expect(optOutPub.seller_name).toBe("Opted Shop");
    expect(optOutPub.seller_image_badge).toBe(false);
    const firstPub = itemToPublic(first as never) as Record<string, unknown>;
    expect(firstPub).not.toHaveProperty("seller_name");
    expect(firstPub).not.toHaveProperty("seller_url");
    expect(firstPub).not.toHaveProperty("seller_image_badge");
    // THI-3210 R2 (class-level leak guard): the DB-backed first-party payload
    // key set must equal the frozen search-surface allowlist — ANY future
    // alias added to a query without extending the destructure strip fails
    // right here.
    expect(Object.keys(firstPub).sort()).toEqual(SEARCH_PAYLOAD_KEY_ALLOWLIST);
  });

  it("getItem: same contract; item_availability row adds status + ISO timestamp", async () => {
    const before = (await getItem(refItemId)) as unknown as Record<string, unknown>;
    expect(before.shop_name).toBe("Ref Shop");
    expect(before.availability_status).toBeNull();
    const beforePub = itemToPublic(before as never) as Record<string, unknown>;
    expect(beforePub).not.toHaveProperty("availability_status");
    expect(beforePub).not.toHaveProperty("availability_last_checked");

    const checkedAt = new Date("2026-12-06T09:30:00Z");
    await db.query(
      `INSERT INTO item_availability (item_id, status, last_checked_at) VALUES ($1, 'live', $2)`,
      [refItemId, checkedAt],
    );
    const after = (await getItem(refItemId)) as unknown as Record<string, unknown>;
    expect(after.availability_status).toBe("live");
    const afterPub = itemToPublic(after as never) as Record<string, unknown>;
    expect(afterPub.availability_last_checked).toBe("2026-12-06T09:30:00.000Z");

    // Delisted state rides with its timestamp (freshness honesty, spec §3.2).
    await db.query(
      `UPDATE item_availability SET status = 'delisted', signal_count = 2, last_signal = 'http_404' WHERE item_id = $1`,
      [refItemId],
    );
    const delisted = (await getItem(refItemId)) as unknown as Record<string, unknown>;
    expect(delisted.availability_status).toBe("delisted");
    const delistedPub = itemToPublic(delisted as never) as Record<string, unknown>;
    expect(delistedPub.availability_status).toBe("delisted");
    expect(delistedPub.availability_last_checked).toBe("2026-12-06T09:30:00.000Z");
  });

  it("THI-1798 F3 guard: payout columns still selected on every touched query", async () => {
    // THI-3122 PR 4 merge (THI-3228): the availability fence now hides
    // verify/delisted items from searchItems, and the preceding getItem test
    // leaves refItemId delisted. Relist it first so the row the guard looks
    // up is fence-visible — the fence and the payout-column guard keep both
    // of their intents (a delisted item must disappear; a live item must
    // still carry seller_payout_ready/seller_stripe_country).
    await db.query(
      `INSERT INTO item_availability (item_id, status, last_checked_at) VALUES ($1, 'live', now())
       ON CONFLICT (item_id) DO UPDATE SET status = 'live'`,
      [refItemId],
    );
    const items = await searchItems({ limit: 50 });
    const ref = items.find((i) => i.id === refItemId) as unknown as Record<string, unknown>;
    console.log("DEBUG ref keys:", Object.keys(ref ?? {}).join(","));
    console.log("DEBUG ref json:", JSON.stringify(ref));
    expect("seller_payout_ready" in ref).toBe(true);
    expect("seller_stripe_country" in ref).toBe(true);
    const got = (await getItem(refItemId)) as unknown as Record<string, unknown>;
    expect("seller_payout_ready" in got).toBe(true);
    expect("seller_stripe_country" in got).toBe(true);
  });

  it("join does not multiply rows (item_availability is PK'd on item_id)", async () => {
    await db.query(
      `INSERT INTO item_availability (item_id, status, last_checked_at) VALUES ($1, 'live', now())
       ON CONFLICT (item_id) DO NOTHING`,
      [optOutItemId],
    );
    const items = await searchItems({ limit: 50 });
    const matches = items.filter((i) => i.id === optOutItemId);
    expect(matches.length).toBe(1);
  });

  // THI-3361 regression guard: THI-3122 PR 4 rewrote getPublicItem without
  // PROVENANCE_SELECT/PROVENANCE_JOIN while its docstring kept promising
  // "exactly getItem's row shape" — get_item payloads for referral items lost
  // seller_name/seller_url/seller_image_badge and the availability pair in
  // prod. This pins the alias parity at the SQL layer AND the canonical
  // payload fields at the itemToPublic layer (what MCP get_item emits),
  // plus the first-party key allowlist so any future dropped/added alias
  // fails here first. The fence itself stays covered by sync-visibility tests.
  it("getPublicItem: mirrors getItem's provenance aliases and payload fields (THI-3361)", async () => {
    // Order-independent live availability row (the F3 guard relists refItemId,
    // but nothing here should depend on test order).
    await db.query(
      `INSERT INTO item_availability (item_id, status, last_checked_at) VALUES ($1, 'live', $2)
       ON CONFLICT (item_id) DO UPDATE SET status = 'live', last_checked_at = EXCLUDED.last_checked_at`,
      [refItemId, new Date("2026-12-07T08:00:00Z")],
    );
    const pub = (await getPublicItem(refItemId)) as unknown as Record<string, unknown>;
    const own = (await getItem(refItemId)) as unknown as Record<string, unknown>;
    // SQL layer: every provenance alias identical on both reads.
    for (const key of ["shop_name", "shop_url", "shop_badge_raw", "availability_status", "availability_checked_at"]) {
      expect(pub[key]).toEqual(own[key]);
    }
    expect(pub.shop_name).toBe("Ref Shop");
    expect(pub.availability_status).toBe("live");

    // Payload layer (what get_item actually returns): the five canonical keys.
    const pubPayload = itemToPublic(pub as never) as Record<string, unknown>;
    expect(pubPayload.seller_name).toBe("Ref Shop");
    expect(pubPayload.seller_url).toBe("https://refshop.example");
    expect(pubPayload.seller_image_badge).toBe(true);
    expect(pubPayload.availability_status).toBe("live");
    expect(pubPayload.availability_last_checked).toBe("2026-12-07T08:00:00.000Z");

    // First-party row: aliases exist but stay null for shop fields (shape
    // parity, never fabricated provenance), and the payload key set equals
    // the frozen get_item-surface allowlist — any stray alias fails here.
    // First-party rows sync too: seed a live engine row for the pair.
    await db.query(
      `INSERT INTO item_availability (item_id, status, last_checked_at) VALUES ($1, 'live', $2)
       ON CONFLICT (item_id) DO UPDATE SET status = 'live', last_checked_at = EXCLUDED.last_checked_at`,
      [firstPartyItemId, new Date("2026-12-07T08:00:00Z")],
    );
    const firstPub = (await getPublicItem(firstPartyItemId)) as unknown as Record<string, unknown>;
    expect(firstPub.shop_name).toBeNull();
    expect(firstPub.shop_url).toBeNull();
    expect(firstPub.availability_status).toBe("live");
    const firstPayload = itemToPublic(firstPub as never) as Record<string, unknown>;
    expect(Object.keys(firstPayload).sort()).toEqual([...PAYLOAD_KEY_ALLOWLIST, "payment_available"].sort());
  });
});
