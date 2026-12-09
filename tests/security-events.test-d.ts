// THI-133 F1 — type-level assertions for the SecurityEvent schema.
// `route` and `reason` are compile-time literal unions (SecurityEventRoute /
// SecurityEventReason in src/security-events.ts): a dynamic, request-derived
// string (e.g. req.path or an echoed Content-Type) must NOT typecheck, so the
// no-attacker-data-in-the-log guarantee lives in the type system instead of
// call-site discipline. This file runs under vitest typecheck mode
// (`typecheck` in vitest.config.ts → tsconfig.typecheck.json); widening the
// unions back to `string` turns each `@ts-expect-error` into an
// "Unused '@ts-expect-error' directive" failure, and passing a dynamic value
// at any new call site fails `npm run typecheck` on src/.

import { describe, expectTypeOf, it } from "vitest";
import {
  logSecurityEvent,
  type ChatgptOauthErrorReason,
  type SecurityEvent,
  type SecurityEventReason,
  type SecurityEventRoute,
} from "../src/security-events.js";

describe("SecurityEvent route/reason literal unions (THI-133)", () => {
  it("route accepts only the fixed literals", () => {
    expectTypeOf<SecurityEventRoute>().toEqualTypeOf<
      | "/api/signup"
      | "/api/login"
      | "/mcp"
      | "/api/items/:id/images"
      | "/api/items/:id/images/:filename" // THI-308 PR 4: delete-route limiter
      | "/api/items/:id/images/order" // THI-308 PR 4: reorder-route limiter
      | "/api/chat"
      | "/api/chat/history"
      | "/api/me/llm-credential"
      | "/api/me/chatgpt/connect" // THI-193 PR-2: connect rate-limit log line
      // THI-439 §6.3: wanted-write limiter slugs (one per write route).
      | "/api/wanted"
      | "/api/wanted/:id"
      | "/api/wanted/:id/expire"
      | "/api/wanted/:id/renew"
      // THI-762: email-verification limiter slugs.
      | "/api/verify-email"
      | "/api/me/resend-email-verification"
      // THI-763 (THI-760 Phase 1): notification limiter slugs.
      | "/api/notifications"
      | "/api/notifications/:id/read"
      | "/api/notifications/read-all"
      // THI-788 step 2 (spec docs/specs/item-reports.md): report limiter slug.
      | "/api/items/:id/report"
      // THI-780 (THI-760 Phase 2): preferences limiter slug.
      | "/api/me/preferences"
      // THI-780 PR 2: digest one-click unsubscribe limiter slug.
      | "/api/notifications/unsubscribe"
      // THI-914 (spec docs/specs/saved-addresses.md, step 3): saved-address
      // limiter slugs — reads and writes, one slug per route shape.
      | "/api/me/addresses"
      | "/api/me/addresses/:id"
      // Order reviews (spec docs/specs/order-reviews.md, PR 1): review-write
      // limiter slug (POST/PATCH pair, one bucket).
      | "/api/orders/:id/review"
      // Order reviews PR 3: review-report limiter slug (shared reports bucket).
      | "/api/reviews/:id/report"
      // THI-814 (P1-2 draft_listing extraction): per-seller limiter slug on
      // the session-authenticated web-UI draft route.
      | "/api/draft-listing"
      // THI-2294 SB-3 (seller-balance spec §S9): payout REST limiter slugs.
      | "/api/payouts/account-session"
      | "/api/payouts/whole-balance"
      | "/api/payouts/balance"
  >();
    const routes: SecurityEventRoute[] = [
      "/api/signup",
      "/api/login",
      "/mcp",
      "/api/items/:id/images",
      "/api/items/:id/images/:filename",
      "/api/items/:id/images/order",
      "/api/chat",
      "/api/chat/history",
      "/api/me/llm-credential",
      "/api/me/chatgpt/connect",
      "/api/wanted",
      "/api/wanted/:id",
      "/api/wanted/:id/expire",
      "/api/wanted/:id/renew",
      "/api/verify-email",
      "/api/me/resend-email-verification",
      "/api/me/addresses",
      "/api/me/addresses/:id",
      "/api/orders/:id/review",
      "/api/reviews/:id/report",
      "/api/items/:id/report",
      "/api/draft-listing",
      "/api/payouts/account-session",
      "/api/payouts/whole-balance",
      "/api/payouts/balance",
  ];
    expectTypeOf(routes).toEqualTypeOf<SecurityEventRoute[]>();
  });

  it("reason accepts only the fixed slugs", () => {
    expectTypeOf<SecurityEventReason>().toEqualTypeOf<
      | "unsupported_media_type"
      | "empty"
      | "too_large"
      | "not_owned"
      | "bad_magic"
      | "media_type_mismatch"
      | "item_image_limit"
      | "quota_exceeded"
      | "decode_failed" // THI-156 re-encode pipeline (spec rev 2)
      | "pixel_limit"
      | "reencode_failed"
      | "output_too_large"
    >();
  });

  it("a dynamic (attacker-derivable) string is a compile error for route", () => {
    // Simulates req.path or any runtime-computed value flowing into the log.
    const dynamic: string = "/api/signup"; // value is irrelevant; type is string
    // @ts-expect-error rate_limit.route is a literal union — dynamic strings must not typecheck
    logSecurityEvent({ type: "rate_limit", route: dynamic });
  });

  it("a dynamic (attacker-derivable) string is a compile error for reason", () => {
    // Simulates an echoed media type or other request-derived slug.
    const dynamic: string = "too_large";
    // @ts-expect-error image_upload.reason is a literal union — dynamic strings must not typecheck
    logSecurityEvent({ type: "image_upload", outcome: "rejected", reason: dynamic });
  });

  it("a non-slug literal is still rejected", () => {
    // @ts-expect-error /api/logout is not in the route union — adding a route is a reviewed type change
    const event: SecurityEvent = { type: "rate_limit", route: "/api/logout" };
    expectTypeOf(event).toBeObject();
  });
});

