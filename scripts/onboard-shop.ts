// onboard-shop.ts — P1 referral onboarding for shops (THI-3117 spec §3.1).
//
// P1 has no self-serve shop onboarding: ops flips a seller into a referral
// shop with this script. It validates the shop url's ORIGIN-ONLY shape
// (https://host[:port], no path/query/hash/userinfo — the same parser /go
// gates clicks with) and only then writes `profile.shop`:
//   { "shop": { "url": "https://shop.example", "name": "Shop Example" } }
// Presence of profile.shop IS the referral opt-in; removing the key with
// --off is the off-switch.
//
// --no-badge (THI-3120): stores badge:false inside profile.shop — the shop's
// provenance stays textual (title suffix + disclaimer on thingery.dev) and
// item payloads carry seller_image_badge:false, so any agent-rendered image
// badge honors the choice. Default onboarding leaves the key absent
// (= badge allowed). --off removes the whole shop key; --no-badge only flips
// the badge.
//
// Usage:
//   tsx scripts/onboard-shop.ts [--no-badge] <sellerId> <https-origin> [shopName]
//   tsx scripts/onboard-shop.ts --off <sellerId>
//
// Fails loudly on a malformed url — never writes a profile /go would reject.

import { pool } from "../src/db.js";
import { shopOriginOf } from "../src/go-redirect.js";

const args = process.argv.slice(2);
const off = args[0] === "--off";
const noBadge = !off && (args[0] === "--no-badge" || args[1] === "--no-badge");
const positional = args.filter((a) => a !== "--off" && a !== "--no-badge");
const [sellerId, shopUrl, shopName] = off
  ? [positional[0]]
  : [positional[0], positional[1], positional[2]];

if (!sellerId || (!off && !shopUrl)) {
  console.error("Usage: tsx scripts/onboard-shop.ts [--no-badge] <sellerId> <https-origin> [shopName] | --off <sellerId>");
  process.exit(2);
}

const owned = await pool.query(
  "SELECT id, display_name FROM sellers WHERE id = $1",
  [sellerId],
);
if (owned.rowCount === 0) {
  console.error(`No seller with id ${sellerId}.`);
  await pool.end();
  process.exit(1);
}

if (off) {
  await pool.query(
    `UPDATE sellers SET profile = profile - 'shop' WHERE id = $1`,
    [sellerId],
  );
  console.log(`Referral opt-in removed for "${owned.rows[0].display_name}" (${sellerId}).`);
  await pool.end();
  process.exit(0);
}

const origin = shopOriginOf(shopUrl as string);
if (origin === null) {
  console.error(
    "Invalid shop url: must be an https origin only (https://host[:port], no path, query, fragment or userinfo). Nothing written.",
  );
  await pool.end();
  process.exit(1);
}

// Integrity preview: active items already carrying an external_url that does
// NOT match this origin would 404 (fail closed) on click. Report, don't block.
const mismatched = await pool.query(
  `SELECT count(*)::int AS n FROM items
    WHERE seller_id = $1 AND status = 'active'
      AND attributes->>'external_url' IS NOT NULL`,
  [sellerId],
);
const profile = {
  shop: {
    url: origin,
    ...(shopName ? { name: shopName } : {}),
    ...(noBadge ? { badge: false } : {}),
  },
};
await pool.query(
  `UPDATE sellers
      SET profile = jsonb_set(COALESCE(profile, '{}'::jsonb), '{shop}', $2::jsonb, true)
    WHERE id = $1`,
  [sellerId, JSON.stringify(profile.shop)],
);
console.log(`Referral shop onboarded: "${owned.rows[0].display_name}" (${sellerId}) → ${origin}${noBadge ? " (badge opted out: text-only provenance)" : ""}`);
console.log(`Items with an external_url (origins are re-checked per click): ${mismatched.rows[0].n}`);
await pool.end();
