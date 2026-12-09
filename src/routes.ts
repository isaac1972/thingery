// HTTP API for the browser pages: account signup/login and the chat endpoint.
// Mounted after the raw-body /mcp route; express.json() applies from here on.

import {
  DISPUTE_QUEUE_CAP,
  REPORT_QUEUE_CAP,
  renderDisputePane,
  renderInbox,
  renderLogin,
  renderReportPane,
  type AdminQueue,
  type DisputeEvent,
  type DisputeMessage,
  type DisputeSummary,
  type QueueFilter,
  type ReportSummary,
} from "./admin-views.js";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import {
  accountByEmail,
  authenticatePassword,
  createAccount,
  EMAIL_VERIFICATION_TOKEN_RE,
  EMAIL_VERIFICATION_TTL_S,
  emailVerificationTokenHash,
  issueEmailVerification,
  regenerateApiKey,
  sellerFromSession,
  sellerFromSessionBearer,
  hasFreshCredentialAuth,
  markCredentialAuth,
  sessionCookieOptions,
  signSession,
  SESSION_SECRET,
  verifyEmailToken,
  SESSION_COOKIE,
  type SignupRow,
} from "./auth.js";
import { sendMail, type MailMessage } from "./mailer.js";
import { screenDisplayName, DISPLAY_NAME_CONTACT_MESSAGE } from "./contact-scrub.js";
import { renderEmailVerification } from "./notify/templates.js";
import { parseNotificationPrefs, sanitizePrefsUpdate } from "./notify/prefs.js";
import { verifyDigestUnsubscribeToken } from "./notify/digest.js";
import { planAccountNotification } from "./notify/items.js";
import { subjectSafe } from "./notify/templates.js";
import { chatTurn, chatConfigured, resolveReplyLocale, LOCALE_TAG_RE, type ChatMessage } from "./chat.js";
import { appendChatTurn, clearChatHistory, loadChatHistory } from "./chat-history.js";
import { chatLimits, dailyTokenBudget } from "./chat-limits.js";
import {
  draftListing,
  draftListingRequestSchema,
  ExtractionError,
  extractionSellerLimiter,
} from "./extraction.js";
import {
  buildQueryDetails,
  MAX_MATCHED_IDS,
  trackEvent,
  type TrackingEventType,
} from "./tracking-events.js";
import {
  CHATGPT_PLAN_USAGE_SCOPE,
  chatgptOauthEnabled,
  deleteChatgptConnection,
  getChatgptConnection,
  getChatgptRefreshToken,
  upsertChatgptConnection,
} from "./chatgpt-oauth.js";
import {
  CHATGPT_TX_COOKIE,
  buildChatgptConnect,
  chatgptOauthRedirectUri,
  chatgptTxCookieClearOptions,
  chatgptTxCookieOptions,
  consumeChatgptTx,
  exchangeChatgptAuthorizationCode,
  fetchChatgptDefaultModel,
  revokeChatgptRefreshToken,
  verifyChatgptIdToken,
} from "./chatgpt-oauth-flow.js";
import { resolveChatgptCredential } from "./chatgpt-oauth.js";
import {
  byoMasterKeyConfigured,
  deleteLlmCredential,
  getLlmCredential,
  modelAllowedForByo,
  normalizeBaseUrl,
  resolveLlmCredential,
  upsertLlmCredential,
  verifyLlmCredential,
  type ResolvedLlmCredential,
  type VerifyLlmCredentialResult,
} from "./llm-credentials.js";
import { addItemImage, MAX_IMAGE_BYTES, MAX_IMAGES_PER_ITEM, uploadsDir } from "./images.js";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { asyncHandler } from "./oauth.js";
import { RateLimiter } from "./rate-limit.js";
import {
  updateWanted,
  listMyWanted,
  wantedToPublic,
  WantedLimitError,
  WantedValidationError,
  ContactInfoError,
  WantedNotFoundError,
} from "./wanted.js";
import { createWantedWithAlert, wantedCreateSchema, wantedEditShape, wantedWriteLimiter } from "./wanted-writes.js";
import {
  addressWriteLimiter,
  deleteAddress,
  listAddresses,
  saveAddress,
  updateAddress,
  AddressLimitError,
  AddressNotFoundError,
  AddressValidationError,
  type AccountAddressRow,
} from "./addresses.js";
import { CountryCodeError, isIsoCountryCode } from "./countries.js";
import {
  createItemReport,
  createReviewReport,
  ItemReportError,
  MAX_MOTIVATION_CHARS,
  MIN_MOTIVATION_CHARS,
  REPORT_REASONS,
  ReviewReportError,
} from "./reports.js";
import {
  editReview,
  getOrderReview,
  listSellerReviews,
  MAX_REVIEW_TEXT_CHARS,
  postReview,
  ReviewError,
} from "./reviews.js";
import crypto from "node:crypto";
import { pool } from "./db.js";
import { orderFlowConfig, envValue } from "./config.js";
import { runShopManually } from "./sync/scheduler.js";
import { stepAvailability, type AvailState } from "./sync/state-machine.js";
import { applyTransition, IllegalTransitionError, settleNothingDueRefund, type OrderRow } from "./orders.js";
import { logSecurityEvent } from "./security-events.js";
import {
  emailVerifiedPage,
  emailVerificationFailedPage,
  emailVerificationRateLimitedPage,
  page,
  escapeHtml,
  paramStr,
} from "./web-pages.js";
import {
  createAccountSession,
  createWholeBalancePayout,
  getSellerBalanceSnapshot,
  getOrCreateStripeAccount,
  getStripe,
  createRefundForOrder,
  createTransferForOrder,
  isNothingDueRefund,
  retrieveTransfer,
  getPayoutSetup,
  NothingToTransferError,
  PayoutBalanceConflictError,
  PayoutBelowMinimumError,
  PayoutFraudHoldError,
  PayoutScheduleNotManualError,
  PayoutSetupEmailRequiredError,
  PayoutSetupCountryRequiredError,
  PayoutSetupCountryNotSupportedError,
  payoutCountries,
  stripeConfigured,
} from "./stripe.js";
import { reverseTransferForOrder } from "./reversal.js";

const authAttemptLimiter = new RateLimiter(10, 60 * 60_000); // 10 signups/logins per IP per hour
const apiKeyRotateLimiter = new RateLimiter(10, 60 * 60_000); // 10 key rotations per seller per hour (THI-114)
export const chatAnonLimiter = new RateLimiter(chatLimits.turnsHourlyAnon, 60 * 60_000); // anonymous chats per IP per hour (THI-180: env-configurable)
export const chatAuthedLimiter = new RateLimiter(chatLimits.turnsHourlyAuthed, 60 * 60_000); // logged-in chats per hour (THI-180: env-configurable)
export const chatHistoryLimiter = new RateLimiter(240, 60 * 60_000); // chat history reads/clears per account per hour
export const adminAttemptLimiter = new RateLimiter(10, 60 * 60_000); // 10 admin calls per IP per hour (F7)
// THI-760 Phase 1 / THI-763: notification reads/marks are cheap, but every
// route on the session API gets a cap — 240/h per account is far above any
// human poller while keeping scripted abuse bounded.
const notificationsLimiter = new RateLimiter(240, 60 * 60_000);
// THI-760 Phase 2 / THI-780: preference reads/writes — 60/h per account is
// far above any human settings page while bounding scripted churn (the
// PATCH is a profile write, so it gets its own bucket, not the read bucket).
const preferencesLimiter = new RateLimiter(60, 60 * 60_000);
// THI-780 PR 2: digest one-click unsubscribe link consumption — generous
// per-IP bucket (mail clients prefetch GETs, humans click twice).
const digestUnsubLimiter = new RateLimiter(60, 60 * 60_000);
export const imageUploadLimiter = new RateLimiter(30, 60 * 60_000); // 30 image uploads per seller per hour (THI-110 / H3)
export const imageUploadIpLimiter = new RateLimiter(120, 60 * 60_000); // 120 image upload attempts per IP per hour (THI-140 / THI-123 obs 2)
export const imageMutationLimiter = new RateLimiter(60, 60 * 60_000); // 60 image delete/reorder mutations per seller per hour (THI-308 F6: churn here must never consume upload quota)
export const llmCredentialLimiter = new RateLimiter(10, 60 * 60_000); // 10 BYO credential writes per seller per hour (THI-189)
export const chatgptConnectLimiter = new RateLimiter(10, 60 * 60_000); // 10 ChatGPT connect starts per seller per hour (THI-193 §3.2)
const emailVerifyLimiter = new RateLimiter(60, 60 * 60_000); // 60 verify-link attempts per IP per hour (THI-762 — link-consumption surface; tokens are unguessable, the cap protects the DB)
const emailResendLimiter = new RateLimiter(3, 60 * 60_000); // 3 verification resends per seller per hour (THI-762)
// Saved-address reads for the settings screen (spec docs/specs/saved-addresses.md,
// rollout step 3): reads share the existing authenticated-limits posture
// (240/h per seller, same class as notifications). Writes do NOT use this —
// they draw from the shared 30/h addressWriteLimiter in src/addresses.ts so
// MCP-tool writes and web writes cannot double the allowance.
const addressesReadLimiter = new RateLimiter(240, 60 * 60_000);

/** Public base for email links (THI-760 plan §3): NOTIFY_PUBLIC_BASE_URL
 * overrides, PUBLIC_BASE_URL next, then the dev default — dry-run bodies need
 * a well-formed absolute link even when nothing is configured. Empty strings
 * count as unset (config.ts F1 rule). */
function emailLinkBase(): string {
  return (
    process.env.NOTIFY_PUBLIC_BASE_URL?.trim() ||
    process.env.PUBLIC_BASE_URL?.trim() ||
    "http://localhost:3000"
  ).replace(/\/+$/, "");
}

/** Builds the verification email exactly once per issuance site (signup,
 * resend) so both paths cannot drift. The idempotency key pins the send to
 * this specific token (its hash) — a replayed key can never double-send. */
function verificationEmailMessage(to: string, token: string): MailMessage {
  const verifyUrl = `${emailLinkBase()}/api/verify-email?token=${encodeURIComponent(token)}`;
  const rendered = renderEmailVerification({
    verifyUrl,
    ttlHours: EMAIL_VERIFICATION_TTL_S / 3600,
  });
  return {
    to,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    idempotencyKey: `email-verification:${emailVerificationTokenHash(token)}`,
  };
}

function clientIp(req: Request): string {
  return req.ip ?? "unknown";
}

export const api = express.Router();

// --- accounts --------------------------------------------------------------

const signupSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(8).max(200),
  name: z.string().min(1).max(80).optional(),
});

// THI-59 / THI-58: every async handler is wrapped in asyncHandler — rejections
// reach the terminal error middleware in mountApiRoutes below instead of
// escaping as unhandled rejections that kill the process (Express 4 does not
// route rejected promises to error middleware on its own).

api.post("/signup", asyncHandler(async (req: Request, res: Response) => {
  if (!authAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    // THI-112: brute-force attempts on the auth surface are first-class
    // security events — the 429 response alone leaves no trace.
    logSecurityEvent({ type: "rate_limit", route: "/api/signup" }, { ip: clientIp(req) });
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Valid email and a password of at least 8 characters are required." });
    return;
  }
  // THI-3462 (L1, CEO-approved proposal on THI-980): a display name
  // publishes on public surfaces, so contact-channel content is rejected at
  // the write path — the same reject-never-rewrite posture as wanted
  // listings and reviews (THI-439). The message is generic (never names the
  // rule) so a hit cannot be used as an oracle to evade the screening.
  // Legacy rows are covered by the read-time mask (maskPublicName).
  // THI-3492: screen the FINAL composed display_name, not the raw field.
  // When `name` is omitted, createAccount derives display_name from the
  // email local-part — a value the raw-field check never saw, so a
  // phone-shaped local-part (a run of ≥7 digits is a valid local-part)
  // could previously land contact digits on a public surface and bypass
  // the THI-3462 invariant that every display_name writer screens. The
  // local-part charset makes the other rules (url/email/handle/service
  // words) unreachable there; screening the composed value is the class
  // fix — one mediation point, no second bypass path to forget.
  const email = parsed.data.email.toLowerCase();
  const displayName = parsed.data.name ?? email.split("@")[0];
  if (screenDisplayName(displayName) !== null) {
    res.status(400).json({ error: DISPLAY_NAME_CONTACT_MESSAGE });
    return;
  }
  if (await accountByEmail(email)) {
    res.status(409).json({ error: "An account with this email already exists." });
    return;
  }
  // createAccount rejections flow to the terminal middleware as a generic
  // JSON 500 — the old local catch leaked raw driver detail (spec THI-58 F5).
  // THI-61 (Security THI-60 note N3 / spec THI-58 §9 OQ3): two concurrent
  // signups can both pass the pre-check above; the insert loser hits the
  // sellers email unique constraint (pg 23505) and gets the same 409 body
  // as the pre-check. Any other fault rethrows — generic 500, no detail.
  let account: SignupRow;
  try {
    account = await createAccount(email, parsed.data.password, displayName);
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      res.status(409).json({ error: "An account with this email already exists." });
      return;
    }
    throw err;
  }
  // THI-112: signup success — correlated by seller id + IP (H4.2).
  logSecurityEvent({ type: "signup", outcome: "success" }, { sellerId: account.id, ip: clientIp(req) });
  // THI-760 Phase 0 / THI-762: fire the verification email through the mailer
  // seam. buildMailer resolves to DryRunMailer in EVERY Phase 0 configuration
  // (flag off by default; no provider adapter exists yet), so this records/
  // logs and nothing leaves the process — and a mailer fault must never fail
  // signup.
  try {
    await sendMail(verificationEmailMessage(account.email, account.email_verification_token));
  } catch (err) {
    console.error("email verification send failed (ignored):", err);
  }
  // Sign at the live epoch (spec THI-115 §3): a fresh account is epoch 0, but
  // passing the row's value keeps the cookie correct-by-construction.
  res.cookie(SESSION_COOKIE, signSession(account.id, account.session_epoch), sessionCookieOptions());
  // THI-762 (THI-760 Phase 0 PR 1): surface the verification token ONLY outside
  // production — the show-once plaintext for dev/testing until PR 2's mailer
  // logs it via DryRunMailer. Production never returns it; the signup flow and
  // every existing response field are otherwise unchanged (deployable dark).
  const sellerBody = { name: account.display_name, email: account.email, api_key: account.api_key };
  if (process.env.NODE_ENV === "production") {
    res.json({ seller: sellerBody });
  } else {
    res.json({
      seller: sellerBody,
      email_verification: { token: account.email_verification_token, expires_in_s: EMAIL_VERIFICATION_TTL_S },
    });
  }
}));

api.post("/login", asyncHandler(async (req: Request, res: Response) => {
  if (!authAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/login" }, { ip: clientIp(req) });
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  // THI-55 (repeated-param type-confusion sweep): a JSON body can carry
  // arrays/objects where strings are expected, and email.toLowerCase() on an
  // array is a TypeError → generic 500 via the terminal middleware. Treat
  // non-string credentials as absent — the same fail-closed 401 as a wrong
  // email. `?? {}` also covers a non-object body (top-level JSON array/string).
  const body = (req.body ?? {}) as { email?: unknown; password?: unknown };
  const email = typeof body.email === "string" ? body.email : undefined;
  const password = typeof body.password === "string" ? body.password : undefined;
  const account = email
    ? await authenticatePassword(email.toLowerCase(), password ?? "")
    : null;
  if (!account) {
    // THI-112: no email/username is logged — the failure event carries only
    // outcome + IP, so the log can't become a credential-validity oracle.
    logSecurityEvent({ type: "login", outcome: "failure" }, { ip: clientIp(req) });
    res.status(401).json({ error: "Wrong email or password." });
    return;
  }
  logSecurityEvent({ type: "login", outcome: "success" }, { sellerId: account.id, ip: clientIp(req) });
  // RC2 (THI-2294 seller-balance spec §S2): this is the actual password
  // verification — the ONLY path that refreshes last_credential_auth_at,
  // the RA1 freshness signal the account-session mint gate reads. Awaited
  // so the immediately-following step-up flow (page re-mint) already sees
  // fresh credential auth. Session rotation: signSession mints a fresh
  // random sid, so the step-up login always rotates the presented cookie
  // (a previously stolen value is replaced, not recomputed).
  await markCredentialAuth(account.id);
  // Sign at the live epoch (spec THI-115 §3): after a future epoch bump (key
  // regeneration), a cookie signed at a stale epoch would fail verification
  // immediately — so login always reads the seller's current epoch.
  res.cookie(SESSION_COOKIE, signSession(account.id, account.session_epoch), sessionCookieOptions());
  // THI-125 verdict / THI-158 contract: login no longer returns the API key —
  // the key is show-once (signup + regenerate only), and the plaintext column
  // it used to be read from no longer exists. public/account.js renders the
  // masked key hint + regenerate path when the field is absent.
  res.json({ seller: { name: account.display_name, email: account.email } });
}));

api.post("/logout", (_req: Request, res: Response) => {
  res.clearCookie(SESSION_COOKIE, sessionCookieOptions());
  res.json({ ok: true });
});

api.get("/me", asyncHandler(async (req: Request, res: Response) => {
  // The .catch stays: a session-lookup fault means anonymous here (intended
  // semantics, spec THI-58 D3), not a 500.
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.json({ seller: null });
    return;
  }
  // THI-114: no api_key here — the key is show-once (signup/regenerate).
  // THI-762: email + verification state — the session owner's own account
  // facts (additive fields; anonymous shape unchanged).
  // THI-760 Phase 1 / THI-763: unread badge count (additive field).
  const unread = await pool
    .query<{ c: string }>(
      "SELECT count(*)::text AS c FROM notifications WHERE recipient_id = $1 AND read_at IS NULL",
      [seller.id],
    )
    .catch(() => ({ rows: [{ c: "0" }] }));
  // Read-only payout state so a client can render Payout setup on load without
  // calling get_payout_setup, which creates the Stripe account and mints a
  // single-use onboarding link. Booleans only — never the Stripe account id.
  // `started` (a connected account exists) lets the client show setup as in
  // progress before the account.updated webhook sets onboarded. A lookup fault
  // reads as "not started": the setup action stays available.
  const payoutsConfigured = orderFlowConfig().stripePaymentsEnabled;
  const payoutSetup = await getPayoutSetup(seller.id).catch(() => null);
  res.json({
    seller: {
      name: seller.display_name,
      email: seller.email,
      email_verified: seller.email_verified_at !== null,
      unread_notifications: Number(unread.rows[0]?.c ?? 0),
      payouts: {
        configured: payoutsConfigured,
        started: payoutSetup !== null,
        onboarded: payoutSetup?.onboardedAt != null,
      },
    },
  });
}));

