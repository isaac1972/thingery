// The /mcp route with the method-aware 401 gate (spec THI-11 §2.10).
//
// Extracted from index.ts so the gate is mounted identically in production
// and in the HTTP integration tests. Auth policy lives ONLY here: public
// reads stay anonymous (Thingery principle), but an OAuth-capable host only
// starts the browser flow when the server answers 401 — so anonymous calls
// to PROTECTED_TOOLS (and present-but-invalid credentials) get a proper
// RFC 6750 + RFC 9728 Bearer challenge instead of a silent downgrade or a
// confusing tool-level error.
//
// THI-614: the same routes serve the optional ?profile= param — absent/
// "full" registers every tool (canonical /mcp, unchanged), "directory"
// registers only the DIRECTORY_PROFILE_TOOLS subset for the Claude
// Connectors Directory listing, and any other value fails closed with 400
// BEFORE auth or body handling. The 401 gate, rate limits, caps, and OAuth
// below apply identically in both profiles.

import express, { type Request, type Response, type Router } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { authenticateRequest } from "./auth.js";
import { buildServer } from "./server.js";
import { issuerFromRequest } from "./oauth.js";
import { logSecurityEvent } from "./security-events.js";
import { PROTECTED_TOOLS, parseToolProfile } from "./tools.js";
import type { RateLimiter } from "./rate-limit.js";

/** Single body cap for every /mcp request (spec §2.10c, F4): the tool being
 * called is unknowable before parsing, and a ~6.7 MB base64 body for a 5 MB
 * image is the largest legitimate request. */
export const MCP_MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Anonymous cutoff (F4 DoS tightening): no legitimate anonymous request is
 * ever this large (large bodies are protected-tool calls, which 401 anyway),
 * so anonymous callers never make us pay the parse cost on a big payload. */
export const MCP_ANON_MAX_BYTES = 256 * 1024;

function bearerChallenge(issuer: string, invalidToken: boolean): string {
  const meta = `resource_metadata="${issuer}/.well-known/oauth-protected-resource"`;
  return invalidToken ? `Bearer error="invalid_token", ${meta}` : `Bearer ${meta}`;
}

function unauthorized(res: Response, issuer: string, invalidToken: boolean): void {
  res
    .status(401)
    .set("WWW-Authenticate", bearerChallenge(issuer, invalidToken))
    .json({ error: invalidToken ? "invalid_token" : "authentication required" });
}

/** Buffers the raw body up to `cap` bytes; responds 413 and returns null above it. */
async function readBodyWithCap(req: Request, res: Response, cap: number): Promise<Buffer | null> {
  const tooLarge = (): null => {
    res.status(413).json({ error: "payload too large", limit_bytes: cap });
    return null;
  };
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > cap) return tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > cap) return tooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Whether a parsed JSON-RPC payload (single or batch) calls a protected tool. */
export function jsonRpcRequiresSeller(body: unknown): boolean {
  const one = (msg: unknown): boolean => {
    if (typeof msg !== "object" || msg === null) return false;
    const m = msg as { method?: unknown; params?: { name?: unknown } | null };
    return (
      m.method === "tools/call" &&
      typeof m.params === "object" &&
      m.params !== null &&
      typeof m.params.name === "string" &&
      PROTECTED_TOOLS.has(m.params.name)
    );
  };
  return Array.isArray(body) ? body.some(one) : one(body);
}

// ---------------------------------------------------------------------------
// THI-371 funnel instrumentation (spec §3, docs/metrics.md). One structured
// JSON line per tools/call message at dispatch time, mirroring the security
// event shape (ts/type + fixed slugs — Docker/Caddy capture is the ship path,
// no new infra). The weekly metrics script derives install → first call →
// repeat from these lines. Discipline, same as security-events.ts: never log
// secrets, tokens or payloads; `tool` is logged only when it is a known tool
// name (client-controlled strings never reach the log raw — unknown names
// collapse to the fixed "_unknown" slug). sellerId is the resolved seller
// UUID (same field security events already log) or null for anonymous calls.

/** The 16 registered MCP tool names — the only `tool` values ever logged.
 *  Drift-checked against live registration in tests/tool-call-events.test.ts
 *  (the tool-annotations test pattern), so a new tool cannot silently lose
 *  its funnel line. */
