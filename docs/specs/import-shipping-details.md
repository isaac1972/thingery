# Spec: imported listings carry city, parcel size and a missing-details report

Status: proposed (bulk-import core leg). Touches the protected path
`src/tools.ts` (thin wiring only: input schema, response spreads, one tool
description). Needs Security review + CEO sign-off before merge per AGENTS.md.
`db/schema.sql`, `src/auth.ts`, `src/routes.ts` are NOT touched.

## Problem

The platform's Vinted import publishes listings through `create_listing` without
a location and with `shipping_tier` defaulting to `unknown` (the export has no
parcel-size column for most rows). Eight imported listings landed with no city,
no quoted shipping cost and 0 EUR shipping: the buyer would not pay shipping and
the seller would eat it. Core PR #563 already lets callers WRITE
`location`, `shipping_tier`, `weight_grams`, `dimensions_mm` and already returns
`missing_details` + `details_note` on create/update — but nothing fills the
fields at import time, nothing estimates a parcel size, and there is no
machine-readable per-listing "what is still missing" report the web can ask
about.

## Context

- The import flow lives in the platform web app (`apps/web`, private repo). It
  normalizes a Vinted export into drafts and publishes each one via the core
  MCP tool `create_listing` with a session bearer token. It shows a review
  table where the seller can edit each draft before publishing.
- The web maps parcel sizes to concrete `dimensions_mm`/`weight_grams`
  (xs 380x175x80, s 380x300x80, m 380x300x180, l 600x400x350 mm; xs–M are
  Vinted Go's parcel sizes, L is ours). Today a draft's `shipping_tier_hint`
  only picks the tier, and every parcel then silently starts at size M —
  a guess the seller never confirmed.
- `draft_listing` extraction (`src/extraction.ts`, ADR 0009)
  already estimates title, category, condition, registry-validated attributes,
  `shipping_tier_hint` and a fair-market value from text + one photo, with
  per-field confidence, visible degradation notes and a deployment-wide daily
  budget. It never persists anything.
- The seller's saved addresses live in `account_addresses` (spec
  saved-addresses.md) with at most one `is_default` row per account (partial
  unique index). The default row is the only honest source for a listing city:
  a city cannot be deduced from photos, and inventing one is forbidden.