// -------------------------------------------------------------------------
// THI-2294 SB-3 — seller-balance payout REST endpoints (spec §S2/§S3/§S5/§S9).
// All three are inert under the SELLER_MANUAL_PAYOUTS flag (404 — same
// never-reveal posture as SB-1); refusals are machine-readable `code`s per
// §S5. Security posture: per-seller RateLimiter buckets (draft-listing
// convention) logging `rate_limit` events on breach; the whole-balance
// mutation additionally sits behind a fail-closed same-origin gate (F1)
// and accepts the thgs_ session-bearer ONLY (never the cookie — F1/§S5),
// while account-session/balance accept cookie or bearer (they are reads
// and non-money-minting). Amounts are never client-supplied anywhere.

// §S2: 20 account-session mints per seller per hour (a mint is a Stripe API
// call with per-call cost; 20 covers every legitimate re-render generously).
const payoutAccountSessionLimiter = new RateLimiter(20, 60 * 60_000);
// §S5: manual transfers are rare human actions — 10 per seller per hour.
const payoutTransferLimiter = new RateLimiter(10, 60 * 60_000);
// §S8 (tool parity): the balance read mirrors the get_seller_balance bucket.
const payoutBalanceReadLimiter = new RateLimiter(30, 60 * 60_000);

/** The deployment's public origin — the ONLY origin the F1 gate accepts on
 *  payout mutations. Same env chain + dev default as tools.ts publicBaseUrl
 *  (the onboarding return_url already trusts this exact value). */
function deploymentOrigin(): string {
  return (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
}

/** F1/§S5 — fail-closed same-origin gate for payout mutations, checked on
 *  EVERY non-GET request before any auth: a cross-site attacker's browser
 *  attaches cookies unprompted, so origin — not credentials — is the signal.
 *  Missing/foreign Origin falls back to Referer's origin; both absent (curl,
 *  direct fetch) or unparseable (Origin: "null", sandboxed frames) ⇒ 403.
 *  Scheme + host + port must match the deployment origin exactly; path is
 *  ignored (host-level trust). */
function payoutOriginOk(req: Request): boolean {
  const raw = req.headers.origin ?? req.headers.referer ?? "";
  if (!raw) return false;
  let presented: URL;
  try {
    presented = new URL(raw);
  } catch {
    return false;
  }
  let expected: URL;
  try {
    expected = new URL(deploymentOrigin());
  } catch {
    return false; // misconfigured deployment: fail closed
  }
  return presented.protocol === expected.protocol && presented.host === expected.host;
}

/** Session-auth resolution for the gated-payout surfaces: signed session
 *  cookie OR thgs_ session-bearer (never thg_ API keys / thgo_ OAuth — no
 *  static credential authenticates payout surfaces, §S9). */
async function sellerFromCookieOrBearer(req: Request) {
  return (await sellerFromSession(req).catch(() => null)) ?? (await sellerFromSessionBearer(req).catch(() => null));
}

/** Flag gate: when SELLER_MANUAL_PAYOUTS is off the payout REST surface does
 *  not exist — a bare 404 exactly like SB-1's webhook side (O5: never reveal
 *  feature existence; self-hosted byte-identical behavior). */
function manualPayoutsOff(res: Response): boolean {
  if (orderFlowConfig().sellerManualPayouts) return false;
  res.status(404).json({ error: "Not found." });
  return true;
}

/** Stripe-unconfigured gate (flag on but no key — deployment misconfig):
 *  503, not 500. Same stable code the MCP surface renders. */
function paymentsUnconfigured(res: Response): boolean {
  if (stripeConfigured() && getStripe()) return false;
  res.status(503).json({ error: "Stripe payments are not configured on this deployment.", code: "payments_not_configured" });
  return true;
}

/** O4 hold read: the active bank-change payout hold for this seller, if any
 *  (written by SB-2's account.updated bank-diff path; NULL/none = no hold). */
async function payoutHoldUntil(sellerId: string): Promise<Date | null> {
  const { rows } = await pool.query<{ payout_hold_until: Date | null }>(
    "SELECT payout_hold_until FROM sellers WHERE id = $1",
    [sellerId],
  );
  return rows[0]?.payout_hold_until ?? null;
}

/** Countries a seller may pick before their payout account exists. Public
 *  deployment configuration, not tied to the payouts flag. */
api.get("/payouts/countries", (_req: Request, res: Response) => {
  res.json({ countries: payoutCountries() });
});

/** §S2 — POST /api/payouts/account-session
 *  Mints a Stripe v2 account session for the seller's connected account so
 *  the balance page can embed Connect components. Two fixed component sets
 *  (RA2): "activation" (onboarding + notification_banner + account_management
 *  — bank/contact editing) and "balance" (balances + payouts with creation
 *  disabled — read-only, no bank editing, no account_management). The
 *  activation set is mintable ONLY inside the RA1 re-auth window: the seller
 *  must have completed an actual password verification within
 *  PAYOUT_REAUTH_WINDOW_MINUTES (a stolen long-lived stateless cookie alone
 *  never unlocks bank-detail editing). The schedule assertion runs per mint
 *  (fail closed on drift). */
api.post("/payouts/account-session", asyncHandler(async (req: Request, res: Response) => {
  if (manualPayoutsOff(res)) return;
  const seller = await sellerFromCookieOrBearer(req);
  if (!seller) {
    res.status(401).json({ error: "Missing or invalid session (cookie or thgs_ bearer).", code: "session_required" });
    return;
  }
  if (!payoutAccountSessionLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/payouts/account-session" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many account-session mints — try again later.", code: "rate_limited" });
    return;
  }
  const body = (req.body ?? {}) as { set?: unknown; country?: unknown };
  const set = typeof body.set === "string" ? body.set : "activation";
  const country = typeof body.country === "string" ? body.country : undefined;
  if (set !== "activation" && set !== "balance") {
    res.status(400).json({ error: 'set must be "activation" or "balance".', code: "invalid_set" });
    return;
  }
  // RA1 gate: bank-editing components demand fresh credential auth (O1:
  // the gate is server-side — the component mint itself, not client JS).
  if (
    set === "activation" &&
    !(await hasFreshCredentialAuth(seller.id, orderFlowConfig().payout.reauthWindowMinutes))
  ) {
    res.status(403).json({
      error: "This action needs a fresh sign-in — verify your password first.",
      code: "reauth_required",
    });
    return;
  }
  if (paymentsUnconfigured(res)) return;
  try {
    const accountId = await getOrCreateStripeAccount(seller.id, getStripe()!, country);
    const session = await createAccountSession(accountId, set);
    res.json({ client_secret: session.clientSecret, stripe_account_id: session.stripeAccountId });
  } catch (e) {
    // THI-1681: recoverable seller-side gap (no contact email on the
    // connected account) — same machine code the MCP surface returns.
    if (e instanceof PayoutSetupEmailRequiredError) {
      res.status(409).json({ error: "Your account has no email address — set one and retry.", code: "email_required" });
      return;
    }
    if (e instanceof PayoutSetupCountryRequiredError) {
      res.status(409).json({ error: "Choose your country, then retry.", code: "country_required" });
      return;
    }
    if (e instanceof PayoutSetupCountryNotSupportedError) {
      res.status(400).json({ error: "Payments are not available in that country.", code: "country_not_supported" });
      return;
    }
    // §S2: schedule assertion failed — refuse the mint, never silently
    // render payout components on an automatic-schedule account.
    if (e instanceof PayoutScheduleNotManualError) {
      res.status(409).json({ error: "Payout schedule could not be set to manual.", code: "payout_schedule_not_manual" });
      return;
    }
    throw e;
  }
}));

/** §S5 — POST /api/payouts/whole-balance
 *  Moves the seller's ENTIRE available balance to their bank: no request
 *  params, the amount is derived from a fresh stripe.balance.retrieve per
 *  currency (O1 — client-supplied amounts are structurally impossible).
 *  Defense stack: manual-payouts flag → fail-closed origin gate (F1) →
 *  session-bearer-only auth (F1) → per-seller limiter → payout-ready →
 *  bank-change hold (O4) → per-account single-flight { schedule re-assert →
 *  fraud-hold gate on a fresh flag read (F2, THI-2662) → balance read →
 *  creates } → hour-bucket idempotency → stale-amount retry-once. */
api.post("/payouts/whole-balance", asyncHandler(async (req: Request, res: Response) => {
  if (manualPayoutsOff(res)) return;
  // F1: the origin gate runs BEFORE auth — a forged-cookie attack rides
  // valid credentials, so the origin check must come first; a foreign-origin
  // request is 403 regardless of what auth it carries.
  if (!payoutOriginOk(req)) {
    res.status(403).json({ error: "Requests to this endpoint must come from the site itself.", code: "origin_not_allowed" });
    return;
  }
  // F1/§S5: the cookie is deliberately NOT accepted here — browsers attach
  // cookies to any same-site navigation; the thgs_ bearer can only be
  // attached by the app itself (cross-site requests cannot set headers).
  const seller = await sellerFromSessionBearer(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Missing or invalid thgs_ session bearer.", code: "session_bearer_required" });
    return;
  }
  if (!payoutTransferLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/payouts/whole-balance" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many payout attempts — try again later.", code: "rate_limited" });
    return;
  }
  if (paymentsUnconfigured(res)) return;
  // Payout-ready gate (§S5): onboarded connected account or bust.
  const setup = await getPayoutSetup(seller.id).catch(() => null);
  if (!setup?.stripeAccountId || setup.onboardedAt == null) {
    res.status(409).json({ error: "Your payout account is not ready yet.", code: "payout_account_not_ready" });
    return;
  }
  // O4 hold: a recent bank-detail change blocks payouts for
  // PAYOUT_BANK_CHANGE_HOLD_HOURS (first-line fraud defense; NULL = none).
  const holdUntil = await payoutHoldUntil(seller.id);
  if (holdUntil && holdUntil.getTime() > Date.now()) {
    res.status(409).json({
      error: "Payouts are paused after your bank-detail change — try again after the hold ends.",
      code: "payout_hold_bank_change",
      hold_until: holdUntil.toISOString(),
    });
    return;
  }
  const payoutCfg = orderFlowConfig().payout;
  try {
    const result = await createWholeBalancePayout(
      setup.stripeAccountId,
      // RA6: the minimum rides its OWN unit — EUR amount → EUR cents.
      { keyFamily: "payout:whole", manualMinEurCents: Math.round(payoutCfg.manualMinEur * 100) },
      getStripe()!,
    );
    res.json({ payouts: result.payouts, residual: result.residual });
  } catch (e) {
    // §S5 refusal ladder — machine-readable codes, status 409 (the request
    // was well-formed; the transfer cannot run right now).
    if (e instanceof PayoutFraudHoldError) {
      // THI-2662 (THI-2659 F2): the RA5 ops fraud withhold is active on the
      // connected account. Deliberately neutral to the seller — no
      // `hold_until` (would leak the 7-day RA5 extension cadence) and no
      // fraud wording (never confirm to a flagged seller that the control
      // fired). Ops sees the attempt via the security event, correlatable
      // with the sweep's withhold alert.
      logSecurityEvent(
        { type: "payout_fraud_hold_block", route: "/api/payouts/whole-balance" },
        { sellerId: seller.id },
      );
      res.status(409).json({ error: "Payouts are temporarily paused for your account.", code: "payout_hold_active" });
    } else if (e instanceof PayoutScheduleNotManualError) {
      res.status(409).json({ error: "Payout schedule could not be set to manual.", code: "payout_schedule_not_manual" });
    } else if (e instanceof NothingToTransferError) {
      res.status(409).json({ error: "Nothing to transfer — no positive available balance.", code: "nothing_to_transfer" });
    } else if (e instanceof PayoutBelowMinimumError) {
      res.status(409).json({
        error: `Available balance is below the EUR ${e.minimumEur} manual payout minimum.`,
        code: "payout_below_minimum",
        minimum_eur: e.minimumEur,
      });
    } else if (e instanceof PayoutBalanceConflictError) {
      res.status(409).json({
        error: "Your balance changed while the payout was being created — check your balance and retry.",
        code: "payout_balance_conflict",
      });
    } else {
      throw e;
    }
  }
}));

/** §S8 — GET /api/payouts/balance
 *  The balance page's snapshot: per-currency available/pending, last payouts,
 *  the §S4 holding-limit estimate + config, the manual minimum, and the
 *  balance page URL (for MCP parity — SB-8's tool reuses
 *  getSellerBalanceSnapshot). Read-only: no mint, no Stripe write, so it is
 *  NOT behind the origin gate (GETs are excluded by F1's own terms). */
api.get("/payouts/balance", asyncHandler(async (req: Request, res: Response) => {
  if (manualPayoutsOff(res)) return;
  const seller = await sellerFromCookieOrBearer(req);
  if (!seller) {
    res.status(401).json({ error: "Missing or invalid session (cookie or thgs_ bearer).", code: "session_required" });
    return;
  }
  if (!payoutBalanceReadLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/payouts/balance" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many balance reads — try again later.", code: "rate_limited" });
    return;
  }
  if (paymentsUnconfigured(res)) return;
  const snapshot = await getSellerBalanceSnapshot(seller.id, deploymentOrigin(), getStripe()!);
  if (!snapshot) {
    res.status(409).json({ error: "No payout account connected.", code: "payout_account_not_ready" });
    return;
  }
  res.json(snapshot);
}));

// THI-760 Phase 1 / THI-763 (plan §5): notification read surface for the
// session owner. All three routes are recipient-scoped by construction —
// every query filters on the session seller id, ids from other accounts are
// indistinguishable from nonexistent ones (404), and the payload is the
// PII-free JSONB the fan-out wrote (F6). ?unread=1 rides the partial index.
api.get("/notifications", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to see notifications." });
    return;
  }
  if (!notificationsLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/notifications" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const unreadOnly = req.query.unread === "1";
  const limitRaw = Number(req.query.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 && limitRaw <= 100 ? limitRaw : 50;
  const rows = await pool.query(
    `SELECT id, order_id, event_type, role, payload, read_at, created_at
       FROM notifications
      WHERE recipient_id = $1 ${unreadOnly ? "AND read_at IS NULL" : ""}
      ORDER BY created_at DESC
      LIMIT $2`,
    [seller.id, limit],
  );
  const unread = await pool.query<{ c: string }>(
    "SELECT count(*)::text AS c FROM notifications WHERE recipient_id = $1 AND read_at IS NULL",
    [seller.id],
  );
  res.json({ notifications: rows.rows, unread_count: Number(unread.rows[0]?.c ?? 0) });
}));

// Mark one read. Idempotent: re-marking a read row is ok:true; an id that is
// not the caller's own is the same 404 as an unknown id — no cross-account
// oracle (there is nothing to learn: the row set is recipient-scoped).
api.post("/notifications/:id/read", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage notifications." });
    return;
  }
  if (!notificationsLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/notifications/:id/read" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const id = typeof req.params.id === "string" ? req.params.id : "";
  const updated = await pool.query(
    "UPDATE notifications SET read_at = now() WHERE id = $1 AND recipient_id = $2 AND read_at IS NULL RETURNING id",
    [id, seller.id],
  );
  if (updated.rows.length === 0) {
    // Already read, someone else's, or nonexistent — uniform 404.
    res.status(404).json({ error: "Notification not found." });
    return;
  }
  res.json({ ok: true });
}));

// Mark everything read (badge clear). Returns how many flipped.
api.post("/notifications/read-all", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage notifications." });
    return;
  }
  if (!notificationsLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/notifications/read-all" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const updated = await pool.query(
    "UPDATE notifications SET read_at = now() WHERE recipient_id = $1 AND read_at IS NULL RETURNING id",
    [seller.id],
  );
  res.json({ ok: true, updated: updated.rows.length });
}));

// THI-760 Phase 2 / THI-780 (plan §5): notification preferences, stored in
// `sellers.profile.notification_prefs` (the column's reserved key). GET
// returns the effective preferences — per-key defaults for anything not yet
// stored, so the shape is stable from day one. PATCH validates strictly
// (sanitizePrefsUpdate): the money class is LOCKED ('email+in_app') — every
// attempt to change it is a 400, never a silent drop; policy enforcement
// itself lives in the delivery sweep (src/notify/delivery.ts accountGate),
// the single choke point every outbound email passes.
api.get("/me/preferences", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to see notification preferences." });
    return;
  }
  if (!preferencesLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/me/preferences" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const rows = await pool.query<{ prefs: unknown }>(
    "SELECT profile->'notification_prefs' AS prefs FROM sellers WHERE id = $1",
    [seller.id],
  );
  res.json({ preferences: parseNotificationPrefs(rows.rows[0]?.prefs) });
}));

api.patch("/me/preferences", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to change notification preferences." });
    return;
  }
  if (!preferencesLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/me/preferences" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const { prefs, errors } = sanitizePrefsUpdate(req.body);
  if (errors.length > 0) {
    res.status(400).json({ error: errors[0].reason, errors });
    return;
  }
  // Atomic JSONB merge (no read-modify-write race on the rest of profile):
  // stored notification_prefs || validated patch, written back under the
  // reserved key. An empty patch is a no-op returning current state.
  const updated = await pool.query<{ prefs: unknown }>(
    `UPDATE sellers
        SET profile = jsonb_set(
              COALESCE(profile, '{}'::jsonb),
              '{notification_prefs}',
              COALESCE(profile->'notification_prefs', '{}'::jsonb) || $2::jsonb
            )
      WHERE id = $1
      RETURNING profile->'notification_prefs' AS prefs`,
    [seller.id, JSON.stringify(prefs)],
  );
  res.json({ preferences: parseNotificationPrefs(updated.rows[0]?.prefs) });
}));

// Saved shipping addresses — web settings routes (spec docs/specs/
// saved-addresses.md, rollout step 3; protected path). Session-authenticated,
// owner-scoped. Unlike the MCP tools (C2: summaries only), these return the
// FULL address: this is the owner's own settings screen, the one surface the
// spec allows to see name, street and postal code. Everything else mirrors
// the tool surface: validation + the 10-row cap + the one-default invariant
// live in src/addresses.ts (never duplicated here), writes draw from the
// shared 30/h bucket, foreign or malformed ids answer a uniform 404, and
// responses are no-store (PII must never sit in a shared cache).
const addressIdRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const addressInputShape = {
  label: z.string().min(1).max(40),
  name: z.string().min(1).max(120),
  line1: z.string().min(1).max(200),
  // Optional: an empty string is accepted here and normalized to NULL by the
  // module — same as the MCP tool's `line2` handling.
  line2: z.string().max(200).optional(),
  city: z.string().min(1).max(80),
  postal_code: z.string().min(1).max(20),
  // Same schema-level normalization the create_order tool uses: trim +
  // uppercase, then a real ISO 3166-1 alpha-2 check (src/countries.ts).
  country: z.string().trim().toUpperCase().length(2).refine(
    isIsoCountryCode,
    "country must be an ISO 3166-1 alpha-2 code",
  ),
};
const addressCreateSchema = z.object({
  ...addressInputShape,
  // Setting the default is web-only in v1 (spec "New MCP tools"); the
  // MCP save tool never sends this.
  is_default: z.boolean().optional(),
});
// Wholesale replacement semantics (updateAddress contract): the form sends
// the merged target state, so is_default is required — an edit can never
// silently unset an existing default.
const addressUpdateSchema = z.object({ ...addressInputShape, is_default: z.boolean() });

