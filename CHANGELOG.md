# Changelog

Notable consumer-facing changes to the `thingery` npm package and MCP server.
Entries land under **Unreleased** and move into the version header when a
release ships (tags and release notes live on
[GitHub Releases](https://github.com/thingery/thingery/releases)).

API-evolution rule: we do not promise exact validation-error strings — wording
may change without a major version bump.

## [Unreleased]

### Security

- **The RA5 ops fraud withhold is now enforced on every whole-balance payout
  path (THI-2662, THI-2659 F2).** `metadata.payout_fraud_hold` on a seller's
  connected account (the ops withhold runbook, docs/deploy-vps.md §5.7) was
  read only by the holding-limit sweep — the self-serve endpoint
  `POST /api/payouts/whole-balance` never saw it, so an ops-flagged seller
  could still drain their entire available balance to their bank during the
  flag→sweep window (up to ~24 h, unbounded with no bank-change hold) or any
  period the sweep was down. The check now lives at the choke point inside
  `createWholeBalancePayout` on a fresh, uncached account read, before any
  balance read or payout create — both call sites are covered by
  construction and a failed read fails closed. Flagged sellers receive a
  deliberately neutral 409 `payout_hold_active` (no hold expiry, no cause),
  and each refused attempt logs a `payout_fraud_hold_block` security event
  for incident response. No schema, config or MCP surface change.

### Fixed

- **Carrier address verification actually calls the carrier (Shippo v2
  param/response names).** `validateShippoAddressRaw` sent the v1 query
  spellings (`street1`, `city`, `zip_code`, `country`) to the v2 endpoint
  `/v2/addresses/validate`, which requires `address_line_1`,
  `city_locality`, `postal_code`, `country_code` — every validation 422'd
  ("Field required") and the failure-open mapping degraded every address to
  `not_checked`, silently disabling verification (and the suggested-branch
  pause) on all deployments. The adapter's suggestion reader expected the
  same v1 spellings in `recommended_address`; the wire returns the v2 names
  (`address_line_1`, `city_locality`, `postal_code`, `country_code`), so a
  real suggestion would have been dropped even with the request fixed. Both
  sides now speak v2, recorded verbatim against the Shippo TEST API
  (2026-12-02) — with the fix, the suggested branch fires in TEST mode (US
  zip-typo evidence fixture), no live key required.
- **Non-EUR payouts work on EUR-settling platforms (THI-2467).** Previously
  every payout on a non-EUR order failed closed forever: the payout guard
  required the charge's balance transaction to equal the charge in both
  currency and amount, but Stripe settles a cross-currency card presentment
  in the platform's settlement currency (a GBP charge on an EUR-settling
  platform settles in EUR at the charge-time rate), so the check could never
  pass and such orders wedged in `payout_pending` with a `payout_attempt_failed`
  event on every sweep — never reaching `paid_out`, never earning reviews.
  The guard invariant moved to **presentment exactness** (the charge must be
  the order's currency for the order's full total) plus a structural
  settlement binding (the balance transaction must name the charge as its
  source); the transfer now moves the settled amount in the settlement
  currency (same-currency payouts are byte-identical to before — verified
  against a captured params snapshot). Additive nullable
  `orders.payout_amount_cents`/`payout_currency` columns record settlement
  actuals (NULL for existing rows; no backfill); zero MCP tool or
  API-signature change; same-currency `payout_charge_mismatch` failure
  messages keep their exact shape (parsers depend on it). Design:
  `docs/specs/non-eur-payout-settlement.md`, ADR 0003 Amendment 3.
- **IPv6 clients no longer share one rate-limit bucket (THI-1706).** The
  production/self-host compose network is now IPv6-enabled. Previously every
  inbound IPv6 connection was bridged through Docker's userland proxy, which
  erased the client IP — all IPv6 visitors appeared as one address
  (the bridge gateway), so the 10-attempts/hour auth limiter (and every other
  IP-keyed limiter) bucketed them together and 429'd the whole IPv6 internet
  after ten signups/logins per hour. With `enable_ipv6` + a ULA subnet on the
  compose network, Docker 27+ DNATs inbound v6 straight to the container and
  preserves the real client source IP. Ops-only: no app behavior change apart
  from correct per-IP limiting; first `up -d` after upgrading restarts all
  services once (network recreation — see `docs/deploy-vps.md` §5).

### Changed

- **The /apps page follows the site locale cookie (THI-1953).** The legacy
  connected-apps page — the documented revoke URL linked from privacy and
  security pages — now renders in Italian when the browser carries the
  `thingery_locale=it` cookie set by the thingery.dev web app, matching the
  web app's voice ("App collegate", "Scollega"). Every other cookie value
  (absent, `en`, unknown) renders English exactly as before, and the change is
  cookie-only: no Accept-Language sniffing, no routing change, so self-hosted
  behavior is unchanged for anyone not carrying the cookie.

- **Order email text fixes (THI-1585).** Order emails no longer show raw
  internal codes: cancel/refund reasons, dispute outcomes, and order
  statuses render in plain English (unknown values fall back to neutral
  copy, never the raw code), and the payment deadline renders as a
  readable date with an explicit UTC time zone instead of a raw ISO
  timestamp. The never-rendered "Pay here" link parameter was removed —
  buyers pay via their assistant's checkout link, as before.

- **`update_listing` attribute registry validation (THI-1369).** Update payloads
  that replace `attributes` are now validated against the item's stored
  category definitions — the same checks `create_listing` has always run
  (declared-required keys present, declared keys type/enum-valid, undeclared
  keys pass through). Previously the update path enforced shape caps only
  (64 entries / 128-char keys / 500-char values), so agents could drop a
  required attribute (e.g. a game's `platform`) or write wrong-case enum
  values that create would reject. Rejections use the same structured
  `invalid_attributes` error as create. Payloads valid under create rules
  keep working; updates that do not touch `attributes` are unaffected, and
  items whose category is missing from the registry keep shape-caps-only
  behavior.
- **zod v4 internals (THI-326).** Request validation now runs on zod 4.x. Tool
  behavior contracts are unchanged, but consumer-visible surfaces drifted:
  - **Error wording:** stock zod messages surfaced inside MCP `INVALID_PARAMS`
    (-32602) errors are now zod v4 style (e.g. `"Invalid URL"` with issue code
    `"invalid_format"`, instead of v3's `"Invalid url"` / `"invalid_string"`).
    Custom messages (e.g. `"image URLs must be http(s)"`) are unchanged.
  - **Advertised JSON Schemas** (`tools/list`, converted with zod's
    `io: "input"`) drifted cosmetically: top-level `additionalProperties: false`
    is no longer advertised on tool input objects; `record` fields gain a
    `propertyNames` schema; integer fields gain safe-int `minimum`/`maximum`
    bounds; `uuid` fields gain a `pattern`. Validation semantics are unchanged
    and pinned by the test suite.
  - **URL inputs:** `z.string().url()` now validates via the WHATWG parser and
    stores the whitespace-trimmed value — `" https://example.com/a.jpg"` is
    accepted and stored as `"https://example.com/a.jpg"` (scheme case and inner
    characters preserved). The http(s) scheme allowlist still rejects
    `javascript:`, `data:` and `file:` URLs, including padding-prefixed
    attempts; the class is pinned in `tests/image-url-allowlist.test.ts`
    (THI-333).
