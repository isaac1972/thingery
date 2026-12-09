// Structured security event logging (spec THI-112 / docs/security.md §6 H4.2).
// One JSON object per line on stdout — Docker/Caddy capture is the ship path
// (no log infrastructure yet, YAGNI per the security doc). Incident response
// and moderation correlate signups, logins, rate-limit rejections, listing
// writes and image uploads from these lines.
//
// HARD RULE (docs/security.md): never log secrets, API keys, cookies or
// request payloads — titles and descriptions included. The JSON line is
// built field-by-field from the fixed whitelist below, never by stringifying
// the event or context objects, so an extra runtime property on either
// cannot leak into the log. Values that come from callers are short slugs
// (route names, reason codes), never raw request data. Since THI-133 those
// slugs are compile-time literal unions (SecurityEventRoute /
// SecurityEventReason below): a dynamic, request-derived string (e.g.
// req.path) does not typecheck, and a new route/reason is a one-line type
// change reviewers see. Pinned by tests/security-events.test-d.ts.

/** Fixed route slugs for rate_limit events (THI-133; "/api/items/:id/images"
 *  added by THI-144 for the upload-route limiters' 429s; "/api/chat" added
 *  by THI-180 for the chat turn limiters + daily-budget pre-flight 429s;
 *  "/api/me/llm-credential" added by THI-189 for the BYO credential-route limiter;
 *  "/api/me/chatgpt/connect" added by THI-193 PR-2 for the OAuth connect limiter). */
export type SecurityEventRoute =
  | "/api/signup"
  | "/api/login"
  | "/mcp"
  | "/api/items/:id/images"
  | "/api/items/:id/images/:filename" // THI-308 PR 4: image-mutation limiter 429s (F6)
  | "/api/items/:id/images/order" // THI-308 PR 4: image-mutation limiter 429s (F6)
  | "/api/chat"
  | "/api/chat/history"
  | "/api/me/llm-credential"
  | "/api/me/chatgpt/connect"
  // THI-439 §6.3: wanted-write limiter 429s — one slug per write route.
  | "/api/wanted"
  | "/api/wanted/:id"
  | "/api/wanted/:id/expire"
  | "/api/wanted/:id/renew"
  // THI-762 (THI-760 Phase 0): email-verification link consumption + resend
  // limiter 429s.
  | "/api/verify-email"
  | "/api/me/resend-email-verification"
  // THI-763 (THI-760 Phase 1): notification read/mark limiter 429s — one
  // slug per route.
  | "/api/notifications"
  | "/api/notifications/:id/read"
  // THI-788 step 2 (spec docs/specs/item-reports.md): report limiter 429s.
  | "/api/items/:id/report"
  // Order-reviews spec PR 3: review-report limiter 429s (shared bucket).
  | "/api/reviews/:id/report"
  | "/api/notifications/read-all"
  // THI-780 (THI-760 Phase 2): preferences limiter 429s.
  | "/api/me/preferences"
  // THI-780 PR 2: digest one-click unsubscribe limiter 429s.
  | "/api/notifications/unsubscribe"
  // THI-914 (spec docs/specs/saved-addresses.md, rollout step 3): saved-address
  // limiter 429s — reads and writes share this slug pair with the routes.
  | "/api/me/addresses"
  | "/api/me/addresses/:id"
  // Order reviews (spec docs/specs/order-reviews.md, PR 1): review-write
  // limiter 429s — one slug for the POST/PATCH pair (one bucket).
  | "/api/orders/:id/review"
  | "/api/notifications/read-all"
  // THI-814 (P1-2 draft_listing extraction): per-seller limiter 429s on the
  // session-authenticated web-UI draft route (the MCP surface logs "/mcp").
  | "/api/draft-listing"
  // THI-2294 SB-3 (seller-balance spec §S9): payout REST endpoints —
  // per-seller limiter 429s log these slugs (the account-session mint and
  // the whole-balance transfer are Stripe-call-bearing surfaces; the balance
  // read mirrors the get_seller_balance tool's limiter).
  | "/api/payouts/account-session"
  | "/api/payouts/whole-balance"
  | "/api/payouts/balance";
/** Fixed rejection reasons for image_upload events (THI-133; extended with
 *  the THI-110 upload-abuse reasons that landed via PR #69 — each is a
 *  reviewed one-line addition, which is the point of this union).
 *  THI-156 rev 2 re-encode pipeline rejections — fixed slugs, no payload. */