/** The owner-facing full shape (dates as ISO strings). This serializer is
 *  the web counterpart of addressToSummary — deliberately NOT shared with
 *  the MCP surface; C2's allowlist keeps its own single pinned serializer. */
function addressWebJson(row: AccountAddressRow) {
  return {
    id: row.id,
    label: row.label,
    name: row.name,
    line1: row.line1,
    line2: row.line2,
    city: row.city,
    postal_code: row.postal_code,
    country: row.country,
    is_default: row.is_default,
    verification: row.verification ?? { status: "not_checked" as const },
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    last_used_at: row.last_used_at?.toISOString() ?? null,
  };
}

function addressErrorResponse(e: unknown, res: Response): boolean {
  if (e instanceof AddressLimitError) {
    res.status(429).json({ error: e.message });
    return true;
  }
  if (e instanceof AddressValidationError || e instanceof CountryCodeError) {
    res.status(400).json({ error: e.message });
    return true;
  }
  if (e instanceof AddressNotFoundError) {
    res.status(404).json({ error: "Address not found." });
    return true;
  }
  return false;
}

async function addressSeller(req: Request, res: Response) {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage saved addresses." });
    return null;
  }
  return seller;
}

api.get("/me/addresses", asyncHandler(async (req: Request, res: Response) => {
  const seller = await addressSeller(req, res);
  if (!seller) return;
  if (!addressesReadLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/me/addresses" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const rows = await listAddresses(seller.id);
  res.set("Cache-Control", "no-store");
  res.json({ addresses: rows.map(addressWebJson) });
}));

api.post("/me/addresses", asyncHandler(async (req: Request, res: Response) => {
  const seller = await addressSeller(req, res);
  if (!seller) return;
  if (!addressWriteLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/me/addresses" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many address changes. Try again later." });
    return;
  }
  const parsed = addressCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid address." });
    return;
  }
  const { is_default, ...input } = parsed.data;
  try {
    const row = await saveAddress(seller.id, input, { isDefault: is_default ?? false });
    res.set("Cache-Control", "no-store");
    res.status(201).json({ address: addressWebJson(row) });
  } catch (e) {
    if (!addressErrorResponse(e, res)) throw e;
  }
}));

api.patch("/me/addresses/:id", asyncHandler(async (req: Request, res: Response) => {
  const seller = await addressSeller(req, res);
  if (!seller) return;
  if (!addressWriteLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/me/addresses/:id" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many address changes. Try again later." });
    return;
  }
  // Malformed ids 404 like unknown ones — no uuid parse error, no oracle.
  const id = typeof req.params.id === "string" ? req.params.id : "";
  if (!addressIdRe.test(id)) {
    res.status(404).json({ error: "Address not found." });
    return;
  }
  const parsed = addressUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid address." });
    return;
  }
  const { is_default, ...input } = parsed.data;
  try {
    const row = await updateAddress(seller.id, id, { address: input, is_default });
    res.set("Cache-Control", "no-store");
    res.json({ address: addressWebJson(row) });
  } catch (e) {
    if (!addressErrorResponse(e, res)) throw e;
  }
}));

api.delete("/me/addresses/:id", asyncHandler(async (req: Request, res: Response) => {
  const seller = await addressSeller(req, res);
  if (!seller) return;
  if (!addressWriteLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/me/addresses/:id" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many address changes. Try again later." });
    return;
  }
  const id = typeof req.params.id === "string" ? req.params.id : "";
  if (!addressIdRe.test(id)) {
    res.status(404).json({ error: "Address not found." });
    return;
  }
  try {
    await deleteAddress(seller.id, id);
    res.json({ ok: true });
  } catch (e) {
    if (!addressErrorResponse(e, res)) throw e;
  }
}));

// THI-780 PR 2 (plan §5): one-click digest unsubscribe — GET (mail-client
// prefetchable, List-Unsubscribe-Post=One-Click compatible) with an HMAC
// token minted by the digest sweep. The token authorizes exactly one
// action: digest pref → 'none'. Idempotent (already-off is still ok), and
// unsubscribing also stops any not-yet-sent digest at the delivery gate.
// Unlike order email, this MUST work without a session — the reader of the
// email is clicking a link, not calling the API.
api.get("/notifications/unsubscribe", asyncHandler(async (req: Request, res: Response) => {
  if (!digestUnsubLimiter.allow(`ip:${clientIp(req)}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/notifications/unsubscribe" }, { ip: clientIp(req) });
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const sellerId = verifyDigestUnsubscribeToken(token);
  if (!sellerId) {
    res.status(400).json({ error: "Invalid unsubscribe link." });
    return;
  }
  // Uniform ok for valid tokens — whether or not digests were on. Only the
  // digest key is touched; other preferences (and the locked money class)
  // are never modified by this route.
  await pool.query(
    `UPDATE sellers
        SET profile = jsonb_set(
              COALESCE(profile, '{}'::jsonb),
              '{notification_prefs,digest}',
              '"none"'::jsonb
            )
      WHERE id = $1`,
    [sellerId],
  );
  const rows = await pool.query<{ prefs: unknown }>(
    "SELECT profile->'notification_prefs' AS prefs FROM sellers WHERE id = $1", [sellerId],
  );
  const preferences = parseNotificationPrefs(rows.rows[0]?.prefs);
  res.json({ ok: true, message: "Digests are off. Transactional email about your orders and money stays on.", preferences });
}));

// THI-1522 (spec docs/specs/email-verification-confirmation.md): every HTML
// response of /verify-email carries the capability-URL hardening (F15 — the
// request URL carries the token): never cached, referrer never leaves the
// origin. One helper so the header set happens in exactly one place.
function sendVerifyEmailHtml(res: Response, status: number, html: string): void {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "same-origin");
  res.status(status).send(html);
}

// THI-760 Phase 0 / THI-762: consume a verification token from an email link
// (browser-friendly GET). Uniform failure: unknown, expired, reused, and
// malformed tokens are one 400 body — no account identifier is input, so
// there is nothing to enumerate; success is the only signal. Rate-limited
// per IP: tokens are 256-bit random (brute force is not the threat), the cap
// just keeps the link-consumption endpoint from hammering the DB.
// THI-1522: the primary consumer is a human clicking the email link, so the
// three respond sites branch on ONE negotiation up front — browsers (Accept
// prefers text/html) get the friendly confirmation pages from
// src/web-pages.ts, while every other client keeps today's JSON byte-for-byte
// ("json" is listed first on purpose: `Accept: */*` — what default fetch
// sends — matches it, preserving the programmatic contract). Handler order
// of operations is unchanged: limiter → token check → security event → respond.
api.get("/verify-email", asyncHandler(async (req: Request, res: Response) => {
  const wantsHtml = req.accepts(["json", "html"]) === "html";
  if (!emailVerifyLimiter.allow(`ip:${clientIp(req)}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/verify-email" }, { ip: clientIp(req) });
    if (wantsHtml) sendVerifyEmailHtml(res, 429, emailVerificationRateLimitedPage());
    else res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const sellerId = EMAIL_VERIFICATION_TOKEN_RE.test(token) ? await verifyEmailToken(token) : null;
  if (!sellerId) {
    if (wantsHtml) sendVerifyEmailHtml(res, 400, emailVerificationFailedPage()); // one fixed body — no oracle
    else res.status(400).json({ error: "Invalid or expired verification link." });
    return;
  }
  logSecurityEvent({ type: "email_verified", outcome: "success" }, { sellerId });
  if (wantsHtml) sendVerifyEmailHtml(res, 200, emailVerifiedPage());
  else res.json({ ok: true, email_verified: true });
}));

// THI-760 Phase 0 / THI-762: resend (or first-time issue, for legacy accounts)
// the verification email. Session-auth only, 3/hour per account. The response
// is uniform ok:true for every account state — already-verified, no-email
// (OAuth accounts), and bounce-suppressed accounts get the same body as a
// real send; the caller is the session owner, so there is no cross-account
// enumeration surface, and the mailer (dry-run in Phase 0) records the truth.
api.post("/me/resend-email-verification", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage email verification." });
    return;
  }
  if (!emailResendLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent(
      { type: "rate_limit", route: "/api/me/resend-email-verification" },
      { sellerId: seller.id },
    );
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const issued = await issueEmailVerification(seller.id);
  const token = issued?.status === "issued" ? issued.token : null;
  if (issued?.status === "issued") {
    try {
      await sendMail(verificationEmailMessage(issued.email, issued.token));
    } catch (err) {
      console.error("email verification send failed (ignored):", err);
    }
  }
  const body: { ok: true; email_verification?: { token: string; expires_in_s: number } } = { ok: true };
  // Show-once dev surfacing (same rule as signup): the plaintext token appears
  // in a response only outside production.
  if (token && process.env.NODE_ENV !== "production") {
    body.email_verification = { token, expires_in_s: EMAIL_VERIFICATION_TTL_S };
  }
  res.set("Cache-Control", "no-store"); // the dev body may carry the show-once token
  res.json(body);
}));

// THI-114 (security doc §6 H2): rotate the seller API key. Session-auth only;
// the new key is returned exactly once and the old one dies atomically with
// the UPDATE (hash replaced; THI-158 contract — there is no plaintext column).
// The same UPDATE bumps sellers.session_epoch (THI-114 spec item 3), revoking
// every outstanding session cookie — the response re-signs the acting session
// at the new epoch so the seller rotating their own key stays logged in while
// any other session (e.g. a stolen browser) is revoked.
api.post("/me/api-key", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage your API key." });
    return;
  }
  if (!apiKeyRotateLimiter.allow(`seller:${seller.id}`)) {
    res.status(429).json({ error: "Too many regenerations. Try again later." });
    return;
  }
  const rotated = await regenerateApiKey(seller.id);
  if (!rotated) {
    // Session was valid but the row vanished between the two queries.
    res.status(404).json({ error: "Account not found." });
    return;
  }
  res.cookie(
    SESSION_COOKIE,
    signSession(seller.id, rotated.sessionEpoch),
    sessionCookieOptions(),
  );
  res.set("Cache-Control", "no-store"); // show-once: never cache the plaintext key
  res.json({ api_key: rotated.apiKey });
}));

// --- bring-your-own LLM credential (spec THI-186 Phase 1 / THI-189) ----------

// Session-auth-only surface for the seller's own OpenAI-compatible chat key.
// The plaintext key appears exactly once — in the PUT body — and never in any
// response, log line, or cache (no-store on all three routes). Every write
// passes the verify probe FIRST (spec §2: a failed verify never touches the
// DB), so a stored credential is always one a 1-token call with tools already
// accepted.
const llmCredentialPutSchema = z.object({
  api_key: z.string().min(20).max(400),
  model: z.string().min(1).max(100),
  base_url: z.string().max(500).optional(),
  label: z.string().max(80).optional(),
});

/** User-facing text for a failed verify probe. The probe's message is already
 *  sanitized in src/llm-credentials.ts (key material stripped, bounded);
 *  this only prefixes phrasing. */
function llmVerifyErrorText(v: VerifyLlmCredentialResult & { ok: false }): string {
  switch (v.reason) {
    case "unauthorized":
      return `The endpoint rejected this API key (${v.message}).`;
    case "model_rejected":
      return `The endpoint rejected this model (${v.message}).`;
    case "bad_endpoint":
      return `The endpoint did not accept the request (${v.message}).`;
    case "timeout":
      return "The endpoint timed out — try again.";
    default:
      return `Could not verify the key against the endpoint (${v.message}).`;
  }
}

api.get("/me/llm-credential", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage your chat model." });
    return;
  }
  // Metadata only — the stored key material can never appear here (the
  // store never returns ciphertext, and decryption never runs on GET).
  const credential = await getLlmCredential(seller.id);
  res.set("Cache-Control", "no-store");
  res.json({ byo_enabled: byoMasterKeyConfigured(), credential });
}));

api.put("/me/llm-credential", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage your chat model." });
    return;
  }
  if (!llmCredentialLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/me/llm-credential" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many changes — try again later." });
    return;
  }
  // Fail closed the same way the store does: no master key, no feature.
  if (!byoMasterKeyConfigured()) {
    res.status(503).json({ error: "This server does not accept custom model keys." });
    return;
  }
  const parsed = llmCredentialPutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Need api_key (20–400 chars), model (1–100), optional base_url and label." });
    return;
  }
  const { api_key, model, base_url, label } = parsed.data;
  // Tool-calling gate (spec §4): chat needs tools, so only tool-capable
  // models may be stored. The model string is the seller's own input echoed
  // back to them only, never logged.
  if (!modelAllowedForByo(model)) {
    res.status(400).json({ error: `Model "${model}" is not on this server's list of tool-calling models.` });
    return;
  }
  const completionsUrl = normalizeBaseUrl(base_url);
  if (!completionsUrl) {
    res.status(400).json({ error: "base_url must be an https URL of an OpenAI-compatible endpoint (or omitted)." });
    return;
  }
  // Verify-before-write: a key the endpoint rejects (or an endpoint without
  // tool support) is never stored. Errors carry sanitized provider text only.
  const verify = await verifyLlmCredential({ apiKey: api_key, completionsUrl, model });
  if (!verify.ok) {
    res.status(400).json({ error: llmVerifyErrorText(verify) });
    return;
  }
  const credential = await upsertLlmCredential(seller.id, {
    label: label?.trim() ?? "",
    model,
    baseUrl: base_url?.trim() ? base_url.trim() : null,
    apiKey: api_key,
  });
  res.set("Cache-Control", "no-store");
  res.json({ credential });
}));

api.delete("/me/llm-credential", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage your chat model." });
    return;
  }
  // Works even with no master key (users can always remove what they stored).
  await deleteLlmCredential(seller.id);
  res.set("Cache-Control", "no-store");
  res.json({ ok: true });
}));

// --- Sign in with ChatGPT plan usage (spec THI-193 §3.2/§5, PR-2) -----------

// Session-authenticated, flag-gated browser OAuth surface (connect →
// callback → status/disconnect). Fail closed (§3.1): when
// chatgptOauthEnabled() is off every route below is 404 — a disabled
// surface is indistinguishable from an absent one (admin-route pattern),
// and the connect route sets no cookie. Tokens never reach the browser in
// any response, redirect URL or log line; provider failures surface as
// fixed /login.html?chatgpt=<slug> redirects only (bounded sanitized
// slugs). The flow mechanics live in src/chatgpt-oauth-flow.ts.

function readChatgptTxCookie(req: Request): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === CHATGPT_TX_COOKIE) return rest.join("=");
  }
  return undefined;
}

api.get("/me/chatgpt", asyncHandler(async (req: Request, res: Response) => {
  if (!chatgptOauthEnabled()) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage your ChatGPT connection." });
    return;
  }
  // Metadata only — getChatgptConnection never decrypts, so no token
  // material can appear here (§3.2: no tokens, no scopes string).
  const connection = await getChatgptConnection(seller.id);
  res.set("Cache-Control", "no-store");
  res.json({
    enabled: true,
    connected: connection !== null,
    fingerprint: connection?.fingerprint ?? null,
    model: connection?.model ?? null,
    plan_usage: true,
  });
}));

api.get("/me/chatgpt/connect", asyncHandler(async (req: Request, res: Response) => {
  if (!chatgptOauthEnabled()) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to connect your ChatGPT account." });
    return;
  }
  if (!chatgptConnectLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/me/chatgpt/connect" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many attempts — try again later." });
    return;
  }
  // Same fail-closed posture as the BYO PUT: no master key, no feature —
  // and the flow needs an exact redirect URI before it can start.
  const clientId = envValue("CHATGPT_OAUTH_CLIENT_ID");
  const redirectUri = chatgptOauthRedirectUri();
  if (!byoMasterKeyConfigured() || !clientId || !redirectUri) {
    res.status(503).json({ error: "ChatGPT sign-in is not configured on this server." });
    return;
  }
  const { url, cookie } = buildChatgptConnect(redirectUri, clientId);
  res.cookie(CHATGPT_TX_COOKIE, cookie, chatgptTxCookieOptions());
  res.redirect(302, url);
}));

api.get("/me/chatgpt/callback", asyncHandler(async (req: Request, res: Response) => {
  if (!chatgptOauthEnabled()) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to connect your ChatGPT account." });
    return;
  }
  // Every outcome below clears the tx cookie (§3.2) and ends in a redirect
  // with a fixed slug — never provider text, never tokens.
  const fail = (slug: "error" | "declined" | "plan_not_enabled") => {
    res.clearCookie(CHATGPT_TX_COOKIE, chatgptTxCookieClearOptions());
    res.redirect(302, `/login.html?chatgpt=${slug}`);
  };
  // Consume the tx ONCE, server-side (signature/expiry/single-use checked
  // and burned in one step) — then bind the callback to it via the state
  // echo. A missing/expired/reused cookie or a mismatched state never
  // reaches the exchange.
  const tx = consumeChatgptTx(readChatgptTxCookie(req));
  const q = req.query as Record<string, unknown>;
  const state = typeof q.state === "string" ? q.state : "";
  if (!tx || state !== tx.state) {
    fail("error");
    return;
  }
  if (q.error === "access_denied") {
    fail("declined");
    return;
  }
  const code = typeof q.code === "string" ? q.code : "";
  const clientId = envValue("CHATGPT_OAUTH_CLIENT_ID");
  const redirectUri = chatgptOauthRedirectUri();
  if (code.length === 0 || code.length > 512 || !clientId || !redirectUri || !byoMasterKeyConfigured()) {
    fail("error");
    return;
  }
  const exchange = await exchangeChatgptAuthorizationCode({ code, redirectUri, clientId, verifier: tx.verifier });
  if (!exchange) {
    fail("error");
    return;
  }
  // §2: a valid ID token alone does not authorize plan usage — verify the
  // token (iss/aud/exp/iat/nonce/sub via jose + remote JWKS), then gate on
  // the granted scopes before anything is stored.
  const sub = await verifyChatgptIdToken(exchange.idToken, tx.nonce, clientId);
  if (!sub) {
    fail("error");
    return;
  }
  if (!exchange.scopes.split(/\s+/).includes(CHATGPT_PLAN_USAGE_SCOPE)) {
    fail("plan_not_enabled");
    return;
  }
  const model = await fetchChatgptDefaultModel(exchange.accessToken);
  if (!model) {
    fail("error");
    return;
  }
  await upsertChatgptConnection(
    seller.id,
    {
      accessToken: exchange.accessToken,
      refreshToken: exchange.refreshToken,
      idToken: exchange.idToken,
      scopes: exchange.scopes,
      accessExpiresAt: exchange.accessExpiresAt,
      earliestRefreshAt: exchange.earliestRefreshAt,
      sub,
    },
    model,
  );
  res.clearCookie(CHATGPT_TX_COOKIE, chatgptTxCookieClearOptions());
  res.redirect(302, "/login.html?chatgpt=connected");
}));

