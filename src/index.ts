#!/usr/bin/env node
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildServer } from "./server.js";
import { sellerFromApiKey } from "./auth.js";
import { mcpRoutes } from "./mcp-gate.js";
import { asyncHandler, mountOauthRoutes } from "./oauth.js";
import { startOauthSweepTimer } from "./oauth-sweep.js";
import { startIntentSweepTimer } from "./intent-sweep.js";
import { startWantedSweepTimer } from "./wanted-sweep.js";
import { startBalanceSweepTimer } from "./balance-sweep.js";
import { startSyncScheduler } from "./sync/scheduler.js";
import { RateLimiter } from "./rate-limit.js";
import { pool } from "./db.js";
import { mountApiRoutes } from "./routes.js";
import { mountBodyParsers } from "./body-parsers.js";
import { mountOpenaiAppsChallenge } from "./openai-apps-challenge.js";
import { stripeWebhookRouter, stripeV2WebhookRouter } from "./webhooks-stripe.js";
import { carrierWebhookRouter } from "./webhooks-carrier.js";
import { resendWebhookRouter } from "./webhooks-resend.js";
import { logConfigBootReport, notifyConfig, orderFlowConfig } from "./config.js";
import { startSweepScheduler } from "./orders-sweep.js";
import { startNotifyFanoutTimer } from "./notify/fanout.js";
import { startNotifyDeliveryTimer } from "./notify/delivery.js";
import { startNotifyDigestTimer } from "./notify/digest.js";
import { startReportReviewBackfillTimer } from "./report-review-backfill.js";
import { buildMailer } from "./mailer.js";
import { statsHandler } from "./stats.js";
import { homeSearchHandler } from "./home-search.js";
import { goRedirect, goRateLimit } from "./go-redirect.js";
import {
  itemPage,
  orderPageRateLimit,
  orderReturnPage,
  payoutSetupReturnPage,
  rootRedirect,
  wantedDetailPage,
  websiteErrorMiddleware,
} from "./web-pages.js";
import { wantedDemandHandler } from "./wanted-feed.js";
import { uploadsDir } from "./images.js";
import { llmsTxtHandler } from "./llms-txt.js";
import { securityHeaders } from "./security-headers.js";
import { installProcessSafetyNet } from "./process-safety.js";
import { VERSION, COMMIT, BUILD_TIME } from "./version.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? 3000);

// THI-54: last-resort process-level net, active in both transports. Every
// mounted surface converts its own async faults into responses (see
// src/process-safety.ts); this catches whatever they cannot reach — an
// unwrapped future route, a background sweep timer, anything outside
// request handling. Log loudly, keep serving: Node >= 15 would otherwise
// terminate the process on the first stray rejection.
installProcessSafetyNet();

/**
 * Two ways to run Thingery:
 *   TRANSPORT=http   (default) — express server: /mcp (Streamable HTTP), website, healthz
 *   TRANSPORT=stdio  — local MCP server over stdin/stdout, for `npx thingery` and
 *                     MCP clients that spawn servers (Claude Desktop, etc.).
 *                     Seller auth in stdio mode comes from the THINGERY_API_KEY env var.
 */
