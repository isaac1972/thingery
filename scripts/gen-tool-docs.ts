// Generates the MCP tool reference pages of the docs site (docs-site/tools/*.mdx) from the
// live tool registry, so the published reference cannot drift from src/tools.ts.
// tests/tool-docs.test.ts fails when the committed pages differ from this output.
//
//   npm run docs:tools

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { PROTECTED_TOOLS, registerTools } from "../src/tools.js";

type Annotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
};

type ToolConfig = {
  title: string;
  description: string;
  annotations: Annotations;
  inputSchema?: Record<string, z.ZodType>;
};

type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  description?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
  format?: string;
};

type ToolPage = {
  slug: string;
  title: string;
  description: string;
  intro: string;
  tools: string[];
};

export const TOOL_PAGES: ToolPage[] = [
  {
    slug: "listings",
    title: "Listings and search",
    description: "Find items, read the category schema, and publish and manage listings.",
    intro:
      "Search and item reads are public. Publishing needs an account, and a listing stays hidden " +
      "until it has at least one photo. draft_listing turns a photo or one-line description into " +
      "a proposal you review before publishing — it never creates anything.\n\n" +
      "**Provenance fields (referral listings)** — some listings are referral listings: the shop " +
      "sells on its own site and Thingery sends buyers there. For these, results carry provenance " +
      "fields so agents can be honest about who sells what:\n\n" +
      "| Field | Type | Meaning |\n" +
      "| --- | --- | --- |\n" +
      "| `seller_name` | string | The external referral shop's name. On item payloads `seller_*` means the referral shop — not the Thingery seller account used elsewhere. |\n" +
      "| `seller_url` | string | The shop's https origin (scheme + host only). The same URL `/go/{itemId}` redirects to, with attribution. |\n" +
      "| `seller_image_badge` | boolean | Always present on referral listings (unlike the other fields, which appear only when meaningful): `true` = an image badge like \"Buy on shop.example\" is welcome; `false` = the shop opted out — keep provenance textual. |\n" +
      "| `availability_status` | `\"live\" \\| \"verify\" \\| \"delisted\"` | Present only once the availability checker has actually looked: `live` = the shop page answered OK; `verify` = one failure signal, re-checking; `delisted` = confirmed gone (or 72 h without a good answer). |\n" +
      "| `availability_last_checked` | string (ISO 8601) | When that check ran. Never fabricated — both availability fields are absent until a check exists. |\n\n" +
      "First-party listings (sold directly on Thingery) carry none of these fields, so absence " +
      "means \"no referral, no availability data\" — not missing data.",
    tools: [
      "search_items",
      "get_item",
      "get_seller_summary",
      "get_seller_reviews",
      "describe_category",
      "draft_listing",
      "create_listing",
      "add_item_image",
      "my_listings",
      "update_listing",
      "format_listing",
    ],
  },
  {
    slug: "orders",
    title: "Orders",
    description: "Place an order, pay, ship, confirm delivery, and handle disputes.",
    intro:
      "Every order tool needs an account, and only the two parties of an order can see it. " +
      "See [Orders](/guides/orders) for the states and deadlines. " +
      "create_order is rate-limited per account (10 per hour) to protect the carrier quote path — " +
      "over the limit it refuses with code `rate_limited` and no order is created; the budget self-heals within the hour.",
    tools: [
      "create_order",
      "quote_shipping",
      "get_order",
      "my_orders",
      "cancel_order",
      "get_payout_setup",
      "get_seller_balance",
      "confirm_payment",
      "share_shipping_address",
      "record_tracking",
      "buy_shipping_label",
      "confirm_receipt",
      "open_dispute",
      "release_funds",
      "send_order_message",
      "list_order_messages",
    ],
  },
  {
    slug: "notifications",
    title: "Notifications",
    description: "Read the account's notification inbox (order events, account notices).",
    intro:
      "Agents read the notification inbox to see what happened on their account — " +
      "sales, deadlines, account changes. Same data as the notification center on " +
      "thingery.dev; only the caller's own notifications are ever returned.",
    tools: [
      "list_notifications",
    ],
  },
  {
    slug: "addresses",
    title: "Saved addresses",
    description: "Save shipping addresses once and reuse them on every order.",
    intro:
      "An account keeps up to 10 saved shipping addresses. The tool surface only ever returns a " +
      "summary — label, city, country and verification status; the recipient name, street and " +
      "postal code stay on the server and are copied into the order when the address is used.",
    tools: ["list_addresses", "save_address", "delete_address"],
  },
  {
    slug: "alerts",
    title: "Buyer alerts",
    description: "Save what a buyer is looking for and read new matching listings.",
    intro:
      "A saved search (an intent) collects new listings that match it. The buyer's agent reads them " +
      "with `my_matches`; nothing is emailed.",
    tools: ["save_intent", "my_intents", "update_intent", "delete_intent", "my_matches"],
  },
  {
    slug: "wanted",
    title: "Wanted board",
    description: "Buyers post what they want; sellers answer with real listings.",
    intro:
      "The [wanted board](https://thingery.dev/wanted) is public to read. Posting, editing and " +
      "answering need an account.",
    tools: [
      "search_wanted",
      "get_wanted",
      "create_wanted",
      "my_wanted",
      "update_wanted",
      "expire_wanted",
      "renew_wanted",
      "respond_to_wanted",
    ],
  },
];