export type SecurityEventReason =
  | "unsupported_media_type"
  | "empty"
  | "too_large"
  | "not_owned"
  | "bad_magic"
  | "media_type_mismatch"
  | "item_image_limit"
  | "quota_exceeded"
  | "decode_failed"
  | "pixel_limit"
  | "reencode_failed"
  | "output_too_large";

/** GH #212 / THI-542 write ramp (THI-543 Q4, exact shape confirmed): which
 *  listing-write limit rejected a create — the new-seller ramp or the full
 *  per-seller caps. A field on the listing_write event family only,
 *  deliberately NOT a SecurityEventReason extension (separate unions per
 *  event family, same precedent as ChatgptOauthErrorReason and the optional
 *  wanted_response.count). */
export type ListingWriteLimit = "new_seller_ramp" | "seller_cap";

/** Fixed terminal refresh-error slugs for chatgpt_oauth_error events
 *  (THI-193 §2 error taxonomy / §3.3): any of these means the stored OAuth
 *  bundle is unusable and the row is deleted — resolution falls back to
 *  user-key → company and the UI shows "reconnect". Kept a separate union
 *  from SecurityEventReason so an image_upload event can never carry one of
 *  these slugs (and vice versa). */
export type ChatgptOauthErrorReason =
  | "invalid_grant"
  | "token_expired"
  | "refresh_token_invalidated"
  | "refresh_token_reused"
  | "invalid_client";

