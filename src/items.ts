import { pool, CREATE_ITEM_STATUSES, type ItemRow } from "./db.js";
import { envValue } from "./config.js";
import { categoryFilterNames, resolveCategory } from "./categories.js";
import { embedText, itemEmbeddingText } from "./embed.js";
import { evaluateListingForIntents } from "./intents.js";
import { logSecurityEvent, type ListingWriteLimit } from "./security-events.js";
import { LIVE_ORDER_ITEM_STATUSES } from "./orders.js";
import { markWantedResponsesPublished } from "./wanted.js";
import {
  attributeShapeIssues,
  AttributeValidationError,
  attributeFilterClause,
  definitionIssues,
  UNDECLARED_KEY_PATTERN,
  type Attributes,
  type CategoryRow,
} from "./attributes.js";

export interface CreateItemInput {
  seller_id: string;
  title: string;
  description: string;
  category: string;
  condition: string;
  brand?: string | null;
  price_cents: number;
  shipping_price_cents?: number;
  currency: string;
  location?: string | null;
  weight_grams?: number | null;
  dimensions_mm?: string | null;
  shipping_tier: string;
  images: string[];
  attributes?: Attributes;
  /** ADR 0010: create_listing may save straight to private inventory.
   *  Only the two CREATE_ITEM_STATUSES are legal — everything else is written
   *  by update_listing toggles or the order machine, never by create. Absent
   *  = "active", byte-identical to the pre-stored behavior. */
  status?: (typeof CREATE_ITEM_STATUSES)[number];
}

/** Thrown by updateItem when a status change violates the ADR-0010 transition
 *  table. `code` is the MCP error code update_listing reports:
 *  - `invalid_item_transition` — the from→to pair is not a legal move
 *    (e.g. stored → reserved: order-machine-owned states are unreachable
 *    directly from inventory);
 *  - `item_in_order` — active → stored while a live order exists on the item
 *    (the one_live_order_per_item status set): the item must stay buyable.
 *  Legacy moves among active/reserved/sold/deleted stay free-form by design
 *  (ADR 0010, one behavior change per PR) and never reach this error. */
export class ItemTransitionError extends Error {
  readonly code: "invalid_item_transition" | "item_in_order";
  constructor(code: "invalid_item_transition" | "item_in_order", message: string) {
    super(message);
    this.name = "ItemTransitionError";
    this.code = code;
  }
}

// Per-seller listing velocity caps (docs/security.md §6 H4 fix 1, THI-113) —
// module constants, deliberately not env-configurable (same posture as the
// undeclared-key thresholds further down). Security owns the final numbers;
// changing them here is one place and the error message follows.
export const MAX_LISTING_CREATES_PER_SELLER_PER_DAY = 100;
export const MAX_ACTIVE_LISTINGS_PER_SELLER = 200;

// New-account write ramp (GH #212 / THI-542, spec docs/specs/account-write-ramp.md):
// sellers younger than NEW_SELLER_RAMP_DAYS write under tighter caps until the
// account ages out — per-account caps alone do not bound total write volume
// because farmed accounts are cheap (signup is one limiter hit). Regime is a
// pure function of sellers.created_at at call time: no stored state, nothing
// to migrate, every account older than the ramp at deploy is grandfathered
// into the full caps automatically. Numbers confirmed by the THI-543 Security
// design review — Security owns tuning, do not adjust here.
export const NEW_SELLER_RAMP_DAYS = 7;
export const NEW_SELLER_MAX_LISTING_CREATES_PER_DAY = 10;
export const NEW_SELLER_MAX_ACTIVE_LISTINGS = 20;

// Deployment-configurable active-listing cap default (THI-3342 PR 1). An
// ops-config channel for deployments that must run a tighter default than
// the module constant above. Deliberately generic vocabulary — this is a
// listing-cap knob, not tied to any deployment's commercial model (each
// deployment keeps its own reasons ops-side). Unset ⇒ MAX_ACTIVE_LISTINGS
// _PER_SELLER: today's behavior, so self-hosters and registry installs see
// no change. Parsed as digits, clamped to [1, MAX_ACTIVE_LISTINGS_PER_SELLER]:
// a default below 1 would freeze every seller platform-wide (config self-DoS
// — the floor is 1; per-seller freezes use the profile key below, where 0 is
// meaningful), above the constant cannot widen the hard ceiling. Malformed
// values fall back to the constant, never to 0.
export function activeItemCapDefault(): number {
  const raw = envValue("SELLER_ACTIVE_ITEM_CAP");
  if (raw === undefined) return MAX_ACTIVE_LISTINGS_PER_SELLER;
  if (!/^\d+$/.test(raw)) return MAX_ACTIVE_LISTINGS_PER_SELLER;
  return Math.min(MAX_ACTIVE_LISTINGS_PER_SELLER, Math.max(1, Number(raw)));
}

/** Parse a stored per-seller override, `sellers.profile`
 *  `.limits.active_item_cap` (ops-written JSONB; the established ops config
 *  channel). Strict contract: digits only, clamped to
 *  [0, MAX_ACTIVE_LISTINGS_PER_SELLER]; null/undefined or anything else →
 *  null = "no override" (the env default applies). 0 is meaningful here —
 *  an ops-set freeze of this one seller — unlike the env default, whose
 *  floor is 1. The override can tighten but never widen the cap: the caller
 *  takes min(ramp ceiling, this ?? env default). */
export function parseProfileActiveCap(value: string | null | undefined): number | null {
  if (value === null || value === undefined || !/^\d+$/.test(value)) return null;
  return Math.min(MAX_ACTIVE_LISTINGS_PER_SELLER, Number(value));
}

/** Thrown by createItem when the seller is over either cap. `code`
 *  is the MCP error code create_listing reports — `rate_limited`, the
 *  documented choice (THI-113): the rejection is quota-shaped, and agents
 *  already treat that code as back-off-and-retry-later. `limit` says which
 *  regime rejected (it mirrors the listing_write security-event field), and
 *  both messages interpolate the cap constants above — THI-543 Q2: never a
 *  hardcoded string that can drift from the numbers. */