async function runStdio(): Promise<void> {
  const apiKey = process.env.THINGERY_API_KEY;
  const seller = apiKey ? await sellerFromApiKey(apiKey).catch(() => null) : null;
  if (apiKey && !seller) {
    console.error("Warning: THINGERY_API_KEY set but not found in the database — write tools disabled.");
  }
  const server = buildServer({ seller });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Thingery MCP server running on stdio (${seller ? `seller: ${seller.display_name}` : "read-only"})`);
}

function runHttp(): void {
  // Authenticated sellers get a generous bucket; anonymous callers a smaller one.
  const authedLimiter = new RateLimiter(120, 60_000);
  const anonLimiter = new RateLimiter(30, 60_000);

  const app = express();

  // Baseline security headers on every response, before any route (upstream #9).
  app.disable("x-powered-by");
  app.use(securityHeaders);

  // F1 (spec THI-11 §4.1, hard prerequisite for every per-IP limit): Caddy is
  // the single trusted proxy hop. Without this, req.ip is always the Caddy
  // container address and all per-IP buckets collapse into global ones.
  // Side effects (intended): the anon /mcp and /api/signup buckets become
  // truly per-IP. Self-hosters exposing the app directly are unaffected —
  // req.ip stays the socket peer. Client-injected XFF entries are ignored
  // (only the trusted hop's appended entry counts); regression-tested.
  app.set("trust proxy", 1);

  // /mcp with the method-aware 401 gate (spec THI-11 §2.10): dual-token
  // auth (thg_ API key | thgo_ OAuth token), 401 challenge for anonymous
  // protected-tool calls and present-but-invalid credentials, one 8 MB body
  // cap, parsed body handed to the transport. Mounts before any
  // body-parsing middleware — the gate consumes the raw stream itself.
  app.use(mcpRoutes({ authedLimiter, anonLimiter }));

  // Stripe webhook (spec THI-3 §4.3): raw-body mount BEFORE the global JSON
  // parser — signatures are computed over raw bytes. Fail-closed 503 stub
  // until STRIPE_WEBHOOK_SECRET is set (F1); see config boot report.
  const cfg = logConfigBootReport();
  app.use(stripeWebhookRouter(cfg));

  // Accounts v2 event destination (THI-1681): same raw-body-before-JSON
  // constraint; fail-closed 503 stub until STRIPE_EVENT_DESTINATION_SECRET
  // is set (config boot report). v2 capability events never arrive on the
  // v1 endpoints — this is the payout-ready path for v2 seller accounts.
  app.use(stripeV2WebhookRouter(cfg));

  // Carrier webhook (spec THI-3 §4.3/§5): same raw-body-before-JSON
  // constraint; fail-closed 503 stub until the selected shipping provider's
  // webhook secret (e.g. EASYPOST_WEBHOOK_SECRET) is set.
  app.use(carrierWebhookRouter(cfg));

  // Resend bounce webhook (THI-760 plan Phase 2 / THI-780): raw-body HMAC,
  // fail-closed 503 stub until RESEND_WEBHOOK_SECRET is set — bounce →
  // email_bounced_at + pending-outbox suppression (delivery sweep gates the
  // rest). Config knob lives in notifyConfig, not OrderFlowConfig.
  app.use(resendWebhookRouter());

  // Browser API (accounts + chat). /mcp above consumes the raw body stream,
  // so the JSON parsers start here and never touch MCP traffic.
  // THI-1197: mountBodyParsers adds the scoped 8 MiB parser for the
  // draft-listing photo route BEFORE the global 256kb parser (one shared
  // mount list for prod + HTTP tests — the drift that hid THI-1196 F1).
  mountBodyParsers(app);
  mountOauthRoutes(app); // OAuth discovery + DCR (spec THI-11 §4.1) — after the JSON parser, like /api
  // /api router + its app-level terminal JSON error middleware (spec THI-58
  // PR-1): mount position unchanged, right where the router sat before.
  mountApiRoutes(app);

  // OpenAI plugin directory domain verification (THI-296 AC1): bare-token
  // route, 503 while the env token is unset. See src/openai-apps-challenge.ts
  // for the behavior + security notes.
  mountOpenaiAppsChallenge(app);

  // THI-54: /healthz has its own try/catch (DB fault → 503), but every
  // async handler on the app is wrapped uniformly — the wrapper is a no-op
  // for handlers that never reject.
  app.get("/healthz", asyncHandler(async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      // commit/buildTime are baked in at build time (see src/version.ts);
      // "unknown" when the deployment didn't pass build args. Deliberately
      // minimal: no paths, env, or host info (THI-68).
      res.json({ ok: true, service: "thingery", version: VERSION, commit: COMMIT, buildTime: BUILD_TIME });
    } catch {
      res.status(503).json({ ok: false, db: "unreachable" });
    }
  }));

  // THI-54: page handlers are async — wrapped so a handler bug rejecting
  // after an await reaches the terminal error middleware below instead of
  // becoming an unhandled rejection (hung response, dead process on
  // Node >= 15). Healthy paths are unchanged; each page keeps its own
  // fail-secure .catch() degrade behavior.
  // THI-3117 (spec §3.2): /go/{itemId} referral redirect — app-root mount on
  // the /stats.json + /search.json precedent (website asset routing, not an
  // API surface change), registered BEFORE the static fallback so it wins
  // over public/; Caddy already falls unmapped paths through to this app, so
  // no proxy change. Fail-closed: unparseable id, non-live item, seller
  // without profile.shop, missing/invalid deep link → click_out_404 event +
  // 404. Success appends attribution params (parsed-origin equality with
  // profile.shop.url — never a raw string compare) and 302s, never cached.
  app.get("/go/:itemId", goRateLimit, asyncHandler(goRedirect));

  // THI-311: public platform-usage counters for the homepage strip
  // (/stats.json). Website asset, not an API surface change — mounted at the
  // app root like /healthz, outside the protected src/routes.ts router.
  // TTL-cached aggregate counts; see src/stats.ts for the definitions.
  app.get("/stats.json", asyncHandler(statsHandler));

  // THI-389: homepage "Try it right now" demo — read-only JSON search over
  // the same feed choke point as /browse (searchItems). Website asset, not
  // an API surface change — mounted at the app root like /stats.json,
  // outside the protected src/routes.ts router. See src/home-search.ts.
  app.get("/search.json", asyncHandler(homeSearchHandler));

  // The public website (landing, browse, wanted board, chat, legal pages)
  // lives in the private web app. This server keeps only what self-hosters
  // need: the account page at "/", and the pages MCP tools and Stripe link to.
  app.get("/", rootRedirect);
  app.get("/item/:id", asyncHandler(itemPage));
  // THI-441 (spec THI-439 §6): wanted detail page — MCP wanted tools return
  // /wanted/<id> links. demand.json is a read-only website asset consumed by
  // the account page demand strip — mounted at the app root on the
  // /stats.json + /search.json precedent (THI-389), outside the protected
  // src/routes.ts router. The literal path registers before /wanted/:id.
  app.get("/wanted/demand.json", asyncHandler(wantedDemandHandler));
  app.get("/wanted/:id", asyncHandler(wantedDetailPage));
  // Order return pages (spec THI-3 §4.3 F15). The literal payout-setup route
  // must be registered before the :id pattern to not be captured as an id.
  app.get("/order/payout-setup", asyncHandler(payoutSetupReturnPage));
  // THI-1616: per-IP limiter in front of the page (spec docs/specs/order-page-rate-limit.md)
  // — caps the DB read + Stripe retrieve each pending-stripe hit costs.
  app.get("/order/:id", orderPageRateLimit, asyncHandler(orderReturnPage));

  // Uploaded item images (files under UPLOADS_DIR, served at /img/...)
  app.use("/img", express.static(uploadsDir(), { maxAge: "30d", immutable: true }));

  // Account page, its scripts and assets + discovery files (llms.txt,
  // robots.txt, .well-known/). GH #588 (THI-3419): serve-static's default
  // dotfiles policy drops dot-directory segments, which 404'd the agent
  // manifest at /.well-known/agents.json on the hosted service. "allow" is
  // the correct semantics for this tree: public/ is repo-committed and its
  // only dotfile content is .well-known/ (inventory-pinned in
  // tests/website-static-dotfiles.test.ts, together with serving behavior
  // and this wiring).
  const publicDir = path.resolve(__dirname, "..", "public");
  // THI-2294 SB-10 (§S7): /llms.txt is served from one of two repo variants,
  // selected at request time by SELLER_MANUAL_PAYOUTS — see src/llms-txt.ts.
  // The route registers before the static mount so it owns the path; the
  // variant files themselves stay servable statics for byte-parity tests.
  app.get("/llms.txt", llmsTxtHandler);
  app.use(express.static(publicDir, { extensions: ["html"], dotfiles: "allow" }));

  // THI-54: terminal error middleware for the website surface, mounted last.
  // Errors from every earlier surface that its own middleware passed through
  // (non-/api, non-oauth paths — the pages, /healthz, /img and static files)
  // land here: logged server-side, generic 500 HTML to the client.
  app.use(websiteErrorMiddleware);

  app.listen(PORT, () => {
    // OAuth retention sweeps (spec THI-11 §4.5): boot run + hourly, unref'd.
    startOauthSweepTimer();
    // Intent match retention (THI-360 §3.4): read > 30 d, any > 180 d —
    // boot run + daily, unref'd.
    startIntentSweepTimer();
    // Wanted expiry + retention (THI-439 §3.2/§3.3): past-due actives flip
    // expired (boot + hourly), expired rows purge at 180 d (boot + daily).
    startWantedSweepTimer();
    // Order deadline sweeps + webhook reprocessing (spec THI-3 §4.5):
    // boot run + every SWEEP_INTERVAL_MINUTES (10 default), unref'd.
    startSweepScheduler(orderFlowConfig());
    // Notification fan-out (THI-760 plan Phase 1 / THI-763): order_events →
    // notifications + email outbox, watermark-driven; boot run + every
    // NOTIFY_SWEEP_INTERVAL_MINUTES (1 default), unref'd.
    startNotifyFanoutTimer();
    // Delivery sweep: walks email_outbox pending→sent|skipped|dead. Claims
    // nothing while NOTIFY_EMAIL_ENABLED=false (dark deploy — THI-760 §4).
    startNotifyDeliveryTimer(notifyConfig(), buildMailer());
    // Review-notify backfill (spec docs/specs/item-reports.md §backfill):
    // bounded retry for open reports with NULL board_issue_ref — attempts,
    // backoff, dead-letter, staleness cutoff. Claims nothing while the
    // triage seam is disabled (URL/token unset).
    startReportReviewBackfillTimer();
    // Digest sweep (THI-780 PR 2): opt-in daily/weekly digests planned as
    // account-less outbox rows; hourly scan, dedupe key enforces at-most-once
    // per recipient per period.
    startNotifyDigestTimer(notifyConfig());
    // Holding-limit auto-transfer sweep (THI-2294 §S4/SB-6): boot run +
    // daily, unref'd. Self-gating: inert unless SELLER_MANUAL_PAYOUTS is on,
    // F5 boot validation passed, and Stripe is configured (O5 — flag-off
    // deployments keep byte-identical behavior).
    startBalanceSweepTimer();
    // Inventory sync + auto-delist engine (THI-3122 §3.3): enrollment + due
    // shop runs + verify-TTL sweep + click-404 hook, every SYNC_TICK_MINUTES
    // (5 default), unref'd. Dark unless SYNC_ENABLED=true (spec §6 rollout).
    startSyncScheduler();
    console.log(`Thingery MCP server listening on http://localhost:${PORT}`);
    console.log(`  MCP endpoint:     http://localhost:${PORT}/mcp`);
    console.log(`  Health check:     http://localhost:${PORT}/healthz`);
    console.log(`  Embeddings:       ${process.env.EMBED_API_KEY ? "configured (keyword fallback if the provider fails)" : "keyword-only mode"}`);
  });
}

if (process.env.TRANSPORT === "stdio") {
  await runStdio();
} else {
  runHttp();
}
