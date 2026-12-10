// THI-3462 regression tests (CEO-approved proposal on THI-980): a display
// name publishes on public surfaces, so it must not carry contact-channel
// content.
//
//   L1 — /api/signup REJECTS a contact-bearing display name — the raw
//        `name` field AND the final composed value (name omitted → email
//        local-part, THI-3492) — with a typed 400 and a generic
//        (anti-oracle) message, before any DB access.
//   L2 — every public publishing mask (sellerToPublic, the order-review
//        first_name read path, order party names) masks a contact-bearing
//        name to the neutral constant — legacy rows and future write paths
//        that forget validation fail closed at the boundary.
//
// Tests that FAIL against pre-THI-3462 code: the signup HTTP test expects
// 400 + DISPLAY_NAME_CONTACT_MESSAGE (old code fell through to
// accountByEmail and — with the fault-injected pool — returned the generic
// 500); the L2 tests expect MASKED_* where old code published raw.
//
// DB-free: pool.query is fault-injected via vi.spyOn before any real query
// runs (tests/api-error-handling.test.ts harness pattern); the L2 tests call
// the pure mask functions directly.

import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { mountApiRoutes } from "../src/routes.js";
import { pool } from "../src/db.js";
import {
  screenDisplayName,
  screenContactInfo,
  screenReviewText,
  DISPLAY_NAME_CONTACT_MESSAGE,
} from "../src/contact-scrub.js";
import {
  emailLocalPart,
  maskPublicName,
  partyDisplayName,
  MASKED_BUYER_FIRST_NAME,
  MASKED_DISPLAY_NAME,
} from "../src/display-names.js";
import { sellerToPublic } from "../src/sellers.js";
import { buyerFirstNameSnapshot, MAX_BUYER_FIRST_NAME_CHARS } from "../src/reviews.js";

describe("screenDisplayName: every rule family fires on a display name", () => {
  it("email", () => {
    expect(screenDisplayName("Jane — jane.doe@proton.me")?.rule).toBe("email");
  });

  it("phone (≥7 digits with separators)", () => {
    expect(screenDisplayName("call 555 1234567")?.rule).toBe("phone");
    expect(screenDisplayName("WhatsApp +44 7700 900123")?.rule).toBe("phone");
  });

  it("url", () => {
    expect(screenDisplayName("Best deals www.deals.example")?.rule).toBe("url");
  });

  it("handle", () => {
    expect(screenDisplayName("tg @best_deals")?.rule).toBe("handle");
  });

  it("service word", () => {
    expect(screenDisplayName("WhatsApp Jane")?.rule).toBe("service_word");
    expect(screenDisplayName("find me on telegram")?.rule).toBe("service_word");
  });

  it("clean real names pass (FP guard)", () => {
    expect(screenDisplayName("Mary-Jane O'Brien")).toBeNull();
    expect(screenDisplayName("Renée Dupont")).toBeNull();
    expect(screenDisplayName("José García Jr.")).toBeNull();
    expect(screenDisplayName("Anna")).toBeNull();
  });
});

// THI-3481 R1 regression: the rules are ASCII-oriented, so compatibility
// renderings (NFKC foldables) and zero-width injections used to evade every
// screened field. Each expectation below FAILS against pre-fold code — the
// inputs all screened clean there (verified on 63502b9).
describe("screenText folds before matching (THI-3481 R1, fails on old code)", () => {
  it("full-width service word hits in a display name", () => {
    expect(screenDisplayName("ｗｈａｔｓａｐｐ")?.rule).toBe("service_word");
    expect(screenDisplayName("ＷｈａｔｓＡｐｐ ｕｓｅｒ")?.rule).toBe("service_word");
  });

  it("zero-width-injected service word hits", () => {
    expect(screenDisplayName("wha\u200Btsapp jane")?.rule).toBe("service_word");
    expect(screenDisplayName("tele\u200Cgram me")?.rule).toBe("service_word");
  });

  it("full-width digits fold into a phone hit", () => {
    expect(screenDisplayName("＋４４ ７７００ ９００１２３")?.rule).toBe("phone");
  });

  it("full-width @ folds into an email hit", () => {
    expect(screenDisplayName("jane.doe＠proton.me")?.rule).toBe("email");
  });

  it("the fold applies at the shared choke point: title/notes/review too", () => {
    expect(
      screenContactInfo({ title: "Vintage camera", notes: "reply on ｗｈａｔｓａｐｐ" })?.field,
    ).toBe("notes");
    expect(screenReviewText("find me ｗｈａｔｓａｐｐ ｕｓｅｒ")?.rule).toBe("service_word");
  });

  it("FP guard: folding must not reject legit names (raw storage unchanged)", () => {
    // Composed and decomposed accents NFKC to the same clean form.
    expect(screenDisplayName("Renée Dupont")).toBeNull();
    expect(screenDisplayName("Rene\u0301e Dupont")).toBeNull();
    // Ligature ﬁ folds to "fi" — still no rule fires.
    expect(screenDisplayName("ﬁne art ﬁlms")).toBeNull();
    // Zero-width inside a clean name: stripped for screening, still clean.
    expect(screenDisplayName("Ma\u200Bría")).toBeNull();
    // Full-width ASCII letters that form no service word stay clean.
    expect(screenDisplayName("Ａｎｎａ")).toBeNull();
  });
});