describe("listing_write limit field (GH #212 / THI-542, THI-543 Q4)", () => {
  it("accepts only the two regime literals, optional, on the listing_write family only", () => {
    const ramp: SecurityEvent = { type: "listing_write", action: "create", outcome: "rejected", limit: "new_seller_ramp" };
    const full: SecurityEvent = { type: "listing_write", action: "create", outcome: "rejected", limit: "seller_cap" };
    const none: SecurityEvent = { type: "listing_write", action: "create", outcome: "rejected" };
    expectTypeOf(ramp).toBeObject();
    expectTypeOf(full).toBeObject();
    expectTypeOf(none).toBeObject();
    // SecurityEventReason is NOT extended by the ramp slugs (separate unions
    // per event family — the whole point of the THI-543 Q4 field shape).
    // @ts-expect-error a ramp slug is not an image-upload reason
    const asReason: SecurityEventReason = "new_seller_ramp";
    expectTypeOf(asReason).toBeString();
  });

  it("a dynamic (request-derived) string is a compile error for limit", () => {
    // The regime comes from the seller's account age, never request data —
    // but the union keeps attacker-derived strings out regardless.
    const dynamic: string = "new_seller_ramp"; // type is string; value is irrelevant
    // @ts-expect-error listing_write.limit is a literal union — dynamic strings must not typecheck
    logSecurityEvent({ type: "listing_write", action: "create", outcome: "rejected", limit: dynamic });
  });

  it("a non-slug literal is still rejected", () => {
    // @ts-expect-error image-cap or any invented slug is a reviewed type change away
    const event: SecurityEvent = { type: "listing_write", action: "create", outcome: "rejected", limit: "image_cap" };
    expectTypeOf(event).toBeObject();
  });
});

describe("moderation_action event (report-moderation spec PR-5)", () => {
  it("accepts the three action literals with optional uuid ids only", () => {
    const suspend: SecurityEvent = { type: "moderation_action", action: "suspend", report_id: "uuid", item_id: "uuid" };
    const takedown: SecurityEvent = { type: "moderation_action", action: "takedown", item_id: "uuid" };
    const dismiss: SecurityEvent = { type: "moderation_action", action: "dismiss", report_id: "uuid" };
    expectTypeOf(suspend).toBeObject();
    expectTypeOf(takedown).toBeObject();
    expectTypeOf(dismiss).toBeObject();
  });

  it("the action union is exactly suspend | takedown | dismiss", () => {
    // @ts-expect-error reinstate is not a moderation_action verb
    const event: SecurityEvent = { type: "moderation_action", action: "reinstate" };
    expectTypeOf(event).toBeObject();
  });

  it("no free-text fields exist — the whitelist is exact (ids only)", () => {
    // @ts-expect-error excess property: moderator reason never reaches the log
    logSecurityEvent({ type: "moderation_action", action: "dismiss", report_id: "uuid", reason: "looked fine" });
  });
});