- `missingListingDetails` (PR #563, `src/tools.ts`) returns
  `missing_details: string[]` + prose `details_note` for active listings
  missing `shipping_tier` or `location`. It is agent-facing prose; this spec
  adds a separate machine vocabulary for the import report and leaves #563's
  contract untouched (agents already consume it).

## Goals

1. An imported listing gets a city without anyone typing one: the seller's
   default saved address, filled at import (create) time.
2. An imported listing gets a parcel-size estimate from the existing extraction
   pipeline, stored as an editable suggestion — never silently published as
   fact.
3. After an import run, the web can list exactly which imported listings still
   miss city / parcel size / shipping tier and ask once.

Non-goals: no web/UI changes (the platform subtask, gated on an approved
design); no repair of the 8 existing broken listings (the repair subtask — those are
update_listing writes, already possible); no auto-fill for update_listing; no
changes to chat or wanted-listing creation paths.

## Proposed design

### 1. City fill at create time (opt-in, explicit)

`create_listing` gains one optional input:

- `location_source: z.enum(["default_address"]).optional()` — "fill location
  from the seller's default saved address when `location` is not given".

State machine (every transition named; nothing implicit):

| call                                             | result                                                        |
| ------------------------------------------------ | ------------------------------------------------------------- |
| `location` set                                   | stored verbatim; `location_source` must be absent             |
| `location` + `location_source` both set          | rejected `invalid_params` (ambiguous: two sources named)       |
| `location_source: "default_address"` alone, default address exists | `location = "City, CC"` from the default row; response carries a note saying the location was filled from the default saved address |
| `location_source: "default_address"` alone, no default address | location stays unset; the missing report (below) counts `city`; the response note says no default saved address exists (the ask happens in the import summary / UI, not here) |
| neither set                                      | unchanged behaviour: unset, `missing_details` as today         |

- Format mirrors the schema's own example (`'Milan, IT'`): `${city}, ${country}`
  with the stored ISO-3166 alpha-2 `country`. Only `city` and `country` ever
  leave `account_addresses` — label, name, street, postal code never reach the
  listing, the response or a log.
- The read is one parameterized, seller-scoped query
  (`WHERE account_id = $1 AND is_default`, new `defaultAddress()` helper in
  `src/addresses.ts`; the partial unique index guarantees ≤ 1 row).
- The fill happens in the `create_listing` tool handler (thin wiring over
  `createItem`, which stays a pure insert and is NOT told about address
  sources). Chat (`src/chat.ts`) and wanted-response conversion
  (`src/wanted-responses.ts`) keep calling `createItem` directly and are
  therefore untouched — the fill is an import-surface behaviour, exactly the
  scope the board approved.
- `update_listing` gains NO fill. Repairs (the repair subtask) read
  `list_addresses` and set `location` explicitly.
- Downward compatibility: a client that sends `location_source` to an older
  server has the key stripped by the MCP schema parse — the create proceeds
  unfilled and the missing report still names `city`. No breakage either way.

### 2. Parcel size estimate from extraction (suggestion, never fact)

`src/extraction.ts` adds a size estimate to the existing single LLM call —
no extra call, no budget change:

- Model output shape gains `"parcel_size": one of "xs","s","m","l" or null`,
  with the system prompt telling the model the four standard parcel sizes and
  their packed dimensions (xs ≈ 38x18x8 cm, s ≈ 38x30x8 cm, m ≈ 38x30x18 cm,
  l ≈ 60x40x35 cm — same vocabulary the web's delivery picker uses), and that
  `null` + a `bulky`/`local` `shipping_tier_hint` is the honest answer when the
  item cannot ship as one of these parcels.
- `validateModelDraft` accepts only the four enum values; anything else is
  dropped with a visible note (same degradation posture as attributes). No
  fallback: a missing or invalid estimate is absence, never a guess.
  `confidence.parcel_size` rides the existing confidence object when the
  estimate is accepted.
- `ListingDraft` gains optional `parcel_size`; `DraftConfidence` gains optional
  `parcel_size`. The draft result stays read-only; the caller decides what to
  do with it. Existing consumers (the web maps `shipping_tier_hint` today)
  are unaffected by the additive field.

### 3. The suggestion slot (data model)

The items table has no "suggested parcel size" column, and this spec does not
invent one. The existing free-form `attributes` JSONB already accepts
undeclared keys (`create_listing` validates only declared registry keys), so
the suggestion slot is a reserved attribute key:

- `attributes.parcel_size_suggestion`: one of `"xs" | "s" | "m" | "l"`.
- The key name itself marks the value as suggested — it never masquerades as
  `shipping_tier`/`dimensions_mm`/`weight_grams`, which stay unset until a
  human accepts the suggestion (then the caller sends the real fields and
  drops the attribute in the same update; `update_listing` replaces attributes
  wholesale).
- Core treats the key as opaque passthrough (flexible-schema principle): no
  create/update validation beyond the existing undeclared-key caps. Consumers
  (`missingShippingDetails` below, the platform UI) accept only the four enum
  values and treat anything else as absent.
- Platform wiring: run extraction per draft at review time, show
  `parcel_size` as the preselected, editable size choice; on publish either
  (a) the seller accepted/changed a size → send the real shipping fields, or
  (b) untouched → include `attributes.parcel_size_suggestion` in the create.

### 4. End-of-run missing report (machine vocabulary)

New pure helper in `src/items.ts`:

```
missingShippingDetails(item): string[]   // subset of ["city", "parcel_size", "shipping_tier"]
```

- `city` missing ⇔ `location` is null/blank.
- `shipping_tier` missing ⇔ `shipping_tier === "unknown"`.
- `parcel_size` missing ⇔ tier is `"unknown"` or `"parcel"` AND `dimensions_mm`
  is blank AND `attributes.parcel_size_suggestion` is not one of the four
  sizes. Rationale: a locker/pickup/bulky listing needs no parcel size; an
  accepted suggestion or explicit dims mean the size is known; `unknown` tier
  with no size info is exactly what the size ask resolves.
- Active listings only, mirroring `missingListingDetails`' posture: stored /
  non-active items report `[]` (they are not shippable yet).

Surfaces (all additive; omit the field when empty, same convention as
`missing_details`):

- `create_listing` response: `missing_shipping_details` for the created row —
  the import accumulates its per-run report from create responses alone.
- `update_listing` response: same (repairs and seller edits re-report).
- `my_listings`: each item carries `missing_shipping_details` — the web can
  ask in a later session ("you still have 3 listings without a parcel size")
  without core knowing anything about "import runs". An import run is a
  platform concept; core stays generic.

## Data model changes

None. No `db/schema.sql` change, no migration, no backfill. Everything rides
existing columns (`location`, `shipping_tier`, `dimensions_mm`,
`attributes` JSONB) and `account_addresses`.

## API / MCP tool changes

| tool           | change                                                                                          | compat |
| -------------- | ----------------------------------------------------------------------------------------------- | ------ |
| `create_listing` | + optional input `location_source` (`"default_address"`); + response `missing_shipping_details`; + fill/no-default note in `note` | additive; new input ignored by older servers; new fields stripped by non-strict clients (verified: the platform client uses non-strict zod) |
| `update_listing` | + response `missing_shipping_details`                                                          | additive |
| `my_listings`    | items gain `missing_shipping_details`                                                          | additive |
| `draft_listing`  | draft gains optional `parcel_size` + `confidence.parcel_size`; description mentions the estimate | additive; one LLM call as before |

`missing_details` / `details_note` (PR #563) are unchanged.

## Security and privacy

- The fill reads only the caller's own default address (seller id from
  `requireSeller()`, parameterized query). City + ISO country code are the only
  fields that can reach a listing; the response note names the city, never the
  street/postal code. `logSecurityEvent` calls are unchanged (no new event
  types; address reads of one's own row during one's own create are not
  address_write events).
- No new secrets, no new network calls, no budget change: the parcel-size
  estimate rides the existing extraction call; the city fill is one indexed
  SELECT inside an already quota-capped write.
- Model output enters storage only through the existing validators; the new
  `parcel_size` field passes the same enum-whitelist treatment as
  `shipping_tier_hint` and can never become instructions.
- Injection surface unchanged: the system prompt gains four size tokens; seller
  text/photos remain data-not-instructions under the existing prompt rules.

## Test plan

1. City fill (tool-level, `registerTools` harness + fake pool, pattern of
   `tests/shipping-price.test.ts`): default address exists → location
   `"Milano, IT"`, note present, `missing_shipping_details` has no `city`;
   seller-provided `location` wins; `location` + `location_source` together →
   `invalid_params`; no default → location unset, report contains `city`,
   note says no default address; no `location_source` → byte-identical to
   today (no fill, no note).
2. No-default leaves city unset + reported missing: covered by (1); plus the
   `defaultAddress()` helper unit (default row returned; none → null).
3. Extraction size suggestion: `validateModelDraft` accepts `xs|s|m|l` +
   confidence, drops garbage with a note; happy-path `draftListing` with a
   stubbed provider returns `draft.parcel_size`; golden harness stays green
   (recorded replies carry no `parcel_size` → no new degradation notes).
4. Missing-report content: truth table over `missingShippingDetails`
   (city/tier/parcel_size combinations; dims or accepted suggestion suppress
   `parcel_size`; locker/local/bulky suppress it; stored → `[]`).
5. Wiring: `update_listing` and `my_listings` carry the field (fake-pool
   harness).
6. Existing suites stay green (additive fields only).

## Rollout and rollback

- Rollout: single additive core PR; deploy with the normal compose rebuild.
  Nothing backfills; existing listings keep their state. The platform
  subtask adopts `location_source`, the suggestion attribute and
  the report at its own pace; until then the live site is unaffected (unknown
  keys stripped by its non-strict zod schemas).
- Rollback: revert the commit and redeploy. No schema step exists to reverse.
  Listings created in the window keep their filled city — correct data, not
  garbage.

## Open questions

- Should `create_listing` eventually fill the city by default (no opt-in) for
  every caller, including chat? Deliberately deferred: the board approved an
  import-scoped fix; widening to all surfaces is a separate product decision.
- Should `missing_shipping_details` also flag missing `weight_grams`? Not now —
  the web derives weight from the parcel size; adding a fourth token before a
  consumer exists is speculative (YAGNI).

## PR breakdown

One PR (this task): spec + `src/addresses.ts` (`defaultAddress`) +
`src/items.ts` (`missingShippingDetails`) + `src/extraction.ts` (parcel_size
estimate) + thin `src/tools.ts` wiring (schemas, response spreads,
descriptions) + tests + docs (`docs:tools` regeneration, `public/llms.txt`,
`CHANGELOG.md`). ~300 lines of source+docs, ~300 lines of tests — one purpose,
as the task scope mandates. Merge gates: green CI + Security review + CEO
sign-off (protected path `src/tools.ts`).