api.delete("/me/chatgpt", asyncHandler(async (req: Request, res: Response) => {
  if (!chatgptOauthEnabled()) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage your ChatGPT connection." });
    return;
  }
  // Best-effort revocation FIRST (§3.2): the row is deleted either way — a
  // stored-but-revoked pair is worthless. An unreadable bundle (master key
  // rotated/lost, tamper) or an unconfirmed revoke still deletes and flags
  // revocation_unconfirmed so the UI can tell the seller to also remove the
  // app in ChatGPT settings. No row ⇒ no revoke attempt, no flag.
  let revocationUnconfirmed = false;
  try {
    const refreshToken = await getChatgptRefreshToken(seller.id);
    if (refreshToken) {
      const clientId = envValue("CHATGPT_OAUTH_CLIENT_ID");
      revocationUnconfirmed = !clientId || !(await revokeChatgptRefreshToken(refreshToken, clientId));
    }
  } catch {
    revocationUnconfirmed = true;
  }
  await deleteChatgptConnection(seller.id);
  res.clearCookie(CHATGPT_TX_COOKIE, chatgptTxCookieClearOptions());
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, ...(revocationUnconfirmed ? { revocation_unconfirmed: true } : {}) });
}));

// --- item images (browser upload) -------------------------------------------

// Raw body for image uploads: express.raw with the image content types only.
const imageUpload = express.raw({ type: ["image/jpeg", "image/png", "image/webp", "image/gif"], limit: MAX_IMAGE_BYTES + 64 * 1024 });

// THI-140 (THI-123 obs 2): pre-auth IP gate for the upload route. Mounted
// BEFORE the express.raw buffer so an unauthenticated flood is answered 429
// before the per-request session lookup and before up to ~5 MB of in-memory
// body buffering per request. Sync by design — awaiting anything here would
// reintroduce the cost this gate exists to avoid. Coarser than the seller
// bucket (clients behind one NAT share it) and deliberately generous (4× the
// per-seller cap): it bounds anonymous flood cost, while legitimate
// per-seller use stays governed by imageUploadLimiter.
function imageUploadIpGate(req: Request, res: Response, next: NextFunction): void {
  if (!imageUploadIpLimiter.allow(`ip:${clientIp(req)}`)) {
    // THI-144: the gate is pre-auth, so the flood is anonymous — the event
    // carries the IP (the only attribution available), never a body.
    logSecurityEvent({ type: "rate_limit", route: "/api/items/:id/images" }, { ip: clientIp(req) });
    res.status(429).json({ error: "Too many uploads — try again later." });
    return;
  }
  next();
}

api.post("/items/:id/images", imageUploadIpGate, imageUpload, asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to add photos." });
    return;
  }
  // THI-110 (H3): the upload route is authenticated, so key the bucket by
  // seller, not IP (IP attribution was the H1 bug; seller keys are exact).
  if (!imageUploadLimiter.allow(`seller:${seller.id}`)) {
    // THI-144: same convention as the auth-surface limiters (THI-112) — a
    // bounded-but-silent reject is a logging/monitoring failure.
    logSecurityEvent({ type: "rate_limit", route: "/api/items/:id/images" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many uploads — try again later." });
    return;
  }
  const mediaType = (req.headers["content-type"] ?? "").split(";")[0].trim();
  const data = req.body as Buffer;
  // THI-140 (THI-123 obs 1): a non-image Content-Type (e.g. application/json
  // under the express.json limit) reaches the handler with req.body already a
  // parsed object, not bytes — the length checks below would slide past it on
  // `undefined`. Guard structurally: only a raw Buffer body proceeds to
  // addItemImage; any other body shape is a client error (400), never a
  // validator fault (500).
  if (!Buffer.isBuffer(data)) {
    res.status(400).json({ error: "Send the image bytes as the raw request body with an image Content-Type." });
    return;
  }
  if (data.length === 0) {
    res.status(400).json({ error: "Empty upload — send the image bytes as the request body." });
    return;
  }
  const result = await addItemImage(seller.id, paramStr(req.params.id), data, mediaType);
  if ("error" in result) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ url: result.url });
}));

// THI-308 PR 4 (spec rev 2, Security THI-314 F4–F7): owner-side photo
// mutation — delete one member of items.images and reorder the array. The
// images array is the source of truth; files on disk are best-effort
// residue. Mutations draw from their own limiter bucket (F6) so delete /
// reorder churn can never eat a seller's upload quota — every 429 is logged
// per the THI-144 convention.

const SERVER_IMAGE_PREFIX = "/img/items/"; // storage-managed members; everything else is an external URL

/** F4: the only string that may ever reach path.join below. Generated names
 *  are `{itemId}-{base36}.{ext}`, so `[\w.-]` covers every stored file; the
 *  explicit basename/separator checks are belt-and-braces on top (spec asks
 *  for `path.basename(filename) !== filename` rejection). Express decodes
 *  path params AFTER routing, so an encoded `..%2F` arrives here as "../"
 *  and dies at this gate — 400 with a fixed string, no echo (F7). */
function validStoredFilename(filename: string): boolean {
  return (
    filename.length > 0 &&
    filename.length <= 300 &&
    !filename.includes("/") &&
    !filename.includes("\\") &&
    filename !== "." &&
    filename !== ".." &&
    path.basename(filename) === filename &&
    /^[\w.-]+$/.test(filename)
  );
}

api.delete("/items/:id/images/:filename", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage photos." });
    return;
  }
  if (!imageMutationLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/items/:id/images/:filename" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many photo changes — try again later." });
    return;
  }
  // F4-secondary: an external-URL member is removable too — it is matched
  // exactly against images[] and never touches the filesystem. Anything else
  // is a stored filename and must pass the traversal gate first.
  const raw = paramStr(req.params.filename);
  let member: string;
  if (/^https?:\/\//i.test(raw)) {
    member = raw;
  } else {
    if (!validStoredFilename(raw)) {
      res.status(400).json({ error: "Invalid photo reference." });
      return;
    }
    member = `${SERVER_IMAGE_PREFIX}${raw}`;
  }
  // F5: one atomic statement — membership, ownership and the removal are a
  // single row update, so a photo appended concurrently with this delete is
  // removed-none-of (array_remove only drops the matched member) and can
  // never be lost to a read-modify-write race. Zero rows means: no such
  // item, not this seller's, or not a member — all three answer the same
  // unified 404 (F7: no enumeration oracle, fixed string, no echo).
  const removed = await pool.query<{ images: string[]; photo_required: boolean }>(
    `UPDATE items SET images = array_remove(images, $2)
     WHERE id = $1 AND seller_id = $3 AND $2 = ANY(images)
     RETURNING images, photo_required`,
    [req.params.id, member, seller.id],
  );
  if (removed.rows.length === 0) {
    res.status(404).json({ error: "Item not found or not owned by this seller." });
    return;
  }
  const { images, photo_required } = removed.rows[0];
  // F4: unlink only a server-stored file of THIS item, only after the row
  // update committed. The array is the source of truth — a failed unlink is a
  // logged warning and the request still succeeds (F7).
  if (member.startsWith(`${SERVER_IMAGE_PREFIX}${req.params.id}-`)) {
    const stored = member.slice(SERVER_IMAGE_PREFIX.length);
    await unlink(path.join(uploadsDir(), "items", stored)).catch((err: unknown) => {
      console.warn(`[images] best-effort unlink of stored photo failed: ${(err as Error).message}`);
    });
  }
  const visible = !photo_required || images.length > 0;
  res.set("Cache-Control", "no-store");
  res.json({
    images,
    visible,
    // Deleting the last photo of a photo_required listing returns it to
    // pending — hidden from every feed until a photo lands again.
    ...(photo_required && images.length === 0
      ? { warning: "This listing is hidden from search until you add a photo." }
      : {}),
  });
}));

const imageOrderSchema = z.object({
  images: z.array(z.string().min(1).max(500)).max(MAX_IMAGES_PER_ITEM), // array ≤ 12, short elements; the 256 kb JSON body cap already bounds the request
});

api.put("/items/:id/images/order", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage photos." });
    return;
  }
  if (!imageMutationLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/items/:id/images/order" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many photo changes — try again later." });
    return;
  }
  const parsed = imageOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: `Send images as an array of up to ${MAX_IMAGES_PER_ITEM} photo references.` });
    return;
  }
  const next = parsed.data.images;
  const current = await pool.query<{ images: string[] }>(
    "SELECT images FROM items WHERE id = $1 AND seller_id = $2",
    [req.params.id, seller.id],
  );
  if (current.rows.length === 0) {
    res.status(404).json({ error: "Item not found or not owned by this seller." });
    return;
  }
  const cur = current.rows[0].images ?? [];
  // Exact permutation: same length and same multiset (order is the only
  // degree of freedom). Partial sets, duplicates and foreign references are
  // 400 — reorder can never smuggle an add or a delete past this gate.
  const sortedCur = [...cur].sort();
  const sortedNext = [...next].sort();
  if (sortedCur.length !== sortedNext.length || sortedCur.some((v, i) => v !== sortedNext[i])) {
    res.status(400).json({ error: "Photos must be the exact same set as the current ones." });
    return;
  }
  // F5 optimistic-concurrency guard: the write lands only against the exact
  // array the permutation was validated against. A concurrent append, delete
  // or reorder that slipped in between flips the WHERE to zero rows → 409
  // with a re-read. Replay-safe by construction: the same body twice still
  // matches (images is already $next), so the second call is a 200 no-op.
  const updated = await pool.query<{ images: string[] }>(
    "UPDATE items SET images = $3 WHERE id = $1 AND seller_id = $2 AND images = $4 RETURNING images",
    [req.params.id, seller.id, next, cur],
  );
  if (updated.rows.length === 0) {
    const reread = await pool.query<{ images: string[] }>(
      "SELECT images FROM items WHERE id = $1 AND seller_id = $2",
      [req.params.id, seller.id],
    );
    res.set("Cache-Control", "no-store");
    res.status(409).json({ error: "Photos changed since the page loaded — showing the current set.", images: reread.rows[0]?.images ?? [] });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json({ images: updated.rows[0].images });
}));

// --- item reports (spec docs/specs/item-reports.md, THI-788 step 2) ----------
// Session-authed Report action: canned cause + required motivation, one row
// per board triage. Logic (dedupe, hourly cap, self-report guard) lives in
// src/reports.ts — this handler only wires auth, validation and status
// mapping (same layering as the wanted surface, THI-439 §6.3). Anonymous
// users 401 here; the frontend hides the action entirely.

const itemReportSchema = z.object({
  reason: z.enum(REPORT_REASONS),
  motivation: z.string().min(MIN_MOTIVATION_CHARS).max(MAX_MOTIVATION_CHARS), // required free text; DB CHECK mirrors
});

api.post("/items/:id/report", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to report items." });
    return;
  }
  const parsed = itemReportSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: `Pick a reason and describe the problem in ${MIN_MOTIVATION_CHARS}–${MAX_MOTIVATION_CHARS} characters.` });
    return;
  }
  try {
    const report = await createItemReport({
      itemId: paramStr(req.params.id),
      reporterAccountId: seller.id,
      reason: parsed.data.reason,
      motivation: parsed.data.motivation,
    });
    res.status(201).json({ ok: true, report_id: report.id });
  } catch (err) {
    if (err instanceof ItemReportError) {
      const status =
        err.code === "not_found" ? 404 :
        err.code === "duplicate" ? 409 :
        err.code === "rate_limited" ? 429 : 400; // validation | own_item
      res.status(status).json({ error: err.message });
      return;
    }
    throw err;
  }
}));

// --- order reviews, write side (spec docs/specs/order-reviews.md, PR 1) ---
// Session-authed browser surface for the order page: post / edit / read
// your own review. Logic (eligibility, dedupe, snapshots, screening, the
// hourly write bucket) lives in src/reviews.ts — these handlers only wire
// auth, validation and status mapping (same layering as reports/wanted).
// All three are no-store (personal page data).

const reviewWriteSchema = z.object({
  rating: z.number().int().min(1).max(5),
  text: z.string().max(MAX_REVIEW_TEXT_CHARS).optional(),
});

/** Zod failure → field-specific message (spec: field-specific, generic for
 *  contact info — that one comes from the module and never names a rule). */
function reviewParseError(issues: z.ZodIssue[]): string {
  if (issues[0]?.path[0] === "text") {
    return `Review text is limited to ${MAX_REVIEW_TEXT_CHARS} characters.`;
  }
  return "Pick a star rating from 1 to 5.";
}

/** Review-module error → response (spec error tables). */
function reviewErrorResponse(err: ReviewError, res: Response): void {
  switch (err.code) {
    case "not_found":
    case "none_yet":
      res.status(404).json({ error: err.message });
      return;
    case "duplicate":
      res.status(409).json({ error: err.message });
      return;
    case "rate_limited":
      res.status(429).json({ error: err.message });
      return;
    case "edit_window_closed":
    case "hidden":
      res.status(403).json({ error: err.message });
      return;
    default: // validation | contact_info | not_eligible
      res.status(400).json({ error: err.message });
      return;
  }
}

/** The 201/200 review body: rating, text, created_at, editable_until. */
function reviewWriteBody(view: { rating: number; text: string | null; created_at: Date; editable_until: Date }) {
  return {
    rating: view.rating,
    text: view.text,
    created_at: view.created_at.toISOString(),
    editable_until: view.editable_until.toISOString(),
  };
}

api.post("/orders/:id/review", asyncHandler(async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to review your orders." });
    return;
  }
  const parsed = reviewWriteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: reviewParseError(parsed.error.issues) });
    return;
  }
  try {
    const { view } = await postReview({
      orderId: paramStr(req.params.id),
      buyerId: seller.id,
      rating: parsed.data.rating,
      text: parsed.data.text,
    });
    res.status(201).json({ ok: true, review: reviewWriteBody(view) });
  } catch (err) {
    if (err instanceof ReviewError) {
      reviewErrorResponse(err, res);
      return;
    }
    throw err;
  }
}));

api.patch("/orders/:id/review", asyncHandler(async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to review your orders." });
    return;
  }
  const parsed = reviewWriteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: reviewParseError(parsed.error.issues) });
    return;
  }
  try {
    // Form semantics (spec): replaces both fields; text omitted ⇒ NULL.
    const { view } = await editReview({
      orderId: paramStr(req.params.id),
      buyerId: seller.id,
      rating: parsed.data.rating,
      text: parsed.data.text,
    });
    res.json({ ok: true, review: reviewWriteBody(view) });
  } catch (err) {
    if (err instanceof ReviewError) {
      reviewErrorResponse(err, res);
      return;
    }
    throw err;
  }
}));

api.get("/orders/:id/review", asyncHandler(async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to review your orders." });
    return;
  }
  try {
    const review = await getOrderReview({ orderId: paramStr(req.params.id), callerId: seller.id });
    res.json({
      review: review && {
        rating: review.rating,
        text: review.text,
        status: review.status,
        created_at: review.created_at.toISOString(),
        edited_at: review.edited_at ? review.edited_at.toISOString() : null,
        editable_until: review.editable_until.toISOString(),
        editable: review.editable,
      },
    });
  } catch (err) {
    if (err instanceof ReviewError) {
      reviewErrorResponse(err, res);
      return;
    }
    throw err;
  }
}));

// --- order reviews, public read (spec docs/specs/order-reviews.md, PR 2) ---
// The profile list + item-card summary surface: anonymous, published-only,
// cacheable public data (a short window — the write side is 30-day-editable,
// so staleness is bounded and harmless). The capped summary (K), the
// tie-broken cursor and the privacy shape all live in src/reviews.ts
// listSellerReviews — the one shared function the get_seller_reviews MCP
// tool also calls, so the two surfaces cannot drift.

const sellerReviewsQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int("limit must be a whole number.")
    .min(0, "limit must be between 0 and 50.")
    .max(50, "limit must be between 0 and 50.")
    .default(10),
  before: z.string().max(200).optional(),
});

api.get("/sellers/:id/reviews", asyncHandler(async (req: Request, res: Response) => {
  const parsed = sellerReviewsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid query." });
    return;
  }
  try {
    const body = await listSellerReviews({
      sellerId: paramStr(req.params.id),
      limit: parsed.data.limit,
      before: parsed.data.before,
    });
    res.set("Cache-Control", "public, max-age=60");
    res.json(body);
  } catch (err) {
    if (err instanceof ReviewError) {
      reviewErrorResponse(err, res); // not_found → 404, validation → 400
      return;
    }
    throw err;
  }
}));

// Review reports (order-reviews spec PR 3): any signed-in account except the
// author flags a review — same canned causes and 10–1000 motivation rule as
// item reports, same shared hourly bucket (5/h per account). Logic lives in
// src/reports.ts (createReviewReport); this handler only wires auth,
// validation and status mapping (the item-report layering).
const reviewReportSchema = z.object({
  reason: z.enum(REPORT_REASONS),
  motivation: z.string().min(MIN_MOTIVATION_CHARS).max(MAX_MOTIVATION_CHARS), // required free text; DB CHECK mirrors
});

api.post("/reviews/:id/report", asyncHandler(async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to report reviews." });
    return;
  }
  const parsed = reviewReportSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: `Pick a reason and describe the problem in ${MIN_MOTIVATION_CHARS}–${MAX_MOTIVATION_CHARS} characters.` });
    return;
  }
  try {
    const report = await createReviewReport({
      reviewId: paramStr(req.params.id),
      reporterAccountId: seller.id,
      reason: parsed.data.reason,
      motivation: parsed.data.motivation,
    });
    res.status(201).json({ ok: true, report_id: report.id });
  } catch (err) {
    if (err instanceof ReviewReportError) {
      const status =
        err.code === "not_found" ? 404 :
        err.code === "duplicate" ? 409 :
        err.code === "rate_limited" ? 429 : 400; // validation | own_review
      res.status(status).json({ error: err.message });
      return;
    }
    throw err;
  }
}));

// --- wanted listings, browser CRUD (spec THI-439 §6.3 — protected path) ------
// Session-authed browser surface for the funnel form + my-wanted management
// (public/wanted.js). Every body routes through src/wanted.ts only — caps,
// quota, scrub and events are the module's, never bypassed (same layering
// note as THI-360 §5). 20 writes/hour per seller; 429s log rate_limit events
// (THI-144 convention). Field shapes and the limiter live in
// src/wanted-writes.ts, shared with the MCP tools.

const wantedEditSchema = z.object(wantedEditShape);

/** Session seller or 401 — the wanted surface is login-first (the /wanted
 *  board is public; writes are not). */
async function wantedSeller(req: Request, res: Response): Promise<{ id: string } | null> {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to manage your wanted listings." });
    return null;
  }
  return seller;
}