describe("maskPublicName: F1 + contact backstop at one choke point", () => {
  it("masks a contact-bearing name (fails on old code: published raw)", () => {
    expect(
      maskPublicName("call 555 1234567", "somehandle", MASKED_DISPLAY_NAME),
    ).toBe(MASKED_DISPLAY_NAME);
    expect(
      maskPublicName("Jane — WhatsApp +44 7700 900123", undefined, MASKED_DISPLAY_NAME),
    ).toBe(MASKED_DISPLAY_NAME);
  });

  it("still masks the email-derived handle (F1 regression guard)", () => {
    expect(maskPublicName("ghost1", "ghost1", MASKED_DISPLAY_NAME)).toBe(MASKED_DISPLAY_NAME);
  });

  it("passes a clean chosen name verbatim", () => {
    expect(maskPublicName("Alice's Attic", "ghost1", MASKED_DISPLAY_NAME)).toBe("Alice's Attic");
  });

  it("partial local-part matches are NOT masked (exact match only)", () => {
    expect(maskPublicName("ghost1-plus", "ghost1", MASKED_DISPLAY_NAME)).toBe("ghost1-plus");
  });

  it("order-review projection: single-token contact smuggle is masked", () => {
    // buyer_first_name snapshots the FIRST word only, so a single-token
    // contact name flows whole — the read path masks it in the same
    // projection space (local-part sliced to MAX_BUYER_FIRST_NAME_CHARS).
    const handle = emailLocalPart("jane.doe@proton.me")?.slice(0, MAX_BUYER_FIRST_NAME_CHARS);
    expect(maskPublicName("@best_deals", handle, MASKED_BUYER_FIRST_NAME)).toBe(
      MASKED_BUYER_FIRST_NAME,
    );
    expect(maskPublicName("whatsapp", handle, MASKED_BUYER_FIRST_NAME)).toBe(
      MASKED_BUYER_FIRST_NAME,
    );
    // Clean first names keep publishing.
    expect(maskPublicName("Jane", handle, MASKED_BUYER_FIRST_NAME)).toBe("Jane");
  });

  it("write-time snapshot masks a single-token contact name (fails on old code: stored raw)", () => {
    // THI-979's F1 rule already masked the email-local-part first word;
    // THI-3462 extends the same decision to contact-channel content so new
    // snapshots are clean at rest. A single-token smuggle flows whole into
    // the snapshot ("first word" of a one-word name is the whole name), so
    // pre-THI-3462 code STORED it raw — this expectation fails there.
    expect(buyerFirstNameSnapshot("@best_deals", "jane.doe@proton.me")).toBe(
      MASKED_BUYER_FIRST_NAME,
    );
    expect(buyerFirstNameSnapshot("call5551234567", "alice@t.dev")).toBe(MASKED_BUYER_FIRST_NAME);
    // F1 arm unchanged: the email-derived handle still snapshots masked.
    expect(buyerFirstNameSnapshot("jane.doe", "jane.doe@proton.me")).toBe(MASKED_BUYER_FIRST_NAME);
    // A multi-word contact name snapshots only its first token — here the
    // token itself is clean ("tg"), so the plain projection applies; the
    // contact tail never enters the snapshot. The read path re-masks anyway.
    expect(buyerFirstNameSnapshot("tg @best_deals", "jane.doe@proton.me")).toBe("tg");
    // Clean names keep the plain projection (first token, cap).
    expect(buyerFirstNameSnapshot("Renée Dupont", "alice@t.dev")).toBe("Renée");
  });
});