export class ListingLimitError extends Error {
  readonly code = "rate_limited";
  readonly limit: ListingWriteLimit;
  constructor(limit: ListingWriteLimit) {
    super(
      limit === "new_seller_ramp"
        ? `New-account limit reached (max ${NEW_SELLER_MAX_LISTING_CREATES_PER_DAY} creates/day, ` +
          `${NEW_SELLER_MAX_ACTIVE_LISTINGS} active during your first ${NEW_SELLER_RAMP_DAYS} days). ` +
          `Full limits unlock automatically after ${NEW_SELLER_RAMP_DAYS} days.`
        : `Listing limit reached (max ${MAX_LISTING_CREATES_PER_SELLER_PER_DAY} creates/day, ` +
          // The active number is the deployment's effective default (env may
          // tighten it; THI-3342 PR 1) — the message must not claim a cap the
          // seller was not held to. Unset env ⇒ the module constant, string
          // identical to the pre-env message.
          `${activeItemCapDefault()} active). Contact support if you need more.`,
    );
    this.name = "ListingLimitError";
    this.limit = limit;
  }
}

// Upper bound for a seller-set shipping price: 1,000.00 in a two-decimal
// currency. Palletised EU freight for a single second-hand item stays well
// under it, while a cents/euros unit slip (or a price moved into shipping to
// look cheap in price-filtered search) is rejected instead of reaching a buyer.
export const MAX_SHIPPING_PRICE_CENTS = 100_000;

/** Code create_listing, update_listing and respond_to_wanted report. Thrown
 *  from items.ts because the chat tools reach it without zod validation. */
export class ShippingPriceError extends Error {
  readonly code = "invalid_shipping_price";
  constructor(message: string) {
    super(message);
    this.name = "ShippingPriceError";
  }
}

function assertValidShippingPrice(cents: number, shippingTier: string): void {
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_SHIPPING_PRICE_CENTS) {
    throw new ShippingPriceError(
      `shipping_price_cents must be a whole number of cents from 0 to ${MAX_SHIPPING_PRICE_CENTS}.`,
    );
  }
  if (shippingTier === "local" && cents > 0) {
    throw new ShippingPriceError(
      "Pickup-only (local tier) listings cannot charge shipping: omit shipping_price_cents or set it to 0.",
    );
  }
}

/** What the buyer pays for shipping on this listing; pickup is always 0,
 *  matching the snapshot create_order takes. */
export function buyerShippingCents(item: Pick<ItemRow, "shipping_price_cents" | "shipping_tier">): number {
  return item.shipping_tier === "local" ? 0 : item.shipping_price_cents;
}

// --- parcel sizes + the end-of-import missing report (spec
// --- import-shipping-details.md, THI-3166) ----------------------------------

/** The standard parcel sizes a listing's size suggestion can name. xs–m
 *  follow Vinted Go's parcel sizes, l is ours; the packed dimensions live in
 *  the extraction prompt (src/extraction.ts) and the web's delivery picker
 *  maps them to concrete weight/dimensions on acceptance. A stored
 *  `parcel_size_suggestion` attribute outside this set is treated as absent. */
export const PARCEL_SIZES = ["xs", "s", "m", "l"] as const;

/** Machine report of what an active listing still misses for buyer-paid
 *  shipping and a pickup place — the stable vocabulary the import summary and
 *  the web ask-flow consume (create_listing/update_listing responses and each
 *  my_listings item). Distinct from missing_details (PR #563): that one is
 *  agent-facing prose guidance; this one is a fixed token set for machines.
 *
 *  - city: no location stored.
 *  - shipping_tier: still the `unknown` default.
 *  - parcel_size: the tier needs a box (unknown or parcel) and neither
 *    explicit dimensions nor an accepted-shape `parcel_size_suggestion`
 *    attribute names one. Locker/pickup/bulky listings need no box.
 *
 *  Non-active listings report nothing (not shippable yet), mirroring
 *  missingListingDetails' posture. */
export function missingShippingDetails(
  item: Pick<ItemRow, "status" | "shipping_tier" | "location" | "dimensions_mm" | "attributes">,
): string[] {
  if (item.status !== "active") return [];
  const missing: string[] = [];
  if (!item.location?.trim()) missing.push("city");
  if (item.shipping_tier === "unknown") missing.push("shipping_tier");
  const suggestion = item.attributes?.parcel_size_suggestion;
  const hasSize =
    Boolean(item.dimensions_mm?.trim()) ||
    (typeof suggestion === "string" && (PARCEL_SIZES as readonly string[]).includes(suggestion));
  if (!hasSize && (item.shipping_tier === "unknown" || item.shipping_tier === "parcel")) {
    missing.push("parcel_size");
  }
  return missing;
}

/** THI-112: listing_write event action — a status update to 'deleted' is the
 * delete path (listings are never row-deleted); everything else is an update. */
function writeAction(status: string | undefined): "update" | "delete" {
  return status === "deleted" ? "delete" : "update";
}

/** How many more listings a seller may create right now, under the regime
 *  createItem enforces. Every field is derived from the same counts the cap
 *  check uses, so a client showing `remaining` never disagrees with a create. */
export interface ListingQuota {
  /** Creates allowed now: the tighter of the daily and the active headroom. */
  remaining: number;
  daily_limit: number;
  /** Creates in the rolling 24 hours the daily limit counts, deleted listings included. */
  created_last_24h: number;
  active_limit: number;
  active: number;
  /** True during the first NEW_SELLER_RAMP_DAYS days of an account (GH #212). */
  new_account_ramp: boolean;
  /** When the ramp ends and the full limits apply; null when not on the ramp. */
  full_limits_at: Date | null;
}