/** Wanted-module error → response. Same mapping for every write route. */
function wantedErrorResponse(e: unknown, res: Response): void {
  if (e instanceof WantedLimitError) {
    res.status(429).json({ error: e.message });
    return;
  }
  if (e instanceof ContactInfoError) {
    // The message is the generic contactInfoMessage — never echoes which
    // rule tripped, so it cannot be used as an oracle to evade the scrub.
    res.status(400).json({ error: e.message });
    return;
  }
  if (e instanceof WantedValidationError) {
    res.status(400).json({ error: e.message });
    return;
  }
  if (e instanceof WantedNotFoundError) {
    res.status(404).json({ error: "Wanted listing not found." });
    return;
  }
  throw e; // unknown: the terminal error middleware owns it
}

api.post("/wanted", asyncHandler(async (req: Request, res: Response) => {
  const seller = await wantedSeller(req, res);
  if (!seller) return;
  if (!wantedWriteLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/wanted" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many wanted-listing changes. Try again later." });
    return;
  }
  const parsed = wantedCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid wanted listing." });
    return;
  }
  let created;
  try {
    created = await createWantedWithAlert(seller.id, parsed.data);
  } catch (e) {
    wantedErrorResponse(e, res);
    return;
  }
  res.set("Cache-Control", "no-store");
  res.status(201).json({ wanted: wantedToPublic(created.wanted), alert_saved: created.alertSaved });
}));

api.get("/wanted/mine", asyncHandler(async (req: Request, res: Response) => {
  const seller = await wantedSeller(req, res);
  if (!seller) return;
  const { wanteds } = await listMyWanted(seller.id);
  res.set("Cache-Control", "no-store");
  // Raw field shape (not wantedToPublic): the management UI edits
  // budget_min_cents/budget_max_cents directly. embedding is never selected
  // (R4 discipline); buyer_id IS selected by the shared row query and
  // stripped in the destructure below — the strip, not the SELECT, is the
  // invariant (THI-453 N1: comments must state it as it is).
  res.json({
    wanteds: wanteds.map(({ buyer_id: _b, embedding: _e, ...w }) => ({
      ...w,
      budget: w.budget_min_cents !== null || w.budget_max_cents !== null
        ? { min_cents: w.budget_min_cents, max_cents: w.budget_max_cents, currency: w.currency }
        : null,
      days_left: Math.max(0, Math.ceil((w.expires_at.getTime() - Date.now()) / 86_400_000)),
    })),
  });
}));

api.put("/wanted/:id", asyncHandler(async (req: Request, res: Response) => {
  const seller = await wantedSeller(req, res);
  if (!seller) return;
  if (!wantedWriteLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/wanted/:id" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many wanted-listing changes. Try again later." });
    return;
  }
  const parsed = wantedEditSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid changes." });
    return;
  }
  const fields = { ...parsed.data };
  try {
    const row = await updateWanted(paramStr(req.params.id), seller.id, { fields });
    res.set("Cache-Control", "no-store");
    res.json({ wanted: wantedToPublic(row) });
  } catch (e) {
    wantedErrorResponse(e, res);
  }
}));

api.post("/wanted/:id/expire", asyncHandler(async (req: Request, res: Response) => {
  const seller = await wantedSeller(req, res);
  if (!seller) return;
  if (!wantedWriteLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/wanted/:id/expire" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many wanted-listing changes. Try again later." });
    return;
  }
  try {
    const row = await updateWanted(paramStr(req.params.id), seller.id, { expire: true });
    res.set("Cache-Control", "no-store");
    res.json({ wanted: wantedToPublic(row) });
  } catch (e) {
    wantedErrorResponse(e, res);
  }
}));

api.post("/wanted/:id/renew", asyncHandler(async (req: Request, res: Response) => {
  const seller = await wantedSeller(req, res);
  if (!seller) return;
  if (!wantedWriteLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/wanted/:id/renew" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many wanted-listing changes. Try again later." });
    return;
  }
  try {
    const row = await updateWanted(paramStr(req.params.id), seller.id, { renew: true });
    res.set("Cache-Control", "no-store");
    res.json({ wanted: wantedToPublic(row) });
  } catch (e) {
    wantedErrorResponse(e, res);
  }
}));

// --- chat -------------------------------------------------------------------

const chatSchema = z.object({
  message: z.string().min(1).max(4000),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(8000) }))
    .max(24)
    .default([]),
  // THI-1951: optional request locale ("it", "en-US", …) so replies follow the
  // user's language. Strict tag pattern — the value is request data and must
  // never carry prompt text; the browser's Accept-Language is the fallback when
  // absent (resolveReplyLocale), so old clients keep working.
  locale: z.string().max(35).regex(LOCALE_TAG_RE).optional(),
});

// No inner try/catch → next(e): asyncHandler forwards rejections to the
// terminal middleware — one idiom everywhere (THI-59, spec THI-58 D1).

/** THI-193 §3.4 resolution order (rev fa3288ff; extends THI-197): user
 *  OAuth → user key → company (null). OAuth wins when the flag is on and a
 *  row resolves a fresh plan-scoped token — expired ones refresh HERE,
 *  before the turn; terminal refresh errors already deleted the row (PR-1)
 *  and fall through. Resolvers return null for fail-closed states and
 *  throw only on tamper — logged as a fixed slug, still falling through.
 *  No mid-turn switching (THI-197 posture). */
async function resolveByoCredential(sellerId: string): Promise<ResolvedLlmCredential | null> {
  try {
    const oauth = await resolveChatgptCredential(sellerId);
    if (oauth) return oauth;
  } catch {
    logSecurityEvent({ type: "byo_credential_error", route: "/api/chat" }, { sellerId });
  }
  try {
    return await resolveLlmCredential(sellerId);
  } catch {
    logSecurityEvent({ type: "byo_credential_error", route: "/api/chat" }, { sellerId });
    return null;
  }
}

// THI-814 (P1-2, ADR 0009): session-authenticated draft endpoint for the web
// UI (P1-5, platform repo). Same core function, same per-seller limiter and
// deployment-wide budget as the draft_listing MCP tool (spec §3.3). No
// persistence — the response is the product; publishing stays an explicit
// create_listing call by the seller.
api.post("/draft-listing", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req);
  if (!seller) {
    res.status(401).json({ error: "Sign in to draft a listing." });
    return;
  }
  if (!extractionSellerLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/draft-listing" }, { sellerId: seller.id });
    res.status(429).json({ error: "Draft limit reached (10 per hour) — try again later.", code: "rate_limited" });
    return;
  }
  const parsed = draftListingRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide text (≤500 chars) and/or one photo (jpeg, png, webp or gif, base64)." });
    return;
  }
  try {
    res.json(await draftListing({ ...parsed.data, sellerId: seller.id }));
  } catch (e) {
    if (e instanceof ExtractionError) {
      // Same posture as the chat route: not-configured is a deployment state
      // (503), invalid input is client error (400), budget/rate exhaustion is
      // 429 with a try-again-tomorrow message; provider failure is 503.
      const status =
        e.code === "invalid_image" ? 400
        : e.code === "extraction_budget_exhausted" ? 429
        : 503; // extraction_not_configured | extraction_provider_unavailable
      res.status(status).json({ error: e.message, code: e.code });
      return;
    }
    throw e;
  }
}));

api.post("/chat", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  const limiter = seller ? chatAuthedLimiter : chatAnonLimiter;
  const key = seller ? `seller:${seller.id}` : `ip:${clientIp(req)}`;
  if (!limiter.allow(key)) {
    // THI-180 N3: chat 429s were the only ones without a rate_limit line
    // (THI-144 convention) — attribution matches the limiter key.
    logSecurityEvent({ type: "rate_limit", route: "/api/chat" }, seller ? { sellerId: seller.id } : { ip: clientIp(req) });
    res.status(429).json({
      error: seller
        ? "Chat limit reached for this hour."
        : "Anonymous chat limit reached — create an account (free) to keep going.",
    });
    return;
  }
  if (!chatConfigured()) {
    res.status(503).json({
      error: "Chat is not configured on this server yet. The MCP endpoint at /mcp works as usual.",
    });
    return;
  }
  // THI-197/THI-193 §3.4: resolve the credential BEFORE the budget gate —
  // user-billed turns (OAuth plan token or user key) bypass the company
  // daily budget; rate limits and per-call caps stay on ALL turns. Order:
  // limiter → configured → credential (OAuth → key → company) → budget
  // (company turns only) → zod parse.
  const byo = seller ? await resolveByoCredential(seller.id) : null;
  if (byo === null && dailyTokenBudget.isExhausted()) {
    logSecurityEvent({ type: "rate_limit", route: "/api/chat" }, seller ? { sellerId: seller.id } : { ip: clientIp(req) });
    res.status(429).json({ error: "Daily chat budget exhausted — please try again tomorrow." });
    return;
  }
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Message required (max 4000 characters)." });
    return;
  }
  const { usage, ...reply } = await chatTurn(
    parsed.data.history as ChatMessage[],
    parsed.data.message,
    seller,
    byo,
    // THI-1951: body locale wins, else Accept-Language, else none (English default).
    resolveReplyLocale(parsed.data.locale, req.headers["accept-language"]),
  );
  if (usage) {
    // One usage line per LLM-backed turn (numbers + slugs only — no message
    // content, H4.2). Confirm/decline fast paths emit none. THI-197: every
    // LLM-backed turn is labeled — including user-key turns (Architect
    // reconciliation: labeling supersedes the earlier no-line comment;
    // Phase 3 per-user usage reuses these lines). `model` is the model the
    // turn actually ran on (credential ?? env, never request data);
    // daily_total/budget keep reporting the company meter (unchanged by
    // user-key turns).
    logSecurityEvent(
      {
        type: "chat_usage",
        model: usage.model,
        credential_source: usage.credentialSource,
        provider: usage.provider,
        rounds: usage.rounds,
        tokens_in: usage.tokensIn,
        tokens_out: usage.tokensOut,
        daily_total: dailyTokenBudget.used(),
        budget: chatLimits.dailyTokenBudget,
        usage_source: usage.source,
      },
      seller ? { sellerId: seller.id } : { ip: clientIp(req) },
    );
  }
  if (seller) {
    await appendChatTurn(seller.id, {
      userContent: parsed.data.message,
      assistantContent: reply.text,
      tools: reply.tools,
    }).catch((err: unknown) => {
      console.error("[chat-history] failed to persist turn:", err);
    });
  }
  res.json({ reply }); // byte-identical to the pre-THI-180 shape — no usage key leaks
}));

api.get("/chat/history", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to load chat history." });
    return;
  }
  if (!chatHistoryLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/chat/history" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const messages = await loadChatHistory(seller.id);
  res.setHeader("Cache-Control", "no-store");
  res.json({ messages });
}));