export const TOOL_NAMES: ReadonlySet<string> = new Set([
  "describe_category",
  "create_listing",
  "search_items",
  "get_item",
  "my_listings",
  "update_listing",
  "add_item_image",
  "get_payout_setup",
  // THI-2294 SB-8 (seller-balance spec §S8): read-only balance snapshot.
  // Flag-conditional — registered only on SELLER_MANUAL_PAYOUTS deployments
 // (FLAG_CONDITIONAL_TOOLS in tools.ts); still funnel-logged when present.
  "get_seller_balance",
  "create_order",
  "get_order",
  "share_shipping_address",
  "my_orders",
  "cancel_order",
  "record_tracking",
  "buy_shipping_label",
  "confirm_payment",
  "confirm_receipt",
  "open_dispute",
  // Buyer-paid shipping (spec docs/specs/buyer-paid-shipping.md §9, PR 5):
  // the pre-checkout estimate joins the funnel events.
  "quote_shipping",
  "release_funds",
  // THI-567: order messaging tools join the funnel events.
  "send_order_message",
  "list_order_messages",
  // THI-780: notification inbox read joins the funnel events.
  "list_notifications",
  // Buyer-alert intent tools (THI-360 spec rev 2, PR 2) — counted in the
  // funnel events instead of falling into the _unknown bucket.
  "save_intent",
  "my_intents",
  "update_intent",
  "delete_intent",
  // THI-360 spec rev 2 PR 4: the buyer's match inbox joins the funnel.
  "my_matches",
  // THI-439 (B4, PR 3): the seller-side wanted response loop.
  "respond_to_wanted",
  // Public reads of the wanted board.
  "search_wanted",
  "get_wanted",
  // THI-814 (P1-2 draft_listing extraction): joins the funnel set — the
  // extraction spend is measurable per call like every other tool.
  "draft_listing",
  // THI-816 (P1-4 format_listing): joins the funnel set — owner-scoped read
  // tool, counted like every other tool call.
  "format_listing",
  // THI-923: public seller summary (item-page seller card).
  "get_seller_summary",
  // THI-941 (order reviews PR 2): public seller reviews read.
  "get_seller_reviews",
  // The buyer side of the wanted board.
  "create_wanted",
  "my_wanted",
  "update_wanted",
  "expire_wanted",
  "renew_wanted",
  // Saved addresses (spec docs/specs/saved-addresses.md, step 2): the
  // account address book joins the funnel events.
  "list_addresses",
  "save_address",
  "delete_address",
  // First-party session-only account settings (SESSION_ONLY_TOOLS).
  "list_connected_apps",
  "revoke_connected_app",
  "get_api_key_info",
]);

/** Credential kind from the Authorization header prefix — mirrors the token
 *  dispatch in authenticateRequest (thg_ API key / thgo_ OAuth / thgs_ login
 *  session). Read-only prefix check only; no auth logic lives here. */
export function credentialKind(authorization: string | undefined): "api_key" | "oauth" | "session" | "none" {
  if (authorization?.startsWith("Bearer thg_")) return "api_key";
  if (authorization?.startsWith("Bearer thgo_")) return "oauth";
  if (authorization?.startsWith("Bearer thgs_")) return "session";
  return "none";
}

/** Emit one `tool_call` JSON line per tools/call message in a parsed
 *  JSON-RPC body (single or batch). Measures dispatch, not success: a call
 *  is counted when the request passes the gates and reaches the transport.
 *  Requests rejected earlier (429, 401, 413, parse error) never log — they
 *  executed nothing. Pure stdout side effect; safe to call on any body. */
export function logToolCallEvents(
  parsed: unknown,
  credential: "api_key" | "oauth" | "session" | "none",
  sellerId: string | null,
): void {
  const one = (msg: unknown): string | null => {
    if (typeof msg !== "object" || msg === null) return null;
    const m = msg as { method?: unknown; params?: { name?: unknown } | null };
    if (m.method !== "tools/call") return null;
    const name = typeof m.params?.name === "string" ? m.params.name : "";
    return TOOL_NAMES.has(name) ? name : "_unknown";
  };
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  for (const message of messages) {
    const tool = one(message);
    if (tool === null) continue;
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), type: "tool_call", tool, credential, sellerId }),
    );
  }
}

export interface McpLimiters {
  authedLimiter: RateLimiter;
  anonLimiter: RateLimiter;
}