describe("payout_fraud_hold_block event (THI-2662 / THI-2659 F2)", () => {
  it("accepts the fixed whole-balance route literal only", () => {
    const event: SecurityEvent = { type: "payout_fraud_hold_block", route: "/api/payouts/whole-balance" };
    expectTypeOf(event).toBeObject();
  });

  it("no free-text fields — the route slug is the whole event (no flag value, no reason)", () => {
    // @ts-expect-error excess property: hold causes never reach the log
    logSecurityEvent({ type: "payout_fraud_hold_block", route: "/api/payouts/whole-balance", reason: "bank_change" });
  });
});

describe("chatgpt_oauth_error reason union (THI-193 §3.3)", () => {
  it("accepts only the fixed terminal-refresh slugs", () => {
    expectTypeOf<ChatgptOauthErrorReason>().toEqualTypeOf<
      "invalid_grant" | "token_expired" | "refresh_token_invalidated" | "refresh_token_reused" | "invalid_client"
    >();
    const reasons: ChatgptOauthErrorReason[] = [
      "invalid_grant",
      "token_expired",
      "refresh_token_invalidated",
      "refresh_token_reused",
      "invalid_client",
    ];
    expectTypeOf(reasons).toEqualTypeOf<ChatgptOauthErrorReason[]>();
  });

  it("a dynamic (provider-echoed) string is a compile error for reason", () => {
    // Provider error text must never flow into the log — only fixed slugs.
    const dynamic: string = "invalid_grant"; // value is irrelevant; type is string
    // @ts-expect-error chatgpt_oauth_error.reason is a literal union — dynamic strings must not typecheck
    logSecurityEvent({ type: "chatgpt_oauth_error", reason: dynamic });
  });
});

describe("chat_usage event fields (THI-180 §3.3 / THI-197)", () => {
  it("carries exactly model/credential_source/provider/rounds/tokens_in/tokens_out/daily_total/budget/usage_source", () => {
    const event: SecurityEvent = {
      type: "chat_usage",
      model: "gpt-4o-mini",
      credential_source: "company",
      provider: "company",
      rounds: 2,
      tokens_in: 450,
      tokens_out: 120,
      daily_total: 570,
      budget: 2_000_000,
      usage_source: "provider",
    };
    expectTypeOf(event).toEqualTypeOf<{
      type: "chat_usage";
      model: string;
      credential_source: "company" | "user";
      provider: "company" | "user_key" | "chatgpt_oauth";
      rounds: number;
      tokens_in: number;
      tokens_out: number;
      daily_total: number;
      budget: number;
      usage_source: "provider" | "estimate_fallback";
    }>();
  });

  it("usage_source is a fixed slug union, not free text (rev 2 N1)", () => {
    const dynamic: string = "provider"; // type is string — value irrelevant
    // @ts-expect-error usage_source must be a literal — dynamic strings do not typecheck
    const event: SecurityEvent = { type: "chat_usage", model: "m", credential_source: "company", provider: "company", rounds: 1, tokens_in: 1, tokens_out: 1, daily_total: 1, budget: 1, usage_source: dynamic };
    expectTypeOf(event).toBeObject();
  });

  it("credential_source is a fixed slug union, not free text (THI-197)", () => {
    const dynamic: string = "user"; // type is string — value irrelevant
    // @ts-expect-error credential_source must be a literal — dynamic strings do not typecheck
    const event: SecurityEvent = { type: "chat_usage", model: "m", credential_source: dynamic, provider: "company", rounds: 1, tokens_in: 1, tokens_out: 1, daily_total: 1, budget: 1, usage_source: "provider" };
    expectTypeOf(event).toBeObject();
  });

  it("provider is a fixed slug union, not free text (THI-193 §3.5)", () => {
    const dynamic: string = "chatgpt_oauth"; // type is string — value irrelevant
    // @ts-expect-error provider must be a literal — dynamic strings do not typecheck
    const event: SecurityEvent = { type: "chat_usage", model: "m", credential_source: "user", provider: dynamic, rounds: 1, tokens_in: 1, tokens_out: 1, daily_total: 1, budget: 1, usage_source: "provider" };
    expectTypeOf(event).toBeObject();
  });

  it("has no optional extra fields (whitelist is exact)", () => {
    // @ts-expect-error unknown fields (e.g. a future message-content leak) must not typecheck
    const leaky: SecurityEvent = { type: "chat_usage", model: "m", credential_source: "company", provider: "company", rounds: 1, tokens_in: 1, tokens_out: 1, daily_total: 1, budget: 1, usage_source: "provider", content: "user text" };
    expectTypeOf(leaky).toBeObject();
  });
});