export function collectTools(): Map<string, ToolConfig> {
  const tools = new Map<string, ToolConfig>();
  registerTools(
    {
      registerTool(name: string, config: ToolConfig) {
        tools.set(name, config);
      },
    },
    { seller: null },
  );
  return tools;
}

/**
 * THI-2294 SB-9 (seller-balance spec §S7/§S8): the registry is deployment-flag
 * selected (SELLER_MANUAL_PAYOUTS), and the docs must be truthful for both
 * modes at any commit — static pages cannot flag-select at runtime. This
 * collects the registry as a flag-on deployment would register it (orderFlowConfig
 * re-reads env per call, so a scoped env override is enough; restore afterwards
 * so the process env is never left mutated).
 */
export function collectToolsManualPayouts(): Map<string, ToolConfig> {
  const key = "SELLER_MANUAL_PAYOUTS";
  const prev = process.env[key];
  process.env[key] = "1";
  try {
    return collectTools();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

/** Plain text from the registry must not be read as JSX. */
function escapeMdx(text: string): string {
  return text
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\s*\n\s*/g, " ");
}

/** The type label, which is a JSX attribute value, so it never carries quotes. */
function describeType(schema: JsonSchema): string {
  if (schema.anyOf) return [...new Set(schema.anyOf.map(describeType))].join(" | ");
  if (schema.enum) return schema.enum.every((value) => typeof value === "string") ? "string" : "enum";
  if (schema.type === "array") return `${schema.items ? describeType(schema.items) : "any"}[]`;
  if (Array.isArray(schema.type)) return schema.type.join(" | ");
  return schema.type ?? "any";
}

function describeLimits(schema: JsonSchema): string[] {
  const limits: string[] = [];
  if (schema.enum) {
    limits.push(`One of ${schema.enum.map((value) => `\`${String(value)}\``).join(", ")}`);
  }
  // z.number().int() reports the safe-integer range, which tells a reader nothing.
  const maximum = schema.maximum === Number.MAX_SAFE_INTEGER ? undefined : schema.maximum;
  if (schema.minimum !== undefined && maximum !== undefined) {
    limits.push(`From ${schema.minimum} to ${maximum}`);
  } else if (maximum !== undefined) {
    limits.push(`At most ${maximum}`);
  } else if (schema.minimum !== undefined && schema.minimum !== 0) {
    limits.push(`At least ${schema.minimum}`);
  }
  if (schema.maxLength !== undefined && schema.maxLength === schema.minLength) {
    limits.push(`Exactly ${schema.maxLength} characters`);
  } else if (schema.maxLength !== undefined) {
    limits.push(`Up to ${schema.maxLength} characters`);
  }
  if (schema.maxItems !== undefined) limits.push(`Up to ${schema.maxItems} items`);
  if (schema.default !== undefined) limits.push(`Default \`${JSON.stringify(schema.default)}\``);
  return limits;
}

function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function renderField(name: string, property: JsonSchema, isRequired: boolean, indent: string): string[] {
  // Limits carry their own code spans, so only the registry's prose is escaped.
  const notes = [
    ...(property.description ? [escapeMdx(property.description)] : []),
    ...describeLimits(property),
  ]
    .map(asSentence)
    .join(" ");
  const attributes = `body="${name}" type="${describeType(property)}"${isRequired ? " required" : ""}`;
  const lines = [`${indent}<ParamField ${attributes}>`];
  if (notes) lines.push(`${indent}  ${notes}`);
  if (property.type === "object" && property.properties) {
    lines.push(
      `${indent}  <Expandable title="fields">`,
      ...renderFields(property.properties, property.required ?? [], `${indent}    `),
      `${indent}  </Expandable>`,
    );
  }
  lines.push(`${indent}</ParamField>`);
  return lines;
}

