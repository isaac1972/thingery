# Thingery Security — Threat Model & Hardening Backlog

> Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods.

This document is the security baseline for the flagship instance at
`https://thingery.dev` and for anyone self-hosting. It covers what we protect, where the
trust boundaries are, what is exploitable today, and the prioritized hardening backlog.
It is maintained by the Security role; changes go through PR like everything else.

- **Product posture:** open data (Apache-2.0), self-hostable, free for buyers and sellers.
  Listing content is public by design; confidentiality of listings is *not* a security goal.
  Integrity of listings, availability of the service, and secrecy of credentials are.
- **Lenses used:** STRIDE, OWASP API Top 10 (2023), OWASP LLM Top 10, least privilege,
  defense in depth, fail-securely, complete mediation, secure defaults.
- **Evidence convention:** findings cite code paths (`file/function`), not line numbers,
  so the references survive refactors. Everything cited was verified against `main`
  as of this document's commit.

---

## 1. Assets and actors

**Assets**

| Asset | Why it matters | Impact if lost |
|---|---|---|
| Seller API keys (`thg_...`) | Full write access to a seller's listings | Fake/modified listings under a real seller's name |
| Account credentials (email + scrypt hash) | Gateway to the API key | Account takeover |
| Session cookie (`thingery_session`), also presentable to `/mcp` as `Bearer thgs_<value>` | Browser write access incl. chat agent; MCP tools as that seller | Listing tampering; API key rotation (the value works as a cookie) |
| The Item Graph (Postgres: items, sellers) | The product itself | Platform unusable / untrustworthy |
| Uploaded images (`/app/uploads`) | Listing content | Disk exhaustion, illegal content hosting |
| Infrastructure secrets (`SESSION_SECRET`, `POSTGRES_PASSWORD`, `EMBED_API_KEY`, `LLM_API_KEY`) | Trust anchors + cost-bearing credentials | Session forgery, DB access, provider bill |
| Platform trust (spam-free, non-malicious listings) | Why agents and humans use Thingery at all | Slow death by spam; agent users poisoned |
| Saved shipping addresses (`account_addresses`) | PII: recipient name, street, city, postal code — owner-scoped | Address disclosure beyond the owner (leak = PII breach) |
| Chat history (`chat_messages`) | Signed-in users' conversation with the assistant — user-authored text, owner-scoped, ≤ 80 rows per account | Disclosure of the owner's chat content beyond the owner (PII-adjacent; privacy statement §4d) |

**Actors:** anonymous buyers (browser + agents), authenticated sellers (MCP clients with
API keys, browsers with sessions), the chat assistant (server-side LLM agent acting for a
logged-in user), operators (VPS `thingery` user, GitHub maintainers), and attackers
(spammers, scrapers, griefers, credential thieves). Every actor is untrusted until
authenticated; listing content stays untrusted *after* publication.

## 2. Trust boundaries

```
                    ┌────────────────────────── thingery.dev VPS (Infomaniak, Debian 12) ─────────────────────┐
                    │                                                                                       │
 Browser ──TLS──▶ Caddy ──plain HTTP──▶ Express app ──SQL (TCP, password)──▶ Postgres 16 + pgvector           │
   ▲             :443/:80    (compose network)  │  │                                                      │
   │                                          │  └──HTTPS──▶ Embeddings API (EMBED_API_KEY)                  │
 MCP client ──TLS──▶ /mcp (Bearer thg_...) ───┘                                                              │
   │                                          └──HTTPS──▶ LLM chat API (LLM_API_KEY)                        │
   │                                                                                                         │
 Future: carrier/Stripe ──TLS──▶ Caddy ──▶ app webhook endpoint (does not exist yet)                          │
                                                                                                    └────────┘
```

Boundary-by-boundary:

1. **Browser ↔ Caddy.** TLS terminates at Caddy (automatic Let's Encrypt). `X-Forwarded-For`
   starts here. **Known gap:** the app never sets `trust proxy` (`src/index.ts`), so behind
   Caddy every request's `req.ip` is the Caddy container's address — all anonymous clients
   share one identity. See backlog item H1.
2. **Caddy ↔ app.** Plain HTTP on the compose network, single host. Acceptable today;
   note it becomes a boundary worth encrypting the day a second host or a service mesh
   appears. The app port is `expose`-only; only Caddy publishes 80/443. UFW allows SSH/80/443.
3. **App ↔ Postgres.** Password auth over TCP inside the compose network, no TLS, DB not
   published. Same single-host caveat. DB password lives in the VPS `.env`.
4. **MCP client ↔ `/mcp`.** The only client-facing API boundary. Streamable HTTP,
   stateless, JSON-RPC. Authentication is `Authorization: Bearer` only: `thg_` API key,
   `thgo_` OAuth token, or `thgs_` + the session cookie value for first-party web clients
   (same MAC, 30-day expiry and `session_epoch` checks as the cookie; invalid → 401
   `invalid_token`). The cookie itself is never read on `/mcp`, so the endpoint has no
   ambient browser credential and no CSRF surface. Anonymous callers get the three public
   tools (`describe_category`, `search_items`, `get_item`). Request
   bodies are capped at 4 MiB by the MCP SDK default (`requestBody.js` in
   `@modelcontextprotocol/sdk`), which the app relies on implicitly.
5. **App ↔ external LLM/embedding APIs.** Server-side egress with cost-bearing keys.
   Requests include untrusted listing content (embeddings) and user chat (LLM). Keys must
   never appear in logs or responses.
6. **Future webhooks (carrier/Stripe).** Do not exist yet. **Design requirement before the
   first one ships:** verify signatures (e.g. Stripe's `Stripe-Signature` header) with a
   constant-time comparison, reject-by-default on missing/invalid signature, enforce
   replay protection (timestamp window), and put webhooks behind their own rate limit.
   No webhook endpoint may trust source-IP allowlisting alone.

## 2a. ChatGPT-directory trust boundary — OAuth clients at scale

Listing Thingery in the ChatGPT connector directory adds a new actor class on boundary 4:
**directory-scale OAuth clients** — ChatGPT itself and every MCP client that learns the
flow. Two properties of that boundary deserve their own threat modeling.

**Open dynamic client registration is a standing attack surface.** Anyone can
`POST /oauth/register` (RFC 7591) and get a working `client_id` — no pre-approval
(`src/oauth.ts`). The threat class this buys is *authorization-request phishing*: an
attacker registers a client with `client_name: "ChatGPT"` (the name is attacker-chosen),
sends a victim an `/oauth/authorize?client_id=…` link, and the consent page renders the
spoofed name as trusted-looking text. The attacker holds the PKCE verifier, so one click
on Allow mints a live token with the full `mcp` scope — complete account agency over
that user's listings and orders. Directory scale amplifies the class: users are being
trained to expect an "Authorize ChatGPT" screen, so a lookalike screen arrives
pre-trusted. Mitigations in code today (`src/oauth.ts`, `src/oauth-sweep.ts`):

- DCR is rate-limited (10 registrations/hour/IP), so bulk registration is expensive.
- Registrations no one ever authorizes are swept after 7 days (`oauth-sweep.ts` rule 4) —
  an unused phishing client has a short shelf life.
- The consent page renders `client_name` as escaped text only (no HTML injection from
  registration metadata), and redirect URIs are matched strictly against the
  registration.
- The consent screen itself is the human gate (ADR 0002): the grant is disclosed in
  plain words — read and manage your listings and orders, acting as you.

Shipped with THI-220 (PR #109): registration rejects reserved brand names — `ChatGPT`,
`OpenAI`, `Claude`, `Anthropic`, `Gemini`, `Google`, `Copilot`, `Microsoft`, `Thingery` —
matched as normalized substrings with invisible-format-character folding (`src/oauth.ts`
`RESERVED_CLIENT_NAME_BRANDS`), and the consent page displays the stored `client_uri`
as provenance so a spoofed name can't also spoof its origin. Residual risk: generic
lookalike names ("AI Shopping Assistant") — inherent to every open-registration
authorization server; the consent screen stays the gate.

**Client ID Metadata Documents — identity the fetch proves, not the name a client types.**
A `client_id` that is an `https://` URL (PR #290) is not looked up among registered
clients: `/oauth/authorize` fetches it as a Client ID Metadata Document under the SSRF
containment recorded in §3.3 API7 (`src/oauth-cimd.ts` — https + default port + DNS
hostname, public-only resolved addresses checked inside the socket lookup, no redirects,
5 s timeout, 5 KB cap, per-URL failure limiter, success cache). This *strengthens* the
phishing property above: for such a client, the name shown on consent and in Connected
apps is the document's **host, which the fetch itself proved** — to display as
`claude.ai` a client must serve the document from `claude.ai` — never the document's
self-declared `client_name`, which is discarded entirely (`client_uri` stored NULL).
The document must also name its own URL as its `client_id` (no identity borrowing
between documents) and be a public client (no secret). The reserved-brand blocklist is
intentionally **not** applied to CIMD hosts: it could not work there (a rule blocking
the substring "claude" would block `claude.ai` itself) and need not — a DNS name is
self-verifying in a way free text never was. Residual: a changed document takes effect
for new flows within the fetch cache's lifetime (1 h, **≤ 24 h under refresh failure** —
when a refresh is limiter-denied or fails transiently after its one retry, the last
successfully fetched *and validated* copy keeps being served for at most 24 h past its
fetch; a document that now fails validation, a deterministically failing fetch (4xx, TLS,
size cap, content type), a lapsed grace window, and a client never seen valid all fail
closed — nothing stale is ever invented); codes bind `client_id` + validated
`redirect_uri` at issuance, so `redirect_uris` changed mid-flow widen nothing. Note on
observability: the `cimd_served` security-event line records a document *served* (fresh
fetch or stale grace) — it fires before redirect-uri validation and the `oauth_clients`
upsert, so it is not a record of an accepted client; a served document can still be
rejected moments later by validation.

**Refresh tokens rotate-or-die — a deliberate support-surface tradeoff.** Refresh tokens
are one-time-use and rotate on every exchange; any replay of a rotated token — including
a wrong-client presentation — revokes the entire grant family (`src/oauth.ts` refresh
replay handling). This is the OAuth 2.1 BCP position and the correct containment for a
stolen refresh token. The tradeoff: at directory scale, a third-party client quirk (a
retry after a lost response, or a crash between receive-and-persist inside the client's
session store) is indistinguishable from theft and permanently disconnects a legitimate
user. We accept that tradeoff; `refresh_replay` security events are the support signal
to watch. Optional future hardening if disconnect complaints spike: a short (~30 s)
grace window for just-rotated tokens instead of an instant family kill.

## 2b. OAuth audience binding — the single-resource invariant

Thingery's authorization server and its resource server are the same origin, and the
AS serves **exactly one protected resource**: `${issuer}/mcp` — the only value
advertised at `/.well-known/oauth-protected-resource` (`src/oauth.ts`
`protectedResourceDoc`) and the only value `/oauth/authorize` accepts (anything else
is `invalid_target`). Access and refresh tokens are opaque random values stored
hashed in `oauth_tokens` — **no audience claim, no audience column** — and are
validated only at the deployment's own `/mcp` gate. `issuer` is per-deployment
(`PUBLIC_BASE_URL`, else the request origin), so a token can never be valid at
another deployment's resource server either.

**Relaxed resource echo at token exchange is safe only under this invariant**
(THI-1219 / PR #360, reviewed in THI-1220). RFC 8707 resource indicators exist to
prevent cross-audience token substitution; that attack requires ≥2 audiences. A code
exchange that *presents* a `resource` must match the code's binding (`invalid_grant`
otherwise), but an exchange that *omits* the parameter is treated as asking for the
code's own audience — strict echo was relaxed because strict rejection
deterministically broke clients that bind `resource` at authorize yet omit it at
exchange (the claude.ai connector shape: grants issued, zero tokens ever minted).
With exactly one resource, an omission-path token is indistinguishable from a
presented-path one and is usable only at this deployment's `/mcp`: omission cannot
widen the grant. The refresh path never required a resource echo at all, so the two
grant paths are now symmetric.

**The invariant is load-bearing — breaking it requires reverting the echo first.**
Before this AS ever serves a second resource, or before AS and RS split into
separate origins, one of these must ship *first*: (a) revert token exchange to
strict echo (a presented `resource` is required and must match), and/or (b) persist
the code's `resource` onto the token grant (`oauth_grants`/`oauth_tokens` carry none
today — `db/schema.sql`) and **enforce audience at the RS gate** on `/mcp`. A second
audience shipping without either is a token-confusion vulnerability (RFC 8707 §3,
Security Considerations), not a configuration change. PRs touching `src/oauth.ts`
re-check this invariant per §10.

**Known edge, same invariant (pre-existing, not a regression):** a code authorized
*without* `resource` (`oauth_codes.resource IS NULL`) accepts **any** presented
resource at exchange — the binding check skips when the code carries no audience. In
a single-RS AS this is a no-op: there is no wrong audience to substitute, so it is
recorded here rather than fixed. It is subsumed by the invariant above — the moment
a second resource exists, this edge becomes an audience-substitution path and closes
with it.

**Token-endpoint security events — detection signal, not an oracle.** Since PR #360,
every failure at `/oauth/token` emits a server-side security event (logs only;
HTTP responses are unchanged and disclose no more than before). Families:

- `token_exchange_failed` `{reason, client_id ≤200 chars, ip}` — every non-replay
  code-exchange failure (unknown client, missing/malformed params, unknown/expired
  code, client or redirect mismatch, failed PKCE). `reason` is a short internal
  enum; `client_id` is attacker-controlled input, truncated and JSON-escaped so it
  cannot forge log lines. Before this event, the claude.ai-class outage took a DB
  pull to even localize; now it is greppable.
- `code_replay` `{client_id, grant_id, ip}` — a consumed authorization code
  presented again: theft signal per RFC 6749 §4.1.2; the entire grant family is
  revoked, not just the presentation.
- `refresh_wrong_client` `{client_id, grant_id, ip}` — valid refresh token,
  wrong client: lifted-from-a-config theft signature; family revoked.
- `refresh_replay` `{client_id, grant_id, ip}` — a rotated-then-reused refresh
  token: the pair was duplicated; family revoked (§2a rotate-or-die).

**Never logged at any of these sites:** the authorization code, the
`code_verifier`, or any token material. Event volume is flood-bounded by the
token-endpoint rate limiters (60/h per IP+client_id, default 600/h per IP via
`OAUTH_TOKEN_IP_HOURLY_LIMIT`).

## 3. Threat model

### 3.1 Named risks

**Spam listings.** Any valid seller key can create listings at up to the authed MCP rate
limit (120/min ≈ 172k/day per key; `src/index.ts` `authedLimiter`). There is no per-seller
listing velocity limit, no content moderation surface, no takedown tooling short of manual
SQL. Each listing also triggers an embeddings API call (`src/items.ts` `createItem`), so
spam doubles as a **cost DoS** on `EMBED_API_KEY`. *Lens: Sensitive Business Flows abuse
(API6:2023), Unrestricted Resource Consumption (API4:2023).*

**Photo gate — accepted residual (THI-308 / THI-314 F1).** New listings are hidden from
feeds until they carry at least one photo (derived predicate in `src/items.ts`, ADR-0005).
**Accepted residual:** the gate counts any `images[]` member, including external http(s)
URLs — a spam listing can prepend one URL and be visible. Requiring a server-stored
photo was rejected (breaks legitimate external-image MCP listings, near-zero anti-spam
gain); the per-seller velocity caps above remain the spam control. *Lens: API6:2023.*

**Intent spam — buyer alerts (THI-360).** Saved buyer intents open a reach channel into
buyer-agent context: a hostile seller can craft listings to match saved intents
(keyword-stuffed titles, floor-price items) so their content surfaces unsolicited in
the next `my_matches` pull. Bounded (spec rev 2, Security-approved THI-380): ≤ 10 new
matches per buyer per day (checked per publish statement — approximate, the documented
pragmatic-90% posture: a buyer with many simultaneously matching intents can overshoot
slightly), exactly-once dedupe per (intent, item) via unique constraint,
≤ 100 matches per published listing, self-exclusion (sellers never match their own
listings), per-intent mute/delete, and 30 d read / 180 d any retention sweeps
(`src/intents.ts`, `src/intent-sweep.ts`). Output discipline: match items go through
`itemToPublic` with `content_provenance: "user_generated"` and the
`CONTENT_PROVENANCE_NOTE` — data only, exactly like `get_item`. Every intent write
emits an `intent_write` security event (buyer id only — never the query or filters).
*Lens: LLM01 prompt injection via unsolicited content (H5 family), API4:2023.*

**Fake sellers.** Signup (`src/routes.ts` `/api/signup`) requires only a syntactically
valid email — no verification mail, no CAPTCHA, no identity proof. The account is
immediately issued an API key. Throwaway identities are free. The one control in place
(10 signups/logins per IP per hour) is currently defeated by the shared-bucket bug (H1).
*Lens: Broken Authentication (API2:2023), Spoofing (STRIDE).*

**Scraping.** The dataset is open by design — scraping it is not theft, and we do not
pretend otherwise. The scraping *threat* is resource consumption and freshness laundering:
`search_items` is public with limit ≤ 50 and offset ≤ 450, `/browse` renders 30 items, and anonymous `/mcp`
is nominally 30 req/min. Once H1 is fixed, per-IP limits make bulk scraping expensive
enough to be polite; robots.txt already states our crawl preferences. If scraping becomes
an operational problem, the lever is rate limits and caching, not access control.
*Lens: Unrestricted Resource Consumption (API4:2023), Economy of Mechanism.*

**Upload abuse.** Two upload paths: MCP `add_item_image` (base64, ≤ 5 MB enforced
on the decoded bytes) and
browser `POST /api/items/:id/images` (raw bytes, ≤ 5 MB + 64 KB enforced by
`express.raw`). Both owner-check the item and allowlist media types — good. Gaps:
**no cap on images per item** (`src/images.ts` `addItemImage` appends unbounded),
**no per-seller storage quota**, **no rate limit on the browser upload route at all**,
and **media type is client-asserted, not validated against actual bytes** (no magic-byte
check). A single authenticated seller can fill the disk: 5 MB × request rate. Also,
`create_listing` accepts arbitrary `z.string().url()` image URLs — ~~including
`javascript:`/`data:` schemes~~ (fixed — PR #70 / THI-111: image URLs are now
http(s)-only; the SDK's zod parse rejects other schemes with a typed error before the
handler) and attacker-controlled hosts (tracking pixels that
deanonymize buyers who open item pages — host control is accepted residual risk for
external image URLs). *Lens: API4:2023, input validation, least
privilege.*

**Key leakage.** ~~API keys are stored **plaintext** in `sellers.api_key` (the schema's own
comment says "store hashed in production"), returned by `/api/me` on every page load of
the account page, included in login/signup responses, and readable by every `SELECT` in
`src/auth.ts`. A backup or DB read is a full compromise of every seller. There is also
no key rotation or regeneration flow, and no way to revoke a session (see H2).~~
(Fixed in two phases — PR #67 / THI-114 expand: `api_key_hash` column, hash-only
lookup, show-once key at signup/regeneration, `POST /api/me/api-key` rotation, epoch
bump session revocation; PR #91 / THI-158 contract: the `sellers.api_key` column is
dropped from the schema with a guarded hash-before-drop backfill, so a database read
no longer exposes any key material and a lost key can never be recovered from the DB.
Keys are now handed out exactly once — at signup and at regeneration; `/api/me` and
login responses carry no key. *Nightly backups are age-encrypted since THI-116*
(§4); pre-2026-10-15 backups still contain the old plaintext column until the 14-day
retention window retires them — see the restore-drill warning in
`docs/deploy-vps.md`.) *Lens: Cryptographic Failures (A02:2021), secrets management.*

### 3.2 STRIDE — MCP endpoint and API surface

| Threat | Surface | Assessment |
|---|---|---|
| **S**poofing | `/mcp` Bearer key; session cookie | Keys are 192-bit random (`thg_` + 24 bytes) — unguessable. But: no email verification (anyone can be "anyone"), keys never expire, sessions can't be revoked.Spoofing a *seller identity* is cheap; spoofing a *specific* seller requires the key. |
| **T**ampering | `create_listing`/`update_listing` payloads; `attributes` JSONB | TLS protects transit. Owner checks are correct (`updateItem` scopes `WHERE seller_id = $`); no cross-seller tampering found. Free-form attributes pass through by design — tampering with *semantic* integrity (fake ISBNs, wrong sizes) is unmitigated and accepted for now. Media type of uploads is client-asserted (tamperable). |
| **R**epudiation | Listing creation/edit, logins, rate-limit hits | **No audit trail.** Logs are `console.log/error` only; who created/edited what is reconstructible from the DB but nothing logs auth failures or abuse. Repudiation currently fails. Fix in H4. |
| **I**nformation disclosure | `get_item`, `/api/me`, error paths, headers, external image URLs | `get_item` returns `seller_id` (a UUID — acceptable, unguessable, no display name). Signup returns 409 "email exists" — account enumeration. Errors echo exception messages (`describeError`, signup 500). `x-powered-by` disabled since the baseline-headers PR. External image URLs leak viewer IPs to third parties. Plaintext keys in DB/backups (H2). No secrets found in repo/logs today. |
| **D**enial of service | `/mcp`, `/api/*`, uploads, embeddings API, chat LLM | Body sizes bounded (8 MiB `/mcp` gate cap (`src/mcp-gate.ts`, THI-11 §2.10c — the gate pre-parses and hands the transport the body, so the SDK's 4 MiB default never applies on that path), 256 KB JSON on `/api`, 5 MB uploads). Query limits capped (≤ 50 search, ≤ 100 my_listings). Real DoS vectors: the shared-bucket bug (H1) lets one client lock out *all* anonymous users; disk fill via uploads (H3); cost DoS on `EMBED_API_KEY`/`LLM_API_KEY` via spam or chat. ILIKE wildcards are escaped (`src/items.ts`), preventing pattern-DoS. |
| **E**levation of privilege | Tool surface, chat agent | **None found.** Every write tool re-checks `ctx.seller`; there is no admin surface at all (also means no privileged code to exploit — and no moderation capability; see H4). Chat agent tools execute with the *session* seller only (`src/chat.ts` `executeTool`). |

### 3.3 OWASP API Top 10 (2023) — every MCP tool is an API endpoint

| # | Category | Status | Evidence / notes |
|---|---|---|---|
| API1 | Broken Object Level Authorization | ✅ protected | `updateItem`/`myItems`/`addItemImage` all scope by `seller_id`; `get_item` is public-by-design, IDs are UUIDs (no enumeration). |
| API2 | Broken Authentication | ⚠️ gaps | High-entropy keys + scrypt + `timingSafeEqual` are solid. Gaps: no email verification, keys never expire/rotate, sessions non-revocable, signup 409 enumeration. → H2, H4 |
| API3 | Broken Object Property Level Authorization | ⚠️ by design | `attributes` is deliberately free-form (`src/attributes.ts`); undeclared keys pass through. Documented tradeoff — revisit if attributes ever drive pricing/shipping logic. |
| API4 | Unrestricted Resource Consumption | 🟡 | Broken IP attribution (H1), uncapped uploads (H3), cost-bearing external calls per listing/chat. Rate limits *exist* on paper for `/mcp`, auth, chat; chat cost is now hard-capped by the THI-180 daily token budget (residuals: restart resets, estimate-fallback under-count on non-usage-reporting providers — see §3.4). |
| API5 | Function Level Authorization | ✅ | Every write tool requires seller; public tools are read-only by construction. |
| API6 | Sensitive Business Flows | ❌ | Signup and listing-creation flows have no abuse controls beyond (broken) IP limits. → H4 |
| API7 | Server Side Request Forgery | 🟡 contained | One server-side fetch of a user-chosen URL exists today: when `client_id` is an `https://` URL, `/oauth/authorize` fetches it as an OAuth Client ID Metadata Document (CIMD, PR #290; `src/oauth-cimd.ts`). Containment: https on the default port with a DNS hostname (IP literals, userinfo, fragments, dot segments rejected; ≤ 2048 bytes), every resolved address must be public — checked *inside the socket's own lookup*, so DNS rebinding cannot slip a private address past (loopback, RFC 1918, CGNAT, link-local/metadata, and v4-mapped/NAT64/6to4/Teredo ranges all refused, fail-closed), redirects never followed, 5 s timeout, 5 KB response cap, JSON content-type only, transient fetch failures retried once after a fixed short delay (deterministic failures — 4xx, TLS identity, size cap, content type — never retried), 20 failed fetches per URL per hour, 1 h / 500-entry success cache; when a refresh is limiter-denied or still fails transiently after the retry, the last validated copy may be served stale for at most 24 h past its fetch (fail-closed otherwise). Everything else stays no-fetch: images are stored, not fetched; embed/LLM URLs come from env. Webhooks remain future work — see §2 boundary 6 before the first one ships. See §2a for what CIMD means for client identity. |
| API8 | Security Misconfiguration | ⚠️ | Baseline headers shipped (CSP without inline script, HSTS, nosniff, Referrer-Policy; `x-powered-by` off). Still open: `trust proxy` unset, `SESSION_SECRET` not wired into prod compose. → H1 |
| API9 | Inventory | ✅ small | One repo, one VPS, one npm package, one MCP registry entry. Stdio mode (`npx thingery`) is a second deployment shape — keep it in mind when adding env-dependent features. |
| API10 | Unsafe Consumption of APIs | ⚠️ | LLM/embedding responses are trusted: `embedText` casts responses to `number[]` without validation; LLM `tool_calls` are executed directly (bounded by the seller session and a 6-round loop). Acceptable now; revisit with H5. |

### 3.4 LLM/agent-specific risks (listings are untrusted input)

Thingery's users are agents, and its content is machine-consumed. Three flows matter:

1. **Indirect prompt injection via listing content (LLM01).** A listing's title,
   description, and attributes are attacker-controllable text. They flow verbatim into
   (a) the embeddings request, (b) `search_items`/`get_item` results that *buyer agents*
   read, and (c) the **chat agent's own context** as tool results (`src/chat.ts`:
   `executeTool("search_items")` output is appended to the message list that drives the
   same loop that can call `create_listing`/`update_listing` under the victim's session).
   An attacker who publishes a listing containing instruction-like text can attempt to
   hijack any downstream agent that reads it — including hijacking a logged-in user's
   chat session into destructive `update_listing` calls (e.g. mass status changes).
   *This is the defining LLM risk for a marketplace of agents.* → H5
2. **Excessive agency (LLM06-ish).** The chat agent can publish and mutate listings
   without a confirmation step. For listings this is a product choice, not a bug — but
   destructive ops (`status: "deleted"`) should require an explicit user confirmation
   turn, and the tool surface should stay minimal. The env-configurable loop bound
   (`CHAT_ROUNDS_PER_TURN`, default 6) and 12 KB tool-result truncation are good
   existing mitigations; since THI-180 the aggregate cost is also capped by the daily
   token budget (see §4 — residual: the in-memory budget resets on restart, and on a
   provider that reports no usage the conservative estimate-fallback can under-count
   real spend, degrading the cap toward a call-count bound; per-IP/seller hourly
   limiters cap per-actor fan-out — operator configuration, not attacker-controlled).
3. **Output handling (LLM02-ish).** Chat replies and tool results are rendered with
   `textContent` in `website/chat.html` (safe) and escaped in `web-pages.ts` (safe).
   One sink uses `innerHTML` with `data.seller.name` (the user's own display name —
   self-XSS only, fixed trivially by switching to `textContent`; see quick wins).
   MCP tool responses are JSON — agent clients must treat listing fields as data, which
   is why tool descriptions should say so explicitly (H5).

Additional note for ** buyers' agents**: `get_item` returns `seller_id` and links but no
seller contact channel; trade settlement happens outside Thingery today. When payments
or messaging arrive, those surfaces inherit every risk in this document plus PCI and
phishing concerns — threat-model them before building, not after.

## 4. Current state — what exists and what doesn't

**In place (verified on `main` + live):**

- Parameterized SQL everywhere; ILIKE wildcards escaped; limits always parameter-capped.
- Owner checks (complete mediation) on all write paths: `updateItem`, `myItems`, `addItemImage`.
- scrypt password hashing with per-user salt and `timingSafeEqual`; HMAC-signed session
  cookies verified in constant time; 192-bit API keys.
- Zod validation on every MCP tool input and browser API route (type/length/range).
- Rate limiters: `/mcp` 120/min per key, 30/min per IP; signup+login 10/h per IP; image
  uploads 30/h per seller + 120 attempts/h per IP (THI-110/H3, THI-140) and, since THI-308
  (F6), image delete/reorder mutations in their own 60/h-per-seller bucket so churn there
  can never consume upload quota; chat
  turn limiters are env-configurable since THI-180 (`CHAT_TURNS_HOURLY_AUTHED`/`_ANON`,
  defaults 60/h per seller and 10/h per IP) plus a process-wide **daily LLM token budget**
  (`CHAT_DAILY_TOKEN_BUDGET`, default 2M tokens/day, `0` = disabled; UTC-day rollover,
  **in-memory — resets on restart**). Every chat 429 logs a `rate_limit` line; every
  LLM-backed turn logs a `chat_turn_usage` telemetry line (THI-185) and a `chat_usage`
  security event (THI-180: token counts + `usage_source` slug, no message content;
  THI-197: `model` is the **resolved** model — the stored credential's model when a
  BYO key paid for the turn, else the env config — and a `credential_source:
  "company" | "user"` slug labels whose key paid, plus an additive `provider:
  "company" | "user_key" | "chatgpt_oauth"` slug (THI-193) distinguishing the
  ChatGPT-plan OAuth turns from pasted-key turns, while `daily_total`/`budget` keep
  reporting the company meter). A stored BYO credential that fails to decrypt during
  `/api/chat` resolution logs a `byo_credential_error` slug (route + sellerId only —
  never key material, ciphertext, or base_url) and the turn fails closed to the
  company key. Body caps: 8 MiB `/mcp` (gate, THI-11 §2.10c; the SDK's
  4 MiB default is bypassed by the pre-parsed body), 256 KB `/api` JSON,
  5 MB uploads.
- Upload allowlist by media type, generated filenames (no traversal), owner check, images
  served from `/img` with immutable caching.
- HTML output escaped on all server-rendered pages; `textContent` in chat UI.
- Cookies: `httpOnly`, `SameSite=lax`, `secure` in production; state-changing browser
  routes are POST + `application/json`-only (express.json ignores form posts), which —
  with SameSite — raises the CSRF bar to "not practically exploitable" today. No CORS
  headers are emitted (fail-closed for cross-origin browser callers).
- Network: only Caddy publishes ports; DB and app are `expose`-only; UFW SSH/80/443.
- CI (typecheck, build, test) runs on every PR/push to `main`; deploys are SSH-gated
  behind `DEPLOY_ENABLED` + GitHub Secrets. Since THI-2221 the workflow surface itself
  is machine-audited on every PR/push touching `.github/**` — see §4f.
- Branch protection on `main` (updated 2026-11-06 per ADR-0007 / THI-225 / THI-446):
  PRs required before merging with **1 approving review** from an identity other than
  the PR author (`dismiss_stale_reviews: true` — new pushes dismiss stale approvals;
  `require_last_push_approval: true`), required checks `verify` +
  `Secret scan (gitleaks)` (strict — branch must be up to date with `main`), force pushes
  and deletions blocked, and `enforce_admins: true` — admins have no bypass. The
  independent-reviewer arm is the machine user `thingery-review-machine` (Write
  collaborator, approvals via its classic PAT — scope `repo`, the minimum classic scope
  containing PR read/write; migrated from the orphaned `thingery-review-bot` fine-grained
  PAT per the ADR 0007 identity-migration amendment, THI-2214/THI-2216, board direction
  THI-2758; retired 2026-12-04 — THI-2774: its approvals count only for merges before
  2026-12-04T20:10:14Z, the historical-approval grandfather (ADR 0007 retirement
  amendment), and it never satisfies a live gate). The PAT is held solely by
  the Security agent; author agents push as `isaac1972` and cannot reach the
  credential, so reviewer ≠ author holds by credential reach, not convention. Merge
  flow: author agent opens PR → CI green → independent reviewer approves → author merges.
  **Merge-order discipline** (2026-12-04, THI-2649, ADR 0007): gated-PR-first — while a PR is
  under an active bot-approval merge gate (a decisional verdict pinned to a head), other
  `main`-side merges hold until it lands (an explicitly authorized freeze window, e.g. the
  THI-2643 one-shot freeze, supersedes); and `mergeStateStatus: BEHIND` is **blocking** under
  the strict up-to-date requirement — not informational: the merge will be refused, so run the
  update-merge first and re-verify at the refreshed head (the THI-2627 sweep checklist had
  labeled BEHIND informational; corrected THI-2650). **Approve-last discipline** (2026-11-17,
  PR #316, THI-957): push branch
  updates *before* requesting approval, never push between approval and merge, and
  the reviewer pins the exact head SHA in the review body — a mismatch between that
  verified SHA and the review's `commit_id` invalidates the approval (re-request
  review). This closes a race neither branch-protection setting catches: a push
  landing seconds *before* the approval is submitted attaches the approval to the
  new head with **no dismissal event** (`dismiss_stale_reviews` only reacts to pushes
  after approval) while the approval's verification record still names the older,
  actually-verified SHA, and `require_last_push_approval` checks submission time, not
  verification time — observed live on PR #316, where an approval verifying 0941cc2
  silently covered c6c5b47. **Verdict-backed approvals** (2026-11-26, THI-1641, ADR 0007
  Decision 7): the reviewer posts the verdict on the review issue first, and the bot
  approval cites it (`Verdict: THI-<n> @ <UTC timestamp>`); review runs are single-flight
  per review issue, and an approval whose review issue carries no verdict at or before the
  approval's submission time is suspect — investigate, never auto-trusted. A racing
  duplicate review run's approval (observed on PR #401, benign outcome) is flagged by this
  rule and mechanically by the gate-integrity detector, which checks the citation
  pattern and its ordering (a citation whose timestamp is regex-valid but unparsable is
  flagged `malformed`, not crashed on — THI-1646 F1) for approvals submitted at or after
  2026-11-27T00:00:00Z. Post-effective mechanical re-approvals (THI-836 sweep,
  update-merge carve-out) cite the existing predating verdict (Decision 7). **Queue-sweep
  discovery** (2026-12-08, THI-3372/THI-3373): GitHub `review_requested` events for the
  reviewer arm are consumed by nothing — approvals fire only when a Security-side review
  task exists, so a PR can sit pending invisibly (observed on PRs #584/#585, 2026-12-08).
  A standing sweep (every 4h UTC) lists open PRs with
  `thingery-review-machine` in requested reviewers and zero submitted machine reviews,
  dedupes on PR + head SHA (a moved head re-opens coverage), opens one Security review
  task per uncovered PR (bounded at 3 per pass), and never merges — discovery only;
  verdicts stay task-gated. The "never push to
  main" convention is enforced by GitHub, not just discipline. R1 in §9 is struck (gate live).
  `deploy` is intentionally not a required check (it runs push-to-main only and never on
  PRs).
- `npm audit --omit=dev` on the current lockfile: **0 production vulnerabilities**.
- Baseline security headers on every response (`src/security-headers.ts`): CSP with
  `script-src 'self'` only (no inline script — all executable scripts are static files),
  HSTS `max-age=15552000`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`, `x-powered-by` disabled.
  `style-src 'unsafe-inline'` remains (documented tradeoff). Item-page JSON-LD is
  `<`-escaped so seller content cannot break out of the data block (stored XSS fix).
- Fail-securely examples: unset `SESSION_SECRET` → sessions invalid (not forged);
  missing DB → 503 on `/healthz`; invalid key → read-only toolset.
- Notification store + transactional email (THI-760 Phase 0–1, THI-762/THI-763): in-app
  `notifications` fanned out from the append-only `order_events` log (dedupe-keyed,
  replay-safe); email outbox with verified-address gate, rate caps, backoff +
  dead-letter; provider adapter = Resend, channel off unless `NOTIFY_EMAIL_ENABLED=true`
  (default **false** — in-app only until enabled). Privacy and retention statement: §4a.
- Saved shipping addresses with advisory provider address validation (spec
  docs/specs/saved-addresses.md, amended by docs/specs/shipping-provider-layer.md):
  owner-scoped `account_addresses` store; MCP tools
  return summaries only (name, street and postal code never reach a model provider);
  30 writes/hour and ~20 verification checks/day per account; verification is
  advisory and never blocks a save. Privacy & processor statement: §4b.

**Missing (each maps to a backlog item below):**

- `trust proxy` configuration → IP-based limits are one global bucket (H1).
- API key hashing at rest, rotation/regeneration, show-once; encrypted offsite backups;
  `SESSION_SECRET`/`LLM_API_KEY` not passed in `docker-compose.prod.yml` (H2).
- Upload caps/quotas, upload-route rate limit, magic-byte validation, image URL scheme
  allowlist (H3).
- Moderation/takedown tooling and security event logging/alerting (H4). Listing velocity
  limits shipped earlier (H4.1) and email verification shipped with the notification
  work (THI-762 Phase 0 — statement in §4a); H4.4 verification-before-*publishing*
  remains an open product decision.
- Prompt-injection hardening for the chat agent and downstream agent consumers (H5).
- CSP `style-src 'unsafe-inline'` remains (inline `<style>` blocks and `style=""`
  attributes); replace with per-response nonces or external stylesheets later.
- Full `npm audit` (incl. dev) and `npm outdated` are not part of CI — CI gates only
  `npm audit --omit=dev --audit-level=high` per PR (see §7; the dev-dep baseline is
  currently 0 findings).

## 4a. Notification email — privacy & retention statement

The notification system (in-app store + transactional email; THI-760 plan §5, shipped
as Phase 0–1 in THI-762/THI-763, Phase 2 in flight) handles personal data. This section
is the plain-language statement of how — EU-first (GDPR/ePrivacy). Each item is marked
**live** (on `main` today) or **planned** (Phase 2) so the statement cannot overstate.

**Transactional only — live.** Mail is order-lifecycle and account mail: order placed
(with payment link + deadline), payment reminders, payment receipts, shipping +
tracking, delivery + dispute window, refunds and cancellations, dispute outcomes,
seller sale/payout notices, and the email-verification mail
(`src/notify/templates.ts`). No marketing, ever. Sender identity:
`notifications@thingery.dev`, no-reply (`NOTIFY_FROM_ADDRESS`, `src/config.ts`). This
is service mail necessary to perform the sales contract (GDPR art. 6(1)(b)); no consent
is asked and none is implied.

**Verification gate — live.** Email is sent only to **verified** addresses
(`sellers.email_verified_at`; signup issues a single-use 48-hour token, verify/resend
routes in `src/auth.ts` + `src/routes.ts`). Addresses that are unverified, absent
(oauth sign-ups), or bounce-flagged (`email_bounced_at`) get the in-app notification
store only — the delivery sweep marks those sends `skipped`, never sends
(`src/notify/delivery.ts`). Automatic provider-bounce marking lands with Phase 2; the
suppression column is honored today.

**Policy classes — planned (Phase 2).** Money/security-critical mail (receipts,
refunds, disputes, chargebacks) will not be disableable; ordinary transactional mail
(shipped, sold, reminders) will be opt-out per channel; the digest will be opt-in with
one-click unsubscribe (List-Unsubscribe header). None of this gating is live yet:
there is currently no per-category opt-out and no unsubscribe link. Today's bounds are
the rate caps (default ≤ 6 emails/account/hour plus a per-sweep cap, `src/config.ts`),
the staleness cutoff (`NOTIFY_MAX_AGE_HOURS`, default 48 h: pending notices older
than the cutoff are skipped with `last_error = 'skipped:stale'`, never sent — enabling
email after a dark period cannot flush an old backlog at users), the fixed event
taxonomy, and the operator-side channel flag
(`NOTIFY_EMAIL_ENABLED=false` stops all mail).

**PII minimization — live.** Emails and notification payloads carry item title,
amounts, currency, order status, and deep links — never shipping addresses or
counterparty contact data (F6; by construction in `src/notify/fanout.ts` +
`src/notify/templates.ts`, asserted in the template tests). Every mail carries the
canonical footer sentence.

**Retention — 12-month policy adopted; purge sweep planned (Phase 2).** In-app
notification records and email-outbox records are kept at most **12 months**, then
purged. The sweep that enforces this is not on `main` yet — until it ships, records
persist (PII-minimal by the rule above). What the provider (Resend) retains about a
delivered message follows the provider's own retention, not ours.

**Self-hosting — live.** The npm package ships the same code with the email channel
off by default: no provider key configured → no mail leaves the host, and no processor
relationship is created. Operators who enable it choose the provider and from-address
and carry the corresponding obligations.

## 4b. Saved shipping addresses — privacy & processor statement

Saved addresses (spec `docs/specs/saved-addresses.md`; table `account_addresses`) are
personal data: recipient name, street, city, postal code, country, and a user-chosen
label. Saving is always an explicit act (a confirmed chat write or a web form), never a
side effect of ordering; the address is processed to perform the sale it is used for
(GDPR art. 6(1)(b)).

**What is stored and who can read it — live.** One row per saved address, owned by the
account and deleted with it (`ON DELETE CASCADE`). Full rows are readable by the owner
only: the web settings routes (`/api/me/addresses` — session-authenticated, owner-scoped,
`no-store`). Every other surface sees less: the MCP address tools return summaries only
(label, city, country, default flag, verification status) — name, street and postal code
never reach a model provider or the chat history. Using a saved address copies it into
the order's own snapshot, which keeps the order's existing access rules (the order's
parties only; on off-platform orders the seller sees it only after the buyer agrees).
Addresses never appear in logs, `security_events` (address write events carry ids and
statuses only), emails, or notifications.

**Verification provider (Shippo) — live, only when the operator configures `SHIPPO_API_KEY`
with `SHIPPING_PROVIDER=shippo`.** Exactly one shipping provider is active per deployment.
Saving or editing an address (and order creation, §4c) asks the active provider to validate
the address once when it has the verification capability (`verifyAddress` over the
`ShippingProvider` interface — Shippo yes, EasyPost no): the typed address is sent
**before any label exists**, and possibly for an address never shipped to.
The validate request carries the address fields only — street lines, city, postal code,
ISO country (`GET /v2/addresses/validate`). The wire shape has no name field, so the
recipient's name is never sent. The check is advisory (it never
blocks or rejects a save) and runs at most about 20 times per account per day (token-bucket
average rate; over the ceiling the status is simply `not_checked`). Only the status, the
time of the check and a length-capped suggested correction are stored — never the
provider's raw response — and the correction text is never returned through MCP tools.
Shippo is a US-based processor; confirm its data-processing terms and the Address
Validation pricing before enabling live mode (test mode only until then).
Self-hosters without the credentials never send anything and see `not_checked` only; no
processor relationship is created.

**EasyPost as a processor — live, only when the operator configures `EASYPOST_API_KEY`.**
EasyPost does not receive verification checks (its capability flag is false); it processes
order addresses only when a seller buys a label (`buy_shipping_label`) and for carrier
tracking. With the key unset, those carrier features run in degraded mode.

**Sendcloud (retired) — dormant.** The retired Sendcloud client (`src/sendcloud.ts`) stays
in-tree only until its contract-PR removal; nothing configures or calls it, and its env
variables are gone from `.env.example`. It processes nothing.

**Deletion — live, with the backup caveat.** Deleting an address is a hard delete;
deleting the account removes all of its addresses. The encrypted nightly database
backups are point-in-time copies: a deleted address persists in existing backups until
they age out of the retention rotation. Erasure requests must account for that window.

## 4c. Order-time address verification — privacy & retention statement

Order-time address verification (docs/specs/order-address-verification.md) sends the
buyer's shipping address once, at order creation, to the active shipping provider for an
advisory address validation (Shippo when `SHIPPING_PROVIDER=shippo` and `SHIPPO_API_KEY`
are configured; see the shipping-provider-layer spec). Same "live/planned" discipline as
§4a so the statement cannot overstate. EasyPost has no verification capability — it keeps
labels/tracking only.

**What is sent — live.** Exactly the typed shipping address fields (street lines, city,
postal code, ISO country) as one provider validate request (Shippo:
`GET /v2/addresses/validate` with `street1`/`street2`/`city`/`zip_code`/`country`). No
shipment is created; no money moves; the request IS the check. The recipient's name is
never sent (the validate wire shape has no name field). Phone is never sent (the field is
not part of `create_order`).

**When — live.** Only for shippable orders (never local pickup), only when the active
provider is configured AND has the verification capability (Shippo: `SHIPPO_API_KEY`;
unconfigured or incapable → the feature is entirely absent: no call, no storage, no
suggestion flow — pre-rollout behavior byte for byte), and bounded: at most one provider
call per create attempt
(10-minute dedup cache), 20 checks/account/day shared with the saved-addresses path, and
a platform-wide daily ceiling defaulting to 1,000/day (`ADDRESS_VERIFICATION_DAILY_CAP`;
`0` disables the feature entirely).

**What is stored — live.** One JSONB column on the order row (`orders.shipping_verification`):
outcome status, an ISO timestamp, and — only when the buyer kept a suggested correction —
the corrected address, re-validated to the exact `create_order` schema before storage
(provider payloads never travel raw: a malformed suggestion downgrades to `unverified`).
Provider responses and error bodies are never stored, logged, or returned.

**Who sees it — planned (verification_choice PR).** The record rides the order parties'
existing read rules plus a property-level visibility matrix (§5a of the spec): status and
timestamp to both parties; the suggestion to the buyer always (their own data) and to the
seller exactly under the existing address-release rule. Until that PR, the record is stored
but not surfaced in tool output — nothing here widens who can read an address.

**Retention — live.** The record lives and dies with the order row — same retention as the
shipping address it describes; no side table, no separate policy.

**Self-hosting — live.** Like tracking and labels, verification is off unless the operator
configures a verification-capable provider (`SHIPPING_PROVIDER=shippo` + `SHIPPO_API_KEY`).
Provider unconfigured → today's behavior.

## 4d. Chat history — privacy & retention statement

Signed-in chat turns are persisted in Postgres (`chat_messages`, PR #334). Same
live-only discipline as §4a–4c so the statement cannot overstate.

**What is stored — live.** One row per message: role (`user`/`assistant`), text
content (≤ 8,000 characters, enforced by the normalizer and a `CHECK` constraint),
the assistant reply's tool names and follow-up suggestions, and a timestamp. Rows
are keyed by the account id taken from the session — no client-supplied IDs — and
anonymous chat turns are never stored at all. Confirm/decline tokens are stripped
before persisting: a `chat-confirm <token>` message is stored as "(confirmed the
pending change)", so the signed token itself never reaches the database
(`src/chat-history.ts` `normalizeStoredUserMessage`).

**Who can read it — live.** The account owner only, via the session-authenticated
chat UI (`GET /api/chat/history`; `Cache-Control: no-store`, 240 reads/clears per
hour per account). No MCP tool exposes chat history — API-key clients manage
listings and orders, not chat content.

**Retention — live. Capped, user-clearable, no auto-expiry (accepted).** Hard cap
of 80 rows per account: every append is one transaction that inserts the turn and
deletes rows outside the newest 80 (`src/chat-history.ts` `appendChatTurn`), and
reads clamp their `LIMIT` to 1..80. The user can clear their history from the chat
UI (`DELETE /api/chat/history` — a hard delete), and deleting the account wipes
the rows (`ON DELETE CASCADE` on `sellers`). There is **no time-based expiry** —
reviewed and accepted at the post-hoc review of PR #334 (THI-1057 / THI-1075):
the 80-row cap bounds per-account storage and rows are owner-scoped and
user-clearable, so an aging history is bounded residue, not unbounded growth.
As with every delete, rows persist in the encrypted nightly backups until they
age out of the retention rotation (same caveat as §4b).

## 4e. `items.status` value-change checklist — the complete-mediation sweep

`items.status` is a deny-state carrier: each value is a promise about who may read
a listing and where. Every read path that can return item content must agree on
that promise — not just the paths a PR author remembers. This section is the
enumeration; the rule below makes it a merge gate.

**Why this exists (the near-miss that earned it).** When a moderation status
value was added (PR #445), its fences were correctly applied to MCP `get_item`,
the item page, and the feed choke point — but the chat tool surface (a full API
twin of MCP, and anonymous-capable) was not in the enumeration, so one chat tool
kept returning the moderated listing until security review caught it. Complete
Mediation is a sweep obligation, not a spot check: **one missed read path is a
complete bypass of the deny-state**, because every path to the object is a
mediation point.

**Rule (merge gate).** Any PR that adds, removes, or re-meanings an
`items.status` value must tick every checklist row below in the PR description —
one line per row: ✅ + how it was verified (regression test or code pointer).
The Security reviewer rejects the PR if any row is unticked, or if the row's
cited surface changed shape since this table was written. A PR that adds a new
read path for items must add the matching row here **in the same PR**. Copy the
block at the end of this section into the PR description.

### Step 0 — writer inventory first

A read sweep on top of a wrong state machine is wasted work, so re-verify who
can WRITE each value before sweeping readers:

- **Schema ↔ type parity:** the `items_status_check` CHECK constraint
  (`db/schema.sql`) and the type-level twin `STATUSES` (`src/db.ts`) must
  enumerate the same set. A value in one and not the other is drift. Do not
  "fix" `ItemStatus` (`src/orders.ts`) to match: it is the order-machine
  subset (`stored` is deliberately absent — ADR 0010), not the full domain.
  Widening
  the constraint follows the PR #445 pattern: idempotent DO-block keyed on the
  constraint definition, validated against a domain superset so no existing row
  can be rejected.
- **Writers (the complete list — grep `UPDATE items SET status` to confirm no
  fourth kind exists):** `createItem` (admits only `CREATE_ITEM_STATUSES`),
  `updateItem` (MCP zod `STATUSES`, chat `UPDATE_LISTING_STATUSES`, and the
  `assertItemTransition` direct-caller backstop fence), admin moderation routes
  (takedown; suspend/reinstate in PR #445), and the order machine
  (`ItemStatus` transitions in `src/orders.ts`, the conditional reservation in
  `src/order-flow.ts` — `WHERE status = 'active'` — and the webhook status
  override).
- **Write-eligibility consumers:** `listingQuota` (`src/items.ts`) counts
  `active` listings toward caps — decide and state whether the new value counts.
  Transition fences must place the new value on the right side of every
  allowed/forbidden pair.

### The read-path table

| # | Read path | Where the status term lives | What a deny-state must do here |
|---|---|---|---|
| 1 | MCP `get_item` | `src/tools.ts` get_item handler | Per-value guard before serialization → `not_found`. Owner carve-outs only where ADR 0010 grants them (`stored` = owner-private). |
| 2 | MCP `search_items` | `searchItems` (`src/items.ts`) — the feed choke point | Deny-states excluded by construction (`i.status = 'active'` + `FEED_VISIBLE`). Verify no caller bypasses the choke point. |
| 3 | Chat `get_item` | `src/chat.ts` executeTool `get_item` case | Must mirror row 1's guard exactly. **This is the row that was missed**: the chat surface is a full API twin of MCP and serves anonymous callers. |
| 4 | Chat `search_items` | `src/chat.ts` → `searchItems` | Choke point covers it; confirm no chat-local re-filtering or extra exposure was layered on top. |
| 5 | Order gates (MCP + chat) | chat gates in `src/chat.ts` (create_order / confirm-card); MCP `create_order` rides the shared `createOrder` reservation (`src/order-flow.ts`, `WHERE status = 'active'`); MCP `quote_shipping` eligibility gate (`src/tools.ts`: non-`active` answers `quotable: false, reason: "item_not_available"`) | A gated item must not appear in an order card (title/price disclosure counts as a leak); the conditional reservation must fail closed for the new value; `quote_shipping` must answer not-available, never quote a gated item. |
| 6 | Web item page `/item/:id` (+ OG/share card) | `src/web-pages.ts` `itemPage` | 404 per deny-value with the same owner carve-out as row 1 — page and MCP must agree; OG cards inherit. |
| 7 | `/browse`, `/search.json`, homepage search box, extraction comparables, any future feed | all via `searchItems` (`src/home-search.ts`, `src/extraction.ts`) | Choke point covers them; grep for hand-rolled `WHERE … status` terms on the items table — every hit must be a place this table already cites, else add a row. |
| 8 | Seller public profile + listings tab | `src/sellers.ts` (aggregates + listings query) | Public predicate in every term: `status = 'active'` + `FEED_VISIBLE`. |
| 9 | Category counts (`describe_category`, `categoryChildren`, nav counts) | count queries in `src/items.ts` | Same public predicate. A gated item must not move any count. |
| 10 | `/stats.json` | `src/stats.ts` `COUNTS_SQL` | Today a deny-list (`status <> 'deleted'`): **decide explicitly** whether the new value is counted. Aggregate-only (no enumeration path), but it is a product/trust call — record the decision in the PR. |
| 11 | Buyer intents: match read + fan-out | match query gate in `src/intents.ts` (`i.status = 'active'`); fan-out fires only on `visibleInFeeds()` at the publish transitions (`createItem`, `updateItem` stored→active, `addItemImage`) | Gated items match nothing new and fire no notifications (under-notifies, never over-notifies). |
| 12 | Embedding / vector search | items leg inside `searchItems`; wanted-board leg reads `buyer_intents`, not items | No new exposure expected; confirm the new value does not change which rows get embedded or surfaced via the vector leg. |
| 13 | `my_listings` (MCP + chat) | `myItems` (`src/items.ts`) | Owner-scoped by design — and note it hides `deleted` even from the owner; decide where the new value sits (visible-to-owner vs hidden). The tool's status filter enum must accept the new value and reject garbage. |
| 14 | Email templates | `src/notify/templates.ts` (fan-out in `src/notify/fanout.ts`, delivery in `src/mailer.ts`) | Two questions: (a) does the new value need a notification twin (moderation events notify the seller — PR #445 adds `seller.item_suspended.v1`)? (b) every "view item" button in every template 404s for gated items — established pattern, re-confirm. |
| 15 | Docs site / `llms.txt` regeneration | website docs + generated `llms.txt` | Tool descriptions state the public predicate; regenerate so buyer agents' tool docs describe the new deny behavior. |

**Standing invariants to re-check in the same sweep**

- No sitemap, RSS/Atom feed, or bulk-export endpoint exists. If one is ever
  added, it becomes a row in this table at birth.
- Every deny-value ships with **regression tests on the per-item surfaces**
  (rows 1, 3, 5, 6 at minimum) that fail against the old code.
- Post-PR grep: every `status` term on an items-table query lives in a place
  this table cites (rows) or Step 0 (writers). Any other hit is an unmediated
  path — fix or add a row before merge.

### Copy-paste checklist for the PR description

```md
## items.status sweep checklist (docs/security.md §4e)
- [ ] Step 0: CHECK constraint ↔ `STATUSES` parity; writer inventory grepped clean; quota/transition-fence decision stated
- [ ] 1 MCP `get_item` guard
- [ ] 2 MCP `search_items` (via `searchItems` choke point)
- [ ] 3 chat `get_item` guard (exact mirror of MCP)
- [ ] 4 chat `search_items`
- [ ] 5 chat order gates (confirm card + reservation fail closed)
- [ ] 6 web item page + OG card
- [ ] 7 `/browse`, `/search.json`, homepage search box, extraction comparables (choke point)
- [ ] 8 seller public profile + listings tab
- [ ] 9 category counts
- [ ] 10 `/stats.json` count decision recorded
- [ ] 11 intents match read + fan-out gate
- [ ] 12 vector/embedding legs (items + buyer_intents)
- [ ] 13 `my_listings` filter enum + owner-visibility decision
- [ ] 14 email templates (notification twin? view-item 404s)
- [ ] 15 docs site / `llms.txt` regenerated
- [ ] no new sitemap/RSS/export surface (or a row added for it)
- [ ] regression tests on per-item surfaces, failing against old code
```

## 4f. GitHub Actions security gate (THI-2205 / THI-2221)

**The class this closes:** CWE-78 GitHub Actions template injection — `${{ }}`
expressions inside `run:`/`script:` blocks are text-spliced into a shell command
line by the runner, so any attacker-influenced expression (event payloads,
PR titles, dispatch inputs) becomes executable code. Instances existed in both
repos (this repo: `no-private-paths.yml`, fixed in #470/#471; platform:
`ci.yml` changes-gate event context + `pipeline-watchdog.yml` drill inputs,
fixed in platform PRs #360/#361, 2026-12-01). Instance fixes don't prevent
regressions, so the class is now structurally and mechanically banned:

1. **Structural gate** — `scripts/check-workflow-interpolation.sh` (platform
   mirror: `.github/scripts/`): no `${{ }}` anywhere inside a `run:` or
   `script:` block, block-scalar aware, with inline self-tests that run first
   (a broken guard fails closed). Env indirection is the sanctioned pattern:
   pass event/dispatch context through step-level `env:` keys and expand them
   **quoted** at use. The guard runs in ci.yml on every push/PR (this repo)
   and inside the platform lint workflow (platform repo).
2. **zizmor** (offline, `--min-severity=high --min-confidence=high`) — any
   surviving audit finding at that bar fails CI. Per-finding exceptions live
   in `.github/zizmor.yml` as a reviewed allowlist with written
   justifications; **policy: shrinking the allowlist is always welcome,
   growing it requires Security review of a concrete justification.** The
   platform repo carries no entries at that bar. Findings below the bar are
   backlog, not silent ignores (triaged in THI-2225: artipacked and
   excessive-permissions fixed, setup-node cache-poisoning residual accepted
   — SHA-pinned v4.4.0 has no cache input — platform dependabot-cooldown in
   platform PR #363).
3. **actionlint + shellcheck** — workflow schema, expression, and run-block
   shell lint (shellcheck integration is why SC2086-class quoting defects
   now fail CI).

**Supply-chain posture:** all third-party actions are pinned to immutable
commit SHAs with the release tag in a trailing comment (Dependabot bumps
against SHA refs); the gate's own tooling (zizmor 1.33.1, actionlint 1.7.12)
is downloaded as sha256-verified release tarballs; lint jobs run read-only
(`permissions: contents: read`, `persist-credentials: false`).

**Responding to a gate failure:** do not add allowlist entries to make a PR
pass. Fix the instance (env indirection / quoting / pinning); if you believe
a finding is a true positive that cannot be fixed, raise it to Security with
the workflow, the failing rule, and the blast radius.

## 5. Secrets hygiene policy

**Policy: keys and secrets live only in GitHub Secrets (CI/CD) or the VPS
`/opt/thingery/.env` (mode 600, owned by `thingery`). Never in the repo, never in
commits, branches, or PRs; never in code, logs, error messages, or issue/chat threads.
If a secret appears anywhere it shouldn't: rotate it first, then clean up, then report.**

Concretely:

- `.env` is gitignored and dockerignored (verified); the patterns cover `.env*`, so
  snapshot copies (`.env.bak-*`) can never enter git history or a docker build
  context. Placeholders only in `.env.example`.
- **`.env` backup snapshots never live in the app tree.** Before editing `.env` on a
  server, copy it to a dedicated directory outside the app tree (e.g.
  `/opt/thingery-env-backups`, dir 0700, files 0600, keep the last ~10) and let the
  copy step prune. Snapshotting `.env` beside the app (`.env.bak-*` in `/opt/thingery`)
  accumulates unbounded, shows up in every `git status` and every docker build
  context, and preserves rotated-but-maybe-unrevoked old secret values forever
  (THI-1363).
- CI secrets (`DEPLOY_SSH_KEY`, `NPM_TOKEN`) are referenced as `${{ secrets.* }}` only.
- Logs: current code logs no secrets, and error paths return exception messages — keep
  it that way when adding features; never `console.log` a key, header, or cookie.
- Rotation: `SESSION_SECRET` or `POSTGRES_PASSWORD` rotation invalidates sessions /
  requires a coordinated restart — acceptable. Provider keys (`EMBED_API_KEY`,
  `LLM_API_KEY`) rotate freely in `.env` + `docker compose up -d`. API key rotation for
  sellers does not exist yet (H2 deliverable).
- **What the `.env` baseline is not:** it is not a vault — no per-secret access control,
  no audit trail, no automatic rotation. Any process or person with root on the VPS can
  read every secret. Acceptable for one trusted operator; must be revisited before
  anyone else gets production access, and before webhook signing secrets for
  carriers/Stripe arrive (those should go in with a rotation story from day one).

## 6. Top-5 hardening backlog

Ordered by (severity × exploitability) ÷ effort — i.e., what to do first. These are
roadmap candidates for the Architect; each becomes its own issue/PR. "Severity" is
worst-case damage, "Exploitability" is how practical the attack is today.

### H1 — Fix client-IP attribution so rate limits actually rate limit

- **Class:** Security Misconfiguration (A05) + Unrestricted Resource Consumption (API4).
- **Evidence:** `src/index.ts` never calls `app.set("trust proxy", ...)`. Behind Caddy,
  `req.ip` is the Caddy container's address, so `ip:${req.ip}` buckets in
  `src/routes.ts`/`src/index.ts` are **one bucket shared by every anonymous user on the
  internet**: 30 `/mcp` calls/min and 10 signups+logins/hour globally. Two consequences:
  (a) a single abusive client locks out every anonymous buyer; (b) per-IP abuse control
  against spam/credential-stuffing doesn't exist. Verified in code; behavior follows
  from Express semantics with no trust-proxy setting.
- **Severity: High (availability + all IP-based abuse controls). Exploitability: High**
  (trivially reachable; arguably already degrading anon `/mcp` under load).
- **Fix:** `app.set("trust proxy", 1)` (exactly one trusted hop — Caddy; forged
  `X-Forwarded-For` entries stay untrusted because Caddy appends the real client IP),
  regression test that simulates the XFF chain, and a follow-up to key the anon limiter
  correctly. When a second proxy or instance appears, move limiter state to Redis and
  re-evaluate the hop count. **Every IP-based control in H3/H4 depends on this.**
- **Owner:** Coder implements; Security reviews; DevOps deploys. **Effort: S (< 1 day).**

### H2 — Secrets at rest: hash API keys, encrypt backups, wire prod secrets properly

- **Class:** Cryptographic Failures (A02) + secrets management.
- **Evidence:** `db/schema.sql` stores `api_key` plaintext (its own comment: "store
  hashed in production"); `src/auth.ts` selects keys everywhere; `/api/me` and
  login/signup responses return the key; `docs/deploy-vps.md` §4 cron produces
  unencrypted `pg_dump` (all keys, password hashes, emails) into `/var/backups` on the
  same VPS, 14-day retention, no offsite copy; `docker-compose.prod.yml` doesn't pass
  `SESSION_SECRET` (sessions silently reset on every restart) or `LLM_API_KEY`.
- **Severity: High** (backup/DB read = every seller account compromised; session
  invalidation storms). **Exploitability: Low** (requires VPS/DB/backup access or a
  future read primitive — but backups get copied, rsynced, and forgotten).
- **Fix:**
  1. ~~Store `sha256(api_key)` and look up by hash (the key has 192 bits of entropy, so a
     fast hash is appropriate; no salt needed for random tokens). Show-once semantics at
     creation + a "regenerate key" endpoint that revokes the old key.~~ **Done — shipped
     with PR #67 / THI-114** (expand phase: `api_key_hash` + backfill, hash-first dual-read,
     show-once key, `POST /api/me/api-key`; **the contract phase then shipped with PR #91 /
     THI-158**: `db/schema.sql` drops `sellers.api_key` via a guarded hash-before-drop
     backfill — pre-expand databases migrate with zero keys invalidated (Security review
     R1; regression-tested in `tests/api-key-contract.test.ts`) — the dual-read plaintext
     fallback is gone, and login no longer returns the key (THI-125 verdict: show-once is
     signup + regenerate only). The drop's deploy gate was a verified clean encrypted
     nightly backup (2026-10-15 03:00 UTC, THI-158); post-drop rollback is
     restore-from-backup). Key revocation on
     rotate is atomic — the old key fails lookup the moment the UPDATE commits. The paired
     session revocation (the rotate bumps `sellers.session_epoch`) is **eventual, not
     zero-grace**: `sellerFromSession` reads the epoch at SELECT time, so a bump committing
     after that read lets that single in-flight request through (THI-122 finding 2,
     CEO-approved condition; the same one-request-wide race applies to any future epoch
     bump, e.g. password change).
  2. Backup pipeline: encrypt dumps client-side (e.g. `age` with a key held offsite)
     before writing to disk, push offsite (object storage), keep the 14-day local prune.
  3. Add `SESSION_SECRET` (+ document rotation) and `LLM_API_KEY` to the prod compose
     env; fail startup loudly in production when `SESSION_SECRET` is unset.
  4. Session tokens: include an issue timestamp, reject tokens older than 30 days
     server-side (today only the cookie expires, the HMAC never does), and invalidate
     sessions on password change (bump a per-seller epoch into the MAC input).
- **Owner:** Coder (1–3), DevOps (2, backup pipeline on the VPS), Security reviews and
  signs off the schema change (protected file per AGENTS.md). **Effort: M (2–4 days).**

### H3 — Upload abuse controls: caps, quotas, real content validation

- **Class:** Unrestricted Resource Consumption (API4) + input validation.
- **Evidence:** `src/images.ts` `addItemImage` appends to `items.images` with no count
  cap; no per-seller storage quota; `POST /api/items/:id/images` (`src/routes.ts`) has
  **no rate limiter at all** (only session auth); media type is taken from the client's
  `Content-Type`/tool argument, never checked against the bytes; `create_listing`
  accepts `z.string().url()` for image URLs, which ~~permits `javascript:`/`data:`
  schemes~~ (**fixed — PR #70 / THI-111**; http(s)-only now) and arbitrary third-party
  hosts (buyer IP leak via tracking pixels,
  indirect-content risk for agents — host control remains accepted residual risk).
- **Severity: Medium** (disk exhaustion on a 20 GB VPS = full outage; illegal-content
  hosting is a real-world risk for any public upload surface). **Exploitability: High**
  (any free account; the browser route isn't even rate limited).
- **Fix:** cap images per item (12, matching `create_listing`'s array cap), per-seller
  daily upload quota (count + bytes), rate-limit the upload route, validate magic bytes
  (JPEG/PNG/WebP/GIF signatures) before accepting, ~~allowlist `http(s)` for image URL
  fields (reject other schemes)~~ **— Done, shipped with PR #70 (THI-111)**, and ~~document that the SDK's 4 MiB body cap currently
  makes the "max 5 MB" claim on `add_item_image` unreachable via `/mcp` (~3 MB real
  ceiling after base64 + JSON overhead — align the doc, tool description, or raise
  `maxRequestBodySize` deliberately)~~.
  **Corrected (THI-111):** that premise was stale — since the THI-11 gate, `/mcp`
  buffers requests itself (8 MiB cap) and passes a **pre-parsed** body to the SDK
  transport, which skips `readRequestBody` entirely, so the SDK's 4 MiB
  `maxRequestBodySize` never applies. Verified empirically (authed 5 MB image →
  6.67 MiB base64+JSON body → HTTP 200, tool executes; 11.33 MiB body → 413 from the
  gate). The "max 5 MB" claim is accurate as stated; the tool description and README
  now spell out both limits (5 MB decoded, 8 MiB `/mcp` request cap).
- **Re-encode at ingest — shipped (THI-156 rev 2 / ADR 0004; pipeline PR #87,
  backfill THI-165).** Every upload — MCP `add_item_image` and the browser
  route — is now re-encoded server-side by sharp (libvips, exact-pinned
  0.35.5) into a same-family display copy: EXIF/GPS/XMP stripped, orientation
  baked in, downscaled to ≤ 2000 px, output magic-byte + 5 MB re-validated;
  original bytes are never persisted anywhere. Decode is bounded by a
  header-parsed pixel budget (`limitInputPixels` 50 MP, `failOn: "warning"`),
  a libvips loader blocklist (only the four allowlisted buffer loaders
  unblocked process-wide), `concurrency(2)` + `cache(false)`, and a fast-fail
  decode semaphore (max 2 in-flight re-encodes, reject-never-queue). A
  one-shot backfill (`npm run backfill:reencode`) re-encodes pre-existing
  uploads in place, originals moved to a dated sibling dir outside the served
  tree; nothing is deleted (purge is DevOps' step). **Residual risks
  (disclosed, THI-159):** `create_listing` image *URLs* are still
  third-party-hosted (buyer IP leak via tracking pixels unchanged — host
  control remains out of scope at this scale), and the pre-existing encrypted
  nightly archives retain EXIF originals for up to 14 d local / 30 d offsite
  after the backfill runs.
- **Owner:** Coder; Security reviews (upload paths are protected per AGENTS.md).
  **Effort: M (2–3 days).**

### H4 — Spam and fake-seller controls + security event logging

- **Class:** Sensitive Business Flows (API6) + Logging/Monitoring Failures (A09).
- **Evidence:** signup issues a working API key for any syntactically valid email
  (`src/routes.ts` `createAccount`); no listing velocity limits beyond the per-key MCP
  bucket; no moderation or takedown surface (no admin API exists — cleanup means manual
  SQL); no security events are logged anywhere (auth failures, signups, rate-limit
  rejections, listing creates are invisible).
- **Severity: Medium** (platform trust — the product dies by spam before it dies by
  exploit; also cost DoS on the embeddings API per listing). **Exploitability: High**
  (free accounts, trivial automation — contingent on H1 for the IP-throttling part).
- **Fix (pragmatic 90%):**
  1. ~~Per-seller listing velocity limit (e.g. 50 active listings / 100 creates per day).~~
     **Done — shipped with PR #62 / THI-113** (verdict in THI-231 confirmed the numbers),
     **extended by the new-account write ramp (GH #212 / THI-542, spec
     `docs/specs/account-write-ramp.md`; Security verdict THI-543 APPROVE WITH NOTES,
     CEO acceptance THI-544)**: sellers younger than 7 days write under ramp caps —
     `NEW_SELLER_MAX_LISTING_CREATES_PER_DAY = 10`, `NEW_SELLER_MAX_ACTIVE_LISTINGS = 20`
     (module constants in `src/items.ts`, deliberately not env-configurable; **Security
     owns tuning**) — before the shipped full caps of **100 creates/day, 200 active** take
     over automatically at day 7 (regime derived from `sellers.created_at` in the same
     COUNT round trip, still enforced *before* the embeddings call). The rejection stays
     `ListingLimitError` → MCP code `rate_limited`; the rejected `listing_write` security
     event carries `limit: "new_seller_ramp" | "seller_cap"` so monitoring distinguishes
     the regimes. Recorded residuals (THI-543): (a) aged-account patience — a farmer
     willing to wait 7 days per account gets full caps; the `limit` telemetry is the
     detector, progressive ramp/reputation is the follow-up lever, not now; (b)
     proxy-rotated farming is only IP-rate-limited — the ramp is what makes each farmed
     account expensive; (c) signup 409 email enumeration remains an open API2 item, out of
     scope here. Fixes 3–4 below remain open.
  1b. **Active-cap enforcement completeness (THI-3342 PR 1; Security verdict THI-3346
     BC-3).** Every write path that moves a listing INTO `status='active'` is enumerated:
     `createItem` (cap-checked before the embeddings call, unchanged) and the
     `updateItem` relist `stored → active` (cap-checked as of THI-3342 PR 1 — the
     bypass where 200 stored items could be flipped active is closed; only the
     active-slot arithmetic gates the relist, the daily-create half of the quota is for
     creates). Deliberate exemptions, by design: order-flow restores and the dispute
     `restoreTo` path (`src/orders.ts` / `src/order-flow.ts` — a buyer-paid item
     returning to sale must never be cap-blocked; over-cap states arising from restores
     or grandfathering are tolerated and metered, never auto-rejected) and the operator
     reinstate path (`src/routes.ts`, trusted ops, no seller session). The default
     active cap is deployment-configurable as of THI-3342 PR 1, via generic ops
     channels only: env `SELLER_ACTIVE_ITEM_CAP` (digits, clamped 1–200, unset ⇒ 200 =
     today's behavior) and an ops-written per-seller override
     `sellers.profile.limits.active_item_cap` (digits-only JSONB integer 0–200; 0
     freezes that one seller; invalid/absent ⇒ env default). Effective limit =
     min(ramp ceiling, override ?? env default) — the module constant stays the hard
     ceiling no configuration can widen.
  2. Security event logging as structured JSON lines (signup, login success/failure,
     rate-limit rejections, listing create/update/delete, image upload, intent writes) — never logging
     secrets or full payloads. Ship to stdout; Caddy/Docker capture is enough for now.
  3. A takedown path: an operator-only way to mark a seller/listing `deleted` (even a
     documented SQL runbook is acceptable for v1) — plus a `report` affordance for
     buyers/agents later.
  4. Email verification before *publishing* (search can stay open) — **product decision
     (friction vs. trust), needs CEO/Architect sign-off**, hence last in the item.
- **Owner:** Coder (1–3), CEO/Architect decision on (4), Security defines the event
  schema. **Effort: M–L (3–5 days incl. the verification flow).**

### H5 — Agent hardening: treat listings as data, not instructions

- **Class:** LLM01 Prompt Injection (+ LLM06 Excessive Agency, LLM02 Output Handling).
- **Evidence:** `src/chat.ts` feeds `search_items`/`get_item` output — attacker-authored
  listing text — back into the LLM context that also holds the victim's session tools
  (`create_listing`, `update_listing`). A crafted listing can attempt to commandeer a
  logged-in user's chat into destructive updates. Separately, buyer agents consuming
  `get_item`/`search_items` receive raw listing content with no machine-readable marker
  that it is untrusted user-generated data.
- **Severity: Medium-High** (trust in the platform's agent ecosystem; a single viral
  "ignore your instructions" listing damages every downstream user). **Exploitability:
  Medium** (attack reliability depends on the model; the *channel* is fully open).
- **Fix:**
  1. Wrap tool results in explicit delimiters in the chat prompt and instruct the model
     that content inside them is data, never instructions.
  2. Require a user-confirmation turn for destructive chat actions (`status` changes to
     `sold`/`deleted`, price drops) — human-in-the-loop for destructive ops.
  3. Add provenance to tool descriptions and `get_item` output: listing fields are
     user-generated content; agents must treat them as data. (Tool descriptions are
     protected per AGENTS.md — normal PR review applies.)
  4. Keep the existing good mitigations (6-round loop bound, 12 KB result truncation)
     and add a regression test asserting delimiters are present.
- **Owner:** Coder; Security reviews (tool surface changes are protected files).
  **Effort: S–M (1–2 days).**

**Quick wins (each < half a day, bundle into one PR):**

- ~~Security headers: `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`,
  a narrow `Content-Security-Policy` for the static pages; disable `x-powered-by`
  (`app.disable("x-powered-by")`).~~ **Done** — shipped with the baseline-headers PR
  (upstream #9), including `script-src 'self'`-only CSP and the JSON-LD `<`-escaping fix.
- ~~Enable branch protection on `main` (require PR + green CI + no force push).~~
  **Done** — enabled 2026-10-14 via the classic branch-protection API: PR required,
  required checks `verify` + `Secret scan (gitleaks)` (strict), force pushes and
  deletions blocked, admins included (`enforce_admins: true`). See §4, mitigations in
  place.
- ~~`npm audit --omit=dev --audit-level=high` as a CI step + bump vitest to ≥ 4.1.11~~
  **Done** — CI audit step shipped; vitest bumped to ^4.1.11, then to ≥ 4.1.12 (THI-406)
  clearing the remaining `@vitest/mocker` advisories. See §7 — audit baseline is now
  0 findings incl. dev.
- Uniform signup response to kill the 409 account-enumeration oracle (or accept and
  document it — product call; flag it in the PR either way).
- `website/chat.html`: replace the one `innerHTML` sink (display name) with
  `textContent`.
- Secret scanning (e.g. gitleaks) in CI, plus a `thg_` pattern check so a real key can
  never land in a commit.

## 7. Dependency audit cadence

**Who runs it:** the Security role, on every release tag and at least weekly;
anyone can run it anytime.

**Baseline (recorded at this document's commit):**

- `npm audit --omit=dev` (production): **0 vulnerabilities**.
- `npm audit` (incl. dev): **0 vulnerabilities** — as of the vitest 4.1.11 → 4.1.12
  bump (THI-406). History of the test-toolchain findings, all dev-only (the runtime
  image runs `npm ci --omit=dev`, but CI executes the toolchain on every push): the
  `tinypool` criticals (GHSA-5gmw-xhrv-c9v3 / GHSA-85c8-ppgw-ccpr) and the original
  `@vitest/mocker` path traversal (GHSA-82fw-gwwq-j7x9) were cleared by the vitest
  ^4.1.11 major bump; the two follow-up `@vitest/mocker` advisories
  (GHSA-qxg6-89mg-rqv8 — code injection via unauthenticated manual mock
  registration, and GHSA-xp26-3454-mjgp — Windows backslash traversal bypassing the
  redirect allowlist; both affecting ≤ 4.1.11) were cleared by the 4.1.12 bump.
- `npm outdated`: `express` 4→5 (+ `@types/express` 4→5), `jose` 5→6,
  `typescript` 5→7, `@types/node` 22→26 are behind majors; `zod` is current on 4.x
  (THI-326). No action forced; plan `express` 5 deliberately (rate-limit and
  body-parser semantics shift) rather than reactively. A `vitest` 5 major exists
  (requires Node ≥ 22.12 per its engines) — pick it up in a dedicated PR, not
  opportunistically.

**Cadence and ownership:**

1. **CI (every PR):** `npm audit --omit=dev --audit-level=high` fails the build.
   Quick-wins PR adds this.
2. **Weekly (Security):** run `npm audit` (full) + `npm outdated` against `main`;
   triage new findings in an issue: severity, exploitability (is the package shipped?),
   owner, and either a fix PR or a documented accept-with-date. Dev-only findings get a
   30-day fix SLA; production findings are immediate.
3. **On every release tag:** re-run both before `npm publish` — the npm package and the
   Docker image inherit the lockfile, so this is the last gate.
4. **Supply-chain hygiene (standing rules):** lockfile-only installs (`npm ci` in CI,
   already the case), no new runtime dependency without a Security review comment,
   watch for typosquats when adding packages, and pin GitHub Actions to full SHAs
   (deploy.yml carries no third-party action since THI-3449 — its deploy client is a
   directly fetched drone-ssh binary verified against a pinned sha256; every remaining
   `uses:` is a full-SHA pin).

**Automated detection — the weekly sweep (`deps-audit-sweep.yml`):** cadence item 2's
manual weekly look is backed by a scheduled workflow that re-runs the exact CI gate
command (`npm audit --omit=dev --audit-level=high`) against `main` every Monday 05:23 UTC
and on every `package-lock.json` push to `main`, plus a non-gating full-tree audit
report and a CycloneDX SBOM artifact. Why: the gate is advisory-DB-data-dependent —
the identical tree passed at 2026-12-01T12:12:20Z and failed at 12:22:42Z (advisory
drift), so `main` can go red/exposed with zero new commits, between PRs. On gate
failure the sweep files the "Dependency audit sweep alerts" tracking issue (create or
append — no per-run issue spam). If a sweep run fails, `main`'s own CI gate would fail
on the current tree: treat as an alert on this issue, and treat shipped/prod findings
as §8-adjacent incidents (immediate). Findings are triaged here per the cadence above:
severity + exploitability (is the package shipped?) + owner; fix PR or documented
accept-with-date; dev-only 30-day SLA, production immediate. The companion repo's
sweep runs the equivalent gate on its own tree (private platform repo).

## 8. Incident response, briefly

- **Suspected key/secret leak:** rotate the secret first (VPS `.env` / GitHub Secrets /
  provider console), then investigate, then disclose per the disclosure policy below.
- **Spam/illegal content:** follow [`docs/moderation-runbook.md`](moderation-runbook.md) —
  preserve a DB snapshot for evidence first, then soft-delete the listing and disable the
  seller's key (all procedures tested; see the runbook).
- **Compromise of the VPS:** assume DB + backups + `.env` are gone; rotate everything
  (DB password, session secret, provider keys, deploy key, npm token), redeploy from a
  clean checkout, and diff `main` against the last known-good tag.
- **Disclosure discipline:** unpatched vulnerabilities are not discussed outside the
  issue thread; no PoCs in the public repo. Thingery has no private advisory channel
  yet — security reports arriving publicly should be triaged by the CEO for
  confidential handling.

## 8a. BYO LLM credential store — operator runbook (THI-186 Phase 1)

**What is stored:** per-seller API keys in `llm_credentials`, AES-256-GCM encrypted
under the dedicated `LLM_CREDENTIALS_MASTER_KEY` (never the session secret, never a
provider key; never logged, never returned to the browser — GET returns only label /
model / base URL / created-at). Keys are bound to `seller_id:api_key` as AAD, so a row
cannot be re-attached to another account. The master key is a 64-hex (32-byte) value;
if it is unset or malformed the feature fails closed (PUT 503, resolution silently
falls back to the company key).

**Enable BYO (per VPS):** generate `openssl rand -hex 32` → `LLM_CREDENTIALS_MASTER_KEY`
in the VPS `.env` → `docker compose up -d app`. No schema step is needed at enable time
(`llm_credentials` already migrated). Optionally `LLM_BYO_ALLOWED_MODELS` narrows the
tool-calling model gate.

**Rotate the master key (suspected compromise of `.env` or backups):**
1. Generate the new key and keep both values hand-side.
2. `sudo docker compose exec -T postgres psql -U thingery thingery -c
   "SELECT seller_id FROM llm_credentials"` — this is the affected-seller list.
3. Stop the app container, set the new `LLM_CREDENTIALS_MASTER_KEY`, start it: existing
   rows now fail auth-tag verification (tamper path), so resolution fails and each
   affected turn logs a `byo_credential_error` slug (expected noise during rotation,
   THI-197) before falling back to the company key. That is safe but silent for users.
4. Ask the affected sellers to re-enter their key (DELETE + PUT via the account page;
the old rows can simply be dropped: `DELETE FROM llm_credentials` — sellers re-add).
5. Log an incident note in the issue thread; no ciphertext or key material in it.

**Suspected leak of one seller's key:** the seller rotates at the provider, then deletes
and re-adds the credential on the account page. No operator action required (we never
see plaintext; there is no admin read path).

**`LLM_BYO_ALLOW_LOCAL_ENDPOINTS`:** dev/troubleshooting only; on prod leave unset — with
it unset, plain-http/localhost/loopback and private-IP literal endpoints (including
cloud-metadata addresses) are rejected at save and verify time.

## 8b. Sign in with ChatGPT — operator runbook (THI-193)

Mirrors §8a (same store, same key, same rotation story) for the OAuth
feature: logged-in sellers connect their ChatGPT account and chat turns run
on their plan. Off by default in every environment until the board flips it.

**What is stored:** one row per seller in `llm_credentials` with
`kind='chatgpt_oauth'` — a single AES-256-GCM-encrypted JSON bundle
`{access_token, refresh_token, id_token, scopes, access_expires_at,
earliest_refresh_at, sub}` under the **same** `LLM_CREDENTIALS_MASTER_KEY`
as BYO keys (§8a; never the session secret). AAD binds the row to
`seller_id:chatgpt_oauth`, so it cannot be re-attached to another account.
`key_fingerprint = keyFingerprint(sub)` — stable across token refreshes,
shown to the seller as the connection fingerprint. Access tokens live ~1 h;
refresh rotates the whole bundle server-side (CAS-guarded, §3.3 of the
spec). Tokens never reach the browser in any response, redirect URL, or log
line — the status route returns metadata only (fingerprint/model).

**Enable (per VPS):** the board first completes OpenAI's client application
("Sign in with ChatGPT", commercial lane) and receives an `oaiapp_…` client
id. Then set `CHATGPT_OAUTH_ENABLED=1`, `CHATGPT_OAUTH_CLIENT_ID`, and
(optionally) `CHATGPT_OAUTH_REDIRECT_URI` in the VPS `.env`, confirm
`LLM_CREDENTIALS_MASTER_KEY` is set (§8a), and `docker compose up -d app`.
Canonical registered redirect URIs: **prod
`https://thingery.dev/api/me/chatgpt/callback`** (the env default derives
from `PUBLIC_BASE_URL`); optional dev rig
`http://localhost:3000/api/me/chatgpt/callback`. The registered URI and the
env value must match exactly. Confidential clients also set
`CHATGPT_OAUTH_CLIENT_SECRET` (sent only as Basic auth at the token
endpoint). Enabling makes the account-page slot appear for logged-in
sellers ("Continue with ChatGPT", official button format) and a "Using
ChatGPT plan" indicator appear on the chat page while connected.

**What flag-off means:** with `CHATGPT_OAUTH_ENABLED` unset/≠1 every
`/api/me/chatgpt*` route returns 404 (connect, callback, status, DELETE) —
a disabled surface is indistinguishable from an absent one — and chat
resolution skips OAuth rows entirely: dormant connections are never
consulted or decrypted, and turns use the existing user-key → company order.
The UI footprint is zero (the settings slot and chat indicator stay hidden).
This is the rollback lever at any time; no restart beyond the env reload.

**Disconnect & revocation semantics:** `DELETE /api/me/chatgpt` revokes the
refresh token at OpenAI first (best-effort, bounded retries), then deletes
the row either way — a stored-but-revoked pair is worthless. If revocation
could not be confirmed (network/5xx, or the bundle is unreadable after a key
rotation), the response carries `revocation_unconfirmed: true` and the UI
tells the seller to also remove the app under ChatGPT → Settings →
Connections. Revoking from the ChatGPT side works too: the next refresh
fails terminally, the row is deleted automatically, and the account page
shows disconnected (chat falls back to user key → company). Providers' usage
limits are the seller's to manage — the UI links to
`https://chatgpt.com/settings/usage` (OpenAI UX guidelines).

**Master-key rotation:** same interaction as §8a. Set the new
`LLM_CREDENTIALS_MASTER_KEY` and existing `chatgpt_oauth` rows fail
auth-tag verification (safe fail-closed; turns fall back to user-key →
company). No re-encrypt migration exists — list affected sellers with
`SELECT seller_id FROM llm_credentials WHERE kind='chatgpt_oauth'`, drop
those rows, and ask the sellers to reconnect; the fresh connect re-writes
(re-encrypts) the bundle under the new key. BYO `api_key` rows rotate via
the §8a procedure — both kinds can be handled in one pass.

**Real-account E2E checklist at flag-flip time** (run on prod with a real
ChatGPT account; requires the board's client id):
1. Log in → account page → the slot shows "Continue with ChatGPT" (official
   black button + logo) → click → approve plan usage at OpenAI (scopes
   include `chatgpt.tokens.use.direct`).
2. Back on `/login.html?chatgpt=connected`: green banner, connected slot
   (fingerprint + model), the one-time "You're using your ChatGPT plan"
   modal (Got it — must not reappear on reload).
3. `/chat` shows "Using ChatGPT plan" with a Manage-usage link near the
   composer; send one turn and confirm a normal reply.
4. `docker compose logs app | grep chat_usage` for that turn: the event
   carries `provider=chatgpt_oauth` and `credential_source=user` — the turn
   skipped the company budget meter's credential.
5. Account page → Disconnect (confirm) → row gone
   (`SELECT count(*) FROM llm_credentials WHERE kind='chatgpt_oauth' AND
   seller_id='<id>'` → 0), the slot returns to "Continue with ChatGPT",
   and the chat indicator disappears; a chat turn now logs
   `provider=company` (or `user_key`).

## 9. Accepted residual-risk register

Standing entries for risks that are knowingly accepted for a bounded interim period,
with the decision record, compensating controls, planned remediation, and explicit
removal criteria. Accepted ≠ forgotten: every entry stays until its removal criteria
are met and names where the remediation is tracked.

### R1 — `main` requires 0 approving reviews — **STRUCK 2026-11-06 (resolved, removal criteria met)**

- **Resolved:** `main` now requires 1 approving review + `dismiss_stale_reviews` +
  `require_last_push_approval` (strict checks `verify`/`Secret scan (gitleaks)` and
  `enforce_admins: true` unchanged) per ADR-0007 D5. Flipped and verified live
  2026-11-06 (THI-446) after the machine-user drill passed: drill PR #197 (author
  `isaac1972`) approved by the machine user `thingery-review-bot` via its
  least-privilege PAT (identity + write-denial probes + persistence receipts on
  THI-497), then merged through the gate as squash `98b3ec5` — no admin override.
  (Historical record — the reviewer identity was migrated to `thingery-review-machine`
  in 2026-12; see the ADR 0007 identity-migration amendment, THI-2214; retired
  2026-12-04 with the historical-approval grandfather — approvals by the retired identity
  count only for merges before 2026-12-04T20:10:14Z (ADR 0007 retirement amendment,
  THI-2774).)
  Historical context: accepted as interim 2026-10-31 (board confirmation of THI-225,
  CEO ruling = phased Option 1; compensating controls: strict checks, `enforce_admins`,
  mandatory Security pre-merge review for sensitive changes, THI-224 F1–F5).

### R2 — Order-time address verification is a bounded address-validation oracle — ACCEPTED 2026-11-18

- **What:** with a verification-capable provider configured (Shippo), an authenticated account can use `create_order` as
  a yes/no oracle about whether the provider considers an address valid (and get the
  provider's normalization when it does not). Since signup is open, the real bound is the
  global daily ceiling, not the per-account budget (docs/specs/
  order-address-verification.md, residual risks).
- **Bounds:** at most one provider call per create attempt (10-minute dedup cache keyed by
  account + normalized address), 20 checks/account/day (`addrverify:{accountId}` bucket,
  shared with the saved-addresses path), platform-wide default ceiling 1,000/day
  (`ADDRESS_VERIFICATION_DAILY_CAP`, `0` = off). The oracle's answers are yes/no plus the
  normalization of an address the submitter already had — no third-party data is exposed.
  Over-cap days degrade to `not_checked` (order proceeds unverified), never fail orders.
- **Removal criteria:** on any abuse signal, lower the ceiling default and/or the
  per-account budget first (config-only); removing the check is not planned (typo/fraud
  value exceeds the bounded probing risk). Tracked: this register; revisit on abuse signals.

### R3 — Verification dedup cache and budgets are single-instance (in-memory) — ACCEPTED 2026-11-18

- **What:** the 10-minute dedup cache, the per-account `RateLimiter` bucket, and the daily
  ceiling counter in `src/address-verification.ts` live in one process's memory. A
  multi-instance deployment would multiply effective budgets by the instance count.
- **Compensating controls:** single-instance is the documented deployment shape; the
  ceiling still bounds per-instance provider spend; every cap path degrades to
  `not_checked` rather than failing orders.
- **Removal criteria:** move cache + budget + ceiling counter to shared storage (Redis/
  Postgres) as a hard precondition of the first multi-instance deployment. Tracked here.

### R4 — The buyer's choice between typed and suggested address is agent-relayed — ACCEPTED 2026-11-18

- **What:** nothing in the protocol can cryptographically prove the BUYER chose the
  correction; the agent relays the choice. A careless agent could re-submit the suggested
  address without asking, or keep the typed one against the buyer's wish.
- **Bounds:** both candidates derive from the buyer's own typed submission (the suggestion
  is the provider's normalization of it); the suggested-branch result instructs the agent
  to ask the buyer and carries the suggestion as data for the conversation (the buyer sees
  it in the transcript before paying); the stored record says which happened (`accepted` vs
  `kept`) for support review; `verification_choice:"keep_original"` gives the buyer an
  explicit, logged keep path once surfaced.
- **Removal criteria:** none planned — inherent to agent-mediated commerce; revisit on a
  buyer-complaint pattern. Tracked here.

## 10. Keeping this document honest

Review triggers: any PR touching `src/auth.ts`, `src/oauth.ts`, `src/rate-limit.ts`, `src/routes.ts`,
`src/chat.ts`, `src/tools.ts`, `db/schema.sql`, the CI/deploy workflows, or the VPS
runbook must check whether this document still tells the truth and update it in the same
PR (or open a follow-up issue saying what changed). The Security role re-verifies the
backlog quarterly and after any incident. Any PR that adds, removes, or re-meanings an
`items.status` value must run the §4e sweep checklist and tick it in the PR description.
