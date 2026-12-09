-- Thingery Item Graph schema v0.1
-- Requires Postgres with pgvector (image: pgvector/pgvector:pg16)

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS sellers (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- API keys live only as sha256 hex in api_key_hash (added below). The
  -- plaintext api_key column (v0.1 → THI-114 expand) is dropped by the
  -- contract block below on legacy databases; fresh databases never get it.
  display_name TEXT NOT NULL,
  profile      JSONB NOT NULL DEFAULT '{}'::jsonb,  -- flexible per-seller fields: locale, currency,
                                                    -- notification prefs, negotiation mandates, ...
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Account system (chat/signup, v0.2). Idempotent ALTERs: safe on existing databases.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS email TEXT UNIQUE;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS password_hash TEXT;
-- Session revocation groundwork (spec THI-115 §3, docs/security.md §6 H2 fix 4):
-- per-seller epoch mixed into the session-cookie MAC (src/auth.ts). Bumping it
-- (the key-regeneration endpoint) invalidates every outstanding session cookie
-- for that seller at once. Default 0 keeps seeded/existing sellers usable.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS session_epoch INT NOT NULL DEFAULT 0;

-- Email verification groundwork (THI-760 plan Phase 0 / THI-762; board-approved
-- plan revision aad0e354). One accounts table (sellers) holds buyers and sellers
-- alike, and `email` has never been verified (docs/security.md §4 H4): no
-- notification email may ever be sent to an address that is unverified or NULL.
-- Phase 0 lays the columns and mints the token only — nothing gates sending on
-- email_verified_at yet (all sending arrives in later phases; this deploy is
-- dark by construction). Additive, expand-only, idempotent:
--   email_verified_at               set once, by consuming a valid token
--   email_verification_token_hash   sha256 hex of the live single-use token;
--                                   NULL when none is outstanding (also cleared
--                                   on consumption — a reused token must fail)
--   email_verification_expires_at   the live token's TTL anchor (48h,
--                                   src/auth.ts). Extension of the plan's
--                                   three-column list: its own acceptance
--                                   criteria require expiring tokens, and the
--                                   codebase convention for expiring single-use
--                                   credentials is an explicit timestamp column
--                                   (oauth_codes.expires_at) — noted in the PR.
--   email_bounced_at                groundwork for Phase 1 bounce suppression
--                                   (delivery sweep marks hard bounces and
--                                   suppresses further sends); never set yet.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS email_verification_token_hash TEXT;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS email_verification_expires_at TIMESTAMPTZ;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS email_bounced_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS sellers_email_verification_token_hash_idx
  ON sellers (email_verification_token_hash) WHERE email_verification_token_hash IS NOT NULL;

-- API key hash at rest (security doc §6 H2 fix 1; THI-114 expand → THI-158
-- contract). Fresh databases store only the sha256 hash. Legacy databases
-- are migrated hash-before-drop so no seller key is ever invalidated:
--   1. ADD api_key_hash (no-op on expand-phase databases).
--   2. Guarded backfill: hash any plaintext key that has no hash yet — this
--      is what protects direct upgraders from a pre-expand schema (plaintext
--      key, no hash column). The DO block also tolerates the steady state
--      where api_key is already gone (undefined_column → skip), keeping the
--      whole file idempotent.
--   3. Unique partial index on the hash.
--   4. DROP the plaintext column. No rollback after this (the deploy ran
--      only after a verified clean nightly backup, THI-158 gate).
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS api_key_hash TEXT;
DO $$
BEGIN
  UPDATE sellers
     SET api_key_hash = encode(sha256(convert_to(api_key, 'utf8')), 'hex')
   WHERE api_key_hash IS NULL AND api_key IS NOT NULL;
EXCEPTION WHEN undefined_column THEN NULL;  -- steady state: column already dropped
END $$;
-- R4 (THI-125 note N2): the build deliberately stays a plain CREATE ... IF
-- NOT EXISTS, not CONCURRENTLY. Expand-phase databases already have the
-- index (no-op, no lock); fresh databases build it on an empty table
-- (instant). CONCURRENTLY cannot run inside a transaction, and this file is
-- applied as one multi-statement query by the test suite and
-- scripts/migrate.ts — a split-apply rework is its own ticket if sellers
-- ever grows enough that a fresh plain build's lock matters.
CREATE UNIQUE INDEX IF NOT EXISTS sellers_api_key_hash_idx
  ON sellers (api_key_hash) WHERE api_key_hash IS NOT NULL;
ALTER TABLE sellers DROP COLUMN IF EXISTS api_key;
-- API key display metadata for the web Settings page. Never the secret:
-- api_key_prefix is the key's first 8 characters ("thg_" + 4 random base64url
-- chars = 24 of the key's 192 random bits), written with the hash on
-- create/rotate. api_key_last_used_at is stamped by thg_ authentication at
-- most once an hour (src/auth.ts). Keys issued before these columns existed
-- keep NULLs: a prefix cannot be recovered from a hash, so no backfill.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS api_key_prefix TEXT;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS api_key_created_at TIMESTAMPTZ;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS api_key_last_used_at TIMESTAMPTZ;