export async function listingQuota(sellerId: string): Promise<ListingQuota> {
  // One indexed COUNT round trip (items_seller_idx) covers both caps and —
  // GH #212 write ramp — also fetches the seller's created_at in the same
  // round trip (scalar subselect on the sellers PK), so the regime costs no
  // extra query.
  const { rows } = await pool.query<{
    creates_24h: string;
    active: string;
    seller_created_at: Date | null;
    profile_active_cap: string | null;
  }>(
    `SELECT COUNT(*) FILTER (WHERE created_at > now() - interval '24 hours') AS creates_24h,
            COUNT(*) FILTER (WHERE status = 'active') AS active,
            (SELECT created_at FROM sellers WHERE id = $1) AS seller_created_at,
            (SELECT profile->'limits'->>'active_item_cap' FROM sellers WHERE id = $1)
              AS profile_active_cap
     FROM items WHERE seller_id = $1`,
    [sellerId],
  );
  // GH #212 / THI-542: effective caps are computed here, in TypeScript — age
  // < 7 days (GH #212 ramp) → 10/day + 20 active, else the full 100/200. A
  // missing created_at cannot happen (NOT NULL, and the row is the
  // authenticated seller) — it fails strict into the ramp rather than
  // granting the full caps.
  const createdAt = rows[0].seller_created_at ? new Date(rows[0].seller_created_at) : null;
  const rampMs = NEW_SELLER_RAMP_DAYS * 24 * 60 * 60 * 1000;
  const sellerAgeMs = createdAt ? Date.now() - createdAt.getTime() : Number.NaN;
  const ramped = !(sellerAgeMs >= rampMs);
  const dailyLimit = ramped ? NEW_SELLER_MAX_LISTING_CREATES_PER_DAY : MAX_LISTING_CREATES_PER_SELLER_PER_DAY;
  // THI-3342 PR 1: effective active limit = min(ramp ceiling, per-seller
  // profile override ?? env-configurable default). The ramp and the module
  // constant stay the un-exceedable ceilings — no profile value, and no env
  // value, can lift the limit above them. Invalid/absent override ⇒ env
  // default ⇒ module constant, in that order.
  const activeLimit = Math.min(
    ramped ? NEW_SELLER_MAX_ACTIVE_LISTINGS : MAX_ACTIVE_LISTINGS_PER_SELLER,
    parseProfileActiveCap(rows[0].profile_active_cap) ?? activeItemCapDefault(),
  );
  const createdLast24h = Number(rows[0].creates_24h);
  const active = Number(rows[0].active);
  return {
    remaining: Math.max(0, Math.min(dailyLimit - createdLast24h, activeLimit - active)),
    daily_limit: dailyLimit,
    created_last_24h: createdLast24h,
    active_limit: activeLimit,
    active,
    new_account_ramp: ramped,
    full_limits_at: ramped && createdAt ? new Date(createdAt.getTime() + rampMs) : null,
  };
}

export async function createItem(input: CreateItemInput): Promise<ItemRow> {
  // ADR 0010: only the two create-legal statuses pass; anything else is a
  // caller bug (the MCP zod enum already rejects it) — fail loudly, never
  // coerce, so a wrong value can't silently become 'active'.
  const status = input.status ?? "active";
  if (!(CREATE_ITEM_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`createItem: status must be one of ${CREATE_ITEM_STATUSES.join("/")} (got '${status}')`);
  }
  try {
    assertValidShippingPrice(input.shipping_price_cents ?? 0, input.shipping_tier);
  } catch (err) {
    logSecurityEvent({ type: "listing_write", action: "create", outcome: "rejected" }, { sellerId: input.seller_id });
    throw err;
  }

  // Caps run BEFORE the embeddings call: every create costs an embeddings-API
  // request (the cost-DoS in security doc §6 H4), so rejecting after embedding
  // would still pay the abuser's bill. Check-then-insert is not atomic —
  // concurrent creates can overshoot by the width of the race; that is the
  // documented pragmatic-90% posture, not a strict quota.
  const quota = await listingQuota(input.seller_id);
  if (quota.remaining === 0) {
    // THI-112 × THI-113 merge synthesis: the cap rejection is the create path's
    // "rejected" listing_write outcome (shape already in SecurityEvent; updateItem
    // logs its rejections the same way). `limit` names the regime (THI-543 Q4):
    // new_seller_ramp vs seller_cap — three states, no null-handling ambiguity
    // in monitoring queries. Seller id only — no-payload rule, §6.
    const limit: ListingWriteLimit = quota.new_account_ramp ? "new_seller_ramp" : "seller_cap";
    logSecurityEvent(
      { type: "listing_write", action: "create", outcome: "rejected", limit },
      { sellerId: input.seller_id },
    );
    throw new ListingLimitError(limit);
  }

  const embedding = await embedText(
    itemEmbeddingText({
      title: input.title,
      description: input.description,
      category: input.category,
      condition: input.condition,
      brand: input.brand,
      attributes: input.attributes,
    }),
  );

  const { rows } = await pool.query<ItemRow>(
    `INSERT INTO items (
       seller_id, title, description, category, condition, brand,
       price_cents, currency, location, weight_grams, dimensions_mm,
       shipping_tier, images, attributes, embedding, shipping_price_cents,
       status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::vector,$16,$17)
     RETURNING *`,
    [
      input.seller_id,
      input.title,
      input.description,
      input.category,
      input.condition,
      input.brand ?? null,
      input.price_cents,
      input.currency,
      input.location ?? null,
      input.weight_grams ?? null,
      input.dimensions_mm ?? null,
      input.shipping_tier,
      input.images,
      JSON.stringify(input.attributes ?? {}),
      embedding ? JSON.stringify(embedding) : null,
      input.shipping_price_cents ?? 0,
      status,
    ],
  );
  // THI-112 (H4.2): successful listing create — seller id only, never the
  // title/description (no-payload rule in docs/security.md §6).
  logSecurityEvent({ type: "listing_write", action: "create", outcome: "success" }, { sellerId: input.seller_id });

  // THI-360 §6, publish transition 1 of 2 (PR 3): a create that is already
  // feed-visible (photo attached at create — THI-308 photo-gated visibility)
  // fans out to buyer intents. Alerting must never fail the publish: errors
  // are caught and logged here; the log line carries counts only, never
  // listing or intent payload. ADR 0010: a 'stored' create skips the fan-out
  // for free — visibleInFeeds requires status 'active', so inventory saves
  // never fire buyer alerts (the stored → active toggle fans out instead,
  // see updateItem).
  if (visibleInFeeds(rows[0])) {
    try {
      const inserted = await evaluateListingForIntents(rows[0]);
      if (inserted > 0) {
        console.log(JSON.stringify({ type: "intent_fanout", count: inserted }));
      }
    } catch (err) {
      console.error("buyer-intent evaluation failed (publish unaffected)", err instanceof Error ? err.message : err);
    }
    // THI-439 §5 (B4, PR 3): the same publish transition stamps pending
    // wanted_responses published_at — idempotent (IS NULL guard), separate
    // try so a stamping failure can never skip the intent fanout above nor
    // fail the publish. Counts only.
    try {
      const stamped = await markWantedResponsesPublished(rows[0].id);
      if (stamped > 0) {
        logSecurityEvent(
          { type: "wanted_response", action: "publish", outcome: "success", count: stamped },
          { sellerId: input.seller_id },
        );
      }
    } catch (err) {
      console.error("wanted-response stamping failed (publish unaffected)", err instanceof Error ? err.message : err);
    }
  }
  return rows[0];
}