api.delete("/chat/history", asyncHandler(async (req: Request, res: Response) => {
  const seller = await sellerFromSession(req).catch(() => null);
  if (!seller) {
    res.status(401).json({ error: "Log in to clear chat history." });
    return;
  }
  if (!chatHistoryLimiter.allow(`seller:${seller.id}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/chat/history" }, { sellerId: seller.id });
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  await clearChatHistory(seller.id);
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true });
}));

// --- admin: dispute resolution (spec THI-3 §4.3, PR-9) ----------------------

/** F7: timing-safe Bearer compare — length-check first, then constant-time
 * equal (auth.ts verifyPassword pattern; kept local so auth.ts is untouched). */
function adminKeyMatches(presented: string | undefined, expected: string | undefined): boolean {
  if (!presented || !expected) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const resolveDisputeSchema = z.object({
  outcome: z.enum(["refund", "release"]),
  note: z.string().min(1).max(500),
});

// Report-moderation spec PR 4: the moderation action cores, extracted from
// the JSON routes below so the admin HTML queue (GET /admin/reports —
// session + CSRF, spec §5) and the Bearer-key JSON routes execute the exact
// same state machine: one transaction covering the status change and the
// open-report auto-resolution (a report can never stay open under a hidden
// or deleted listing), owner email planned after COMMIT exactly as the JSON
// surface has always done it. The surfaces differ only in transport
// (Bearer+JSON vs session+form+PRG); the semantics live here, once.
type ItemModerationCoreResult =
  | { kind: "ok"; reports_resolved: number }
  | { kind: "not_found" };

/** Takedown core: active|stored|suspended → deleted (terminal). Eligibility
 *  widened with 'suspended' in report-moderation PR 3 — the escalation path
 *  (suspend first while borderline, takedown when confirmed). One tx covers
 *  the status change and the open-report auto-resolution
 *  (resolution_action 'deleted'); owner email post-COMMIT, dedupe
 *  takedown:{item_id} (once per item). */
async function takedownItemCore(itemId: string, reason: string): Promise<ItemModerationCoreResult> {
  const client = await pool.connect();
  let reportsResolved = 0;
  let resolvedReportIds: string[] = [];
  let taken: { seller_id: string; title: string } | undefined;
  try {
    await client.query("BEGIN");
    const result = await client.query<{ seller_id: string; title: string }>(
      `UPDATE items SET status = 'deleted', updated_at = now()
        WHERE id = $1 AND status IN ('active', 'stored', 'suspended')
        RETURNING seller_id, title`,
      [itemId],
    );
    taken = result.rows[0];
    if (taken) {
      const resolved = await client.query<{ id: string }>(
        `UPDATE reports SET status = 'resolved', resolution_action = 'deleted', resolved_at = now()
          WHERE target_item_id = $1 AND status = 'open'
          RETURNING id`,
        [itemId],
      );
      resolvedReportIds = resolved.rows.map((r) => String(r.id));
      reportsResolved = resolved.rowCount ?? resolved.rows.length;
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  if (!taken) {
    return { kind: "not_found" };
  }
  // Security-event line per resolved report (spec PR-5, ids only — the
  // reason never reaches the log); zero open reports still logs one
  // item-only line so a direct takedown is never invisible to incident
  // response. Fired right after COMMIT, before the email side effects.
  if (resolvedReportIds.length > 0) {
    for (const reportId of resolvedReportIds) {
      logSecurityEvent({ type: "moderation_action", action: "takedown", report_id: reportId, item_id: itemId });
    }
  } else {
    logSecurityEvent({ type: "moderation_action", action: "takedown", item_id: itemId });
  }
  const seller = await pool.query<{ email: string | null }>(
    "SELECT email FROM sellers WHERE id = $1", [taken.seller_id],
  );
  await planAccountNotification({
    recipientId: taken.seller_id,
    toEmail: seller.rows[0]?.email,
    eventType: "seller.item_taken_down",
    role: "seller",
    subject: subjectSafe(`Listing removed: ${taken.title} — Thingery`),
    payload: { item_title: taken.title, item_id: itemId, reason },
    dedupeKey: `takedown:${itemId}`,
  });
  return { kind: "ok", reports_resolved: reportsResolved };
}

/** Suspend core: active|stored → suspended (reversible). One tx covers the
 *  status change and the open-report auto-resolution (resolution_action
 *  'suspended'); owner email post-COMMIT, dedupe suspended:{item_id} — the
 *  key has no epoch, so a re-suspension after a reinstate does not
 *  re-notify (report-moderation spec §4). */
async function suspendItemCore(itemId: string, reason: string): Promise<ItemModerationCoreResult> {
  const client = await pool.connect();
  let reportsResolved = 0;
  let resolvedReportIds: string[] = [];
  let suspended: { seller_id: string; title: string } | undefined;
  try {
    await client.query("BEGIN");
    const result = await client.query<{ seller_id: string; title: string }>(
      `UPDATE items SET status = 'suspended', updated_at = now()
        WHERE id = $1 AND status IN ('active', 'stored')
        RETURNING seller_id, title`,
      [itemId],
    );
    suspended = result.rows[0];
    if (suspended) {
      const resolved = await client.query<{ id: string }>(
        `UPDATE reports SET status = 'resolved', resolution_action = 'suspended', resolved_at = now()
          WHERE target_item_id = $1 AND status = 'open'
          RETURNING id`,
        [itemId],
      );
      resolvedReportIds = resolved.rows.map((r) => String(r.id));
      reportsResolved = resolved.rowCount ?? resolved.rows.length;
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  if (!suspended) {
    return { kind: "not_found" };
  }
  // Security-event line per resolved report (spec PR-5, ids only — the
  // reason never reaches the log); zero open reports still logs one
  // item-only line so a direct suspend is never invisible to incident
  // response. Fired right after COMMIT, before the email side effects.
  if (resolvedReportIds.length > 0) {
    for (const reportId of resolvedReportIds) {
      logSecurityEvent({ type: "moderation_action", action: "suspend", report_id: reportId, item_id: itemId });
    }
  } else {
    logSecurityEvent({ type: "moderation_action", action: "suspend", item_id: itemId });
  }
  const seller = await pool.query<{ email: string | null }>(
    "SELECT email FROM sellers WHERE id = $1", [suspended.seller_id],
  );
  await planAccountNotification({
    recipientId: suspended.seller_id,
    toEmail: seller.rows[0]?.email,
    eventType: "seller.item_suspended",
    role: "seller",
    subject: subjectSafe(`Listing suspended: ${suspended.title} — Thingery`),
    payload: { item_title: suspended.title, item_id: itemId, reason },
    dedupeKey: `suspended:${itemId}`,
  });
  return { kind: "ok", reports_resolved: reportsResolved };
}

/** Dismiss core: the reviewed-no-action leg (open → dismissed, terminal).
 *  The open-only UPDATE makes a second dismiss 404 by construction — the
 *  explicit report state machine, no transition route out of a terminal
 *  state. resolution_action stays NULL (nothing was done to the target). */
async function dismissReportCore(reportId: string, note: string): Promise<{ kind: "ok" } | { kind: "not_found" }> {
  const dismissed = await pool.query<{ id: string }>(
    `UPDATE reports SET status = 'dismissed', dismiss_note = $2, resolved_at = now()
      WHERE id = $1 AND status = 'open'
      RETURNING id`,
    [reportId, note],
  );
  if (!dismissed.rows[0]) {
    return { kind: "not_found" };
  }
  // Spec PR-5: report id + action only — the note never reaches the
  // security log (no-payload rule, docs/security.md §6).
  logSecurityEvent({ type: "moderation_action", action: "dismiss", report_id: dismissed.rows[0].id });
  return { kind: "ok" };
}

// THI-780 PR 3 (plan §5): moderation takedown — Bearer ADMIN_API_KEY like
// the dispute route, same boot gate (unset/short key ⇒ 404, route
// indistinguishable from absent, F1/F7). Takes an item out of all feeds by
// status (listings are never row-deleted) and notifies the seller exactly
// once (dedupe takedown:{item_id}); the email is orders-class, so the
// seller's prefs and the account gate apply at send time.
const takedownSchema = z.object({ reason: z.string().min(1).max(500) });

api.post("/admin/items/:id/takedown", asyncHandler(async (req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const parsed = takedownSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "reason (1-500 chars) required." });
    return;
  }
  const result = await takedownItemCore(String(req.params.id), parsed.data.reason);
  if (result.kind === "not_found") {
    res.status(404).json({ error: "Item not found or not takedown-eligible." });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json({ item_id: String(req.params.id), status: "deleted", seller_notified: true, reports_resolved: result.reports_resolved });
}));

// Report-moderation spec PR 2: reversible suspend — the takedown pattern
// exactly (Bearer ADMIN_API_KEY, boot gate, per-IP limiter, timing-safe
// compare, zod body, no-store), but the target state is 'suspended': hidden
// from every public surface (feeds filter active; get_item and the item page
// 404 it) with the listing preserved and restorable via reinstate. The owner
// is notified at most once per item lifetime — the dedupe key
// suspended:{item_id} has no epoch, so a re-suspension after a reinstate does
// NOT re-notify (report-moderation spec §4; THI-1932 F3 wording fix); the
// email is orders-class, so the seller's prefs and the account gate apply at
// send time. Eligibility mirrors takedown: only active|stored (reserved/sold
// have live orders — use the dispute flow; deleted/suspended are out of
// band). A second suspend hits the status guard and 404s. Open reports on
// the item auto-resolve in the same transaction as the status change
// (report-moderation spec PR 3: resolution_action 'suspended', resolved_at
// set), so a report can never stay open under a hidden listing.
const suspendSchema = z.object({ reason: z.string().min(1).max(500) });

api.post("/admin/items/:id/suspend", asyncHandler(async (req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const parsed = suspendSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "reason (1-500 chars) required." });
    return;
  }
  const result = await suspendItemCore(String(req.params.id), parsed.data.reason);
  if (result.kind === "not_found") {
    res.status(404).json({ error: "Item not found or not suspend-eligible." });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json({ item_id: String(req.params.id), status: "suspended", seller_notified: true, reports_resolved: result.reports_resolved });
}));

// Reinstatement — the restore leg of the suspend state machine
// (suspended → active, listing live again exactly as before; reserved/sold
// are set by the order machine, never here). No email in v1 (spec open
// question 2): the seller sees the listing live again in their own listings.
// Empty body by design; same auth discipline as suspend. A second reinstate
// (or reinstate of a non-suspended item) hits the status guard and 404s.
const reinstateSchema = z.object({}).strict();

api.post("/admin/items/:id/reinstate", asyncHandler(async (req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  if (!reinstateSchema.safeParse(req.body ?? {}).success) {
    res.status(400).json({ error: "No body expected." });
    return;
  }
  const reinstated = await pool.query<{ title: string }>(
    `UPDATE items SET status = 'active', updated_at = now()
      WHERE id = $1 AND status = 'suspended'
      RETURNING title`,
    [String(req.params.id)],
  );
  if (!reinstated.rows[0]) {
    res.status(404).json({ error: "Item not found or not suspended." });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json({ item_id: String(req.params.id), status: "active" });
}));

// Report-moderation spec PR 3: the moderator's queue, JSON first (PR 4 adds
// the HTML page). Open ITEM reports only — review-targeted reports keep their
// own triage path — newest first, motivation included (it is exactly the
// content the reporter wrote for the moderation reader), item title joined
// for the action card, capped page. Limiter bucket per spec note N-2: reads
// use the page-class bucket (300/h) so routine queue polling cannot eat the
// strict auth-attempt budget; the dismiss POST below stays on
// adminAttemptLimiter. Same boot gate + timing-safe key discipline as every
// admin route; no-store so no proxy caches the queue.
/** The moderator's queue rows: open, item-targeted reports, newest first,
 *  motivation included (it is exactly the content the reporter wrote for
 *  the moderation reader), item title joined for the action card. Fetched
 *  at cap+1 so both surfaces — the Bearer JSON route below and the session
 *  HTML page in the admin UI section (report-moderation spec §5) — render
 *  an overflow note exactly when more than the cap exist (disputes-list
 *  pattern). */
async function loadOpenItemReports(): Promise<ReportSummary[]> {
  const { rows } = await pool.query<ReportSummary>(
    `SELECT r.id, r.reason, r.motivation, r.target_item_id AS item_id,
            i.title AS item_title, r.reporter_account_id, r.created_at
       FROM reports r
       JOIN items i ON i.id = r.target_item_id
      WHERE r.status = 'open' AND r.target_item_id IS NOT NULL
      ORDER BY r.created_at DESC
      LIMIT $1`,
    [REPORT_QUEUE_CAP + 1],
  );
  return rows;
}

api.get("/admin/reports", asyncHandler(async (req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminPageLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const rows = (await loadOpenItemReports()).slice(0, REPORT_QUEUE_CAP);
  res.set("Cache-Control", "no-store");
  res.json({
    reports: rows.map((r) => ({
      id: r.id,
      reason: r.reason,
      motivation: r.motivation,
      item_id: r.item_id,
      item_title: r.item_title,
      reporter_account_id: r.reporter_account_id,
      created_at: r.created_at.toISOString(),
    })),
  });
}));

// Dismiss — the reviewed-no-action leg of the report state machine
// (open → dismissed, terminal; re-reporting is the reporter's dedupe-bounded
// remedy). Optional moderator note (audit trail; PII-free discipline: stored,
// never emailed). The open-only lookup makes a second dismiss 404 by
// construction — the explicit state machine, no transition route out of a
// terminal state. resolution_action stays NULL (nothing was done to the
// target); resolved_at marks when the report left 'open'.
const dismissSchema = z.object({ note: z.string().max(500).optional() });

api.post("/admin/reports/:id/dismiss", asyncHandler(async (req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const parsed = dismissSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "note (0-500 chars) optional." });
    return;
  }
  const result = await dismissReportCore(String(req.params.id), parsed.data.note ?? "");
  if (result.kind === "not_found") {
    res.status(404).json({ error: "Report not found or not open." });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json({ report_id: String(req.params.id), status: "dismissed" });
}));

// Review moderation (order-reviews spec PR 3): hide one review — the
// takedown pattern exactly. Bearer ADMIN_API_KEY + boot gate (unset/short
// key ⇒ 404, route indistinguishable from absent), adminAttemptLimiter on
// the client IP, one-row UPDATE published → hidden (the explicit state
// machine; hidden rows vanish from the public list, count and average via
// the partial index), and the author notified exactly once
// (dedupeKey review-hidden:<id>). The email is orders-class: prefs and the
// account gate apply at send time. A second hide hits the status guard and
// 404s — idempotent to callers as "already gone".
const hideReviewSchema = z.object({ reason: z.string().min(1).max(500) });

api.post("/admin/reviews/:id/hide", asyncHandler(async (req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const parsed = hideReviewSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "reason (1-500 chars) required." });
    return;
  }
  const hidden = await pool.query<{ buyer_id: string; seller_id: string; item_title: string }>(
    `UPDATE order_reviews SET status = 'hidden'
      WHERE id = $1 AND status = 'published'
      RETURNING buyer_id, seller_id, item_title`,
    [String(req.params.id)],
  );
  if (!hidden.rows[0]) {
    res.status(404).json({ error: "Review not found or not hide-eligible." });
    return;
  }
  const review = hidden.rows[0];
  const author = await pool.query<{ email: string | null }>(
    "SELECT email FROM sellers WHERE id = $1", [review.buyer_id],
  );
  await planAccountNotification({
    recipientId: review.buyer_id,
    toEmail: author.rows[0]?.email,
    eventType: "buyer.review_hidden",
    role: "buyer",
    subject: subjectSafe(`Review removed: ${review.item_title} — Thingery`),
    payload: { item_title: review.item_title, review_id: String(req.params.id), seller_id: review.seller_id, reason: parsed.data.reason },
    dedupeKey: `review-hidden:${String(req.params.id)}`,
  });
  res.set("Cache-Control", "no-store");
  res.json({ review_id: String(req.params.id), status: "hidden", author_notified: true });
}));

// --- admin: inventory sync health & rollback (THI-3122 spec v1.1 §3.6, PR 5/7) ---
// The established admin surface pattern exactly (boot gate — unset/short key
// ⇒ 404 so the route is indistinguishable from an absent one,
// adminAttemptLimiter per IP, timing-safe ADMIN_API_KEY compare, zod,
// no-store). GET is the read-only per-shop rollup — the P2 report structure
// input; the two POSTs are the documented rollback tools, additionally capped
// at 6/h per IP (spec §3.6) on top of the admin attempt budget.
const syncMutationLimiter = new RateLimiter(6, 60 * 60_000); // ≤6 sync run-kicks/item-resets per IP per hour (spec §3.6)
export { syncMutationLimiter };

const syncRunSchema = z.object({ seller_id: z.string().uuid() });
const syncResetSchema = z.object({ item_id: z.string().uuid() });

/** Per-shop rollup over shop_sync_state (+ per-shop item counts from
 *  item_availability via items): `{seller_id, shop_name, tier, cadence_minutes,
 *  status, last_success_at, last_run_at, next_check_at, consecutive_errors,
 *  sla_overdue, items:{live,verify,delisted}}` + totals. SLA windows: ≤6 h for
 *  tier 1 (connected), ≤24 h for tiers 2–3 (page-check-only); the deadline
 *  anchor is last_success_at, falling back to the state row's creation
 *  (updated_at ≈ enrollment) for never-succeeded shops — overdue is a health
 *  flag, never a state change (spec §3.5). Read-only; no-store. */
api.get("/admin/sync/health", asyncHandler(async (_req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(_req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = _req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const shops = await pool.query<{
    seller_id: string; shop_name: string; tier: number; cadence_minutes: number;
    status: string; consecutive_errors: number; last_success_at: Date | null;
    last_run_at: Date | null; next_check_at: Date;
    sla_overdue: boolean; live: number; verify: number; delisted: number;
  }>(
    `WITH counts AS (
       SELECT i.seller_id,
              COUNT(*) FILTER (WHERE av.status = 'live')     AS live,
              COUNT(*) FILTER (WHERE av.status = 'verify')   AS verify,
              COUNT(*) FILTER (WHERE av.status = 'delisted') AS delisted
         FROM item_availability av JOIN items i ON i.id = av.item_id
        GROUP BY i.seller_id
     )
     SELECT st.seller_id, st.tier, st.cadence_minutes, st.status,
            st.consecutive_errors, st.last_success_at, st.last_run_at, st.next_check_at,
            s.display_name AS shop_name,
            (now() - COALESCE(st.last_success_at, st.updated_at)) >
              (CASE WHEN st.tier = 1 THEN interval '6 hours' ELSE interval '24 hours' END) AS sla_overdue,
            COALESCE(c.live, 0)::INT AS live,
            COALESCE(c.verify, 0)::INT AS verify,
            COALESCE(c.delisted, 0)::INT AS delisted
       FROM shop_sync_state st
       JOIN sellers s ON s.id = st.seller_id
       LEFT JOIN counts c ON c.seller_id = st.seller_id
      ORDER BY st.tier, st.seller_id`,
  );
  const list = shops.rows.map((r) => ({
    seller_id: r.seller_id,
    shop_name: r.shop_name,
    tier: r.tier,
    cadence_minutes: r.cadence_minutes,
    status: r.status,
    consecutive_errors: r.consecutive_errors,
    last_success_at: r.last_success_at,
    last_run_at: r.last_run_at,
    next_check_at: r.next_check_at,
    sla_overdue: r.sla_overdue,
    items: { live: r.live, verify: r.verify, delisted: r.delisted },
  }));
  const totals = {
    shops: list.length,
    active: list.filter((s) => s.status === "active").length,
    suspended: list.filter((s) => s.status === "suspended").length,
    disabled: list.filter((s) => s.status === "disabled").length,
    sla_overdue: list.filter((s) => s.sla_overdue).length,
    items: {
      live: list.reduce((n, s) => n + s.items.live, 0),
      verify: list.reduce((n, s) => n + s.items.verify, 0),
      delisted: list.reduce((n, s) => n + s.items.delisted, 0),
    },
  };
  res.set("Cache-Control", "no-store");
  res.json({ shops: list, totals });
}));

/** Enqueue an immediate shop run (trigger `manual`): single-flight honored by
 *  the scheduler core; an already-running shop reports `skipped` instead of
 *  queueing a second concurrent run. Not enrolled ⇒ 404. */
api.post("/admin/sync/run", asyncHandler(async (req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`) || !syncMutationLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const parsed = syncRunSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "seller_id (uuid) required." });
    return;
  }
  const outcome = await runShopManually(parsed.data.seller_id);
  if (!("outcome" in outcome)) {
    // { skipped: "already_running" } — single-flight, not an error.
    res.set("Cache-Control", "no-store");
    res.json({ seller_id: parsed.data.seller_id, skipped: "already_running" });
    return;
  }
  if (outcome.skipped === "missing_state_row") {
    res.status(404).json({ error: "Shop is not enrolled for sync." });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json({
    seller_id: outcome.sellerId,
    trigger: outcome.trigger,
    outcome: outcome.outcome,
    items_checked: outcome.itemsChecked,
    signals: outcome.signals,
    transitions: outcome.transitions,
    errors: outcome.errors,
    ...(outcome.skipped ? { skipped: outcome.skipped } : {}),
  });
}));

/** Rollback tool: force one item back to `live` with a `manual_reset` event.
 *  The pure machine owns the transition — no row/no-op stays a no-op (no
 *  event spam), verify/delisted flip to live with the audit event; the row
 *  write and the event land in ONE transaction, exactly like the engine's
 *  own writes. Unknown item ⇒ 404. */