-- Category registry: declares the expected attribute fields per category so
-- agents can self-serve the schema (describe_category tool). Items are NOT
-- locked to these definitions — unknown attribute keys pass through, which
-- keeps the graph flexible and federation-friendly.
CREATE TABLE IF NOT EXISTS categories (
  name                 TEXT PRIMARY KEY,      -- lowercase slug, e.g. 'sneakers'
  description          TEXT NOT NULL DEFAULT '',
  attribute_definitions JSONB NOT NULL DEFAULT '[]',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Two-level taxonomy (spec THI-734 / GH #218): departments (parent NULL) over
-- leaves (parent = department name). Departments are assignable — parent NULL
-- means "valid category in its own right, top of tree"; 'other' is parentless
-- and childless (fallback leaf-dept). The FK guarantees a parent exists; the
-- two-level invariant (a parent's parent is always NULL) is enforced by seed
-- order and asserted by tests — no trigger (registry is code-owned, no runtime
-- writer exists). aliases (D4): lowercase slug synonyms resolved to canonical
-- at every write/read edge (e.g. trainers -> sneakers).
ALTER TABLE categories ADD COLUMN IF NOT EXISTS parent TEXT REFERENCES categories(name);
ALTER TABLE categories ADD COLUMN IF NOT EXISTS aliases TEXT[] NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS items (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id     UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  title         TEXT NOT NULL CHECK (char_length(title) BETWEEN 3 AND 200),
  description   TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT 'other',
  condition     TEXT NOT NULL DEFAULT 'good'
                CHECK (condition IN ('new','like_new','good','fair','poor')),
  brand         TEXT,
  price_cents   INTEGER NOT NULL CHECK (price_cents >= 0),
  currency      CHAR(3) NOT NULL DEFAULT 'EUR',
  location      TEXT,
  weight_grams  INTEGER,
  dimensions_mm TEXT,                          -- "300x200x150" (LxWxH), for shipping estimation
  shipping_tier TEXT NOT NULL DEFAULT 'unknown'
                CHECK (shipping_tier IN ('locker','parcel','bulky','local','unknown')),
  images        TEXT[] NOT NULL DEFAULT '{}',
  attributes    JSONB NOT NULL DEFAULT '{}'::jsonb,  -- category-specific fields (size, colorway,
                                                     -- ISBN, shutter_count, ...) — free-form
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','stored','reserved','sold','deleted')),
  embedding     vector(1536),                  -- text-embedding-3-small by default
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS items_status_created_idx ON items (status, created_at DESC);
CREATE INDEX IF NOT EXISTS items_seller_idx ON items (seller_id);
CREATE INDEX IF NOT EXISTS items_category_idx ON items (category);
CREATE INDEX IF NOT EXISTS items_price_idx ON items (price_cents);
CREATE INDEX IF NOT EXISTS items_attributes_idx ON items USING gin (attributes jsonb_path_ops);

-- Seller-published shipping price (spec rev 3 §11.4, OQ5): charged to the buyer on top of
-- price_cents when fulfillment = shipping. 0 = free shipping; ignored for pickup items
-- (shipping_tier = 'local'). Snapshotted onto orders at creation.
ALTER TABLE items ADD COLUMN IF NOT EXISTS shipping_price_cents INTEGER NOT NULL DEFAULT 0
                      CHECK (shipping_price_cents >= 0);

-- Widen the items status CHECK with 'stored' (ADR 0010: owner-private inventory
-- — "not currently for sale" without abusing 'deleted'). Idempotent widening
-- block, the established orders_status_check pattern: databases created before
-- this change carry the four-value inline CHECK, so drop/re-add when the
-- existing constraint lacks the new value. Skipped when already widened.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'items_status_check'
      AND conrelid = 'items'::regclass
      AND pg_get_constraintdef(oid) NOT LIKE '%stored%'
  ) THEN
    ALTER TABLE items DROP CONSTRAINT items_status_check;
    ALTER TABLE items ADD CONSTRAINT items_status_check
      CHECK (status IN ('active','stored','reserved','sold','deleted'));
  END IF;
END $$;

-- Widen the items status CHECK with 'suspended' (report-moderation spec PR 2:
-- reversible moderation state — hidden from every public surface, listing
-- preserved, restorable via /admin/items/:id/reinstate). Only the admin
-- suspend/reinstate routes write it; the seller-side transition fence in
-- src/items.ts rejects any seller move into or out of 'suspended'. Same
-- idempotent widening pattern as the 'stored' block above: databases created
-- after that widening carry the five-value CHECK, so drop/re-add when the
-- existing constraint lacks the new value. Skipped when already widened.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'items_status_check'
      AND conrelid = 'items'::regclass
      AND pg_get_constraintdef(oid) NOT LIKE '%suspended%'
  ) THEN
    ALTER TABLE items DROP CONSTRAINT items_status_check;
    ALTER TABLE items ADD CONSTRAINT items_status_check
      CHECK (status IN ('active','stored','reserved','sold','deleted','suspended'));
  END IF;
END $$;

-- Registry as code (THI-734 D7): the seed CONVERGES the registry to schema.sql
-- on every apply — description, attribute_definitions, parent and aliases are
-- updated in place (created_at untouched). This replaces ON CONFLICT DO
-- NOTHING, under which shipped registry edits never reached an existing
-- database (latent bug, spec §1). The registry has no admin write path, so
-- convergence cannot clobber runtime state; self-hosted hand-edits are a
-- documented behavior change (spec §5.6, release-noted in PR 3).
--
-- Taxonomy content (THI-736 / PR 2, spec §5.1–5.3): 29 rows — 7 departments
-- over 21 leaves, plus parentless and childless 'other' as the fallback
-- leaf-dept. All 14 legacy slugs keep their names and attribute definitions
-- (D3); new leaves and facet attributes (department enum on the fashion rows,
-- size_letter on clothing) are purely additive (D6). Departments are inserted
-- BEFORE leaves so per-row FK checks on parent succeed inside this one
-- statement (spec §4.1); the wrapper SELECT keeps the VALUES block untouched
-- for review. Aliases per §5.3: sneakers←trainers; baby←stroller, pram;
-- accessories←jewelry; phones←smartphone; computers←laptop; music←vinyl,
-- records.
INSERT INTO categories (name, description, attribute_definitions, parent, aliases)
SELECT s.name, s.description, s.attribute_definitions::jsonb, s.parent::text, s.aliases::text[]
FROM (
  VALUES
  -- Departments (parent NULL — assignable in their own right; 'other' is the
  -- parentless, childless fallback leaf-dept).
  ('fashion', 'Clothing, footwear, bags, accessories, beauty (leaf unspecified)',
   '[{"key":"department","type":"string","enum":["women","men","unisex","kids"],"description":"who the item is for"}]',
   NULL::text, '{}'::text[]),
  ('kids', 'Baby and kids: gear, clothing, toys (leaf unspecified)', '[]',
   NULL::text, '{}'::text[]),
  ('electronics', 'Consumer electronics (misc; see phones, computers, cameras, games, pc-components, networking, nas, camera-lenses, camera-accessories)',
   '[{"key":"model","type":"string","description":"Model name/number"},
     {"key":"warranty_months","type":"number"}]',
   NULL::text, '{}'::text[]),
  ('home', 'Furniture and household (incl. appliances; DIY/garden → tools)',
   '[{"key":"material","type":"string"},
     {"key":"color","type":"string"}]',
   NULL::text, '{}'::text[]),
  ('media', 'Books and recorded media (leaf unspecified)', '[]',
   NULL::text, '{}'::text[]),
  ('hobbies', 'Collectibles, tabletop games, instruments (leaf unspecified)', '[]',
   NULL::text, '{}'::text[]),
  ('sports', 'Sports and outdoor gear (bikes → bikes)',
   '[{"key":"sport","type":"string"}]',
   NULL::text, '{}'::text[]),
  ('other', 'Everything else (fallback)', '[]',
   NULL::text, '{}'::text[]),
  -- fashion leaves
  ('clothing', 'Clothes; sizes: size_letter or free-text size',
   '[{"key":"size","type":"string","required":true,"description":"e.g. M, 42, One Size"},
     {"key":"size_letter","type":"string","enum":["XS","S","M","L","XL","XXL"],"description":"letter size; use with or instead of free-text size"},
     {"key":"material","type":"string"},
     {"key":"color","type":"string"},
     {"key":"department","type":"string","enum":["women","men","unisex","kids"],"description":"who the item is for"}]',
   'fashion', '{}'::text[]),
  ('shoes', 'Non-sneaker footwear',
   '[{"key":"size_eu","type":"number","required":true,"description":"EU shoe size"},
     {"key":"material","type":"string"},
     {"key":"department","type":"string","enum":["women","men","unisex","kids"],"description":"who the item is for"}]',
   'fashion', '{}'::text[]),
  ('sneakers', 'Trainers and sneakers',
   '[{"key":"size_eu","type":"number","required":true,"description":"EU shoe size, e.g. 43"},
     {"key":"colorway","type":"string","description":"e.g. white/grey"},
     {"key":"has_original_box","type":"boolean"},
     {"key":"department","type":"string","enum":["women","men","unisex","kids"],"description":"who the item is for"}]',
   'fashion', '{"trainers"}'::text[]),
  ('bags', 'Handbags, backpacks, luggage',
   '[{"key":"material","type":"string"},
     {"key":"color","type":"string"},
     {"key":"department","type":"string","enum":["women","men","unisex","kids"],"description":"who the item is for"}]',
   'fashion', '{}'::text[]),
  ('accessories', 'Jewellery, watches, belts, sunglasses, scarves',
   '[{"key":"type","type":"string","enum":["jewellery","watch","belt","sunglasses","scarf","other"]},
     {"key":"department","type":"string","enum":["women","men","unisex","kids"],"description":"who the item is for"}]',
   'fashion', '{"jewelry"}'::text[]),
  ('beauty', 'Makeup, skincare, fragrance',
   '[{"key":"type","type":"string","enum":["makeup","skincare","fragrance","haircare","other"]}]',
   'fashion', '{}'::text[]),
  -- kids leaves
  ('baby', 'Pushchairs, car seats, nursery',
   '[{"key":"type","type":"string","enum":["pushchair","car_seat","nursery","other"]}]',
   'kids', '{"stroller","pram"}'::text[]),
  ('kids-clothing', 'Children''s clothing; size in years or height (e.g. 6Y, 104)',
   '[{"key":"size","type":"string","required":true,"description":"age or height size, e.g. 6Y, 104"},
     {"key":"color","type":"string"}]',
   'kids', '{}'::text[]),
  ('toys', 'Toys and playthings (tabletop games → board-games)',
   '[{"key":"age_range","type":"string","description":"e.g. 6+, 12+"}]',
   'kids', '{}'::text[]),
  -- electronics leaves
  ('phones', 'Mobile phones',
   '[{"key":"model","type":"string","required":true},
     {"key":"storage_gb","type":"number"},
     {"key":"battery_health_pct","type":"number"}]',
   'electronics', '{"smartphone"}'::text[]),
  ('computers', 'Laptops and desktops',
   '[{"key":"model","type":"string","required":true},
     {"key":"cpu_model","type":"string","description":"e.g. Ryzen 7 5800X, i5-12400"},
     {"key":"cpu_socket","type":"string","description":"socket, e.g. AM4, AM5, LGA1700"},
     {"key":"ram_gb","type":"number"},
     {"key":"ram_type","type":"string","enum":["ddr3","ddr4","ddr5","other"]},
     {"key":"ram_speed_mhz","type":"number","description":"rated memory speed, e.g. 3200"},
     {"key":"storage_gb","type":"number"},
     {"key":"storage_type","type":"string","enum":["nvme","ssd","hdd","emmc","other"]},
     {"key":"gpu_model","type":"string","description":"dedicated GPU model, if any"},
     {"key":"form_factor","type":"string","enum":["tower","desktop","sff","all_in_one","rack","laptop","other"]},
     {"key":"rack_units","type":"number","description":"rack units (U) for rack-mount chassis"}]',
   'electronics', '{"laptop"}'::text[]),
  ('cameras', 'Camera bodies (lenses → camera-lenses, accessories → camera-accessories)',
   '[{"key":"model","type":"string"},
     {"key":"shutter_count","type":"number"},
     {"key":"type","type":"string","enum":["dslr","mirrorless","compact","film","instant","action","drone","other"]},
     {"key":"sensor_format","type":"string","enum":["full_frame","aps_c","micro_four_thirds","1_inch","medium_format","other"]},
     {"key":"lens_mount","type":"string","description":"body mount, e.g. Canon RF, Sony E, Nikon Z, MFT"},
     {"key":"megapixels","type":"number"},
     {"key":"video_max_res","type":"string","enum":["720p","1080p","4k","6k","8k","other"]},
     {"key":"ibis","type":"boolean","description":"in-body image stabilization"},
     {"key":"weather_sealed","type":"boolean"}]',
   'electronics', '{}'::text[]),
  ('games', 'Video games and consoles (tabletop → board-games)',
   '[{"key":"platform","type":"string","enum":["nintendo_switch","ps4","ps5","xbox_one","xbox_series","pc","other"],"required":true}]',
   'electronics', '{}'::text[]),
  ('pc-components', 'PC parts sold separately: CPUs, GPUs, motherboards, RAM, PSUs, cases',
   '[{"key":"type","type":"string","enum":["cpu","gpu","motherboard","ram","storage","psu","case","cooling","expansion_card","cable_adapter","other"],"required":true},
     {"key":"socket","type":"string","description":"CPU/board socket, e.g. AM5, LGA1700"},
     {"key":"chipset","type":"string","description":"motherboard chipset, e.g. B650, Z790"},
     {"key":"ram_type","type":"string","enum":["ddr3","ddr4","ddr5","other"]},
     {"key":"capacity_gb","type":"number","description":"RAM or storage capacity"},
     {"key":"speed_mhz","type":"number","description":"RAM rated speed"},
     {"key":"vram_gb","type":"number","description":"GPU video memory"},
     {"key":"wattage","type":"number","description":"PSU output wattage"},
     {"key":"tdp_watts","type":"number","description":"CPU/GPU thermal design power"},
     {"key":"form_factor","type":"string","enum":["atx","micro_atx","mini_itx","other"],"description":"board/case form factor"}]',
   'electronics', '{"pc-parts","computer-parts","gpu","cpu","motherboard","ram"}'::text[]),
  ('networking', 'Homelab network gear: switches, routers, access points, firewalls',
   '[{"key":"type","type":"string","enum":["switch","router","access_point","firewall","modem","patch_panel","pdu","other"],"required":true},
     {"key":"ports","type":"number","description":"port count, e.g. 8"},
     {"key":"port_speed_mbps","type":"number","description":"per-port speed, e.g. 1000 (1G), 10000 (10G)"},
     {"key":"poe","type":"boolean","description":"PoE/PoE+/PoE++ output"},
     {"key":"managed","type":"boolean","description":"managed (VLAN/L2+ config) vs unmanaged"},
     {"key":"rack_units","type":"number","description":"rack units (U)"}]',
   'electronics', '{"router","routers","network-switch","networking-gear"}'::text[]),
  ('nas', 'NAS enclosures and storage servers',
   '[{"key":"model","type":"string","required":true},
     {"key":"drive_bays","type":"number","description":"number of drive bays"},
     {"key":"drive_form","type":"string","enum":["2.5in","3.5in","m2","mixed","other"]},
     {"key":"ram_gb","type":"number"},
     {"key":"cpu_model","type":"string","description":"internal CPU, e.g. Ryzen V1500B"},
     {"key":"rack_units","type":"number","description":"rack units (U) for rack-mount NAS"}]',
   'electronics', '{"storage-server","network-storage","diskstation"}'::text[]),
  ('camera-lenses', 'Interchangeable lenses for camera bodies: primes and zooms',
   '[{"key":"lens_mount","type":"string","required":true,"description":"e.g. Canon EF, Sony E, Nikon F, MFT"},
     {"key":"focal_length_mm","type":"string","description":"focal length or range, e.g. 50, 24-70"},
     {"key":"max_aperture","type":"string","description":"e.g. f/1.8, f/2.8-4"},
     {"key":"zoom","type":"boolean"},
     {"key":"image_stabilization","type":"boolean"},
     {"key":"filter_thread_mm","type":"number"},
     {"key":"series","type":"string","description":"e.g. Canon L, Sony G Master, Sigma Art"}]',
   'electronics', '{"lens","lenses"}'::text[]),
  ('camera-accessories', 'Camera gear accessories: flashes, tripods, filters, bags',
   '[{"key":"type","type":"string","enum":["flash","tripod","filter","battery","grip","strap","bag","memory_card","light","remote","cable","cleaning","other"],"required":true},
     {"key":"compatible_mount","type":"string","description":"mount the accessory fits, e.g. Sony E"},
     {"key":"filter_size_mm","type":"number"},
     {"key":"capacity_mah","type":"number","description":"battery capacity"},
     {"key":"load_kg","type":"number","description":"tripod max load"}]',
   'electronics', '{"tripod","speedlight","camera-bag"}'::text[]),
  -- home leaves
  ('tools', 'DIY, power tools, garden',
   '[{"key":"type","type":"string","enum":["power","hand","garden","other"]}]',
   'home', '{}'::text[]),
  ('pets', 'Pet supplies: beds, carriers, aquariums',
   '[{"key":"type","type":"string","enum":["dog","cat","bird","small_animal","aquarium","other"]}]',
   'home', '{}'::text[]),
  -- media leaves
  ('books', 'Books and magazines',
   '[{"key":"author","type":"string"},
     {"key":"isbn","type":"string"},
     {"key":"language","type":"string"}]',
   'media', '{}'::text[]),
  ('music', 'Recorded music: vinyl, CDs, cassettes (instruments → hobbies)',
   '[{"key":"format","type":"string","enum":["vinyl","cd","cassette","instrument","other"]},
     {"key":"artist","type":"string"}]',
   'media', '{"vinyl","records"}'::text[]),
  -- hobbies leaves
  ('collectibles', 'Collectibles and memorabilia',
   '[{"key":"franchise","type":"string"}]',
   'hobbies', '{}'::text[]),
  ('board-games', 'Tabletop and board games',
   '[{"key":"players","type":"string","description":"e.g. 2-4"},
     {"key":"language","type":"string"}]',
   'hobbies', '{}'::text[]),
  ('instruments', 'Musical instruments and gear',
   '[{"key":"instrument","type":"string","required":true}]',
   'hobbies', '{}'::text[]),
  -- sports leaves
  ('bikes', 'Bicycles: road, MTB, city, e-bikes',
   '[{"key":"type","type":"string","enum":["road","mtb","city","bmx","ebike","kids","other"]},
     {"key":"frame_size","type":"string"},
     {"key":"wheel_size_inches","type":"number"}]',
   'sports', '{}'::text[])
) AS s(name, description, attribute_definitions, parent, aliases)
ON CONFLICT (name) DO UPDATE SET
  description           = EXCLUDED.description,
  attribute_definitions = EXCLUDED.attribute_definitions,
  parent                = EXCLUDED.parent,
  aliases               = EXCLUDED.aliases;