describe("L2 publishing surfaces", () => {
  it("sellerToPublic masks a legacy contact-bearing display_name (fails on old code)", () => {
    const row = {
      id: "x",
      display_name: "Jane — WhatsApp +44 7700 900123",
      email: "legacy@t.dev",
      joined_month: "2026-11",
    };
    expect(
      sellerToPublic(row, {
        ships_from: null,
        sold_count: 0,
        active_listings_total: 0,
        payment_available: false,
        reviews: { average: null, count: 0 },
      }).display_name,
    ).toBe(MASKED_DISPLAY_NAME);
  });

  it("partyDisplayName (order-reads rider) masks a contact-bearing name (fails on old code)", () => {
    expect(partyDisplayName("tg @best_deals", "buyer@t.dev")).toBe(MASKED_DISPLAY_NAME);
    expect(partyDisplayName("Alice", "buyer@t.dev")).toBe("Alice");
  });

  // Regression (CI-caught on PR #597): getOrderView feeds partyDisplayName
  // from a JOINed row typed `string` in TS but null at runtime when the
  // account row is missing (deleted/absent seller or buyer). The pre-fix
  // mask called screenDisplayName(undefined) and crashed the whole
  // order-view surface (TypeError in tests/shipping-address-consent). An
  // absent name must pass through untouched — nothing to mask, nothing to
  // screen. Fails against the unfixed choke point with a TypeError.
  it("partyDisplayName passes an absent (null/undefined) joined name through without crashing", () => {
    const u = undefined as unknown as string;
    const n = null as unknown as string;
    expect(partyDisplayName(u, null)).toBe(u);
    expect(partyDisplayName(n, "buyer@t.dev")).toBe(n);
  });
});

describe("L1: POST /api/signup rejects a contact-bearing name (fails on old code)", () => {
  const querySpy = vi.spyOn(pool, "query");

  afterEach(() => {
    querySpy.mockReset();
  });

  function buildApp(): Server {
    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json({ limit: "256kb" }));
    mountApiRoutes(app);
    return app.listen(0);
  }

  async function withServer(fn: (base: () => string) => Promise<void>): Promise<void> {
    const server = buildApp();
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      await fn(() => `http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  async function signup(
    base: () => string,
    ip: string,
    name?: string,
    email = "who@example.com",
  ): Promise<Response> {
    return fetch(`${base()}/api/signup`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify(
        name === undefined
          ? { email, password: "password123" }
          : { email, password: "password123", name },
      ),
    });
  }

  it("contact-bearing name → 400 + generic anti-oracle message, before any DB access", async () => {
    // If the screen were absent, this request would fall through to
    // accountByEmail and hit the fault-injected query → generic 500.
    querySpy.mockRejectedValue(new Error("no db in this test"));
    await withServer(async (base) => {
      const res = await signup(base, "203.0.113.10", "WhatsApp +44 7700 900123");
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: DISPLAY_NAME_CONTACT_MESSAGE });
      // Anti-oracle: the message must not name the rule family.
      expect(DISPLAY_NAME_CONTACT_MESSAGE).not.toMatch(/phone|email|url|handle|whatsapp/i);
      expect(querySpy).not.toHaveBeenCalled();
    });
  });

  it("clean name passes the screen (no false reject): request reaches the data layer", async () => {
    querySpy.mockRejectedValue(new Error("no db in this test"));
    await withServer(async (base) => {
      const res = await signup(base, "203.0.113.11", "Renée Dupont");
      // The screen passed; the fault-injected data layer owns the outcome.
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Something went wrong. Please try again." });
    });
  });

  it("omitted name screens the COMPOSED local-part (fails on old code)", async () => {
    // THI-3492: with `name` omitted, signup derives display_name from the
    // email local-part. The pre-fix route screened only the raw `name`
    // field, so a phone-shaped local-part (a run of ≥7 digits is a valid
    // local-part) became a public display_name unscreened. If the composed
    // value were not screened, this request would fall through to
    // accountByEmail and hit the fault-injected query → generic 500.
    querySpy.mockRejectedValue(new Error("no db in this test"));
    await withServer(async (base) => {
      const res = await signup(base, "203.0.113.12", undefined, "5551234567@example.com");
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: DISPLAY_NAME_CONTACT_MESSAGE });
      expect(querySpy).not.toHaveBeenCalled();
    });
  });

  it("omitted name with a clean local-part still reaches the data layer (no false reject)", async () => {
    querySpy.mockRejectedValue(new Error("no db in this test"));
    await withServer(async (base) => {
      // "who" (the composed local-part) passes the screen; the
      // fault-injected data layer owns the outcome, as pre-THI-3492.
      const res = await signup(base, "203.0.113.13");
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Something went wrong. Please try again." });
    });
  });

  // THI-3481 R1 end-to-end: a compatibility rendering of a service word
  // must reach the same L1 rejection (pre-fold code returned the generic
  // 500 — the screen passed and the fault-injected data layer owned it).
  it("full-width evasions hit the L1 signup reject too (fails on old code)", async () => {
    querySpy.mockRejectedValue(new Error("no db in this test"));
    await withServer(async (base) => {
      const res = await signup(base, "203.0.113.13", "ｗｈａｔｓａｐｐ ｕｓｅｒ");
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: DISPLAY_NAME_CONTACT_MESSAGE });
      expect(querySpy).not.toHaveBeenCalled();
    });
  });
});