api.post("/admin/sync/item-reset", asyncHandler(async (req: Request, res: Response) => {
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`) || !syncMutationLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const parsed = syncResetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "item_id (uuid) required." });
    return;
  }
  const itemId = parsed.data.item_id;
  const item = await pool.query<{ seller_id: string }>("SELECT seller_id FROM items WHERE id = $1", [itemId]);
  if (!item.rows[0]) {
    res.status(404).json({ error: "Item not found." });
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const prevRows = await client.query<AvailState & { item_id: string }>(
      `SELECT item_id, status, signal_count, last_signal, verify_since, last_checked_at
         FROM item_availability WHERE item_id = $1 FOR UPDATE`,
      [itemId],
    );
    const prev = prevRows.rows[0]
      ? { status: prevRows.rows[0].status as AvailState["status"], signal_count: prevRows.rows[0].signal_count, last_signal: prevRows.rows[0].last_signal, verify_since: prevRows.rows[0].verify_since ? new Date(prevRows.rows[0].verify_since) : null, last_checked_at: prevRows.rows[0].last_checked_at ? new Date(prevRows.rows[0].last_checked_at) : null }
      : null;
    const step = stepAvailability(prev, { type: "manual_reset" }, new Date());
    if (step.row) {
      await client.query(
        `INSERT INTO item_availability (item_id, status, last_checked_at, verify_since, signal_count, last_signal)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (item_id) DO UPDATE SET
           status = EXCLUDED.status, last_checked_at = EXCLUDED.last_checked_at,
           verify_since = EXCLUDED.verify_since, signal_count = EXCLUDED.signal_count,
           last_signal = EXCLUDED.last_signal, updated_at = now()`,
        [itemId, step.row.status, step.row.last_checked_at, step.row.verify_since, step.row.signal_count, step.row.last_signal],
      );
    }
    if (step.event) {
      await client.query(
        `INSERT INTO availability_events (item_id, seller_id, from_status, to_status, reason)
         VALUES ($1, $2, $3, $4, $5)`,
        [itemId, item.rows[0].seller_id, step.event.from, step.event.to, step.event.reason],
      );
    }
    await client.query("COMMIT");
    res.set("Cache-Control", "no-store");
    res.json({
      item_id: itemId,
      from_status: prev?.status ?? null,
      to_status: step.row?.status ?? prev?.status ?? null,
      reset: step.event !== null,
    });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

const ADMIN = { type: "admin" as const };

/** §6.6 refund-after-transfer: reverse the transfer (full, idempotent per
 * order), then refund the charge from the platform balance. The reversal
 * core (src/reversal.ts, THI-1611 §A4) owns the clawback outcome — durable
 * orders.reversal state + deduped audit events + operator alerts; a failed
 * reversal is tracked debt that rule 11 retries (never a lost log line).
 * The refund below proceeds regardless — buyer-first is correct. */
async function refundAfterTransfer(order: OrderRow): Promise<{ refundId: string | null; nothingDue: boolean }> {
  const stripe = getStripe();
  if (!stripe) throw new Error("payments_not_configured");
  if (order.transfer_id && !order.refund_id) {
    // Outcome-based logging lives in the core (D7): one info line on
    // success, the operator-alert floor on failure — the old unconditional
    // "shortfall possible" console.error fired even on success.
    await reverseTransferForOrder(order, { stripe });
  }
  if (order.refund_id) return { refundId: null, nothingDue: false }; // refund already in flight — reconcile, never duplicate (F3)
  // §6 admin policy default: with a platform label bought, the line is
  // retained against the EasyPost spend (exclude_label); the transfer
  // reversal above moves the payout base only, so refund + reversal stay
  // consistent.
  const refund = await createRefundForOrder(order, order.payment_intent_id!, stripe, "exclude_label");
  // THI-70 A1(a): persist refund_id BEFORE the transition. If admin_refund
  // loses a cross-outcome race (admin_release won the status CAS meanwhile),
  // the refund stays visible on the row instead of orphaning at Stripe —
  // sweep rules 7/9 key on non-terminal statuses, so the row is the only
  // record a terminal paid_out would carry. B1 (THI-1013): a nothing-due
  // outcome carries no id — the caller settles the unwind inline instead.
  const nothingDue = isNothingDueRefund(refund);
  if (!nothingDue) {
    await pool.query("UPDATE orders SET refund_id = $2 WHERE id = $1 AND refund_id IS NULL", [order.id, refund.id]);
  }
  return { refundId: refund.id, nothingDue };
}

/** #19 release: reconcile-don't-recreate (F3) — an existing transfer is
 * retrieved, not re-created; paid → #20 lands immediately, in flight → the
 * order waits for its own transfer event. */
async function releaseWithReconcile(order: OrderRow): Promise<void> {
  if (order.payment_mode !== "stripe") return;
  if (order.transfer_id) {
    const transfer = await retrieveTransfer(order.transfer_id);
    if (transfer && !transfer.amount_reversed) {
      // Already landed: complete the payout now instead of waiting for a
      // possibly-lost transfer event (rule 6 recovers it otherwise).
      const landed = await pool.query("SELECT status FROM orders WHERE id = $1", [order.id]);
      if (landed.rows[0]?.status === "payout_pending") {
        await applyTransition({ orderId: order.id, trigger: "transfer_paid", actor: { type: "stripe", id: order.transfer_id } });
      }
    }
    return;
  }
  const stripe = getStripe();
  if (!stripe) throw new Error("payments_not_configured");
  const dest = await pool.query<{ stripe_account_id: string | null }>(
    "SELECT stripe_account_id FROM sellers WHERE id = $1",
    [order.seller_id],
  );
  const destination = dest.rows[0]?.stripe_account_id;
  if (!destination) throw new Error("inconsistent_state: seller payout account missing");
  const transfer = await createTransferForOrder(order, destination, stripe);
  // THI-1660 (security review THI-1650): the payout_pending status is part of
  // the write. A lost-dispute verdict (#22l) that terminalized the order
  // while this transfer was in flight must never receive the transfer_id —
  // on CAS loss the transfer is reversed immediately through the reversal
  // core (idempotency `reversal:{order_id}`; rule 11 retries on failure) —
  // never an unrecorded transfer on a refunded order. A #20 transfer_paid
  // race winner is legitimate: record the id on the paid_out row, never
  // reverse it.
  const guarded = await pool.query(
    "UPDATE orders SET transfer_id = $2 WHERE id = $1 AND status = 'payout_pending'",
    [order.id, transfer.id],
  );
  if (guarded.rowCount === 0 && typeof transfer.id === "string") {
    const { rows } = await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id]);
    const winner = rows[0];
    if (winner?.status === "paid_out") {
      await pool.query(
        "UPDATE orders SET transfer_id = $2 WHERE id = $1 AND status = 'paid_out' AND transfer_id IS NULL",
        [order.id, transfer.id],
      );
    } else if (winner && winner.status !== "payout_pending") {
      console.error(
        `[admin] order ${order.id}: transfer ${transfer.id} arrived after the order left payout_pending (${winner.status}) — reversing (THI-1660)`,
      );
      await reverseTransferForOrder({ ...winner, transfer_id: transfer.id }, { stripe });
    }
  }
}

/** Shared dispute-resolution core (spec admin-dispute-ui.md, THI-569 PR-C):
 *  one code path, two transports — the JSON endpoint (Bearer key, scripts)
 *  and the admin form POST (session + CSRF, humans). Returns a typed result;
 *  callers own status codes and response shape per transport. */
interface ResolveCoreOk {
  kind: "ok";
  order: OrderRow; // post-resolution row (status, refund_id, transfer_id)
}
interface ResolveCoreNotFound {
  kind: "not_found";
}
interface ResolveCoreConflict {
  kind: "conflict";
  message: string;
}
type ResolveCoreResult = ResolveCoreOk | ResolveCoreNotFound | ResolveCoreConflict;

async function resolveDisputeCore(
  orderId: string,
  outcome: "refund" | "release",
  note: string,
): Promise<ResolveCoreResult> {
  // Malformed ids must 404 (no uuid parse error, no oracle).
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
    return { kind: "not_found" };
  }
  const { rows } = await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order) {
    return { kind: "not_found" };
  }
  if (order.status !== "disputed") {
    return { kind: "conflict", message: `Order is ${order.status}; only disputed orders can be resolved.` };
  }
  try {
    if (outcome === "refund") {
      // B1 (THI-1013): admin_refund (#18) lands in `refunding` and waits for
      // the charge.refunded webhook — a nothing-due refund creates no Stripe
      // refund, so settle the unwind inline or the order wedges here too.
      let refundId: string | null = null;
      let nothingDue = false;
      if (order.payment_mode === "stripe" && order.payment_intent_id) {
        const r = await refundAfterTransfer(order);
        refundId = r.refundId;
        nothingDue = r.nothingDue;
      } // refundId null → refund already in flight (reconcile) or off_platform
      const next = await applyTransition({ orderId: order.id, trigger: "admin_refund", actor: ADMIN, reason: note, ...(refundId ? { sets: { refund_id: refundId } } : {}) });
      await settleNothingDueRefund(next, { nothingDue });
    } else {
      await applyTransition({ orderId: order.id, trigger: "admin_release", actor: ADMIN, reason: note });
      await releaseWithReconcile(order);
    }
  } catch (err) {
    if (err instanceof IllegalTransitionError) {
      return { kind: "conflict", message: err.message };
    }
    throw err;
  }
  const after = (await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id])).rows[0];
  return { kind: "ok", order: after };
}

api.post("/admin/orders/:id/resolve-dispute", asyncHandler(async (req: Request, res: Response) => {
  // F1/F7: boot validation disables the route entirely when the key is unset
  // or short — a disabled admin surface is indistinguishable from absent.
  const cfg = orderFlowConfig();
  if (!cfg.adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  // A2 (THI-70): read through envValue — trimmed, empty=unset — so the auth
  // compare sees exactly what the adminRouteEnabled gate validated at boot.
  // Raw process.env here made a whitespace-padded key enable the route while
  // every request 401s (fail-closed, availability-only).
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const parsed = resolveDisputeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "outcome (refund|release) and note (1-500 chars) required." });
    return;
  }
  const result = await resolveDisputeCore(String(req.params.id), parsed.data.outcome, parsed.data.note);
  if (result.kind === "not_found") {
    res.status(404).json({ error: "Order not found." });
    return;
  }
  if (result.kind === "conflict") {
    res.status(409).json({ error: result.message });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json({ order_id: result.order.id, status: result.order.status, refund_id: result.order.refund_id, transfer_id: result.order.transfer_id });
}));

// --- click-out tracking (THI-3117, protected path — spec v2.1 §3.3/§3.6) -----

// Public web tracking endpoint. The web app calls it after a /browse search
// (kind=query → {query_id} stamped onto rendered item links) and on
// item-detail renders (kind=impression). No auth (anonymous buyers); per-IP
// limiter + zod-capped payload so it cannot become a write-amplification
// vector. Nothing identifies the caller: no IP, no user agent, no query
// text is ever stored (privacy contract in docs/metrics.md, amended in
// THI-3117 PR 1). Click data here is spoofable within rate limits (CEO
// condition, spec §3.6): seller-facing P2 reports must never treat it as
// money-adjacent-authoritative without server-side verification.
export const trackLimiter = new RateLimiter(240, 60_000); // per IP

const trackSchema = z
  .object({
    kind: z.enum(["query", "impression"]),
    item_id: z.uuid().optional(),
    query_id: z.uuid().optional(),
    results: z.coerce.number().int().min(0).max(200).optional(),
    matched_item_ids: z.array(z.uuid()).max(MAX_MATCHED_IDS).optional(),
  })
  .strict();

api.post("/track", asyncHandler(async (req: Request, res: Response) => {
  if (!trackLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  const parsed = trackSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "kind (query|impression) required; uuids and caps enforced." });
    return;
  }
  const body = parsed.data;
  if (body.kind === "query") {
    // Query rows never carry an item (schema guard query_no_item_check) —
    // an item_id here is an illegal state: reject, never silently drop.
    if (body.item_id) {
      res.status(400).json({ error: "query events carry no item_id." });
      return;
    }
    const queryId = await trackEvent({
      type: "query",
      channel: "web",
      details: buildQueryDetails(body.results ?? 0, body.matched_item_ids ?? []),
    });
    res.set("Cache-Control", "no-store");
    // query_id: the row id on success (stamped onto rendered /go links),
    // null when the best-effort insert failed — the search still succeeded.
    res.json({ query_id: queryId });
    return;
  }
  // impression: an item-detail render. item_id is mandatory here.
  if (!body.item_id) {
    res.status(400).json({ error: "impression events require item_id." });
    return;
  }
  await trackEvent({ type: "impression", itemId: body.item_id, queryId: body.query_id ?? null, channel: "web" });
  res.set("Cache-Control", "no-store");
  res.status(204).end();
}));

// Admin tracking-events query (spec §3.6): the P1 "stored queryable"
// deliverable and P2 seller reports' data source. Established admin pattern
// verbatim (boot gate → per-IP attempt limiter → timing-safe key → zod →
// no-store). Filters: type, seller_id, item_id, query_id, from/to (ISO 8601);
// zod caps BOTH limit and offset (THI-3146 advisory: paging must be bounded).
// Raw rows + a same-filter rollup so P2 pages stay one request. Ad-hoc psql
// on the VPS remains the ops path for anything finer (docs/deploy-vps.md).
const eventsQuerySchema = z.object({
  type: z.enum(["query", "impression", "click_out", "click_out_404"]).optional(),
  seller_id: z.uuid().optional(),
  item_id: z.uuid().optional(),
  query_id: z.uuid().optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).max(10000).default(0),
});

api.get("/admin/events", asyncHandler(async (req: Request, res: Response) => {
  // Same gate chain as /admin/orders/:id/resolve-dispute (spec §3.6):
  // a disabled admin surface is indistinguishable from absent.
  if (!orderFlowConfig().adminRouteEnabled) {
    res.status(404).json({ error: "Not found." });
    return;
  }
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }
  const header = req.get("Authorization");
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    res.status(401).json({ error: "Not authorized." });
    return;
  }
  const parsed = eventsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid filters: type, seller_id, item_id, query_id, from, to, limit≤500, offset≤10000." });
    return;
  }
  const f = parsed.data;
  const where: string[] = [];
  const filterParams: unknown[] = [];
  const bind = (value: unknown): string => {
    filterParams.push(value);
    return `$${filterParams.length}`;
  };
  if (f.type) where.push(`type = ${bind(f.type)}`);
  if (f.seller_id) where.push(`seller_id = ${bind(f.seller_id)}`);
  if (f.item_id) where.push(`item_id = ${bind(f.item_id)}`);
  if (f.query_id) where.push(`query_id = ${bind(f.query_id)}`);
  if (f.from) where.push(`ts >= ${bind(f.from)}`);
  if (f.to) where.push(`ts <= ${bind(f.to)}`);
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  // Paging placeholders continue after the filter params (limit/offset are
  // NOT part of the rollup query's parameter list — same whereSql, same
  // filterParams, its own bind set).
  const limitPlaceholder = `$${filterParams.length + 1}::int`;
  const offsetPlaceholder = `$${filterParams.length + 2}::int`;
  const rows = await pool.query(
    `SELECT * FROM tracking_events ${whereSql} ORDER BY ts DESC
     LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
    [...filterParams, f.limit, f.offset],
  );
  const byType = await pool.query<{ type: TrackingEventType; n: number }>(
    `SELECT type, count(*)::int AS n FROM tracking_events ${whereSql} GROUP BY type ORDER BY n DESC`,
    filterParams,
  );
  res.set("Cache-Control", "no-store");
  res.json({
    events: rows.rows,
    rollup: {
      total: byType.rows.reduce((sum, r) => sum + Number(r.n), 0),
      by_type: Object.fromEntries(byType.rows.map((r) => [r.type, Number(r.n)])),
    },
  });
}));

// --- admin UI: session, login/logout, CSRF (spec docs/specs/admin-dispute-ui.md,
// THI-562 work item 3, PR-A) ----------------------------------------------
//
// Session, not per-request key: the operator submits the admin key once at
// POST /admin/login; on timing-safe match the server sets an HMAC cookie
// `admin_session = exp + "." + HMAC_SHA256(SESSION_SECRET, "admin|" + exp)` —
// httpOnly, Secure, SameSite=Strict, 8h TTL. The JSON endpoint above keeps
// its Bearer-key auth unchanged (scripts keep working).
//
// CSRF (PR-C uses it for the resolve form): token = HMAC_SHA256(
// SESSION_SECRET, "csrf|" + exp) — bound to the session by the shared exp,
// not derivable from the session cookie without SESSION_SECRET. SameSite=
// Strict is defense-in-depth, not the control.
//
// Fail-closed boot gate: adminUiEnabled (config.ts) = ADMIN_API_KEY ≥32 chars
// AND an explicit SESSION_SECRET ≥32 chars. Key unset/short or secret
// unset/short ⇒ every /admin route 404s, login included — a disabled admin
// surface is indistinguishable from an absent one.

const ADMIN_SESSION_COOKIE = "admin_session";
const ADMIN_SESSION_TTL_S = 8 * 3600; // 8-hour session (spec)

/** THI-566 minor: constant-time compares everywhere a secret is checked —
 * the adminKeyMatches pattern, reused for both HMACs. */
function hmacMatches(presented: string | undefined, expected: string): boolean {
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function adminSessionMac(exp: number): string {
  return crypto.createHmac("sha256", SESSION_SECRET).update(`admin|${exp}`).digest("base64url");
}

function adminCsrfMac(exp: number): string {
  return crypto.createHmac("sha256", SESSION_SECRET).update(`csrf|${exp}`).digest("base64url");
}

export interface AdminSession {
  /** Expiry, unix seconds — the session and its CSRF token share it. */
  exp: number;
}

/** Signs a fresh admin session. `nowMs` injectable for tests. */
export function signAdminSession(nowMs = Date.now()): AdminSession & { cookie: string; csrf: string } {
  const exp = Math.floor(nowMs / 1000) + ADMIN_SESSION_TTL_S;
  return { exp, cookie: `${exp}.${adminSessionMac(exp)}`, csrf: adminCsrfMac(exp) };
}

/** Structure + expiry + constant-time MAC check for a cookie value. */
export function verifyAdminSession(cookieValue: string | undefined, nowMs = Date.now()): AdminSession | null {
  if (!cookieValue) return null;
  const dot = cookieValue.lastIndexOf(".");
  if (dot <= 0) return null;
  const exp = Number(cookieValue.slice(0, dot));
  if (!Number.isInteger(exp) || exp <= Math.floor(nowMs / 1000)) return null; // expired or malformed
  return hmacMatches(cookieValue.slice(dot + 1), adminSessionMac(exp)) ? { exp } : null;
}

/** CSRF check for a form-submitted token against the authenticated session. */
export function adminCsrfMatches(presented: string | undefined, session: AdminSession): boolean {
  return hmacMatches(presented, adminCsrfMac(session.exp));
}

function readAdminCookie(req: Request): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === ADMIN_SESSION_COOKIE) return rest.join("=");
  }
  return undefined;
}

const adminCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "strict" as const,
  maxAge: ADMIN_SESSION_TTL_S * 1000,
  path: "/admin",
};

/** B1 (THI-566, required amendment): the strict 10/IP/hr adminAttemptLimiter
 * meters only the sensitive POSTs (login, resolve, reveal) — browsing pages
 * gets this separate, higher limit so an operator working a dispute queue
 * never eats the brute-force bucket (the insecure path must not become the
 * easy path). */
export const adminPageLimiter = new RateLimiter(300, 60 * 60_000); // 300 admin page GETs per IP per hour

/** Uniform, admin-agnostic 404 page — used by every /admin route whenever the
 * boot gate is closed, so a disabled surface is indistinguishable from an
 * absent one (same discipline as the JSON endpoint above). */
function adminNotFound(res: Response): void {
  res.status(404).set("Cache-Control", "no-store").type("html").send(
    page("Not found — Thingery", "Page not found", `<h1>Not found</h1><p class="meta">This page does not exist.</p>`),
  );
}

/** Boot gate for every admin UI route. Returns false after responding. */
function adminUiGate(res: Response): boolean {
  if (orderFlowConfig().adminUiEnabled) return true;
  adminNotFound(res);
  return false;
}

/** Session gate: every /admin page and action requires a valid cookie;
 * failures redirect to the login page (spec). Returns the session, or null
 * after redirecting. */
function requireAdminSession(req: Request, res: Response): AdminSession | null {
  const session = verifyAdminSession(readAdminCookie(req));
  if (session) return session;
  res.redirect(303, "/admin/login");
  return null;
}

function adminLoginPage(res: Response, error?: string): void {
  // B3: no-store on every admin page; OQ1 (THI-566): unlinked + noindex.
  res.set("Cache-Control", "no-store");
  res.status(error ? 401 : 200).type("html").send(renderLogin(error));
}

export const adminPages = express.Router();

adminPages.get("/admin", (req, res) => {
  if (!adminUiGate(res)) return;
  if (!adminPageLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).type("html").send(page("Too many requests — Thingery", "Too many requests", `<h1>Too many requests</h1><p class="meta">Try again later.</p>`));
    return;
  }
  res.redirect(303, "/admin/inbox");
});

adminPages.get("/admin/login", (req, res) => {
  if (!adminUiGate(res)) return;
  if (!adminPageLimiter.allow(`ip:${clientIp(req)}`)) {
    res.status(429).type("html").send(page("Too many requests — Thingery", "Too many requests", `<h1>Too many requests</h1><p class="meta">Try again later.</p>`));
    return;
  }
  if (verifyAdminSession(readAdminCookie(req))) {
    res.redirect(303, "/admin/inbox");
    return;
  }
  adminLoginPage(res);
});

adminPages.post("/admin/login", asyncHandler(async (req: Request, res: Response) => {
  if (!adminUiGate(res)) return;
  // Spec: the existing attempt limiter covers brute force — a login POST
  // consumes the same strict 10/IP/hr bucket as the JSON endpoint (B1).
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    logSecurityEvent({ type: "admin_login", outcome: "denied" }, { ip: clientIp(req) });
    res.status(429).type("html").send(page("Too many attempts — Thingery", "Too many attempts", `<h1>Too many attempts</h1><p class="meta">Try again later.</p>`));
    return;
  }
  const presented = typeof req.body?.key === "string" ? req.body.key.trim() : undefined;
  // Same timing-safe compare + envValue read as the JSON endpoint (A2).
  if (!adminKeyMatches(presented, envValue("ADMIN_API_KEY"))) {
    logSecurityEvent({ type: "admin_login", outcome: "denied" }, { ip: clientIp(req) });
    adminLoginPage(res, "That key is not valid.");
    return;
  }
  logSecurityEvent({ type: "admin_login", outcome: "ok" }, { ip: clientIp(req) });
  res.cookie(ADMIN_SESSION_COOKIE, signAdminSession().cookie, adminCookieOptions);
  res.redirect(303, "/admin/inbox");
}));

adminPages.post("/admin/logout", (req, res) => {
  if (!adminUiGate(res)) return;
  const session = requireAdminSession(req, res);
  if (!session) return;
  const token = typeof req.body?.csrf === "string" ? req.body.csrf : undefined;
  if (!adminCsrfMatches(token, session)) {
    res.status(400).type("html").send(page("Bad request — Thingery", "Bad request", `<h1>Bad request</h1><p class="meta">Invalid request.</p>`));
    return;
  }
  res.clearCookie(ADMIN_SESSION_COOKIE, { path: "/admin", httpOnly: true, secure: true, sameSite: "strict" });
  res.redirect(303, "/admin/login");
});

// --- admin UI: dispute list + detail pages (spec admin-dispute-ui.md, PR-B) ---

const ADMIN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** CSRF token for a live session (embedded in every admin form). */
function adminCsrfValue(session: AdminSession): string {
  return adminCsrfMac(session.exp);
}

function admin429(res: Response): void {
  res.status(429).set("Cache-Control", "no-store").type("html").send(
    page("Too many requests — Thingery", "Too many requests", `<h1>Too many requests</h1><p class="meta">Try again later.</p>`),
  );
}

/** PRG (spec: no double-submit): after a successful form resolve the queue
 *  renders a confirmation line for ?resolved=<orderId>. The value is a
 *  server-generated uuid echoed from the DB row, and is escaped anyway (B2). */