-- Approximate nearest neighbour index; safe to create before rows exist
CREATE INDEX IF NOT EXISTS items_embedding_idx
  ON items USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS items_set_updated_at ON items;
CREATE TRIGGER items_set_updated_at BEFORE UPDATE ON items
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- MCP OAuth one-click onboarding (spec THI-11 rev 2, §3).
-- Dynamic clients (RFC 7591), grants, hashed tokens, hashed authorization codes.
-- All additive and idempotent (expand-only migration); no columns are added to
-- sellers — OAuth state hangs off seller_id FKs and cascades on seller delete.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,            -- 'thgc_...' random; public identifier
  client_name   TEXT,                        -- from DCR, e.g. 'Claude Desktop'; data, not HTML
  client_uri    TEXT,                        -- from DCR; stored as data, never rendered as a link
  redirect_uris TEXT[] NOT NULL,             -- exact-match list; loopback http allowed
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  authorized_at TIMESTAMPTZ                  -- set on first code issuance; NULL + old → sweep
);

CREATE TABLE IF NOT EXISTS oauth_grants (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id   UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  client_id   TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  scope       TEXT NOT NULL DEFAULT 'mcp',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ                    -- family-revocation flag; one row per "Allow" click
);
CREATE INDEX IF NOT EXISTS oauth_grants_seller_idx ON oauth_grants (seller_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS oauth_tokens (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id     UUID NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  token_hash   TEXT UNIQUE NOT NULL,         -- sha256 hex of the full 'thgo_...'/'thgr_...' string
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ                   -- throttled update (>= 10 min granularity)
);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant_idx ON oauth_tokens (grant_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_sweep_idx ON oauth_tokens (kind, expires_at);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash       TEXT PRIMARY KEY,          -- sha256 hex of the full 'thga_...' string
  grant_id        UUID NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  client_id       TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  seller_id       UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  redirect_uri    TEXT NOT NULL,              -- bound at issuance (normalized form)
  code_challenge  TEXT NOT NULL,              -- PKCE S256 digest, bound at issuance
  resource        TEXT,                        -- RFC 8707 audience, bound at issuance when sent
  scope           TEXT NOT NULL DEFAULT 'mcp',
  expires_at      TIMESTAMPTZ NOT NULL,       -- now() + 60s
  consumed_at     TIMESTAMPTZ,                -- single-use flag; replay detection
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Order flow (spec THI-3 rev 2 §3 + rev 3 §11 addendum, THI-10). One item, one
-- seller, one buyer, an explicit 12-state machine (§2 + §11.2), an append-only
-- audit log, and a raw webhook event store backing idempotency + replay (§5.4).
-- All additive and idempotent (expand-only migration).
CREATE TABLE IF NOT EXISTS orders (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id             UUID NOT NULL REFERENCES items(id),
  seller_id           UUID NOT NULL REFERENCES sellers(id),  -- snapshot of item owner at creation
  buyer_id            UUID NOT NULL REFERENCES sellers(id),  -- buyer account; sellers IS the accounts table
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','sold','label_issued','in_transit','delivered',
                                        'disputed','refunding','refunded','payout_pending',
                                        'paid_out','cancelled','completed')),
  payment_mode        TEXT NOT NULL DEFAULT 'stripe'
                      CHECK (payment_mode IN ('stripe','off_platform')),  -- §11.2 (OQ4): off_platform =
                      -- order tracking without platform money; parties settle payment themselves
  price_cents         INTEGER NOT NULL CHECK (price_cents >= 0),  -- snapshot of item price at creation
  shipping_price_cents INTEGER NOT NULL DEFAULT 0
                      CHECK (shipping_price_cents >= 0),  -- §11.4 (OQ5): snapshot of
                      -- items.shipping_price_cents; 0 for pickup or free shipping
  currency            CHAR(3) NOT NULL,
  fulfillment         TEXT NOT NULL CHECK (fulfillment IN ('shipping','pickup')),
  shipping_address    JSONB NOT NULL DEFAULT '{}'::jsonb,   -- PII; zod-validated at ingest (max
                                                            -- lengths, unknown keys rejected — F16);
                                                            -- visible only to order parties (§4.1)
  carrier             TEXT,
  tracking_code       TEXT,
  tracker_id          TEXT UNIQUE,     -- provider tracker id (EasyPost "trk_…" or the active
                                       -- provider's namespaced id, THI-1246) —
                                       -- PRIMARY webhook event-resolution key (F4, §5.2)
  label_url           TEXT,            -- https-only; stored and returned as data, never a link (F16)
  shipping_address_shared_at TIMESTAMPTZ,  -- off_platform only: when the buyer agreed to show the seller
                                           -- this order's address; NULL = not agreed, the seller cannot read it
  checkout_session_id TEXT UNIQUE,
  payment_intent_id   TEXT UNIQUE,
  transfer_id         TEXT,
  refund_id           TEXT,
  payment_deadline    TIMESTAMPTZ,        -- pending expiry
  dispute_deadline    TIMESTAMPTZ,        -- set on delivered
  status_changed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),  -- drives stale-sold / stuck-transit sweeps
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_item_idx   ON orders (item_id);
CREATE INDEX IF NOT EXISTS orders_buyer_idx  ON orders (buyer_id);
CREATE INDEX IF NOT EXISTS orders_seller_idx ON orders (seller_id);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders (status);
-- Webhook event→order resolution fallback + handler performance (F4):
CREATE INDEX IF NOT EXISTS orders_carrier_tracking_idx ON orders (carrier, tracking_code);
-- One live order per item at a time (spec §2.3 transition #1 guard, DB-backed):
CREATE UNIQUE INDEX IF NOT EXISTS one_live_order_per_item
  ON orders (item_id)
  WHERE status IN ('pending','sold','label_issued','in_transit','delivered',
                   'disputed','refunding','payout_pending');

-- Rev 3 expand block (§11.2/§11.4): databases that already carry the PR-1 orders
-- table (CREATE TABLE IF NOT EXISTS skips it) get the new columns and the widened
-- status CHECK here. Idempotent — safe on every replay.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_mode TEXT NOT NULL DEFAULT 'stripe'
                      CHECK (payment_mode IN ('stripe','off_platform'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_price_cents INTEGER NOT NULL DEFAULT 0
                      CHECK (shipping_price_cents >= 0);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_address_shared_at TIMESTAMPTZ;
-- Label purchase (spec docs/specs/label-purchase.md, THI-562 work item 2): the
-- platform-bought EasyPost label snapshot, persisted in the same transaction as
-- transition #5b (sold → label_issued). NULL for every order that reached
-- label_issued via record_tracking — old rows and existing tool outputs are
-- unchanged. bought_at (ISO UTC) is the A2 daily-budget aggregation key.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS label_purchase JSONB;
-- {shipment_id, rate_id, carrier, service, cost_cents, currency, bought_at}
-- D3 buyer-protection fee (spec docs/specs/buyer-protection-fee.md): the single extra line charged to
-- buyers on card-native Stripe orders — round_to_cent(2% × (item + shipping))
-- + €0.40, computed ONCE in src/fees.ts (the only place the constants live)
-- and stored at order creation. 0 = no fee line: off_platform orders, and
-- every order minted before the fee shipped (their real charges carry no fee
-- line, so webhook amount checks and refunds stay exact). Downstream code
-- reads the STORED value, never a recompute — an order's charge composition
-- is frozen at mint time even if the constants later change.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_protection_fee_cents INTEGER NOT NULL DEFAULT 0
  CHECK (buyer_protection_fee_cents >= 0);
-- Order-time address verification (docs/specs/order-address-verification.md):
-- the advisory EasyPost delivery-check outcome, stored once at creation (the
-- createOrder INSERT) and never transition-set. NULL = not_checked: every
-- pre-rollout row, pickups, unset EASYPOST_API_KEY, provider error/timeout,
-- over-cap days — degraded mode is byte-identical to pre-rollout. Any record
-- inside is platform-authored ({status, checked_at} plus the F2-validated
-- suggestion only when the buyer kept a correction) — never the provider's
-- raw response, never error bodies.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_verification JSONB;
-- Buyer-paid shipping (spec docs/specs/buyer-paid-shipping.md, data model): the
-- order-time label quote snapshot. Present only on label-quote-mode orders
-- (Stripe + shippable + EasyPost configured + listing weight + seller default
-- address + live EUR quote under the per-label cap, spec §1); NULL = flat
-- mode and every pre-deploy order, which keep their exact current semantics.
-- destination is the buyer address the quote was computed for — it equals
-- orders.shipping_address at creation and is re-checked at label purchase
-- (spec §5.3). line_refund_id / line_refunded_at are written once, when the
-- labelrefund:{order_id} partial refund fires (spec §6) — the durable
-- settle-awareness state the refund helper reads. No CHECK constraint, same
-- as label_purchase (shape enforced in code where it is read).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS label_quote JSONB;
-- {shipment_id, rate_id, carrier, service, amount_cents, currency,
--  weight_grams, dimensions_mm, origin{...}, destination{...}, quoted_at,
--  line_refund_id?, line_refunded_at?}
-- Transfer-reversal retry state (THI-1611 §A4, THI-1622): the queryable,
-- mutable side of the clawback record (order_events transfer_reversal rows
-- are the append-only audit). Written ONLY by src/reversal.ts
-- (reverseTransferForOrder — single writer); never in the TransitionSet
-- allowlist, never transition-set. NULL = never attempted (every pre-feature
-- row and every order with no reversal attempt). No CHECK constraint, same
-- as label_purchase — the shape is enforced in code where it is read:
-- {status:'failed', attempts:N, last_error, last_attempt_at, escalated?}
-- | {status:'reversed', reversal_id, reversed_at, via:'reversal'|'reconcile'}
-- A 'failed' row IS the tracked platform-balance debt (§6.6 buyer-first):
-- the buyer refund always proceeded; sweep rule 11 retries it bounded.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reversal JSONB;
-- Payout settlement actuals (spec THI-2467 §7 rev e48920e3, PR-1b; Security
-- review THI-2471 APPROVE): what the seller transfer actually moved,
-- persisted in the same UPDATE that writes transfer_id — exactly two
-- writers, src/fulfillment.ts (releaseFunds) and src/orders-sweep.ts
-- (attemptPayout). Same-currency payouts carry the gross base and the order
-- currency; FX settlement (A1, probe THI-2473) carries the derived amount
-- and the balance transaction's settlement currency. NULL for every
-- pre-deploy row and for zero-base orders (THI-1013: no transfer exists).
-- Additive expand-only: no backfill, no read-side change in this PR
-- (get_order surfacing is spec §12.4, a later PR). payout_currency is
-- CHAR(3) to match orders.currency (N1).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout_amount_cents BIGINT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout_currency CHAR(3);
DO $$
BEGIN
  -- Widen the status CHECK with 'completed' (off_platform terminal state, §11.2).
  -- Skipped when the widened constraint is already in place.
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'orders_status_check'
      AND conrelid = 'orders'::regclass
      AND pg_get_constraintdef(oid) NOT LIKE '%completed%'
  ) THEN
    ALTER TABLE orders DROP CONSTRAINT orders_status_check;
    ALTER TABLE orders ADD CONSTRAINT orders_status_check
      CHECK (status IN ('pending','sold','label_issued','in_transit','delivered',
                        'disputed','refunding','refunded','payout_pending',
                        'paid_out','cancelled','completed'));
  END IF;
END $$;

-- Append-only audit log: every transition, correction, webhook application,
-- sweep firing, and operator alert lands here (spec §2.3, §3.2).
CREATE TABLE IF NOT EXISTS order_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type  TEXT NOT NULL,        -- 'transition', 'tracking_corrected', 'carrier_update',
                                    -- 'stripe_event', 'unexpected_payment', 'operator_alert', ...
  from_status TEXT,
  to_status   TEXT,
  actor_type  TEXT NOT NULL CHECK (actor_type IN ('buyer','seller','system','carrier','stripe','admin')),
  actor_id    TEXT,                 -- account id, webhook source, or sweep rule name
  reason      TEXT,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,  -- PII-free by construction (F6): status codes,
                                                    -- timestamps, object ids — never raw provider payloads
  dedupe_key  TEXT UNIQUE,          -- stripe:{event_id}, carrier:{event_id}, sweep:{rule}:{order_id}
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, created_at);

-- Raw webhook event store: UNIQUE (source, external_id) is the idempotency
-- barrier; process_error + processed_at drive reprocessing (spec §5.4, §4.5
-- sweep rule 6). Payloads are REDACTED at ingest (F6) — see spec §3.3.
CREATE TABLE IF NOT EXISTS webhook_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source        TEXT NOT NULL CHECK (source IN ('stripe','carrier')),
  external_id   TEXT NOT NULL,      -- Stripe event id / carrier event id
  payload       JSONB NOT NULL,     -- REDACTED at ingest (F6): event id, normalized status, object ids
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at  TIMESTAMPTZ,
  process_error TEXT,
  UNIQUE (source, external_id)
);

-- Seller payout readiness (spec §3.4, §6.3). Set by the Stripe account.updated
-- webhook when capabilities.transfers = 'active' (known connected accounts only, F5).
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS stripe_account_id TEXT;           -- Express connected account
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS stripe_onboarded_at TIMESTAMPTZ;  -- transfers capability active
-- THI-1625 B-1 (card-only native listings, thi1611 spec §B2/D4): the seller's
-- payout country (ISO 3166-1 alpha-2), persisted from account.updated
-- (account.country) for known connected accounts only — both webhook
-- generations write it via flipSellerOnboarding. NULL for legacy accounts
-- until Stripe delivers their next account event; the orderability gate
-- reads it fail-closed (NULL ⇒ not allowed when an allowlist is set).
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS stripe_account_country CHAR(2);

-- Seller-balance security (THI-2294 seller-balance payout-security columns):
-- additive nullable columns — expand-safe, no backfill, no defaults (O5).
-- SB-3 carries the first two so its endpoints can read both; SB-2 (spec rev 6)
-- adds prev_email and starts WRITING the hold:
-- • last_credential_auth_at (RA1): the time of the last ACTUAL password
--   verification, written only by the credential-verification path in
--   src/auth.ts (never on token validation or cookie refresh). Read by the
--   SB-3 account-session mint gate (§S2): fresh credential auth unlocks the
--   bank-editing component set; it also arms SB-2's email-change step-up
--   clock. NULL ⇒ stale ⇒ reauth_required (fail closed against a stolen
--   long-lived stateless cookie — RA1).
-- • payout_hold_until (O4/F4): 72h payout pause after a bank add/replace.
--   Written only inside SB-2's account.updated bank-diff event transaction
--   (src/notify/seller-security.ts), idempotently — webhook redelivery
--   (deduped) and failed attempts (rolled back) can never extend a running
--   hold (RA4). Read by the SB-3 whole-balance endpoint and the sweep;
--   SB-2's payout path honors it too. NULL ⇒ no active hold.
-- • prev_email (N4): the previous sign-in address, kept when a
--   platform-account email change goes through SB-2's RA1 step-up path;
--   security notices go to BOTH addresses.
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS last_credential_auth_at TIMESTAMPTZ;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS payout_hold_until TIMESTAMPTZ;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS prev_email TEXT;

-- Seller upload quota (THI-110 / docs/security.md §6 H3): per-seller daily
-- count + byte caps for item-image uploads. The upload path upsert-increments
-- atomically on accepted uploads; quota resets naturally per day (no sweep).
CREATE TABLE IF NOT EXISTS seller_upload_quota (
  seller_id UUID NOT NULL,
  day       DATE NOT NULL,
  uploads   INT NOT NULL DEFAULT 0,
  bytes     BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (seller_id, day)
);

-- Seller label quota (spec docs/specs/label-purchase.md): per-seller daily
-- count of platform-bought labels (10/day). Same atomic upsert-increment
-- pattern as seller_upload_quota above; quota resets naturally per UTC day
-- (no sweep). The day is UTC, matching the A2 budget aggregation.
CREATE TABLE IF NOT EXISTS seller_label_quota (
  seller_id UUID NOT NULL REFERENCES sellers(id),
  day       DATE NOT NULL,
  used      INT NOT NULL DEFAULT 0,
  PRIMARY KEY (seller_id, day)
);

-- ---------------------------------------------------------------------------
-- Bring-your-own LLM credentials (spec THI-186 Phase 1 / THI-189 §1).
-- Unlike thg_ seller keys (hash-only, THI-114), the server must PRESENT these
-- secrets to an LLM provider — so they are stored encrypted at rest with
-- AES-256-GCM under a dedicated master key env var (LLM_CREDENTIALS_MASTER_KEY,
-- 32 bytes hex; src/llm-credentials.ts). Ciphertext format 'v1.<base64url(iv|tag|ct)>'
-- with AAD = sellerId:kind so a row swapped between sellers fails GCM auth.
-- key_fingerprint: first 12 hex of HMAC-SHA256(master, key) — display only,
-- never reversible, never a lookup key. kind='api_key' in Phase 1; OAuth
-- access/refresh tokens (THI-187) extend the same table via new kinds —
-- the CHECK is widened then, never narrowed. Exactly one live api_key
-- credential per seller (partial unique index; rotate = upsert-replace).
CREATE TABLE IF NOT EXISTS llm_credentials (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id       UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL DEFAULT 'api_key' CHECK (kind IN ('api_key')),
  label           TEXT NOT NULL DEFAULT '',
  base_url        TEXT,
  model           TEXT NOT NULL,
  ciphertext      TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS llm_credentials_seller_api_key_idx
  ON llm_credentials (seller_id) WHERE kind = 'api_key';

-- THI-193 expand step (tech-spec §4, rev fa3288ff): widen the kind CHECK so
-- the same table carries "Sign in with ChatGPT" OAuth bundles
-- (kind='chatgpt_oauth', src/chatgpt-oauth.ts). Metadata-only widening —
-- every existing api_key row and every kind='api_key' filter in old code is
-- unaffected. Idempotent replay: the constraint always exists by this point
-- (inline CHECK in the CREATE above on fresh databases, a previous apply on
-- existing ones), so DROP+ADD re-runs cleanly. access_expires_at/oauth_sub
-- are NULL for api_key rows (no backfill); the partial unique index keeps
-- exactly one chatgpt_oauth row per seller, same pattern as the api_key one.
ALTER TABLE llm_credentials DROP CONSTRAINT llm_credentials_kind_check;
ALTER TABLE llm_credentials ADD CONSTRAINT llm_credentials_kind_check
  CHECK (kind IN ('api_key', 'chatgpt_oauth'));
ALTER TABLE llm_credentials ADD COLUMN IF NOT EXISTS access_expires_at TIMESTAMPTZ;
ALTER TABLE llm_credentials ADD COLUMN IF NOT EXISTS oauth_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS llm_credentials_seller_chatgpt_oauth_idx
  ON llm_credentials (seller_id) WHERE kind = 'chatgpt_oauth';

-- THI-308 (spec rev 2): photo-gated publishing. New listings default to
-- photo_required = true — they stay pending (hidden from feeds, see the
-- derived visibility predicate in src/items.ts) until the first photo lands.
-- One-time grandfather: every pre-deploy row is backfilled to false so
-- existing zero-photo listings stay live. Expand-only; re-run safe (this file
-- re-executes on every db:migrate — the backfill is NULL-guarded, so later
-- applies are no-ops). Applied as one multi-statement query, i.e. a single
-- implicit transaction: no maintenance window (THI-314 verified).
ALTER TABLE items ADD COLUMN IF NOT EXISTS photo_required BOOLEAN;
UPDATE items SET photo_required = false WHERE photo_required IS NULL;  -- grandfather all pre-existing rows
ALTER TABLE items ALTER COLUMN photo_required SET NOT NULL;
ALTER TABLE items ALTER COLUMN photo_required SET DEFAULT true;

-- ---------------------------------------------------------------------------
-- THI-360 (buyer alerts v1, spec rev 2): saved buyer intent + match records.
-- Additive only — nothing reads these tables until PR 2+ wires the MCP tools
-- and the publish evaluation. Security review THI-380 (APPROVE WITH RIDERS)
-- approved the block as written; R2's quota table is the delete-cycle-proof
-- rider. buyer_intents gets the same set_updated_at() trigger as items.

CREATE TABLE IF NOT EXISTS buyer_intents (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_id         UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  q                TEXT CHECK (char_length(q) BETWEEN 3 AND 400),
  category         TEXT,
  condition        TEXT CHECK (condition IS NULL OR condition IN ('new','like_new','good','fair','poor')),
  min_price_cents  INTEGER CHECK (min_price_cents IS NULL OR min_price_cents >= 0),
  max_price_cents  INTEGER CHECK (max_price_cents IS NULL OR max_price_cents >= 0),
  currency         CHAR(3) NOT NULL DEFAULT 'EUR',
  shipping_tier    TEXT CHECK (shipping_tier IS NULL OR shipping_tier IN ('locker','parcel','bulky','local','unknown')),
  attributes       JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding        vector(1536),
  muted            BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (min_price_cents IS NULL OR max_price_cents IS NULL OR min_price_cents <= max_price_cents)
);
CREATE INDEX IF NOT EXISTS buyer_intents_buyer_idx ON buyer_intents (buyer_id);
CREATE TABLE IF NOT EXISTS intent_matches (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_id  UUID NOT NULL REFERENCES buyer_intents(id) ON DELETE CASCADE,
  buyer_id   UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  item_id    UUID NOT NULL REFERENCES items(id),
  score      REAL NOT NULL DEFAULT 0,
  read_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (intent_id, item_id)
);
CREATE INDEX IF NOT EXISTS intent_matches_buyer_idx ON intent_matches (buyer_id, created_at DESC);
-- R2 (THI-380 rider): per-buyer daily save quota; atomic upsert in src/intents.ts
-- increments only while saves < 50 — delete-cycling cannot reset it.
CREATE TABLE IF NOT EXISTS buyer_intent_quota (
  buyer_id UUID NOT NULL,
  day      DATE NOT NULL,
  saves    INT NOT NULL DEFAULT 0,
  PRIMARY KEY (buyer_id, day)
);
DROP TRIGGER IF EXISTS buyer_intents_set_updated_at ON buyer_intents;
CREATE TRIGGER buyer_intents_set_updated_at BEFORE UPDATE ON buyer_intents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- THI-439 (wanted listings MVP, spec rev 1): public buyer-demand records +
-- seller response links. Additive only — nothing reads these tables until the
-- tools/routes PRs wire them. Same conventions as the THI-360 block above.

CREATE TABLE IF NOT EXISTS wanted_items (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_id          UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  title             TEXT NOT NULL CHECK (char_length(title) BETWEEN 3 AND 200),
  notes             TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 2000),
  category          TEXT NOT NULL DEFAULT 'other',
  condition         TEXT CHECK (condition IS NULL OR condition IN ('new','like_new','good','fair','poor')),
  budget_min_cents  INTEGER CHECK (budget_min_cents IS NULL OR budget_min_cents >= 0),
  budget_max_cents  INTEGER CHECK (budget_max_cents IS NULL OR budget_max_cents >= 0),
  currency          CHAR(3) NOT NULL DEFAULT 'EUR',
  reference_images  TEXT[] NOT NULL DEFAULT '{}',
  embedding         vector(1536),              -- title+notes+category+condition; NULL when embeddings unconfigured
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired')),
  expires_at        TIMESTAMPTZ NOT NULL,      -- created_at + 30d at insert; renew resets to now()+30d
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (budget_min_cents IS NULL OR budget_max_cents IS NULL OR budget_min_cents <= budget_max_cents)
);
CREATE INDEX IF NOT EXISTS wanted_items_feed_idx ON wanted_items (status, category, created_at DESC);
CREATE INDEX IF NOT EXISTS wanted_items_buyer_idx ON wanted_items (buyer_id);

CREATE TABLE IF NOT EXISTS wanted_responses (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wanted_item_id  UUID NOT NULL REFERENCES wanted_items(id) ON DELETE CASCADE,
  seller_id       UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  item_id         UUID NOT NULL REFERENCES items(id),      -- items are soft-deleted only; FK never dangles
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at    TIMESTAMPTZ,                             -- set once, idempotently, at the listing's
                                                            -- first feed-visible transition (photo publish)
  read_at         TIMESTAMPTZ,                             -- buyer read marker (my_wanted mark_read)
  UNIQUE (wanted_item_id, item_id)                          -- replay barrier
);
CREATE INDEX IF NOT EXISTS wanted_responses_wanted_idx ON wanted_responses (wanted_item_id, created_at DESC);
-- unread response counts for my_wanted: partial index on the buyer's scan shape
CREATE INDEX IF NOT EXISTS wanted_responses_unread_idx ON wanted_responses (wanted_item_id)
  WHERE published_at IS NOT NULL AND read_at IS NULL;

-- Per-buyer daily wanted quota: atomic conditional upsert (THI-380 R2 pattern).
-- Expire-cycling wanted_items cannot reset it, unlike a count-at-create cap.
CREATE TABLE IF NOT EXISTS wanted_buyer_quota (
  buyer_id UUID NOT NULL,
  day      DATE NOT NULL,
  creates  INT NOT NULL DEFAULT 0,
  edits    INT NOT NULL DEFAULT 0,
  PRIMARY KEY (buyer_id, day)
);

DROP TRIGGER IF EXISTS wanted_items_set_updated_at ON wanted_items;
CREATE TRIGGER wanted_items_set_updated_at BEFORE UPDATE ON wanted_items
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- THI-567 (order messaging, spec docs/specs/order-messaging.md): party-to-
-- party text messages scoped to one order. Additive only — nothing reads the
-- table until the tools PR wires it. Reads stay available in every order
-- status (history); sends are cut off at terminal statuses by the service,
-- which also derives sender_role from the order row (never client-supplied).
-- Messages are NOT written to order_events — that table is the transition
-- audit log; message rows are their own record (spec: volume discipline).

CREATE TABLE IF NOT EXISTS order_messages (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders(id),
  sender_id   UUID NOT NULL REFERENCES sellers(id),  -- sellers IS the accounts table
  sender_role TEXT NOT NULL CHECK (sender_role IN ('buyer','seller')),  -- denormalized from the order row at insert
  body        TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Keyset pagination on (order_id, created_at) — list_order_messages pages
-- newest-first through one order's thread.
CREATE INDEX IF NOT EXISTS order_messages_order_created_idx
  ON order_messages (order_id, created_at);
-- Per-account abuse review / retention sweeps scan by sender.
CREATE INDEX IF NOT EXISTS order_messages_sender_created_idx
  ON order_messages (sender_id, created_at);

-- Per-party read position for one order's message thread: the newest
-- message the reader has listed (spec docs/specs/order-reads-and-party-names.md).
-- PK (order_id, reader_account_id): one position per reader per order;
-- written only by a party-scoped list, read back only for the viewer —
-- never exposed to the counterparty (no read receipts).
CREATE TABLE IF NOT EXISTS order_reads (
  order_id             UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  reader_account_id    UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  last_read_message_id UUID NOT NULL REFERENCES order_messages(id) ON DELETE CASCADE,
  last_read_at         TIMESTAMPTZ NOT NULL DEFAULT now(),  -- when the marker last advanced
  PRIMARY KEY (order_id, reader_account_id)
);

-- ---------------------------------------------------------------------------
-- THI-760 plan Phase 1 / THI-763 (board-approved plan revision aad0e354):
-- buyer/seller notification core. Two additive tables + a one-row watermark.
-- Derived data only — the fan-out sweep reads the append-only order_events
-- audit log and INSERTs here with ON CONFLICT (dedupe_key) DO NOTHING, so
-- notifications are idempotent/replay-safe by construction and the order
-- state machine (src/orders.ts) is untouched. Payloads are PII-free (F6):
-- ids, titles, amounts, statuses, links — never addresses or counterparty
-- contact data. Nothing reads or writes these tables until the notify sweeps
-- and web routes land (later PRs of the same plan): this deploy is dark.

CREATE TABLE IF NOT EXISTS notifications (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  order_id     UUID REFERENCES orders(id) ON DELETE CASCADE,
  event_type   TEXT NOT NULL,          -- 'buyer.payment_received', 'seller.item_sold', ...
  role         TEXT NOT NULL CHECK (role IN ('buyer','seller')),
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb,  -- PII-free (F6): ids, titles, amounts, statuses
  dedupe_key   TEXT UNIQUE NOT NULL,   -- '{event_type}:{order_events.id}' → fan-out at-most-once
  read_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Unread badge + ?unread=1 listing (partial, plan §2.1).
CREATE INDEX IF NOT EXISTS notifications_recipient_unread_idx
  ON notifications (recipient_id, created_at DESC) WHERE read_at IS NULL;
-- Full per-recipient listing (GET /api/notifications) uses the same key
-- shape without the partial predicate — additive extension of plan §2.1's
-- index list so the read path needs no seq scan on the same query shape.
CREATE INDEX IF NOT EXISTS notifications_recipient_idx
  ON notifications (recipient_id, created_at DESC);

-- Transactional email outbox (plan §2.2). One row per notification that has
-- an email channel (dedupe_key = the notification id): the delivery sweep
-- claims rows with a conditional UPDATE, renders the template, and drives
-- the explicit state machine pending → sent | skipped | pending(retry) |
-- dead (attempts ≥ 8; backoff 1m→2m→…→6h cap). sent/skipped/dead are
-- terminal; the CHECK constraint makes illegal statuses unrepresentable and
-- the guarded UPDATEs make illegal transitions no-ops.
CREATE TABLE IF NOT EXISTS email_outbox (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID REFERENCES notifications(id) ON DELETE CASCADE,
  to_email     TEXT NOT NULL,          -- '' when the account has no address (NULL email)
  subject      TEXT NOT NULL,
  template     TEXT NOT NULL,          -- 'seller.item_sold.v1' (plan §6 key convention)
  locale       TEXT NOT NULL DEFAULT 'en',   -- reserved for later i18n (plan §6)
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb,  -- PII-free template args (F6)
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','sent','skipped','dead')),
  attempts     INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error   TEXT,
  provider_message_id TEXT,
  sent_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  dedupe_key   TEXT UNIQUE NOT NULL    -- '{notification_id}' → one email per notification
);
-- Due-row claim scan (partial, plan §2.2).
CREATE INDEX IF NOT EXISTS email_outbox_due_idx
  ON email_outbox (next_attempt_at) WHERE status = 'pending';
-- Per-recipient hourly send counts (rate cap, plan §4 sweep 2) — additive
-- extension of plan §2.2's index list for the cap's count query.
CREATE INDEX IF NOT EXISTS email_outbox_recipient_sent_idx
  ON email_outbox (to_email, sent_at DESC) WHERE status = 'sent';

-- Fan-out watermark (plan §2.1: "a last_processed watermark"). One row per
-- sweep source; advanced transactionally with the notification INSERTs, so
-- a crash mid-fan-out re-reads the same events and the dedupe keys absorb
-- the replay. last_event_at/last_event_id bracket the processed prefix; the
-- sweep re-reads a small overlap window, so late-committing transactions are
-- picked up and replays stay idempotent (webhook-idempotency lens).
CREATE TABLE IF NOT EXISTS notify_watermarks (
  name          TEXT PRIMARY KEY,     -- 'order-events' (message store sources: plan §7, later)
  last_event_id UUID,
  last_event_at TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Order reviews (spec docs/specs/order-reviews.md). One review per order,
-- ever (UNIQUE order_id): only the buyer of an order whose terminal state
-- left the seller paid and the buyer keeping the item — completed
-- (off_platform) / paid_out (stripe) — may post; eligibility is enforced in
-- src/reviews.ts against those exact terminal states (they have no outgoing
-- transitions, so an order can never leave eligibility after a review).
-- seller_id/buyer_id/item_id are server-side snapshots of the order row
-- (INSERT…SELECT FROM orders JOIN items — never client-supplied), written
-- once at post time: the profile aggregate reads one partial index scan and
-- the display survives item soft-deletion and later edits.
-- buyer_first_name/item_title are display snapshots for the public meta
-- line ("Luca · Nov 2026 · Film camera"): first token of the buyer's
-- display_name (literal 'Buyer' fallback when empty after trim), the item
-- title; both CHECKed to the lengths the public payload renders. status:
-- published | hidden (moderation; hidden rows are invisible to the public
-- list, count and average — the partial index below serves all three).
-- ON DELETE CASCADE everywhere: reviews are attached data, not archives.
-- Sits above `reports` because reports.target_review_id references it
-- (order-reviews spec PR 3).
CREATE TABLE IF NOT EXISTS order_reviews (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  seller_id        UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,  -- snapshot of orders.seller_id
  buyer_id         UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,  -- author; snapshot of orders.buyer_id
  item_id          UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,    -- for the meta line
  rating           SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  text             TEXT CHECK (text IS NULL OR char_length(text) <= 500),
  status           TEXT NOT NULL DEFAULT 'published'
                   CHECK (status IN ('published','hidden')),
  buyer_first_name TEXT NOT NULL CHECK (char_length(buyer_first_name) BETWEEN 1 AND 40),
  item_title       TEXT NOT NULL CHECK (char_length(item_title) BETWEEN 3 AND 200),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),  -- 30-day edit-window anchor; never moved
  edited_at        TIMESTAMPTZ,
  UNIQUE (order_id)                                     -- one review per order, ever
);
-- Public seller profile list + the count/average aggregate: published rows
-- newest-first per seller. Hidden rows are excluded from the index itself.
CREATE INDEX IF NOT EXISTS order_reviews_seller_idx
  ON order_reviews (seller_id, created_at DESC) WHERE status = 'published';

-- Item reports (spec docs/specs/item-reports.md, THI-788 step 2 / THI-617
-- MVP; widened by order-reviews spec PR 3): a signed-in reporter flags one
-- target — an item, or an order review — with a canned cause + required
-- motivation; every row is one board-triage unit. Exactly one target per
-- row (reports_one_target_check); dedupe is durable per target kind: one
-- partial UNIQUE per (reporter, target) — a table-level UNIQUE cannot
-- express "one of two nullable targets" because NULLs are distinct there.
-- State machine: open → resolved | dismissed; v1 only INSERTs (open), the
-- CHECK makes illegal values unrepresentable and no v1 path mutates status.
-- board_issue_ref is the external triage task ref, NULL until the
-- notification seam (THI-788 step 3) creates it after the INSERT commits.
CREATE TABLE IF NOT EXISTS reports (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_account_id UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  target_item_id      UUID REFERENCES items(id) ON DELETE CASCADE,
  target_review_id    UUID REFERENCES order_reviews(id) ON DELETE CASCADE,
  reason              TEXT NOT NULL CHECK (reason IN ('explicit_images','scam_fraud','other')),
  motivation          TEXT NOT NULL CHECK (char_length(motivation) BETWEEN 10 AND 1000),
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  board_issue_ref     TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT reports_one_target_check CHECK (num_nonnulls(target_item_id, target_review_id) = 1)
);

-- Reports widening replay (order-reviews spec PR 3; the items_status_check
-- pattern): databases created before the widening carry target_item_id
-- NOT NULL, no target_review_id, and the two-column table UNIQUE
-- (reporter_account_id, target_item_id). These converge an existing
-- database to the canonical shape above; every step is idempotent and
-- skipped (or a no-op) on fresh and already-widened databases. Expand-only:
-- no destructive step, item reports and their endpoint are unaffected.
-- Runs before the indexes below so the referenced columns exist on legacy
-- databases too.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS target_review_id UUID REFERENCES order_reviews(id) ON DELETE CASCADE;
ALTER TABLE reports ALTER COLUMN target_item_id DROP NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'reports_one_target_check'
      AND conrelid = 'reports'::regclass
  ) THEN
    ALTER TABLE reports ADD CONSTRAINT reports_one_target_check
      CHECK (num_nonnulls(target_item_id, target_review_id) = 1);
  END IF;
END $$;
ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_reporter_account_id_target_item_id_key;

-- One report per reporter per target, ever — partial per kind (see above).
CREATE UNIQUE INDEX IF NOT EXISTS reports_reporter_item_unique
  ON reports (reporter_account_id, target_item_id) WHERE target_item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS reports_reporter_review_unique
  ON reports (reporter_account_id, target_review_id) WHERE target_review_id IS NOT NULL;
-- Triage read path (spec): all reports for a target, newest first.
CREATE INDEX IF NOT EXISTS reports_target_created_idx
  ON reports (target_item_id, created_at);
CREATE INDEX IF NOT EXISTS reports_review_created_idx
  ON reports (target_review_id, created_at);

-- Report-moderation spec PR 3: resolution metadata (additive, nullable,
-- replay-idempotent). A report leaving 'open' carries when and (for
-- moderation actions) which action resolved it: 'suspended' | 'deleted'
-- set by the admin suspend/takedown side effect in the same transaction as
-- the item status change. Dismissed rows keep resolution_action NULL —
-- the moderator's optional note rides dismiss_note (route-capped 500;
-- PII-free discipline: stored, never emailed). No backfill: existing rows
-- are history. No destructive step; old code ignores the extra columns.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS resolution_action TEXT;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS dismiss_note TEXT;

-- Review-notify backfill state (spec docs/specs/item-reports.md §backfill;
-- the email_outbox delivery-sweep pattern applied to reports): NULL-ref
-- misses get bounded retry with attempts + exponential backoff; permanent
-- failures dead-letter visibly. Success is NOT a status here —
-- board_issue_ref NOT NULL is the success marker, and the claim path
-- filters ref IS NULL, so the off-path initial notify and the sweep share
-- one success representation. review_notify_status covers only the retry
-- lifecycle of not-yet-delivered rows: 'pending' (retryable) | 'dead'
-- (attempts exhausted — terminal) | 'skipped' (terminal without exhausting
-- attempts: stale past the max-age window, or a conflict answer; the
-- reason rides review_notify_last_error with 'skipped:'/'conflict:'
-- prefixes). Expand-only and idempotent: fresh databases get these from the
-- ALTERs right after CREATE TABLE; the 10-minute next-attempt default is a
-- grace window that keeps the sweep from racing the in-flight off-path
-- initial notify right after COMMIT, and backfills pre-existing NULL rows
-- to "due 10 minutes after migration" (now() is transaction-stable, so one
-- ALTER timestamps every existing row identically).
ALTER TABLE reports ADD COLUMN IF NOT EXISTS review_notify_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS review_notify_next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '10 minutes';
ALTER TABLE reports ADD COLUMN IF NOT EXISTS review_notify_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE reports ADD COLUMN IF NOT EXISTS review_notify_last_error TEXT;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'reports_review_notify_status_check'
      AND conrelid = 'reports'::regclass
  ) THEN
    ALTER TABLE reports ADD CONSTRAINT reports_review_notify_status_check
      CHECK (review_notify_status IN ('pending','dead','skipped'));
  END IF;