/** Mounts POST/GET/DELETE /mcp. Must run before any body-parsing middleware. */
export function mcpRoutes(limiters: McpLimiters): Router {
  const router = express.Router();

  router.post("/mcp", async (req, res) => {
    // Fail securely (THI-27 review): every await in this handler can reject —
    // authenticateRequest on a DB outage, the raw-request async iteration on a
    // client abort mid-upload. Express 4 does NOT forward async rejections to
    // an error handler, and Node >= 15 crashes the process on unhandled
    // rejections — one aborted socket or one Postgres blip would otherwise
    // take down the whole service. Unexpected failures degrade to 503
    // (retry-later), never a silent anonymous downgrade and never a crash.
    try {
      // THI-614: resolve ?profile= first and fail closed — an unknown value is
      // a misconfigured directory/registry URL, and 400 is loud where a
      // silent full-set fallback would be a policy violation (money tools
      // leaking into a directory listing). Checked before auth so garbage
      // URLs cost nothing (no DB roundtrip, no body read).
      const profile = parseToolProfile(req.query.profile);
      if (profile === null) {
        res.status(400).json({
          error: `unknown profile '${String(req.query.profile)}'`,
          supported_profiles: ["full", "directory"],
          hint: "omit ?profile= for the full tool surface, or use ?profile=directory",
        });
        return;
      }

      const auth = await authenticateRequest(req);

      // Rate limits first (§2.12): same buckets as today; the limiter key is the
      // resolved seller, so OAuth-authed requests land in the authed bucket.
      const limiter = auth.seller ? limiters.authedLimiter : limiters.anonLimiter;
      const limitKey = auth.seller ? `key:${auth.seller.id}` : `ip:${req.ip ?? "unknown"}`;
      if (!limiter.allow(limitKey)) {
        // THI-112 (H4.2): 429s on the MCP surface are security events — a
        // flood here is the primary abuse signal this deployment has.
        logSecurityEvent({ type: "rate_limit", route: "/mcp" }, { sellerId: auth.seller?.id, ip: req.ip ?? "unknown" });
        res.status(429).json({ error: "rate limited", retry_after_ms: 60_000 });
        return;
      }

      // §2.10b: a presented-but-invalid credential (unknown thg_ key,
      // expired/revoked/unknown thgo_ token, unrecognized format) fails 401 with
      // a challenge — never a silent downgrade to anonymous. A host whose token
      // expired must be TOLD so it can refresh.
      if (auth.failure === "invalid_token") {
        unauthorized(res, issuerFromRequest(req), true);
        return;
      }

      // §2.10c + F4: one 8 MB cap, buffer once, parse once, then hand the
      // parsed body to the transport (handleRequest's documented pre-parsed
      // body parameter — no stream replay, no double-consume).
      const raw = await readBodyWithCap(req, res, MCP_MAX_BODY_BYTES);
      if (raw === null) return;

      // Anonymous + large (F4): no legitimate anonymous request is ever this
      // large (large bodies are protected-tool calls, which 401 anyway) —
      // reject BEFORE paying the 8 MB JSON.parse cost, and un-parsed.
      if (!auth.seller && raw.length > MCP_ANON_MAX_BYTES) {
        unauthorized(res, issuerFromRequest(req), false);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        // Unparseable → the same parse error the transport itself would return.
        res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }

      if (!auth.seller && jsonRpcRequiresSeller(parsed)) {
        // No credentials presented → plain challenge (no error code) so the
        // host starts OAuth discovery / the browser onboarding flow.
        unauthorized(res, issuerFromRequest(req), false);
        return;
      }

      // THI-371 §3: count this dispatch for the activation funnel (one line
      // per tools/call message, incl. anonymous public reads). Placed after
      // every gate so only requests the transport actually handles log.
      const credential = credentialKind(req.headers.authorization);
      logToolCallEvents(parsed, credential, auth.seller?.id ?? null);

      try {
        // credentialKind mirrors authenticateRequest's prefix dispatch, so with
        // a resolved seller, "session" means the thgs_ path authenticated it.
        const server = buildServer(
          { seller: auth.seller, credential: auth.seller ? credential : "none" },
          profile,
        );
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          transport.close();
          server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, parsed);
      } catch (e) {
        if (!res.headersSent) {
          res.status(500).json({ error: `MCP handling failed: ${(e as Error).message}` });
        } else {
          res.destroy();
        }
      }
    } catch (e) {
      if (!res.headersSent) {
        res.status(503).json({ error: "temporarily unavailable" });
      } else {
        // Response already started (e.g. SSE stream) and the request died —
        // nothing safe to append; drop the connection.
        res.destroy();
      }
      if (!(e instanceof Error && (e.message === "aborted" || (e as Error & { code?: string }).code === "ECONNRESET"))) {
        console.error("mcp-gate: request failed:", e);
      }
    }
  });

  // Stateless HTTP transport: only POST is supported.
  router.get("/mcp", (_req, res) => {
    res.status(405).json({ error: "Method not allowed. Use POST with JSON-RPC. Stateles HTTP transport." });
  });
  router.delete("/mcp", (_req, res) => {
    res.status(405).json({ error: "Method not allowed. Stateless HTTP transport." });
  });

  return router;
}