function resolvedNote(req: Request): string | undefined {
  const raw = typeof req.query.resolved === "string" ? req.query.resolved : "";
  return raw && ADMIN_UUID_RE.test(raw) ? `Resolved order ${raw.slice(0, 8)}… — it has left the dispute queue.` : undefined;
}

/** Both open queues, newest first. Every inbox page shows them side by side
 *  with the open case. One row over each cap detects overflow (OQ2). */
async function loadAdminQueue(): Promise<AdminQueue> {
  const [disputes, reports] = await Promise.all([
    pool.query<DisputeSummary>(
      `SELECT o.id, o.price_cents, o.shipping_price_cents, o.currency, o.status_changed_at,
              i.title AS item_title,
              buyer.display_name AS buyer_name, seller.display_name AS seller_name
       FROM orders o
       JOIN items i ON i.id = o.item_id
       JOIN sellers buyer ON buyer.id = o.buyer_id
       JOIN sellers seller ON seller.id = o.seller_id
       WHERE o.status = 'disputed'
       ORDER BY o.status_changed_at DESC
       LIMIT $1`,
      [DISPUTE_QUEUE_CAP + 1],
    ),
    loadOpenItemReports(),
  ]);
  return {
    disputes: disputes.rows.slice(0, DISPUTE_QUEUE_CAP),
    reports: reports.slice(0, REPORT_QUEUE_CAP),
    moreDisputes: disputes.rows.length > DISPUTE_QUEUE_CAP,
    moreReports: reports.length > REPORT_QUEUE_CAP,
  };
}

async function sendInbox(
  res: Response,
  session: AdminSession,
  view: { filter: QueueFilter; title: string; selected?: string; pane?: string; flash?: string },
): Promise<void> {
  const queue = await loadAdminQueue();
  res.set("Cache-Control", "no-store").type("html").send(renderInbox({ ...view, queue, csrf: adminCsrfValue(session) }));
}

/** Gate chain shared by the admin page reads: boot gate → page-class limiter
 *  (B1) → session. Returns the session, or null after responding. */
function requireAdminPageSession(req: Request, res: Response): AdminSession | null {
  if (!adminUiGate(res)) return null;
  if (!adminPageLimiter.allow(`ip:${clientIp(req)}`)) {
    admin429(res);
    return null;
  }
  return requireAdminSession(req, res);
}

adminPages.get("/admin/inbox", asyncHandler(async (req: Request, res: Response) => {
  const session = requireAdminPageSession(req, res);
  if (!session) return;
  await sendInbox(res, session, { filter: "all", title: "Inbox — Thingery admin" });
}));

adminPages.get("/admin/disputes", asyncHandler(async (req: Request, res: Response) => {
  const session = requireAdminPageSession(req, res);
  if (!session) return;
  await sendInbox(res, session, { filter: "disputes", title: "Disputed orders — Thingery admin", flash: resolvedNote(req) });
}));

interface DisputeDetailRow extends OrderRow {
  item_title: string;
  buyer_name: string;
  seller_name: string;
}

/** Loads the order for the dispute workspace. Uniform 404 for malformed,
 * non-existent and non-disputed ids — this UI is a dispute workspace, not an
 * order browser (spec). Returns null after responding. */
async function loadDisputedOrderOr404(id: string, res: Response): Promise<DisputeDetailRow | null> {
  const order = await loadDisputedOrder(id);
  if (!order) {
    adminNotFound(res);
    return null;
  }
  return order;
}

/** Non-responding variant: null without touching the response (PR-C's 409
 *  re-render path falls back to an error page when the order left the
 *  disputed queue concurrently). */
async function loadDisputedOrder(id: string): Promise<DisputeDetailRow | null> {
  if (!ADMIN_UUID_RE.test(id)) {
    return null;
  }
  const { rows } = await pool.query<DisputeDetailRow>(
    `SELECT o.*, i.title AS item_title,
            buyer.display_name AS buyer_name, seller.display_name AS seller_name
     FROM orders o
     JOIN items i ON i.id = o.item_id
     JOIN sellers buyer ON buyer.id = o.buyer_id
     JOIN sellers seller ON seller.id = o.seller_id
     WHERE o.id = $1`,
    [id],
  );
  const order = rows[0];
  if (!order || order.status !== "disputed") {
    return null;
  }
  return order;
}

/** Order messages (THI-562 work item 1) are read-only evidence here. The
 *  table may not exist yet on a deployment that has not picked up work item
 *  1 — degrade to an absent section instead of a 500. */
async function loadOrderMessages(orderId: string): Promise<DisputeMessage[]> {
  const exists = await pool.query<{ t: string | null }>("SELECT to_regclass('public.order_messages') AS t");
  if (!exists.rows[0]?.t) return [];
  const { rows } = await pool.query<DisputeMessage>(
    `SELECT m.body, m.sender_role, s.display_name AS sender_name, m.created_at
     FROM order_messages m
     JOIN sellers s ON s.id = m.sender_id
     WHERE m.order_id = $1
     ORDER BY m.created_at ASC`,
    [orderId],
  );
  return rows;
}

async function renderDisputeDetail(
  res: Response,
  order: DisputeDetailRow,
  session: AdminSession,
  opts: { revealedAddress?: boolean; error?: string } = {},
): Promise<void> {
  const events = (
    await pool.query<DisputeEvent>(
      `SELECT event_type, from_status, to_status, actor_type, actor_id, reason, created_at
       FROM order_events WHERE order_id = $1 ORDER BY created_at ASC, id ASC`,
      [order.id],
    )
  ).rows;
  const messages = await loadOrderMessages(order.id);
  const pane = renderDisputePane({ order, events, messages, csrf: adminCsrfValue(session), ...opts });
  await sendInbox(res, session, { filter: "all", title: `Dispute ${order.id.slice(0, 8)} — Thingery admin`, selected: order.id, pane });
}

adminPages.get("/admin/disputes/:id", asyncHandler(async (req: Request, res: Response) => {
  const session = requireAdminPageSession(req, res);
  if (!session) return;
  const order = await loadDisputedOrderOr404(String(req.params.id ?? ""), res);
  if (!order) return;
  await renderDisputeDetail(res, order, session);
}));

adminPages.post("/admin/disputes/:id/reveal", asyncHandler(async (req: Request, res: Response) => {
  if (!adminUiGate(res)) return;
  // B1: reveal is a sensitive POST — strict limiter, not the page bucket.
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    admin429(res);
    return;
  }
  const session = requireAdminSession(req, res);
  if (!session) return;
  const token = typeof req.body?.csrf === "string" ? req.body.csrf : undefined;
  if (!adminCsrfMatches(token, session)) {
    res.status(400).set("Cache-Control", "no-store").type("html").send(
      page("Bad request — Thingery", "Bad request", `<h1>Bad request</h1><p class="meta">Invalid request.</p>`),
    );
    return;
  }
  const order = await loadDisputedOrderOr404(String(req.params.id ?? ""), res);
  if (!order) return;
  // PII minimization audit: one line per reveal, order id only (never the
  // address). POST-response render keeps reveal stateless (THI-566 minor):
  // a fresh GET shows the masked view again.
  logSecurityEvent({ type: "admin_pii_reveal", orderId: order.id }, { ip: clientIp(req) });
  await renderDisputeDetail(res, order, session, { revealedAddress: true });
}));

adminPages.post("/admin/disputes/:id/resolve", asyncHandler(async (req: Request, res: Response) => {
  if (!adminUiGate(res)) return;
  // B1: resolve is a sensitive POST — strict limiter, not the page bucket.
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    admin429(res);
    return;
  }
  const session = requireAdminSession(req, res);
  if (!session) return;
  const token = typeof req.body?.csrf === "string" ? req.body.csrf : undefined;
  if (!adminCsrfMatches(token, session)) {
    res.status(400).set("Cache-Control", "no-store").type("html").send(
      page("Bad request — Thingery", "Bad request", `<h1>Bad request</h1><p class="meta">Invalid request.</p>`),
    );
    return;
  }
  const parsed = resolveDisputeSchema.safeParse({ outcome: req.body?.outcome, note: req.body?.note });
  if (!parsed.success) {
    // Re-render the form with the field error (no state change yet).
    const order = await loadDisputedOrderOr404(String(req.params.id ?? ""), res);
    if (!order) return;
    await renderDisputeDetail(res, order, session, {
      error: "Pick an outcome (refund or release) and write a 1–500 char note.",
    });
    return;
  }
  const result = await resolveDisputeCore(String(req.params.id ?? ""), parsed.data.outcome, parsed.data.note);
  if (result.kind === "not_found") {
    adminNotFound(res);
    return;
  }
  if (result.kind === "conflict") {
    // 409-class: if the order is still disputed (race), re-render its detail
    // with the error; otherwise it has already left the queue — plain error page.
    const order = await loadDisputedOrder(String(req.params.id ?? ""));
    if (order) {
      await renderDisputeDetail(res, order, session, { error: result.message });
      return;
    }
    res.status(409).set("Cache-Control", "no-store").type("html").send(
      page("Cannot resolve — Thingery", "Cannot resolve", `<h1>Cannot resolve</h1><p class="meta">${escapeHtml(result.message)}</p><p><a href="/admin/disputes">← All disputes</a></p>`),
    );
    return;
  }
  // PRG: redirect after success so a refresh never re-submits the resolution.
  res.redirect(303, `/admin/disputes?resolved=${encodeURIComponent(result.order.id)}`);
}));



// --- admin UI: reports queue (report-moderation spec §5, PR-4) --------------

// One HTML page beside the disputes queue: the human path over the exact
// same cores the Bearer JSON routes run. Same discipline as the dispute
// pages — boot gate, session gate, page-class limiter on reads, strict
// attempt limiter on action POSTs, CSRF on every form, no-store, unlinked
// + noindex. B2: the motivation and every other interpolated field is
// reporter- or seller-controlled and aggregates into this authenticated
// admin page (stored-XSS → admin-session-takeover class) — every
// interpolation goes through escapeHtml, no raw output anywhere below.

const queueReasonSchema = z.object({ reason: z.string().min(1).max(500) });

/** PRG (spec: no double-submit): after a successful queue action the list
 *  renders a confirmation line for ?done=<reportId>&action=<verb>. Both
 *  values are server-generated — the uuid is echoed from the DB row, the
 *  verb must be one of the three known actions (escaped anyway, B2). */
const REPORT_ACTION_VERBS: Record<string, string> = {
  suspend: "listing suspended — hidden from every public surface, owner notified",
  takedown: "listing deleted — removed permanently, owner notified",
  dismiss: "dismissed — reviewed, no action taken",
};

function reportActionNote(req: Request): string | undefined {
  const raw = typeof req.query.done === "string" ? req.query.done : "";
  const action = typeof req.query.action === "string" ? req.query.action : "";
  // Object.hasOwn, not `in`: an `in` check walks the prototype chain, so
  // `?action=toString` would pass the gate and render escaped function
  // source (escaped output, no injection — but garbage in the confirmation
  // line; security-review nit, fixed on this touch).
  return raw && ADMIN_UUID_RE.test(raw) && Object.hasOwn(REPORT_ACTION_VERBS, action)
    ? `Report ${raw.slice(0, 8)}… — ${REPORT_ACTION_VERBS[action]}. It has left the queue.`
    : undefined;
}

adminPages.get("/admin/reports", asyncHandler(async (req: Request, res: Response) => {
  const session = requireAdminPageSession(req, res);
  if (!session) return;
  await sendInbox(res, session, { filter: "reports", title: "Open reports — Thingery admin", flash: reportActionNote(req) });
}));

adminPages.get("/admin/reports/:id", asyncHandler(async (req: Request, res: Response) => {
  const session = requireAdminPageSession(req, res);
  if (!session) return;
  const report = await loadOpenReportOr404(String(req.params.id ?? ""), res);
  if (!report) return;
  const pane = renderReportPane(report, adminCsrfValue(session));
  await sendInbox(res, session, { filter: "all", title: `Report ${report.id.slice(0, 8)} — Thingery admin`, selected: report.id, pane });
}));

/** Gate chain shared by the queue's action POSTs: boot gate → strict attempt
 *  limiter (B1 — a sensitive POST, never the page bucket) → session → CSRF.
 *  Returns the session, or null after responding. */
function requireReportActionSession(req: Request, res: Response): AdminSession | null {
  if (!adminUiGate(res)) return null;
  if (!adminAttemptLimiter.allow(`ip:${clientIp(req)}`)) {
    admin429(res);
    return null;
  }
  const session = requireAdminSession(req, res);
  if (!session) return null;
  const token = typeof req.body?.csrf === "string" ? req.body.csrf : undefined;
  if (!adminCsrfMatches(token, session)) {
    res.status(400).set("Cache-Control", "no-store").type("html").send(
      page("Bad request — Thingery", "Bad request", `<h1>Bad request</h1><p class="meta">Invalid request.</p>`),
    );
    return null;
  }
  return session;
}

/** Loads one open, item-targeted report for the action POSTs. Uniform 404
 *  for malformed, unknown, non-open and non-item ids — this UI acts on the
 *  open queue only (the explicit report state machine: no transition out
 *  of a terminal state, and no existence oracle). */
async function loadOpenReportOr404(id: string, res: Response): Promise<ReportSummary | null> {
  if (!ADMIN_UUID_RE.test(id)) {
    adminNotFound(res);
    return null;
  }
  const { rows } = await pool.query<ReportSummary>(
    `SELECT r.id, r.reason, r.motivation, r.target_item_id AS item_id,
            i.title AS item_title, r.reporter_account_id, r.created_at
       FROM reports r
       JOIN items i ON i.id = r.target_item_id
      WHERE r.id = $1 AND r.status = 'open' AND r.target_item_id IS NOT NULL`,
    [id],
  );
  const report = rows[0];
  if (!report) {
    adminNotFound(res);
    return null;
  }
  return report;
}

function reportActionBadRequest(res: Response, message: string): void {
  res.status(400).set("Cache-Control", "no-store").type("html").send(
    page("Bad request — Thingery", "Bad request", `<h1>Bad request</h1><p class="meta">${escapeHtml(message)}</p><p><a href="/admin/reports">← All reports</a></p>`),
  );
}

// Suspend via the queue: form → the same suspendItemCore as the JSON route
// (tx: suspended + report auto-resolution; owner email post-COMMIT with the
// form's reason). Validation errors 400 before the id is touched (no
// existence oracle); an ineligible target 404s (illegal transition,
// undefined-behavior-free state machine); success is a PRG redirect.
adminPages.post("/admin/reports/:id/suspend", asyncHandler(async (req: Request, res: Response) => {
  const session = requireReportActionSession(req, res);
  if (!session) return;
  const parsed = queueReasonSchema.safeParse({ reason: req.body?.reason });
  if (!parsed.success) {
    reportActionBadRequest(res, "Provide a 1–500 character suspension reason (shown to the owner).");
    return;
  }
  const report = await loadOpenReportOr404(String(req.params.id ?? ""), res);
  if (!report) return;
  const result = await suspendItemCore(report.item_id, parsed.data.reason);
  if (result.kind === "not_found") {
    adminNotFound(res);
    return;
  }
  res.redirect(303, `/admin/reports?done=${encodeURIComponent(report.id)}&action=suspend`);
}));

adminPages.post("/admin/reports/:id/takedown", asyncHandler(async (req: Request, res: Response) => {
  const session = requireReportActionSession(req, res);
  if (!session) return;
  const parsed = queueReasonSchema.safeParse({ reason: req.body?.reason });
  if (!parsed.success) {
    reportActionBadRequest(res, "Provide a 1–500 character removal reason (shown to the owner).");
    return;
  }
  const report = await loadOpenReportOr404(String(req.params.id ?? ""), res);
  if (!report) return;
  const result = await takedownItemCore(report.item_id, parsed.data.reason);
  if (result.kind === "not_found") {
    adminNotFound(res);
    return;
  }
  res.redirect(303, `/admin/reports?done=${encodeURIComponent(report.id)}&action=takedown`);
}));

adminPages.post("/admin/reports/:id/dismiss", asyncHandler(async (req: Request, res: Response) => {
  const session = requireReportActionSession(req, res);
  if (!session) return;
  // The inbox form posts its single field as `reason`; `note` stays accepted.
  const field: unknown = req.body?.note ?? req.body?.reason;
  const note = typeof field === "string" ? field : undefined;
  const parsed = dismissSchema.safeParse({ note });
  if (!parsed.success) {
    reportActionBadRequest(res, "The dismiss note must be at most 500 characters.");
    return;
  }
  const report = await loadOpenReportOr404(String(req.params.id ?? ""), res);
  if (!report) return;
  const result = await dismissReportCore(report.id, parsed.data.note ?? "");
  if (result.kind === "not_found") {
    adminNotFound(res);
    return;
  }
  res.redirect(303, `/admin/reports?done=${encodeURIComponent(report.id)}&action=dismiss`);
}));

/**
 * Mounts the browser API and its terminal error middleware (spec THI-58 §2
 * D2, PR-1). The middleware is app-level and registered AFTER the router
 * mount, so it catches both errors escaping the router and the pre-router
 * body-parser errors a router-internal handler can never see (F3). Mirrors
 * mountOauthRoutes in src/oauth.ts.
 */
export function mountApiRoutes(app: Express): void {
  app.use("/api", api);
  // Admin UI pages (THI-569): mounted at the app root (/admin/...), inside
  // this protected file so the whole admin route surface stays under the
  // THI-36 gate. Form transport: scoped urlencoded body parser for /admin
  // only — the global JSON parser above never sees form posts.
  app.use("/admin", express.urlencoded({ limit: "64kb", extended: false }));
  app.use(adminPages);
  // THI-58: terminal error middleware for the /api surface. asyncHandler
  // forwards handler rejections here; they degrade to a generic JSON 500 —
  // no error detail, no stack (F5). Body-parser 4xx statuses are preserved
  // ONLY for genuine entity.* parser errors (F4); anything else — including
  // a handler error carrying a forged or real .status — fails closed to 500
  // (Security note N1). In-flight (headers-sent) responses are destroyed.
  // Express 4 matches routes case-insensitively (THI-52 finding 1), so the
  // scope check folds the path: /API/LOGIN stays in scope.
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    const foldedPath = req.path.toLowerCase();
    if (foldedPath !== "/api" && !foldedPath.startsWith("/api/")) {
      next(err); // non-/api errors pass through untouched (blast-radius guard)
      return;
    }
    const parserErr = err as { type?: unknown; status?: unknown };
    let status = 500;
    let message = "Something went wrong. Please try again.";
    if (
      typeof parserErr.type === "string" &&
      parserErr.type.startsWith("entity.") &&
      typeof parserErr.status === "number" &&
      parserErr.status >= 400 &&
      parserErr.status < 500
    ) {
      status = parserErr.status;
      message = status === 413 ? "Request body too large." : "Request body could not be read.";
    }
    console.error("api error:", req.method, req.path, "->", status, message);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.set("Cache-Control", "no-store");
    res.status(status).json({ error: message });
  });
}