export async function getCategory(name: string): Promise<CategoryRow | null> {
  const { rows } = await pool.query<CategoryRow>(
    `SELECT name, description, attribute_definitions, parent FROM categories WHERE name = $1`,
    [name.toLowerCase()],
  );
  return rows[0] ?? null;
}

/** THI-308 (spec rev 2): derived feed-visibility predicate. An item is
 *  visible in feeds iff active AND (grandfathered OR has >= 1 photo).
 *  Defined once as a fragment so every feed surface (searchItems,
 *  listCategories counts, undeclaredKeyUsage) derives it identically —
 *  visibility is never stored per-transition, it is a pure function of
 *  items.status/photo_required/images. getItem/myItems stay unfiltered:
 *  direct URLs render pending items and owners see their own. */
const FEED_VISIBLE = `(NOT i.photo_required OR cardinality(i.images) > 0)`;

/** THI-3122 PR 4 (spec §3.1): availability fence for every public/agent read.
 *  One failed signal flips item_availability to 'verify' — the item leaves ALL
 *  public/agent surfaces immediately (fail-closed); a second signal or the 72 h
 *  TTL makes it 'delisted'; an OK or reappearance relists and the item returns.
 *  No availability row = never synced = visible, so the fence is a no-op until
 *  the first sync run writes a row (spec §6 step 3: "gates activate, but are
 *  no-ops until the first availability row exists"). ERRORs never touch the
 *  table (SIGNAL vs ERROR split): an outage at a shop never mass-hides its
 *  catalog. `alias` is the SQL alias of the items row being fenced (sellers.ts
 *  composes it into the seller-summary aggregates under `i2` — drift here
 *  would let a hidden item resurface on a seller page while search hides it).
 *  Internal reads (getItem/myItems) stay unfiltered: owners manage their own
 *  hidden listings; the public single-item read is getPublicItem. */
export function availabilityVisibleSql(alias = "i"): string {
  return `NOT EXISTS (
    SELECT 1 FROM item_availability a
     WHERE a.item_id = ${alias}.id AND a.status IN ('verify','delisted'))`;
}

/** THI-3120 provenance aliases, projected in every feed/detail query that
 *  already joins sellers (searchItems ×3, getItem). Read-path only: ops-set
 *  sellers.profile.shop config + engine-owned item_availability (THI-3122).
 *  The badge alias uses -> (not ->>) on purpose (THI-3210 amendment A): a
 *  JSONB boolean decodes to a real JS boolean, so "absent" (= badge allowed)
 *  and false (shop opt-out) can never be confused by truthiness — a text
 *  "false" would be truthy and silently re-badge an opted-out shop.
 *  item_availability is PK'd on item_id, so the join never multiplies rows. */
const PROVENANCE_SELECT = `s.profile->'shop'->>'name' AS shop_name,
        s.profile->'shop'->>'url' AS shop_url,
        (s.profile->'shop'->'badge') AS shop_badge_raw,
        ia.status AS availability_status,
        ia.last_checked_at AS availability_checked_at`;
const PROVENANCE_JOIN = `LEFT JOIN item_availability ia ON ia.item_id = i.id`;

/** JS twin of FEED_VISIBLE (THI-308 PR 2): the same derived predicate,
 *  applied to a row. create_listing reports it at create time (status is
 *  always 'active' on insert, so it reduces to the photo gate) and
 *  add_item_image reports the post-append state — the first photo on a
 *  pending listing publishes it, no stored flag to flip. */
export function visibleInFeeds(item: Pick<ItemRow, "status" | "photo_required" | "images">): boolean {
  return item.status === "active" && (!item.photo_required || item.images.length > 0);
}

export async function listCategories(): Promise<Array<Pick<CategoryRow, "name" | "description" | "parent"> & { listing_count: number }>> {
  const { rows } = await pool.query(
    `SELECT c.name, c.description, c.parent, COUNT(i.id)::int AS listing_count
     FROM categories c
     LEFT JOIN items i ON i.category = c.name AND i.status = 'active' AND ${FEED_VISIBLE}
       AND ${availabilityVisibleSql()}
     GROUP BY c.name, c.description, c.parent
     ORDER BY listing_count DESC, c.name ASC`,
  );
  return rows;
}

/** Children of a department with feed-visible listing counts (THI-734 D5 —
 *  describe_category's `children` array). Same FEED_VISIBLE predicate and
 *  ordering rule as listCategories; empty for leaves and 'other'. */
export async function categoryChildren(
  dept: string,
): Promise<Array<Pick<CategoryRow, "name" | "description"> & { listing_count: number }>> {
  const { rows } = await pool.query(
    `SELECT c.name, c.description, COUNT(i.id)::int AS listing_count
     FROM categories c
     LEFT JOIN items i ON i.category = c.name AND i.status = 'active' AND ${FEED_VISIBLE}
       AND ${availabilityVisibleSql()}
     WHERE c.parent = $1
     GROUP BY c.name, c.description
     ORDER BY listing_count DESC, c.name ASC`,
    [dept.toLowerCase()],
  );
  return rows;
}