export type SecurityEvent =
  | { type: "signup"; outcome: "success" }
  | { type: "login"; outcome: "success" | "failure" }
  | { type: "rate_limit"; route: SecurityEventRoute }
  | { type: "listing_write"; action: "create" | "update" | "delete"; outcome: "success" | "rejected"; limit?: ListingWriteLimit }
  /** THI-360 R5 (THI-380 rider): one line per buyer-intent write (save /
   *  mute-update / delete), success and every rejection class. Buyer id
   *  only — never q or filters (no-payload rule, §6). */
  | { type: "intent_write"; action: "save" | "update" | "delete"; outcome: "success" | "rejected" }
  /** THI-439 §3.3 (spec rev 1): one line per wanted-item write — action is
   *  the state-machine transition (create | update | renew | expire), success
   *  and every rejection class. Buyer id only — never title/notes (no-payload
   *  rule, §6). Moderation correlates these exactly like listing_write. */
  | { type: "wanted_write"; action: "create" | "update" | "renew" | "expire"; outcome: "success" | "rejected" }
  /** THI-439 §3.3/§3.5: one line per seller response on a wanted item —
   *  `respond` at response creation, `publish` when the response listing
   *  first becomes feed-visible (the idempotent photo-publish stamp).
   *  Seller id only; the publish line carries the stamped count as a number,
   *  never listing or wanted payload. */
  | { type: "wanted_response"; action: "respond" | "publish"; outcome: "success" | "rejected" | "degraded"; count?: number }
  | { type: "image_upload"; outcome: "success" | "rejected"; reason?: SecurityEventReason }
  /** THI-180 §3.3 (rev 2): one line per LLM-backed chat turn. Numbers and
   *  slugs only — `model` is the resolved config string (credential ?? env,
   *  never request data), `usage_source` says whether the numbers are
   *  provider-reported or estimate-charged, and `credential_source` labels
   *  whose key paid for the turn (THI-197). No message content ever
   *  reaches the log (H4.2). */
  | {
      type: "chat_usage";
      model: string;
      credential_source: "company" | "user";
      /** THI-193 §3.5 (additive): which credential paid — company env key,
       *  the user's pasted key, or the user's ChatGPT plan (OAuth). */
      provider: "company" | "user_key" | "chatgpt_oauth";
      rounds: number;
      tokens_in: number;
      tokens_out: number;
      daily_total: number;
      budget: number;
      usage_source: "provider" | "estimate_fallback";
    }
  /** THI-197: a stored BYO credential failed to decrypt (tamper/corruption)
   *  during /api/chat resolution. Slug only — never key material, ciphertext
   *  or base_url; the turn falls back to the company key. */
  | { type: "byo_credential_error"; route: SecurityEventRoute }
  /** THI-193 §3.3: a stored ChatGPT OAuth connection hit a TERMINAL refresh
   *  error and the row was deleted. `reason` is a fixed slug (never provider
   * text, never token material). */
  | { type: "chatgpt_oauth_error"; reason: ChatgptOauthErrorReason }
  /** Label purchase spend gate (docs/specs/label-purchase.md; THI-566 A2):
   *  one line per REFUSED attempt while the platform daily label budget is
   *  exhausted or kill-switched (LABEL_DAILY_BUDGET_CENTS=0) — the alert
   *  path. Numbers only — never the address, carrier payload or rate ids. */
  | {
      type: "label_budget_exceeded";
      cost_cents: number;
      daily_total_cents: number;
      budget_cents: number;
    }
  /** Label purchase cancel race (label-purchase spec §“Blast radius”): a label
   *  was bought at EasyPost but the order had already left `sold` before the
   *  persisting CAS — the label is real, unused platform spend pending the
   *  operator's reconcile runbook (spec A3). Ids only, never payloads. */
  | { type: "label_bought_orphan"; order_id: string; shipment_id: string }
  /** THI-569 (spec docs/specs/admin-dispute-ui.md, PR-A): admin UI session
   *  login attempts — one line per POST /admin/login, ok and denied alike.
   *  Outcome + ip only; never the submitted key or any request payload. */
  | { type: "admin_login"; outcome: "ok" | "denied" }
  /** THI-569 (PR-B): PII minimization audit — one line per shipping-address
   *  reveal in the admin dispute workspace. `orderId` is the server-generated
   *  order uuid (not request payload text); the address itself is never
   *  logged. */
  | { type: "admin_pii_reveal"; orderId: string }
  /** THI-762 (THI-760 Phase 0): a verification token was consumed (the
   *  unverified → verified transition) — seller id only, no token material
   *  (hash or plaintext) ever reaches the event log. */
  | { type: "email_verified"; outcome: "success" }
  /** Saved-address write (spec docs/specs/saved-addresses.md, review note
   *  N3): one line per account_addresses write — action + outcome, account
   *  id via the context, the address uuid when one is in play. Ids only:
   *  no label, name, street, city or postal code ever reaches the event
   *  log (no-payload rule, §6). */
  | { type: "address_write"; action: "save" | "update" | "delete"; outcome: "success" | "rejected"; addressId?: string }
  /** Order reviews (spec docs/specs/order-reviews.md, farming defense b):
   *  a buyer→seller pair reached ≥ N terminal review-eligible orders
   *  (completed/paid_out). Emitted exactly once when the count crosses
   *  REVIEW_PAIR_ANOMALY_THRESHOLD on the transition commit path — operator
   *  signal only, nothing user-facing. Ids and count only, no payload. */
  | { type: "review_pair_anomaly"; buyer_id: string; seller_id: string; terminal_orders: number }
  /** THI-814 (P1-2, ADR 0009): one line per completed draft_listing extraction
   *  call. Numbers and slugs only — model slug, token counts, daily budget
   *  state, photo count (0 or 1); never input text, photo bytes or provider
   *  I/O (no-payload rule, §6). Mirrors the chat_usage shape so the weekly
   *  metrics digest can read both surfaces with one query. */
  | {
      type: "extraction_usage";
      model: string;
      photo_count: number;
      tokens_in: number;
      tokens_out: number;
      daily_calls: number;
      call_cap: number;
      daily_tokens: number;
      token_budget: number;
      usage_source: "provider" | "estimate_fallback";
    }
  /** THI-814 (P1-2, ADR 0009 §4/D7): budget-guard events — the 80%-consumed
   *  auto-throttle warning (once per UTC day), the two exhaustion rejections,
   *  and the provider insufficient-balance alert (the operator-actionable
   *  one). Numbers only; no seller content by construction. */
  | {
      type: "extraction_budget";
      action: "throttle_warning" | "call_cap_exhausted" | "token_budget_exhausted" | "provider_insufficient_balance";
      daily_calls?: number;
      call_cap?: number;
      daily_tokens?: number;
      token_budget?: number;
    }
  /** Report-moderation spec PR-5 (post-PR-4 security review follow-up): one
   *  line per seller-impacting moderation action run through the shared admin
   *  cores — suspend / takedown / dismiss (Bearer JSON + session UI surfaces
   *  emit identically because the cores own the state machine). Ids only: one
   *  line per resolved/dismissed report (report_id) plus the item uuid for
   *  the item-level actions; a suspend/takedown with zero open reports logs
   *  a single item-only line so a direct action is never invisible to
   *  incident response. The moderator reason, dismiss note and reporter
   *  motivation NEVER reach the log (no-payload rule, §6). */
  | { type: "moderation_action"; action: "suspend" | "takedown" | "dismiss"; report_id?: string; item_id?: string }
  /** THI-2662 (THI-2659 F2): a whole-balance payout attempt was refused at
   *  the choke-point gate with the RA5 ops fraud withhold active on the
   *  seller's connected account (metadata.payout_fraud_hold,
   *  docs/deploy-vps.md §5.7). One line per refused attempt so incident
   *  response can correlate a flagged seller's self-serve tries with the
   *  sweep's withhold alert. Route slug only; the seller id rides the
   *  context — never the flag value or any hold reason (no-payload rule,
   *  §6). */
  | { type: "payout_fraud_hold_block"; route: "/api/payouts/whole-balance" };
