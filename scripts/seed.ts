import { pool } from "../src/db.js";
import { apiKeyHash, apiKeyPrefix, newApiKey } from "../src/auth.js";
import { screenDisplayName } from "../src/contact-scrub.js";
import { createItem } from "../src/items.js";

// THI-3481 R2: the exported unscreened display_name write path
// (createSeller) is deleted from src/auth.ts — the only remaining app
// write paths screen the name (signup screens in src/routes.ts before
// createAccount; regenerating keys never touches display_name). The seed
// keeps its demo insert but obeys the same invariant: screen before
// insert, fail loudly rather than become a bypass.
const DEMO_SELLER_NAME = "Demo Seller";
if (screenDisplayName(DEMO_SELLER_NAME)) {
  throw new Error(`seed display name "${DEMO_SELLER_NAME}" trips contact screening`);
}

const key = process.env.DEMO_SELLER_KEY || newApiKey();
const { rows } = await pool.query<{ id: string; display_name: string }>(
  // THI-158 contract: hash-only insert — the plaintext column is gone.
  `INSERT INTO sellers (api_key_hash, api_key_prefix, api_key_created_at, display_name)
   VALUES ($1, $2, now(), $3) RETURNING id, display_name`,
  [apiKeyHash(key), apiKeyPrefix(key), DEMO_SELLER_NAME],
);
const seller = rows[0];

const seedItems = [
  {
    title: "Nike Air Max 90, size 43, barely worn",
    description: "White/grey colorway, worn about 10 times. Minor scuff on left toe, soles clean. Original box included.",
    category: "sneakers",
    condition: "like_new",
    brand: "Nike",
    price_cents: 8500,
    location: "Milan, IT",
    weight_grams: 1200,
    dimensions_mm: "330x230x130",
    shipping_tier: "locker",
    images: [],
    attributes: { size_eu: 43, colorway: "white/grey", has_original_box: true },
  },
  {
    title: "Fjällräven Kånken backpack, 20L, red",
    description: "Classic Kånken in faded red. Zipper runs smooth, one small repair stitch on the strap. Great daily driver.",
    category: "sports",
    condition: "good",
    brand: "Fjällräven",
    price_cents: 4000,
    location: "Berlin, DE",
    weight_grams: 350,
    dimensions_mm: "380x270x170",
    shipping_tier: "locker",
    images: [],
    attributes: { sport: "outdoor", color: "red", volume_liters: 20 },
  },
  {
    title: "Sony A6400 body + 16-50mm kit lens",
    description: "Shutter count ~12k. Screen protector since day one. Includes box, charger, one battery. Sensor clean.",
    category: "electronics",
    condition: "good",
    brand: "Sony",
    price_cents: 52000,
    location: "Barcelona, ES",
    weight_grams: 720,
    dimensions_mm: "200x130x90",
    shipping_tier: "parcel",
    images: [],
    attributes: { model: "A6400", warranty_months: 0, shutter_count: 12000, includes_kit_lens: true },
  },
];

for (const item of seedItems) {
  await createItem({ seller_id: seller.id, currency: "EUR", ...item });
}

console.log(`Seeded ${seedItems.length} items for seller "${seller.display_name}".`);
console.log(`API key: ${key}`);
console.log("Use it as: Authorization: Bearer <key>");
await pool.end();