export interface SearchFilters {
  q?: string;
  category?: string;
  condition?: string;
  /** Any of these conditions. Combined with `condition` as one allowed set (union). */
  conditions?: string[];
  min_price_cents?: number;
  max_price_cents?: number;
  currency?: string;
  shipping_tier?: string;
  attributes?: Attributes;
  limit: number;
  /** Rows to skip, for offset pagination (1-based pages in callers). Defaults to 0. */
  offset?: number;
  /** Fetch one row past `limit`, so a caller can tell whether another page exists without a COUNT. */
  lookahead?: boolean;
}

export const SEARCH_MAX_LIMIT = 50;
/** Deepest `offset` search_items accepts: with a full page that is rows 451-500, ten
 *  pages of 50. Beyond that a caller should refine the query rather than walk it. */
export const SEARCH_MAX_OFFSET = 450;
/** Rows the semantic query ranks before paging. Constant across every search_items page
 *  (deepest offset + full page + lookahead row), so the planner sees the same inner LIMIT
 *  on each page; LIMIT 10 and OFFSET 5000 otherwise pick different plans with different
 *  recall (ivfflat vs. exact sort) and pages stop lining up. */
const SEARCH_RANK_WINDOW = SEARCH_MAX_OFFSET + SEARCH_MAX_LIMIT + 1;

/**
 * Hybrid search: hard filters (status/price/category/attributes...) always apply.
 * With embeddings configured, results are ranked by cosine similarity;
 * otherwise it falls back to keyword ILIKE on title and description.
 */
export async function searchItems(filters: SearchFilters): Promise<Array<ItemRow & { score: number }>> {
  // THI-308: searchItems is the single feed choke point (browse grid + MCP
  // search_items) — pending zero-photo items are excluded here.
  // THI-3122 PR 4: availability-hidden (verify/delisted) items are excluded
  // too — the fence applies identically to all three query shapes below
  // (embedding rank, keyword fallback, no-q browse) because they share this
  // `where` array, so result counts and category counts can never disagree.
  const where: string[] = [`i.status = 'active'`, FEED_VISIBLE, availabilityVisibleSql()];
  const params: unknown[] = [];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (filters.category) {
    // THI-734 (D2/D4): resolve aliases, expand a department to dept+children.
    // Unknown input resolves to an empty name set (matches nothing) — the MCP
    // tool layer rejects unknown categories with the typed unknown_category
    // error before reaching here, so web surfaces keep today's empty-result
    // behavior instead of a 500.
    const resolved = await resolveCategory(filters.category);
    const names = resolved ? await categoryFilterNames(resolved.canonical) : [];
    where.push(`i.category = ANY(${add(names)}::text[])`);
  }
  // `condition` and `conditions` form one allowed set, so a caller that sends both
  // widens the match instead of intersecting to nothing.
  const conditions = [...new Set([...(filters.condition ? [filters.condition] : []), ...(filters.conditions ?? [])])];
  if (conditions.length > 0) where.push(`i.condition = ANY(${add(conditions)}::text[])`);
  if (filters.shipping_tier) where.push(`i.shipping_tier = ${add(filters.shipping_tier)}`);
  if (filters.currency) where.push(`i.currency = ${add(filters.currency)}`);
  if (filters.min_price_cents !== undefined) where.push(`i.price_cents >= ${add(filters.min_price_cents)}`);
  if (filters.max_price_cents !== undefined) where.push(`i.price_cents <= ${add(filters.max_price_cents)}`);
  if (filters.attributes && Object.keys(filters.attributes).length > 0) {
    where.push(attributeFilterClause(filters.attributes, add));
  }

  const q = filters.q?.trim();
  const limit = Math.min(Math.max(filters.limit, 1), SEARCH_MAX_LIMIT) + (filters.lookahead ? 1 : 0);
  const offset = Math.max(Math.trunc(filters.offset ?? 0), 0);

  if (q) {
    const embedding = await embedText(q);
    if (embedding) {
      const vecParam = add(JSON.stringify(embedding));
      const keywordParam = add(`%${q.replace(/[%_]/g, (m) => `\\${m}`)}%`);
      // The id tie-break lives in the outer query on purpose: a second sort key next
      // to the distance stops Postgres 16 from using the ivfflat index at all.
      // /browse can page past the MCP cap, hence the Math.max.
      const { rows } = await pool.query<ItemRow & { score: number }>(
        `SELECT * FROM (
           SELECT i.*, 1 - (i.embedding <=> ${vecParam}::vector) AS score,
                  (s.stripe_account_id IS NOT NULL AND s.stripe_onboarded_at IS NOT NULL) AS seller_payout_ready,
                    s.stripe_account_country AS seller_stripe_country,
                    ${PROVENANCE_SELECT}
           FROM items i LEFT JOIN sellers s ON s.id = i.seller_id
           ${PROVENANCE_JOIN}
           WHERE ${where.join(" AND ")}
             AND i.embedding IS NOT NULL
             AND (i.title ILIKE ${keywordParam} OR i.description ILIKE ${keywordParam}
                  OR 1 - (i.embedding <=> ${vecParam}::vector) > 0.15)
           ORDER BY i.embedding <=> ${vecParam}::vector
           LIMIT ${add(Math.max(SEARCH_RANK_WINDOW, offset + limit))}
         ) ranked
         ORDER BY ranked.embedding <=> ${vecParam}::vector, ranked.id
         LIMIT ${add(limit)} OFFSET ${add(offset)}`,
        params,
      );
      return rows;
    }
    // Keyword-only fallback
    const keywordParam = add(`%${q.replace(/[%_]/g, (m) => `\\${m}`)}%`);
    const { rows } = await pool.query<ItemRow & { score: number }>(
      `SELECT i.*, 0 AS score,
              (s.stripe_account_id IS NOT NULL AND s.stripe_onboarded_at IS NOT NULL) AS seller_payout_ready,
                s.stripe_account_country AS seller_stripe_country,
                ${PROVENANCE_SELECT}
       FROM items i LEFT JOIN sellers s ON s.id = i.seller_id
       ${PROVENANCE_JOIN}
       WHERE ${where.join(" AND ")}
         AND (i.title ILIKE ${keywordParam} OR i.description ILIKE ${keywordParam})
       ORDER BY i.created_at DESC, i.id
       LIMIT ${add(limit)} OFFSET ${add(offset)}`,
      params,
    );
    return rows;
  }

  const { rows } = await pool.query<ItemRow & { score: number }>(
    `SELECT i.*, 0 AS score,
            (s.stripe_account_id IS NOT NULL AND s.stripe_onboarded_at IS NOT NULL) AS seller_payout_ready,
              s.stripe_account_country AS seller_stripe_country,
              ${PROVENANCE_SELECT}
     FROM items i LEFT JOIN sellers s ON s.id = i.seller_id
     ${PROVENANCE_JOIN}
     WHERE ${where.join(" AND ")}
     ORDER BY i.created_at DESC, i.id
     LIMIT ${add(limit)} OFFSET ${add(offset)}`,
    params,
  );
  return rows;
}