function renderFields(properties: Record<string, JsonSchema>, required: string[], indent = ""): string[] {
  return Object.entries(properties).flatMap(([name, property]) =>
    renderField(name, property, required.includes(name), indent),
  );
}

function renderParameters(inputSchema: ToolConfig["inputSchema"]): string {
  if (!inputSchema || Object.keys(inputSchema).length === 0) return "No parameters.";

  const schema = z.toJSONSchema(z.object(inputSchema), { io: "input", unrepresentable: "any" }) as JsonSchema;
  return ["**Parameters**", "", ...renderFields(schema.properties ?? {}, schema.required ?? [])].join("\n");
}

function renderTool(name: string, tool: ToolConfig, modeNote?: string, requiresAccount = false): string {
  // THI-2294 SB-9/§S8 FLAG_CONDITIONAL carve, mirrored from src/tools.ts: the
  // flag-conditional get_seller_balance requires seller auth but is
  // deliberately NOT in PROTECTED_TOOLS (that pin requires unconditional
  // registration). Flag-on-only tools therefore render as "Needs an account".
  const access = PROTECTED_TOOLS.has(name) || requiresAccount ? "Needs an account" : "Public";
  const effect = tool.annotations.readOnlyHint
    ? "Read-only"
    : tool.annotations.destructiveHint
      ? "Writes, cannot be undone"
      : "Writes";
  const lines = [
    `## \`${name}\``,
    "",
    `**${escapeMdx(tool.title)}** · ${access} · ${effect}`,
    "",
    escapeMdx(tool.description),
  ];
  if (modeNote) lines.push("", `> ${escapeMdx(modeNote)}`);
  lines.push("", renderParameters(tool.inputSchema));
  return lines.join("\n");
}

const MANUAL_PAYOUTS_LABEL = "deployments with manual payouts (`SELLER_MANUAL_PAYOUTS=1`)";
const MANUAL_PAYOUTS_ONLY_NOTE =
  `This tool exists only on ${MANUAL_PAYOUTS_LABEL}; on other deployments it is not offered at all.`;

/** Both mode registries: the committed pages must be truthful for each deployment mode. */
export function renderToolPages(
  tools = collectTools(),
  toolsManualPayouts = collectToolsManualPayouts(),
): Map<string, string> {
  const pages = new Map<string, string>();
  for (const page of TOOL_PAGES) {
    const sections = page.tools.map((name) => {
      const tool = tools.get(name);
      const flaggedTool = toolsManualPayouts.get(name);
      if (!tool && !flaggedTool) throw new Error(`docs lists ${name}, which is not a registered tool`);
      // Flag-on only (get_seller_balance): documented with the explicit mode note.
      if (!tool) return renderTool(name, flaggedTool!, MANUAL_PAYOUTS_ONLY_NOTE, true);
      // Registered in both modes with a flag-selected description (get_payout_setup):
      // show this deployment's (flag-off) text, then the flag-on text as a mode note,
      // so the static page is truthful for self-hosters in either mode.
      if (flaggedTool && flaggedTool.description !== tool.description) {
        return renderTool(
          name,
          tool,
          `On ${MANUAL_PAYOUTS_LABEL} this tool behaves differently — its description there reads: ${flaggedTool.description}`,
        );
      }
      return renderTool(name, tool);
    });
    pages.set(
      `docs-site/tools/${page.slug}.mdx`,
      [
        "---",
        `title: "${page.title}"`,
        `description: "${page.description}"`,
        "---",
        "",
        "{/* Generated by scripts/gen-tool-docs.ts from src/tools.ts. Do not edit; run npm run docs:tools. */}",
        "",
        page.intro,
        "",
        sections.join("\n\n"),
        "",
      ].join("\n"),
    );
  }
  return pages;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [path, content] of renderToolPages()) {
    writeFileSync(new URL(`../${path}`, import.meta.url), content);
    console.log(`wrote ${path}`);
  }
}