END $$;
-- Claim path only: due rows among open, undelivered, still-retryable
-- reports (spec §backfill sweep mechanics).
CREATE INDEX IF NOT EXISTS reports_review_backfill_due_idx
  ON reports (review_notify_next_attempt_at)
  WHERE board_issue_ref IS NULL AND status = 'open' AND review_notify_status = 'pending';

-- Saved shipping addresses (spec docs/specs/saved-addresses.md, rollout
-- step 1). One store per account (the sellers table holds buyers and
-- sellers alike): at most 10 rows per account — enforced in
-- src/addresses.ts with a race-safe single-statement INSERT…SELECT —
-- owner-only reads, hard delete, and ON DELETE CASCADE so account deletion
-- (when it exists) removes them. Orders keep their own snapshot in
-- orders.shipping_address: an edit here never rewrites a past order.
-- PII minimization (docs/security.md): no address content ever reaches
-- logs, security events, emails or notifications — ids and statuses only.
-- `verification` is the advisory EasyPost result (rollout step 4): status
-- verified | suggested | unverified | not_checked, default not_checked; the
-- CHECK makes illegal statuses unrepresentable, and the raw provider
-- response is never stored. `country` is ISO 3166-1 alpha-2, validated in
-- code (src/countries.ts) — CHAR(2) is only the shape, not the check.
CREATE TABLE IF NOT EXISTS account_addresses (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  label         TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),  -- "Home", "Work"
  name          TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  line1         TEXT NOT NULL CHECK (char_length(line1) BETWEEN 1 AND 200),
  line2         TEXT CHECK (line2 IS NULL OR char_length(line2) <= 200),
  city          TEXT NOT NULL CHECK (char_length(city) BETWEEN 1 AND 80),
  postal_code   TEXT NOT NULL CHECK (char_length(postal_code) BETWEEN 1 AND 20),
  country       CHAR(2) NOT NULL,
  is_default    BOOLEAN NOT NULL DEFAULT false,
  verification  JSONB NOT NULL DEFAULT '{"status":"not_checked"}'::jsonb
                CHECK (verification->>'status' IN ('verified','suggested','unverified','not_checked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ
);
-- Owner listing (list_addresses summary + the web settings screen).
CREATE INDEX IF NOT EXISTS account_addresses_account_idx
  ON account_addresses (account_id, created_at);
-- At most one default per account. Setting a default clears the previous
-- one in the same transaction (src/addresses.ts, review note N5) so the
-- partial unique index can never reject a legal write with a 500.
CREATE UNIQUE INDEX IF NOT EXISTS account_addresses_one_default
  ON account_addresses (account_id) WHERE is_default;

-- Persistent assistant chat history per signed-in account. One continuous
-- conversation per account, capped to the latest 80 rows on write and wiped
-- by DELETE /api/chat/history ("New chat"). Anonymous chats stay client-side
-- in sessionStorage. Confirmation tokens are never stored here.
CREATE TABLE IF NOT EXISTS chat_messages (
  id          BIGSERIAL PRIMARY KEY,
  seller_id   UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content     TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 8000),
  tools       TEXT[] NOT NULL DEFAULT '{}',
  suggestions TEXT[] NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_messages_seller_id_idx
  ON chat_messages (seller_id, id DESC);

-- Inventory sync & auto-delist engine (THI-3122 spec §4; rollout PR 1 — dark:
-- nothing reads or writes these tables until the engine PRs land behind
-- SYNC_ENABLED=false and ops onboards the first shop). Expand-only: `items` is
-- never ALTERed — availability is a side table with its own fail-closed state
-- machine (live → verify → delisted → relisted), so the marketplace `status`
-- enum and every MCP payload shape stay untouched. All guards are local-column
-- and FK-consistent (the THI-3146 defect class — CHECKs contradicting FK
-- reality — is regression-tested in tests/availability-schema.test.ts).

-- Per-item availability state. Signal reasons: out_of_stock | qty_zero
-- (tier 1), deleted_feed | sitemap_missing (tier 2), http_404 | http_410 |
-- sold_out_marker | schema_oos (tier 3). One SIGNAL hides the item from all
-- public/agent reads (verify); a second signal or the 72 h staleness TTL
-- (verify_since) makes it delisted; an OK or reappearance relists. Rows only
-- exist after the first check — no row means "never synced", not hidden.
-- ERRORs (network/5xx/robots/blocked) never touch this table: a shop outage
-- must not mass-delist a catalog (SIGNAL vs ERROR split, spec §3.1).
CREATE TABLE IF NOT EXISTS item_availability (
  item_id         UUID PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'live'
                  CHECK (status IN ('live','verify','delisted')),
  last_checked_at TIMESTAMPTZ,
  verify_since    TIMESTAMPTZ,
  signal_count    INT  NOT NULL DEFAULT 0 CHECK (signal_count BETWEEN 0 AND 2),
  last_signal     TEXT CHECK (last_signal IN ('out_of_stock','qty_zero','deleted_feed',
                    'sitemap_missing','http_404','http_410','sold_out_marker','schema_oos')),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Explicit state machine; illegal transitions are unrepresentable.
  CHECK (status <> 'verify' OR verify_since IS NOT NULL),
  CHECK (status <> 'verify' OR signal_count >= 1),
  CHECK (status = 'live' OR signal_count >= 1),
  CHECK (status <> 'delisted' OR signal_count = 2 OR last_signal IS NOT NULL), -- TTL path keeps its one signal
  CHECK (signal_count = 0 OR last_signal IS NOT NULL)
);
-- TTL sweep scan: verify rows past their staleness deadline (spec §3.3 tick 1).
CREATE INDEX IF NOT EXISTS item_availability_verify_ttl_idx
  ON item_availability (verify_since) WHERE status = 'verify';

-- Per-shop sync runtime state (due-queue + health). The tier/cadence/URL
-- *config* stays in sellers.profile.shop.sync (JSONB, ops-written at
-- onboarding — never seller-writable); this table is engine-owned scheduling
-- state plus the config snapshot the health endpoint reads. jitter_bps is the
-- per-shop stable ±20 % cadence offset drawn at row creation (randomized
-- offsets without per-run clumping, spec §3.3). 'suspended' after
-- SYNC_SUSPEND_AFTER_ERRORS consecutive errored runs (health-visible, no item
-- state change); 'disabled' is ops' off switch.
CREATE TABLE IF NOT EXISTS shop_sync_state (
  seller_id          UUID PRIMARY KEY REFERENCES sellers(id) ON DELETE CASCADE,
  tier               INT NOT NULL CHECK (tier IN (1,2,3)),
  cadence_minutes    INT NOT NULL CHECK (cadence_minutes BETWEEN 30 AND 1440),
  jitter_bps         INT NOT NULL DEFAULT 0 CHECK (jitter_bps BETWEEN -2000 AND 2000),
  next_check_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','suspended','disabled')),
  consecutive_errors INT NOT NULL DEFAULT 0,
  last_success_at    TIMESTAMPTZ,
  last_run_at        TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shop_sync_state_due_idx
  ON shop_sync_state (next_check_at) WHERE status = 'active';

-- One row per shop run: the SLA + run-history record (per-shop ≤6 h tier 1 /
-- ≤24 h tiers 2–3 targets; GET /api/admin/sync/health and the P2 report read
-- these). outcome stays NULL while a run is in flight. details is fixed-shape
-- engine bookkeeping (counts, truncated fetch outcomes) capped at 4 KB — never
-- request data, never credential-bearing URLs (redacted at the source).
CREATE TABLE IF NOT EXISTS sync_runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id     UUID REFERENCES sellers(id) ON DELETE SET NULL,
  tier          INT CHECK (tier IN (1,2,3)),
  trigger       TEXT NOT NULL CHECK (trigger IN ('scheduled','click_404','manual')),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  outcome       TEXT CHECK (outcome IN ('ok','partial','error')),  -- NULL while running
  items_checked INT NOT NULL DEFAULT 0,
  signals       INT NOT NULL DEFAULT 0,
  transitions   INT NOT NULL DEFAULT 0,
  errors        INT NOT NULL DEFAULT 0,
  details       JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS sync_runs_seller_started_idx
  ON sync_runs (seller_id, started_at DESC);

-- Transition audit log ("all transitions logged", spec done-when): one row per
-- real transition (from ≠ to; OK no-ops and ERRORs are not transitions). The
-- CHECKs encode the machine: delist must pass through verify (one signal hides,
-- a second confirms), delisted can only return to live via reappearance or the
-- admin manual_reset rollback, and reappearance/ttl/manual_reset cannot mint a
-- verify row. ON DELETE SET NULL keeps history readable after an item, shop or
-- run row is deleted (audit outlives the referenced row).
CREATE TABLE IF NOT EXISTS availability_events (
  id            BIGSERIAL PRIMARY KEY,
  item_id       UUID REFERENCES items(id) ON DELETE SET NULL,
  seller_id     UUID REFERENCES sellers(id) ON DELETE SET NULL,
  run_id        UUID REFERENCES sync_runs(id) ON DELETE SET NULL,
  from_status   TEXT NOT NULL CHECK (from_status IN ('live','verify','delisted')),
  to_status     TEXT NOT NULL CHECK (to_status IN ('live','verify','delisted')),
  reason        TEXT NOT NULL CHECK (reason IN ('out_of_stock','qty_zero','deleted_feed',
                  'sitemap_missing','http_404','http_410','sold_out_marker','schema_oos',
                  'ttl_expired','reappearance','manual_reset')),
  signal_detail JSONB NOT NULL DEFAULT '{}'::jsonb,  -- fixed shape (http status, feed name), ≤1 KB
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_status <> to_status),
  CHECK (to_status <> 'live'    OR reason IN ('reappearance','manual_reset')),
  CHECK (to_status <> 'verify'  OR reason NOT IN ('reappearance','ttl_expired','manual_reset')),
  CHECK (to_status <> 'delisted' OR reason <> 'reappearance'),
  CHECK (from_status <> 'live' OR to_status <> 'delisted')  -- delist must pass through verify
);
CREATE INDEX IF NOT EXISTS availability_events_item_ts_idx ON availability_events (item_id, ts DESC);
CREATE INDEX IF NOT EXISTS availability_events_seller_ts_idx ON availability_events (seller_id, ts DESC);
-- Click-out tracking & attribution event store (spec THI-3117 v2 §3.3;
-- rollout step 1 — dark table until the core-routes PR wires producers).
-- One pseudonymous row per tracked event: query (a search via MCP tool or
-- the web /browse; carries no item_id), impression (item-detail page
-- render), click_out (successful /go/{itemId} redirect) and click_out_404
-- (a /go click that failed closed). Privacy contract (docs/metrics.md):
-- UUIDs, timestamps, counts and the fixed reason enum only — no IPs, no
-- user agents, no query text, no free-form content (`details` is built from
-- per-type fixed shapes in src/tracking-events.ts).
-- Per-type state machine (explicit — illegal states rejected, not
-- undefined; Security verdict THI-3146): query rows carry no item_id;
-- impression and click_out rows must carry one; click_out_404 item_id is
-- nullable — NULL for item_malformed_id/item_missing (the FK forces NULL:
-- no items row exists or the input isn't a UUID), NOT NULL for
-- item_not_live/no_external_url/external_url_invalid. A blanket
-- `item_id IS NOT NULL` guard (spec v1) made the first two classes
-- permanently unloggable. reason is the fixed enum on click_out_404 rows
-- and NULL everywhere else (three-valued logic: `reason IN (...)` alone
-- cannot reject NULL — NULL IN (...) is NULL and CHECK passes on NULL — so
-- the 404-needs-reason side is an explicit IS NOT NULL guard; spec v2.1).
-- query_id self-references the query row that produced the event (the
-- emitter inserts the query row first and uses its id; read paths validate
-- the type — a plain FK keeps the schema simple). The sync engine (P7)
-- consumes click_out_404 via a documented watermark query (spec §3.5) to
-- force availability re-checks; item_malformed_id/shop_not_onboarded are
-- deliberately outside that contract (not availability signals).
-- FK behavior (spec v2.1): item_id is ON DELETE CASCADE — event rows are
-- attached data (repo convention: 'reviews are attached data, not
-- archives'): a click/impression row for a hard-purged item has nothing
-- left to attribute or re-check, CASCADE is the only behavior consistent
-- with the impression/click_out NOT NULL guards (SET NULL fires the CHECK
-- on the updated row → the DELETE itself fails) and with the existing
-- sellers→items ON DELETE CASCADE (account deletion must not 500 on a
-- RESTRICT), and it keeps the guards verbatim. Query rows and
-- malformed/missing-id 404 rows carry no item_id and survive the purge.
-- In product, items are never row-deleted except via that account-deletion
-- cascade (moderation soft-deletes, src/routes.ts). seller_id keeps ON
-- DELETE SET NULL (no guard touches it — seller rows unlink without
-- losing their rows).
CREATE TABLE IF NOT EXISTS tracking_events (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type      TEXT NOT NULL CHECK (type IN ('query','impression','click_out','click_out_404')),
  ts        TIMESTAMPTZ NOT NULL DEFAULT now(),
  item_id   UUID REFERENCES items(id) ON DELETE CASCADE,
  seller_id UUID REFERENCES sellers(id) ON DELETE SET NULL,
  query_id  UUID REFERENCES tracking_events(id) ON DELETE SET NULL,
  channel   TEXT NOT NULL DEFAULT 'web' CHECK (channel IN ('web','mcp','api')),
  reason    TEXT,                                -- click_out_404 only
  details   JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Note: `reason IN (...)` alone cannot reject NULL (three-valued logic —
  -- NULL IN (...) is NULL and CHECK passes on NULL), so the 404-needs-reason
  -- side is split into an explicit IS NOT NULL guard (spec v2.1).
  CONSTRAINT tracking_events_reason_enum_check CHECK (type <> 'click_out_404' OR reason IN
    ('item_malformed_id','item_missing','item_not_live',
     'shop_not_onboarded','no_external_url','external_url_invalid')),
  CONSTRAINT tracking_events_reason_required_check CHECK (type <> 'click_out_404' OR reason IS NOT NULL),
  CONSTRAINT tracking_events_reason_null_check CHECK (type = 'click_out_404' OR reason IS NULL),
  CONSTRAINT tracking_events_query_no_item_check CHECK (type <> 'query' OR item_id IS NULL),
  CONSTRAINT tracking_events_click_item_check CHECK (type NOT IN ('impression','click_out') OR item_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS tracking_events_ts_idx        ON tracking_events (ts DESC);
CREATE INDEX IF NOT EXISTS tracking_events_type_ts_idx   ON tracking_events (type, ts DESC);
CREATE INDEX IF NOT EXISTS tracking_events_seller_ts_idx ON tracking_events (seller_id, ts DESC);
CREATE INDEX IF NOT EXISTS tracking_events_item_ts_idx   ON tracking_events (item_id, ts DESC);
CREATE INDEX IF NOT EXISTS tracking_events_query_idx     ON tracking_events (query_id);