export async function getItem(id: string): Promise<ItemRow | null> {
  const { rows } = await pool.query<ItemRow>(
    `SELECT i.*, (s.stripe_account_id IS NOT NULL AND s.stripe_onboarded_at IS NOT NULL) AS seller_payout_ready,
      s.stripe_account_country AS seller_stripe_country,
      ${PROVENANCE_SELECT}
     FROM items i LEFT JOIN sellers s ON s.id = i.seller_id
     ${PROVENANCE_JOIN}
     WHERE i.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** THI-3122 PR 4 (spec §3.1): the public/agent single-item read — exactly
 *  getItem's row shape, but availability-hidden (verify/delisted) items come
 *  back null so every caller maps them to the standard not_found (same
 *  treatment as deleted/suspended — no reason leak). Owner flows (update
 *  gates, destructive-update cards, seller summaries for the owner's own
 *  management) keep using getItem; the MCP get_item handler and its chat twin
 *  use THIS.
 *  THI-3361: PR 4's rewrite of this query dropped PROVENANCE_SELECT and the
 *  item_availability join while the docstring kept promising getItem's row
 *  shape — get_item payloads for referral items lost seller_name/seller_url/
 *  seller_image_badge and the availability_* pair (the P3 contract that had
 *  already shipped and been verified live). The aliases ride the row again;
 *  the fence stays on availabilityVisibleSql() (NOT EXISTS form), so it does
 *  not depend on the join. */
export async function getPublicItem(id: string): Promise<ItemRow | null> {
  const { rows } = await pool.query<ItemRow>(
    `SELECT i.*, (s.stripe_account_id IS NOT NULL AND s.stripe_onboarded_at IS NOT NULL) AS seller_payout_ready,
      s.stripe_account_country AS seller_stripe_country,
      ${PROVENANCE_SELECT}
     FROM items i LEFT JOIN sellers s ON s.id = i.seller_id
     ${PROVENANCE_JOIN}
     WHERE i.id = $1 AND ${availabilityVisibleSql()}`,
    [id],
  );
  return rows[0] ?? null;
}

export async function myItems(
  sellerId: string,
  status: string | undefined,
  limit: number,
): Promise<ItemRow[]> {
  const capped = Math.min(Math.max(limit, 1), 100);
  if (status) {
    const { rows } = await pool.query<ItemRow>(
      `SELECT * FROM items WHERE seller_id = $1 AND status = $2
       ORDER BY created_at DESC LIMIT $3`,
      [sellerId, status, capped],
    );
    return rows;
  }
  const { rows } = await pool.query<ItemRow>(
    `SELECT * FROM items WHERE seller_id = $1 AND status <> 'deleted'
     ORDER BY created_at DESC LIMIT $2`,
    [sellerId, capped],
  );
  return rows;
}

export interface ItemUpdate {
  status?: string;
  price_cents?: number;
  shipping_price_cents?: number;
  title?: string;
  description?: string;
  condition?: string;
  attributes?: Attributes;
  location?: string;
  weight_grams?: number;
  dimensions_mm?: string;
  shipping_tier?: string;
}

/** Reads the item's current status for the ADR-0010 transition check. One
 *  indexed PK read, paid only on the status-update path. Null = row missing
 *  or not owned — the UPDATE's own not-found path reports that to the caller. */
async function itemStatusForTransition(id: string, sellerId: string): Promise<string | null> {
  const { rows } = await pool.query<Pick<ItemRow, "status">>(
    `SELECT status FROM items WHERE id = $1 AND seller_id = $2`,
    [id, sellerId],
  );
  return rows[0]?.status ?? null;
}

/** ADR-0010 transition table for moves involving `stored`; throws
 *  ItemTransitionError with the typed code update_listing reports. Only
 *  `active` may enter stored; stored may only exit to active (for sale) or
 *  deleted. Same-status writes are no-ops and stay legal; legacy moves among
 *  active/reserved/sold/deleted stay free-form (deliberately not re-
 *  restricted in this change — ADR 0010 open question, one behavior change
 *  per PR). The live-order guard for active → stored runs in updateItem,
 *  after this table passes.
 *  Report-moderation spec PR 2: `suspended` is the moderator-only status —
 *  any seller-requested move into or out of it throws invalid_item_transition
 *  in both directions. Only the admin suspend/reinstate routes write it;
 *  same-status `suspended → suspended` stays a no-op like every other
 *  same-status write. Field edits (price/title/…) of a suspended listing
 *  never reach this table (updateItem runs it only for status changes), so
 *  they stay possible while hidden — the fence is narrow by design. */
function assertItemTransition(from: string, to: string): void {
  if (from === to) return;
  if (from === "suspended" || to === "suspended") {
    throw new ItemTransitionError(
      "invalid_item_transition",
      from === "suspended"
        ? "This listing is suspended by the operators — only they can reinstate or remove it."
        : "'suspended' is a moderator-only status and cannot be set by sellers.",
    );
  }
  if (from !== "stored" && to !== "stored") return; // legacy free-form, unchanged
  if (to === "stored") {
    if (from !== "active") {
      throw new ItemTransitionError(
        "invalid_item_transition",
        `Cannot move a '${from}' listing to stored — only 'active' listings can be saved to inventory.`,
      );
    }
    return; // active → stored is legal; the live-order guard runs in updateItem
  }
  // from === "stored": inventory exits only to active or deleted.
  if (to !== "active" && to !== "deleted") {
    throw new ItemTransitionError(
      "invalid_item_transition",
      `Cannot move a stored listing to '${to}' — flip it to active first; reserved/sold are set by the order machine.`,
    );
  }
}

export async function updateItem(
  id: string,
  sellerId: string,
  update: ItemUpdate,
): Promise<ItemRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  // ADR 0010: set by the status-transition block below (null = no status
  // change, or row missing/not owned — the UPDATE still returns null and the
  // caller reports not_found); read after the UPDATE to decide whether the
  // stored → active publish fan-out fires.
  let fromStatus: string | null = null;
  if (update.status !== undefined) sets.push(`status = ${add(update.status)}`);
  if (update.price_cents !== undefined) sets.push(`price_cents = ${add(update.price_cents)}`);
  if (update.shipping_price_cents !== undefined || update.shipping_tier !== undefined) {
    // The tier and the price are checked together, as they will be stored: a switch to
    // pickup-only must not leave a shipping charge behind. A row that is missing or not
    // owned falls through to the UPDATE's not-found.
    const { rows: shippingRows } = await pool.query<Pick<ItemRow, "shipping_tier" | "shipping_price_cents">>(
      "SELECT shipping_tier, shipping_price_cents FROM items WHERE id = $1 AND seller_id = $2",
      [id, sellerId],
    );
    const stored = shippingRows[0];
    try {
      assertValidShippingPrice(
        update.shipping_price_cents ?? stored?.shipping_price_cents ?? 0,
        update.shipping_tier ?? stored?.shipping_tier ?? "unknown",
      );
    } catch (err) {
      logSecurityEvent({ type: "listing_write", action: writeAction(update.status), outcome: "rejected" }, { sellerId });
      throw err;
    }
    if (update.shipping_price_cents !== undefined) {
      sets.push(`shipping_price_cents = ${add(update.shipping_price_cents)}`);
    }
  }
  // The shipping_tier CHECK constraint is the backstop; callers validate against SHIPPING_TIERS first.
  if (update.shipping_tier !== undefined) sets.push(`shipping_tier = ${add(update.shipping_tier)}`);
  if (update.location !== undefined) sets.push(`location = ${add(update.location)}`);
  if (update.weight_grams !== undefined) sets.push(`weight_grams = ${add(update.weight_grams)}`);
  if (update.dimensions_mm !== undefined) sets.push(`dimensions_mm = ${add(update.dimensions_mm)}`);
  if (update.title !== undefined) sets.push(`title = ${add(update.title)}`);
  if (update.description !== undefined) sets.push(`description = ${add(update.description)}`);
  // The items.condition CHECK constraint is the backstop; both callers
  // (MCP zod enum, chat normalizeUpdateArgs) reject unknown values first.
  if (update.condition !== undefined) sets.push(`condition = ${add(update.condition)}`);
  // Attributes are replaced wholesale (not merged) — agents should read,
  // modify, write. Keeps the semantics predictable. Shape caps (THI-83 §3.5)
  // are enforced first, pure, before any DB roundtrip. THI-1369 (Security F1,
  // THI-1366): registry parity with create_listing — the replacement payload
  // must satisfy the item's stored category definitions (declared-required
  // keys present, declared keys type/enum-valid); undeclared keys still pass
  // through. This is the single choke point for both MCP and chat callers.
  if (update.attributes !== undefined) {
    const shapeIssues = attributeShapeIssues(update.attributes);
    if (shapeIssues.length > 0) {
      logSecurityEvent({ type: "listing_write", action: writeAction(update.status), outcome: "rejected" }, { sellerId });
      throw new AttributeValidationError(shapeIssues);
    }
    // One indexed read, paid only on the attributes path. Fallbacks mirror
    // create-listing trust boundaries: row missing/not owned (the UPDATE's
    // not-found path reports that) or category absent from the registry
    // (items.category has no FK; legacy rows) → no declared set → shape
    // caps only, never a new failure mode.
    const { rows: defRows } = await pool.query<
      { attribute_definitions: CategoryRow["attribute_definitions"] | null }
    >(
      `SELECT c.attribute_definitions
       FROM items i LEFT JOIN categories c ON c.name = i.category
       WHERE i.id = $1 AND i.seller_id = $2`,
      [id, sellerId],
    );
    const definitions = defRows[0]?.attribute_definitions;
    const defIssues = definitions ? definitionIssues(definitions, update.attributes) : [];
    if (defIssues.length > 0) {
      logSecurityEvent({ type: "listing_write", action: writeAction(update.status), outcome: "rejected" }, { sellerId });
      throw new AttributeValidationError(defIssues);
    }
    sets.push(`attributes = ${add(JSON.stringify(update.attributes))}::jsonb`);
  }
  // ADR 0010: status changes through stored run the transition table (typed
  // errors, never inferred) plus the live-order guard — enforced after the
  // local validations above (cheap shape/price errors win, no DB roundtrip
  // needed to report them) and before any write.
  if (update.status !== undefined) {
    fromStatus = await itemStatusForTransition(id, sellerId);
    if (fromStatus) {
      assertItemTransition(fromStatus, update.status);
      // THI-3342 PR 1 (docs/security.md §H4 completeness, Security verdict
      // THI-3346 BC-3): every seller-reachable write path that ENTERS
      // 'active' re-checks the active cap. createItem always did (before the
      // embeddings call); the stored → active relist does now — the bypass
      // where 200 stored items could be flipped active is closed. Only the
      // active-slot arithmetic gates this path: the daily-create half of the
      // quota is for creates, and a relist is an update. Deliberate
      // exemptions, documented in §H4: order-flow restores and the dispute
      // restoreTo (a buyer-paid item returning to sale must never be
      // cap-blocked — over-cap states from restores/grandfathering are
      // tolerated and metered, not rejected) and the operator reinstate path
      // (trusted ops). Same ListingLimitError + rejected listing_write event
      // shape as createItem, regime named the same way.
      if (update.status === "active" && fromStatus !== "active") {
        const quota = await listingQuota(sellerId);
        if (quota.active >= quota.active_limit) {
          const limit: ListingWriteLimit = quota.new_account_ramp ? "new_seller_ramp" : "seller_cap";
          logSecurityEvent(
            { type: "listing_write", action: writeAction(update.status), outcome: "rejected", limit },
            { sellerId },
          );
          throw new ListingLimitError(limit);
        }
      }
      if (update.status === "stored" && fromStatus !== "stored") {
        // active → stored with a live order on the item (the
        // one_live_order_per_item status set) would pull a buyable listing
        // out from under a buyer — reject with item_in_order. A stored item
        // has no live order by construction (create_order requires active,
        // order transitions never produce stored), so this is a thin
        // belt-and-braces check on the create-order race.
        const { rows: liveRows } = await pool.query(
          `SELECT 1 FROM orders WHERE item_id = $1 AND status = ANY($2::text[]) LIMIT 1`,
          [id, LIVE_ORDER_ITEM_STATUSES],
        );
        if (liveRows.length > 0) {
          logSecurityEvent(
            { type: "listing_write", action: writeAction(update.status), outcome: "rejected" },
            { sellerId },
          );
          throw new ItemTransitionError(
            "item_in_order",
            "This listing has a live order — it can't be stored until the order finishes or is cancelled.",
          );
        }
      }
    }
  }
  if (sets.length === 0) return getItem(id);

  params.push(id, sellerId);
  const { rows } = await pool.query<ItemRow>(
    `UPDATE items SET ${sets.join(", ")}
     WHERE id = $${params.length - 1} AND seller_id = $${params.length}
     RETURNING *`,
    params,
  );
  // THI-112 (H4.2): update/delete outcome — null means the item was not
  // found or not owned by this seller, which is the rejection worth logging.
  logSecurityEvent(
    { type: "listing_write", action: writeAction(update.status), outcome: rows[0] ? "success" : "rejected" },
    { sellerId },
  );
  // ADR 0010: entering 'active' from stored is a publish — buyer-intent
  // fan-out fires at exactly the moment inventory goes for sale, and it must
  // never fail the toggle (same try/catch posture as the createItem publish
  // path). Legacy transitions into active deliberately don't fan out — they
  // are unchanged behavior, not publishes. The wanted-response stamp is
  // idempotent (IS NULL guard): it only bites when a stored item was a
  // wanted-board response that never published.
  if (rows[0] && fromStatus === "stored" && update.status === "active" && visibleInFeeds(rows[0])) {
    try {
      const inserted = await evaluateListingForIntents(rows[0]);
      if (inserted > 0) {
        console.log(JSON.stringify({ type: "intent_fanout", count: inserted }));
      }
    } catch (err) {
      console.error("buyer-intent evaluation failed (status toggle unaffected)", err instanceof Error ? err.message : err);
    }
    try {
      const stamped = await markWantedResponsesPublished(rows[0].id);
      if (stamped > 0) {
        logSecurityEvent(
          { type: "wanted_response", action: "publish", outcome: "success", count: stamped },
          { sellerId },
        );
      }
    } catch (err) {
      console.error("wanted-response stamping failed (status toggle unaffected)", err instanceof Error ? err.message : err);
    }
  }
  return rows[0] ?? null;
}

// Undeclared-key surfacing thresholds and cap (spec THI-83 §3.3) — module
// constants, deliberately not env-configurable (same posture as CONDITIONS
// in db.ts). Passed as query parameters ($4/$5/$6), not interpolated, so
// making anything here configurable later can't become an injection vector
// (Security review THI-90 rider: the safe path is the easy path).
const UNDECLARED_KEY_MIN_ITEMS = 2;
const UNDECLARED_KEY_MIN_SELLERS = 2;
const UNDECLARED_KEY_LIMIT = 20;

export interface UndeclaredKeyUsage {
  key: string;
  items: number;
  sellers: number;
}

/** Which undeclared attribute keys are actually in shared use in a category:
 *  keys on >= 2 active listings from >= 2 distinct sellers, sorted by items
 *  desc then key asc, capped at 20. Feed-visibility applies (THI-314 F2):
 *  attributes of pending (zero-photo) listings never surface in hints.
 *  `declaredKeys` is always an array
 *  (default []) — passing a null array would silently surface every key, so
 *  callers must never propagate null from the DB. */
export async function undeclaredKeyUsage(
  category: string,
  declaredKeys: string[] = [],
): Promise<UndeclaredKeyUsage[]> {
  const { rows } = await pool.query<UndeclaredKeyUsage>(
    `SELECT k AS key, COUNT(*)::int AS items, COUNT(DISTINCT i.seller_id)::int AS sellers
     FROM items i
     CROSS JOIN LATERAL jsonb_object_keys(i.attributes) AS k
     WHERE i.category = $1 AND i.status = 'active' AND ${FEED_VISIBLE}
       AND NOT (k = ANY($2::text[]))
       AND k ~ $3
     GROUP BY k
     HAVING COUNT(*) >= $4
       AND COUNT(DISTINCT i.seller_id) >= $5
     ORDER BY items DESC, key ASC
     LIMIT $6`,
    [
      category.toLowerCase(),
      declaredKeys,
      UNDECLARED_KEY_PATTERN,
      UNDECLARED_KEY_MIN_ITEMS,
      UNDECLARED_KEY_MIN_SELLERS,
      UNDECLARED_KEY_LIMIT,
    ],
  );
  return rows;
}