export interface SecurityEventContext {
  sellerId?: string;
  ip?: string;
}

/**
 * Emits one security event as a single JSON line on stdout:
 * `ts`, `type`, the event-specific fields (`outcome` / `action` / `route` /
 * `reason`), then `sellerId` and `ip` (null when absent).
 *
 * The event schema is owned by Security (docs/security.md §6); field names
 * and the set of events are final at PR review.
 */
export function logSecurityEvent(event: SecurityEvent, ctx: SecurityEventContext = {}): void {
  const line = {
    ts: new Date().toISOString(),
    type: event.type,
    ...("outcome" in event ? { outcome: event.outcome } : {}),
    ...("action" in event ? { action: event.action } : {}),
    ...("route" in event ? { route: event.route } : {}),
    ...(event.type === "image_upload" && event.reason !== undefined ? { reason: event.reason } : {}),
    ...(event.type === "chatgpt_oauth_error" ? { reason: event.reason } : {}),
    ...(event.type === "label_budget_exceeded"
      ? { cost_cents: event.cost_cents, daily_total_cents: event.daily_total_cents, budget_cents: event.budget_cents }
      : {}),
    ...(event.type === "label_bought_orphan"
      ? { order_id: event.order_id, shipment_id: event.shipment_id }
      : {}),
    ...(event.type === "wanted_response" && event.count !== undefined ? { count: event.count } : {}),
    ...(event.type === "listing_write" && event.limit !== undefined ? { limit: event.limit } : {}),
    ...(event.type === "admin_pii_reveal" ? { orderId: event.orderId } : {}),
    ...(event.type === "address_write" && event.addressId !== undefined ? { addressId: event.addressId } : {}),
    ...(event.type === "review_pair_anomaly"
      ? { buyer_id: event.buyer_id, seller_id: event.seller_id, terminal_orders: event.terminal_orders }
      : {}),
    ...(event.type === "chat_usage"
      ? {
          model: event.model,
          credential_source: event.credential_source,
          provider: event.provider,
          rounds: event.rounds,
          tokens_in: event.tokens_in,
          tokens_out: event.tokens_out,
          daily_total: event.daily_total,
          budget: event.budget,
          usage_source: event.usage_source,
        }
      : {}),
    ...(event.type === "extraction_usage"
      ? {
          model: event.model,
          photo_count: event.photo_count,
          tokens_in: event.tokens_in,
          tokens_out: event.tokens_out,
          daily_calls: event.daily_calls,
          call_cap: event.call_cap,
          daily_tokens: event.daily_tokens,
          token_budget: event.token_budget,
          usage_source: event.usage_source,
        }
      : {}),
    ...(event.type === "extraction_budget"
      ? {
          action: event.action,
          ...(event.daily_calls !== undefined ? { daily_calls: event.daily_calls } : {}),
          ...(event.call_cap !== undefined ? { call_cap: event.call_cap } : {}),
          ...(event.daily_tokens !== undefined ? { daily_tokens: event.daily_tokens } : {}),
          ...(event.token_budget !== undefined ? { token_budget: event.token_budget } : {}),
        }
      : {}),
    ...(event.type === "moderation_action"
      ? {
          ...(event.report_id !== undefined ? { report_id: event.report_id } : {}),
          ...(event.item_id !== undefined ? { item_id: event.item_id } : {}),
        }
      : {}),
    sellerId: ctx.sellerId ?? null,
    ip: ctx.ip ?? null,
  };
  console.log(JSON.stringify(line));
}
