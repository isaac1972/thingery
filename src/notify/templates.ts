// Email templates (THI-760 plan §6): pure TypeScript functions — subject +
// text + HTML, no framework (YAGNI), English-only in Phase 1 with the
// `locale` field reserved for later phases. Keys follow the plan's
// `{role}.{event}.v1` convention (account-level mail uses the `account`
// role namespace): renaming content later means issuing a new key, never
// mutating meaning — the API-evolution rule applied to humans' inboxes.
//
// THI-1586 PR (b): HTML renders through the board-approved layout
// (layoutHtml below — THI-1584, canvas wins on anything visual). Plain-text
// versions keep their THI-1585 wording; every email keeps the canonical
// footer and all escaping. Operator and ops alerts stay plain by design.

// THI-2294 SB-10 (spec §S7): the payout copy surfaces below (orderStatusText,
// renderSellerPayoutPaid) select their text by the deployment's
// SELLER_MANUAL_PAYOUTS flag at render time — no aspirational copy at any
// commit (O5). The import stays render-scoped; the renderers remain pure
// per call (same env in ⇒ same text out).
import { sellerManualPayoutsEnabled } from "../config.js";

/** Rendered template — exactly what a Mailer receives. */
export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

/** Stable template keys (record on sends when the Phase 1 outbox exists). */
export const EMAIL_TEMPLATE_KEYS = {
  emailVerification: "account.email_verification.v1",
  /** THI-3342 PR 3: generic seller ops notice — kind + all copy live in the
   *  payload (BC-1, Security verdict THI-3346): the core stays vocabulary-
   *  neutral, deployments decide what notices mean. */
  opsSellerNotice: "ops.seller_notice.v1",
} as const;

/** THI-780 PR 2 (plan §5 + §6): digest line items — public listing data
 * only (item title + link), no counterparties, no addresses (F6). */
export interface DigestItem {
  eventType: string;
  itemTitle?: string;
  url?: string;
}

/** `digest.daily.v1` / `digest.weekly.v1` — one renderer, the frequency is
 * a parameter. Opt-in mail: every digest carries a working one-click
 * unsubscribe link in the body (plus the List-Unsubscribe header the
 * delivery sweep stamps from payload.unsubscribe_url — belt and braces in
 * case the provider strips headers). */
export function renderDigest(p: {
  frequency: "daily" | "weekly";
  count: number;
  items: DigestItem[];
  unsubscribeUrl: string;
}): RenderedEmail {
  const label = p.frequency;
  const subject = subjectSafe(
    p.count > p.items.length
      ? `Your ${label} Thingery digest — ${p.count} updates`
      : `Your ${label} Thingery digest`,
  );
  const lines = p.items.map(
    (it) => `${it.itemTitle ?? it.eventType}${it.url ? ` — ${it.url}` : ""}`,
  );
  const more = p.count > p.items.length ? [`… and ${p.count - p.items.length} more` ] : [];
  const text =
    `Here is what happened on Thingery since your last digest:

` +
    [...lines, ...more].join("\n") +
    `\n\nManage or turn off digests: ${p.unsubscribeUrl}\n` +
    `\n— ${CANONICAL_SENTENCE}\n`;
  const origin = safeOrigin(p.unsubscribeUrl);
  const html = layoutHtml({
    tag: p.frequency === "daily" ? "Daily digest" : "Weekly digest",
    tone: "info",
    heading: "Since your last digest.",
    origin,
    digestRows: [
      ...p.items.map((it) => ({ title: it.itemTitle ?? it.eventType, url: it.url })),
      ...(p.count > p.items.length ? [{ moreCount: p.count - p.items.length } as DigestRow] : []),
    ],
    button: origin ? { label: "Browse Thingery", url: `${origin}/browse` } : undefined,
    footerLinks: [{ label: `Turn off ${label} digests`, url: p.unsubscribeUrl }],
  });
  return { subject, text, html };
}

/** `ops.seller_report.v1` (THI-3119) — weekly seller attribution report. The
 *  body is pre-rendered by the ops report job (platform-side, email-safe
 *  fragment with inline styles only) and passed through verbatim; this
 *  renderer only supplies the brand canvas, plain-text twin and links.
 *  `textLines` is the job's plain-text rendering of the same numbers — the
 *  text twin must stay readable without HTML. The fragment is a trusted
 *  slot (see EmailLayout.rawPanelHtml): only our job writes these rows. */
export function renderSellerReport(p: {
  week: string;
  reportHtml: string;
  textLines: string[];
  dashboardUrl: string;
}): RenderedEmail {
  const week = p.week.trim();
  const subject = subjectSafe(
    week ? `Your Thingery weekly report — ${week}` : "Your Thingery weekly report",
  );
  const text =
    `Your week on Thingery (${week || "latest report"}):\n\n` +
    p.textLines.join("\n") +
    `\n\nFull report: ${p.dashboardUrl}\n` +
    `Queries and impressions are best-effort traffic signals; click-outs are verified redirects through thingery.dev/go — correlate them with same-day sales in your own order system.\n` +
    `\n— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Weekly report",
    tone: "info",
    heading: "Your week on Thingery.",
    origin: safeOrigin(p.dashboardUrl),
    rawPanelHtml: p.reportHtml,
    button: { label: "Open your dashboard", url: p.dashboardUrl },
    footerLinks: [{ label: "Dashboard & past reports", url: p.dashboardUrl }],
  });
  return { subject, text, html };
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Canonical footer sentence (AGENTS.md — verbatim, never paraphrased). */
const CANONICAL_SENTENCE =
  "Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods.";

// ---------------------------------------------------------------------------
// THI-1586 PR (b): the board-approved email layout (THI-1584, approved
// 2026-11-26; the brand canvas wins on anything visual). One column, 600px
// max (fluid on phone), table-based with inline styles only — no flexbox,
// no SVG, no web fonts loaded by the mail itself (the font stacks name the
// brand faces first and fall back to system faces). One hosted image per
// email: the Thread mark PNG, served from the deployment's own base URL so
// self-hosters never reference thingery.dev. Every email keeps its
// plain-text twin and all escaping; layout changes HTML only.

const COLORS = {
  page: "#F6F6F3",
  ink: "#14151A",
  muted: "#565A63",
  panel: "#FFFFFF",
  divider: "#D9DAD6",
  yellow: "#FFCE1F",
  blue: "#2438D6",
  problem: "#A84A00",
} as const;

// Single-quoted family names: these are interpolated into double-quoted
// style attributes, where a double quote would cut the declaration short.
const FONTS = {
  display: `'Bricolage Grotesque','Arial Black',Arial,sans-serif`,
  body: `'Schibsted Grotesk',Helvetica,Arial,sans-serif`,
  mono: `'Martian Mono',Menlo,Consolas,monospace`,
} as const;

/** Hosted Thread-mark PNG (public/assets/email-logo.png), 128×128, ink on a yellow
 *  tile so it reads on light and dark backgrounds,
 *  displayed at the 30px lockup size (retina-sharp, one image per email). */
const LOGO_PATH = "/assets/email-logo.png";

/** Dark mode (approved boards, 2026-12-04). Classes override the light inline
 *  styles where the client honours the query; yellow keeps ink text in both
 *  modes. Clients that recolour mail on their own ignore this. */
const DARK_RULES: Record<string, string> = {
  page: "background-color:#14151A !important",
  ink: "color:#F6F6F3 !important",
  muted: "color:#C3C5CB !important",
  panel: "background-color:#22242B !important",
  line: "border-top-color:#373A44 !important",
  rule: "border-top-color:#F6F6F3 !important",
  info: "background-color:#7E8BFF !important;color:#14151A !important",
  problem: "background-color:#FFA366 !important;color:#14151A !important",
};

const DARK_CSS = `@media (prefers-color-scheme:dark){${Object.entries(DARK_RULES)
  .map(([name, rule]) => `.th-${name}{${rule}}`)
  .join("")}}`;

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/** Status-tag tones (board spec): yellow/ink normal, blue/white info,
 *  burnt-orange/white problem (cancelled, dispute, chargeback, removal). */
type TagTone = "normal" | "info" | "problem";

const TAG_TONES: Record<TagTone, { bg: string; fg: string }> = {
  normal: { bg: COLORS.yellow, fg: COLORS.ink },
  info: { bg: COLORS.blue, fg: "#FFFFFF" },
  problem: { bg: COLORS.problem, fg: "#FFFFFF" },
};

interface PanelRow {
  label: string;
  value: string;
}

/** Digest list rows: a linked item title, or a muted "… and N more" row. */
type DigestRow = { title: string; url?: string } | { moreCount: number };

/** Everything one rendered email needs: approved layout, one column. */
interface EmailLayout {
  tag: string;
  tone: TagTone;
  heading: string;
  paragraph?: string;
  /** Deployment base (absolute URL) — logo, and relative links when no
   *  deep link exists. Empty = no logo/CTA can be built. */
  origin: string;
  panelTitle?: string;
  panelAmount?: string;
  panelRows?: PanelRow[];
  digestRows?: DigestRow[];
  button?: { label: string; url: string };
  secondary?: Array<{ label: string; url: string }>;
  /** Verify-email extras: mono link box + expiry/safety note under the CTA. */
  linkFallback?: { lead: string; url: string; note?: string };
  /** THI-3119: pre-rendered HTML fragment inserted WITHOUT escaping, after
   *  the digest panel. Trusted slot: only server-generated, inline-styled
   *  markup from our own jobs may go here — never anything derived from
   *  user/seller input. (The escaping contract above stays intact for
   *  every other field.) */
  rawPanelHtml?: string;
  /** Footer links (digest unsubscribe). Label must stay stable — tests and
   *  one-click unsubscribe flows pin it. */
  footerLinks?: Array<{ label: string; url: string }>;
}

function bodyText(size: number, color: string): string {
  return `margin:0;font-family:${FONTS.body};font-size:${size}px;line-height:1.5;color:${color}`;
}

function fullWidthTable(cells: string, style = "", className = ""): string {
  const attributes = `${className ? ` class="${className}"` : ""}${style ? ` style="${style}"` : ""}`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"${attributes}>${cells}</table>`;
}

function headerBlock(origin: string): string {
  const logo = origin
    ? `<img src="${escapeHtml(`${origin}${LOGO_PATH}`)}" width="30" height="30" alt="Thingery" style="display:block;border:0;width:30px;height:30px">`
    : `<span style="display:inline-block;width:30px;height:30px">&nbsp;</span>`;
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td style="padding:0 8px 0 0;vertical-align:middle">${logo}</td>` +
    `<td class="th-ink" style="vertical-align:middle;font-family:${FONTS.display};font-size:24px;font-weight:800;letter-spacing:-0.04em;color:${COLORS.ink}">thingery</td>` +
    `</tr></table>`
  );
}

function tagBlock(tag: string, tone: TagTone): string {
  const { bg, fg } = TAG_TONES[tone];
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td class="th-${tone}" bgcolor="${bg}" style="background-color:${bg};padding:9px 14px;font-family:${FONTS.mono};font-size:12px;font-weight:700;color:${fg}">${escapeHtml(tag)}</td>` +
    `</tr></table>`
  );
}

function factsPanel(title?: string, amount?: string, facts: PanelRow[] = []): string {
  const rows = [
    ...(title !== undefined
      ? [`<tr><td colspan="2" class="th-ink" style="padding:16px 16px 0;font-family:${FONTS.body};font-size:18px;font-weight:700;line-height:1.3;color:${COLORS.ink}">${escapeHtml(title)}</td></tr>`]
      : []),
    ...(amount !== undefined
      ? [`<tr><td colspan="2" class="th-ink" style="padding:6px 16px 12px;font-family:${FONTS.mono};font-size:15px;font-weight:700;color:${COLORS.ink}">${escapeHtml(amount)}</td></tr>`]
      : []),
    // The inner table keeps the divider inset from the panel edges.
    ...facts.map(
      (r) =>
        `<tr><td colspan="2" style="padding:0 16px">` +
        fullWidthTable(
          `<tr><td width="110" class="th-muted th-line" style="width:110px;padding:10px 16px 10px 0;border-top:1px solid ${COLORS.divider};vertical-align:top;${bodyText(15, COLORS.muted)}">${escapeHtml(r.label)}</td>` +
            `<td class="th-ink th-line" style="padding:10px 0;border-top:1px solid ${COLORS.divider};vertical-align:top;word-break:break-word;${bodyText(15, COLORS.ink)}">${escapeHtml(r.value)}</td></tr>`,
        ) +
        `</td></tr>`,
    ),
  ];
  if (rows.length === 0) return "";
  if (facts.length > 0) rows.push(`<tr><td colspan="2" style="height:6px;font-size:0;line-height:0">&nbsp;</td></tr>`);
  return fullWidthTable(rows.join(""), `background-color:${COLORS.panel}`, "th-panel");
}

function digestPanel(items: Array<{ title: string; url?: string }>): string {
  if (items.length === 0) return "";
  const rows = items.map((r, i) => {
    const border = i === 0 ? "" : `border-top:1px solid ${COLORS.divider};`;
    const title = escapeHtml(r.title);
    const content = r.url
      ? `<a href="${escapeHtml(r.url)}" class="th-ink" style="color:${COLORS.ink};text-decoration:underline">${title}</a>`
      : title;
    return `<tr><td style="padding:0 16px">${fullWidthTable(`<tr><td class="th-ink th-line" style="${border}padding:16px 0;font-weight:600;${bodyText(16, COLORS.ink)}">${content}</td></tr>`)}</td></tr>`;
  });
  return fullWidthTable(rows.join(""), `background-color:${COLORS.panel}`, "th-panel");
}

/** The one primary button (bulletproof table button). */
function buttonBlock(button: { label: string; url: string }): string {
  return fullWidthTable(
    `<tr><td bgcolor="${COLORS.yellow}" align="center" style="background-color:${COLORS.yellow};border-radius:6px">` +
      `<a href="${escapeHtml(button.url)}" style="display:block;padding:16px 20px;border-radius:6px;font-family:${FONTS.body};font-size:17px;font-weight:600;color:${COLORS.ink};text-decoration:none;text-align:center">${escapeHtml(button.label)}</a>` +
      `</td></tr>`,
  );
}

/** Verify email: lead line, mono link box, expiry/safety note. */
function linkFallbackBlocks(f: NonNullable<EmailLayout["linkFallback"]>): string[] {
  const note = (text: string) => `<p class="th-muted" style="${bodyText(14, COLORS.muted)}">${escapeHtml(text)}</p>`;
  const box = fullWidthTable(
    `<tr><td class="th-panel th-ink" style="background-color:${COLORS.panel};padding:12px;font-family:${FONTS.mono};font-size:12px;line-height:1.6;color:${COLORS.ink};word-break:break-all">${escapeHtml(f.url)}</td></tr>`,
  );
  return [note(f.lead), box, ...(f.note ? [note(f.note)] : [])];
}

function secondaryLinks(links: Array<{ label: string; url: string }>): string {
  const cells = links
    .map(
      (s) =>
        `<td style="padding:12px 14px"><a href="${escapeHtml(s.url)}" class="th-ink" style="font-family:${FONTS.body};font-size:15px;font-weight:600;color:${COLORS.ink};text-decoration:underline">${escapeHtml(s.label)}</a></td>`,
    )
    .join("");
  return `<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto"><tr>${cells}</tr></table>`;
}

/** Under a 2px ink rule: support line, unsubscribe where it applies,
 *  canonical sentence verbatim. */
function footerBlock(links: Array<{ label: string; url: string }> = []): string {
  const line = bodyText(13, COLORS.muted);
  const spaced = line.replace("margin:0", "margin:0 0 10px");
  const lines = [
    `<p class="th-muted" style="${spaced}">Questions? Reply to this email and it reaches support.</p>`,
    ...links.map(
      (f) =>
        `<p style="${spaced}"><a href="${escapeHtml(f.url)}" class="th-ink" style="font-weight:600;color:${COLORS.ink};text-decoration:underline">${escapeHtml(f.label)}</a></p>`,
    ),
    `<p class="th-muted" style="${line}">${CANONICAL_SENTENCE}</p>`,
  ];
  return fullWidthTable(`<tr><td class="th-rule" style="border-top:2px solid ${COLORS.ink};padding-top:16px">${lines.join("")}</td></tr>`);
}

/** Renders the approved layout. Table-based, inline styles, phone tweaks via
 *  one small media query (Gmail/Apple Mail honor it; Outlook desktop keeps
 *  the desktop sizes — the graceful default). */
function layoutHtml(l: EmailLayout): string {
  const items = (l.digestRows ?? []).flatMap((r) => ("moreCount" in r ? [] : [r]));
  const more = (l.digestRows ?? []).flatMap((r) => ("moreCount" in r ? [r.moreCount] : []));
  const blocks = [
    headerBlock(l.origin),
    tagBlock(l.tag, l.tone),
    `<h1 class="th-h1 th-ink" style="margin:0;font-family:${FONTS.display};font-weight:800;font-size:44px;line-height:1.05;letter-spacing:-0.03em;color:${COLORS.ink}">${escapeHtml(l.heading)}</h1>`,
    l.paragraph ? `<p class="th-ink" style="${bodyText(17, COLORS.ink)}">${escapeHtml(l.paragraph)}</p>` : "",
    factsPanel(l.panelTitle, l.panelAmount, l.panelRows),
    digestPanel(items),
    l.rawPanelHtml ?? "",
    ...more.map((count) => `<p class="th-muted" style="${bodyText(15, COLORS.muted)}">… and ${count} more</p>`),
    l.button ? buttonBlock(l.button) : "",
    ...(l.linkFallback ? linkFallbackBlocks(l.linkFallback) : []),
    l.secondary?.length ? secondaryLinks(l.secondary) : "",
    footerBlock(l.footerLinks),
  ].filter((block) => block !== "");
  // One cell and one style attribute per block, 20px apart.
  const rows = blocks.map((block, i) => {
    const top = i === 0 ? 28 : 20;
    const bottom = i === blocks.length - 1 ? 32 : 0;
    return `<tr><td class="th-pad" style="padding:${top}px 32px ${bottom}px">${block}</td></tr>`;
  });

  return (
    `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">\n` +
    `<html xmlns="http://www.w3.org/1999/xhtml" lang="en">\n<head>\n` +
    `<meta http-equiv="Content-Type" content="text/html; charset=utf-8" />\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1" />\n` +
    `<meta name="color-scheme" content="light dark" />\n` +
    `<meta name="supported-color-schemes" content="light dark" />\n` +
    `<title>${escapeHtml(l.heading)}</title>\n` +
    `<style type="text/css">\n` +
    `:root{color-scheme:light dark;supported-color-schemes:light dark}\n` +
    `body{margin:0;padding:0;background-color:${COLORS.page}}\n` +
    `@media only screen and (max-width:600px){.th-pad{padding-left:20px !important;padding-right:20px !important}.th-h1{font-size:34px !important}}\n` +
    `${DARK_CSS}\n` +
    `</style>\n</head>\n` +
    `<body class="th-page" style="margin:0;padding:0;background-color:${COLORS.page}">\n` +
    `<table class="th-page" role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${COLORS.page}" style="background-color:${COLORS.page}"><tr><td align="center">\n` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px">\n${rows.join("\n")}\n</table>\n` +
    `</td></tr></table>\n</body>\n</html>\n`
  );
}

/** `account.email_verification.v1` — sent at signup and on resend while the
 * address is unverified. `verifyUrl` is server-built (token is the only
 * secret in it); `ttlHours` matches EMAIL_VERIFICATION_TTL_S. */
export function renderEmailVerification(params: {
  verifyUrl: string;
  ttlHours: number;
}): RenderedEmail {
  const { verifyUrl, ttlHours } = params;
  const subject = "Verify your email — Thingery";
  const text =
    `Welcome to Thingery!\n\n` +
    `Confirm your email address to make sure marketplace notifications reach you:\n\n` +
    `${verifyUrl}\n\n` +
    `This link expires in ${ttlHours} hours and can be used once. If you did not create a ` +
    `Thingery account, you can ignore this email.\n\n` +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "One step left",
    tone: "normal",
    heading: "Confirm your email.",
    paragraph:
      "Welcome to Thingery! Confirm your email address to make sure marketplace notifications reach you.",
    origin: safeOrigin(verifyUrl),
    button: { label: "Verify your email", url: verifyUrl },
    linkFallback: {
      lead: "Button not working? Paste this link into your browser:",
      url: verifyUrl,
      note: `The link expires in ${ttlHours} hours and works once. If you didn't create an account, ignore this email.`,
    },
  });
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// Phase 1 order emails (THI-760 plan §1/§6, THI-763 PR 2). One pure function
// per `{role}.{event}.v1` key — the notifications.event_type carries the key
// without the `.v1`, so template = `${event_type}.v1` (outbox column).
// F6 everywhere: params and bodies carry item title, amount, status and deep
// links ONLY — never shipping addresses or counterparty contact data. Every
// email links /order/:id (primary) and /browse (footer); item-linked events
// also link /item/:id. English-only (plan §6 — `locale` reserved).

const CURRENCY_SYMBOLS: Record<string, string> = { EUR: "€", USD: "$", GBP: "£", CHF: "Fr " };

/** Deterministic money formatting — no Intl/ICU so snapshots are stable. */
export function formatMoney(cents: number, currency: string): string {
  const amount = (cents / 100).toFixed(2);
  const symbol = CURRENCY_SYMBOLS[currency.toUpperCase()];
  return symbol ? `${symbol}${amount}` : `${currency.toUpperCase()} ${amount}`;
}

// ---------------------------------------------------------------------------
// THI-1585 PR (a): plain-English text fixes. Raw internal values — reason
// codes, dispute outcomes, order statuses, ISO deadlines — must never reach
// an inbox: each renders through the maps below in plain English, and an
// unknown code falls back to neutral copy, never the raw code. The maps
// cover exactly what the fan-out emits (src/notify/fanout.ts) plus the 12
// statuses CHECK-constrained in db/schema.sql. Moderator reasons are free
// text and stay untouched (seller.item_taken_down, buyer.review_hidden).
// Formatting is deterministic — no Intl/ICU (same standard as formatMoney);
// deadlines render in UTC with an explicit suffix so snapshots never drift.

/** The 12 order statuses of db/schema.sql → user-facing English. */
const ORDER_STATUS_TEXT: Record<string, string> = {
  pending: "Awaiting payment",
  sold: "Paid — awaiting shipment",
  label_issued: "Label issued — awaiting carrier pickup",
  in_transit: "In transit",
  delivered: "Delivered — dispute window open",
  disputed: "Under dispute review",
  refunding: "Refund in progress",
  refunded: "Refunded",
  payout_pending: "Seller payout scheduled",
  paid_out: "Seller paid",
  cancelled: "Cancelled",
  completed: "Completed",
};

/** Fan-out cancel/refund reason codes → user-facing English. */
const ORDER_REASON_TEXT: Record<string, string> = {
  payment_deadline_passed: "The payment deadline passed",
  you_cancelled: "You cancelled the order",
  buyer_cancelled: "The buyer cancelled the order",
  seller_cancelled: "The seller cancelled the order",
  dispute_refund: "The dispute was resolved with a refund",
  buyer_requested_refund: "The buyer requested a refund",
  you_requested_refund: "You requested a refund",
  seller_initiated_refund: "The seller initiated a refund",
  not_shipped_or_transit_issue:
    "The item was not shipped in time, or the shipment stalled in transit",
  dispute_released: "The dispute was resolved with the funds released to the seller",
};

/** Fan-out dispute outcome codes → user-facing English. */
const DISPUTE_OUTCOME_TEXT: Record<string, string> = {
  cancelled: "Refund to the buyer — order cancelled",
  refunded: "Refund to the buyer",
  released_to_seller: "Funds released to the seller",
};

export function orderStatusText(status: string): string {
  // THI-2294 §S7 (SB-10): under manual payouts, transition #20 means the money
  // reached the seller's Thingery balance — not their bank. These two states
  // select flag-selected text at render time; every other status (and the
  // whole map when the flag is off) keeps today's wording.
  if (sellerManualPayoutsEnabled()) {
    if (status === "paid_out") return "Paid to seller's Thingery balance";
    if (status === "payout_pending") return "Transfer to seller's balance pending";
  }
  return ORDER_STATUS_TEXT[status] ?? "In progress";
}

export function orderReasonText(reason: string): string {
  return ORDER_REASON_TEXT[reason] ?? "Not specified";
}

export function disputeOutcomeText(outcome: string): string {
  return DISPUTE_OUTCOME_TEXT[outcome] ?? "Resolved";
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Deadline formatting: fixed UTC calendar format with an explicit time-zone
 *  suffix, no Intl/ICU (same determinism standard as formatMoney). Returns
 *  "" for an unparseable value so callers fall back to date-free copy — a
 *  raw timestamp never reaches the body. */
export function formatDeadlineUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** Shared facts every order email states (plan §6: title, amount, status). */
interface OrderFacts {
  itemTitle: string;
  amountCents: number;
  currency: string;
  orderStatus: string;
  orderUrl: string;
  itemUrl?: string;
}

/** Subject-line hardening: subjects are plain text rendered by mail clients
 * with unknown strictness — strip angle brackets (no HTML) and CR/LF (no
 * header-injection surface, belt-and-braces even with a JSON API provider).
 * Exported for outbox-subject builders that embed DB strings (THI-780 PR 3). */
export function subjectSafe(s: string): string {
  return s.replaceAll("<", "").replaceAll(">", "").replaceAll("\r", " ").replaceAll("\n", " ");
}

function orderEmail(o: {
  subject: string;
  /** Text-version opener (unchanged by the layout work). */
  intro: string;
  /** Approved-layout parts (THI-1586): status tag + heading + one paragraph. */
  layout: { tag: string; tone: TagTone; heading: string; paragraph: string };
  facts: OrderFacts;
  /** Extra context rows after the facts (carrier, tracking, reason, outcome). */
  details?: Array<[string, string]>;
  /** Closing note (text version; the layout paragraph carries the same info). */
  outro?: string;
  /** Extra absolute secondary links (THI-2294 SB-10: the balance page on
   *  manual-payouts deployments), after the item link and before Browse —
   *  rendered in the HTML secondary row and the text link list. */
  secondaryExtra?: Array<{ label: string; url: string }>;
}): RenderedEmail {
  const { intro, facts, details = [], outro } = o;
  const subject = subjectSafe(o.subject);
  // Browse link derives from the (always absolute, server-built) order URL's
  // origin — templates receive trusted input and stay pure functions.
  const origin = new URL(facts.orderUrl).origin;
  const browseUrl = `${origin}/browse`;
  const lines = [
    `Item: ${facts.itemTitle}`,
    `Amount: ${formatMoney(facts.amountCents, facts.currency)}`,
    `Order status: ${orderStatusText(facts.orderStatus)}`,
    ...details.map(([label, value]) => `${label}: ${value}`),
  ];
  const linkLines = [facts.orderUrl, ...(facts.itemUrl ? [facts.itemUrl] : []), ...(o.secondaryExtra ?? []).map((l) => l.url), browseUrl];
  const text =
    `${intro}\n\n` +
    lines.join("\n") +
    `\n\n${linkLines.join("\n")}\n` +
    (outro ? `\n${outro}\n` : "\n") +
    `\n— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    ...o.layout,
    origin,
    panelTitle: facts.itemTitle,
    panelAmount: formatMoney(facts.amountCents, facts.currency),
    panelRows: [
      { label: "Order status", value: orderStatusText(facts.orderStatus) },
      ...details.map(([label, value]) => ({ label, value })),
    ],
    button: { label: "Open the order", url: facts.orderUrl },
    secondary: [
      ...(facts.itemUrl ? [{ label: "View the item", url: facts.itemUrl }] : []),
      ...(o.secondaryExtra ?? []),
      { label: "Browse", url: browseUrl },
    ],
  });
  return { subject, text, html };
}

export const ORDER_EMAIL_KEYS = [
  "buyer.order_placed",
  "buyer.payment_deadline_reminder",
  "buyer.order_cancelled",
  "buyer.payment_received",
  "buyer.item_shipped",
  "buyer.order_delivered",
  "buyer.refund_initiated",
  "buyer.refund_confirmed",
  "buyer.dispute_outcome",
  "seller.off_platform_order",
  "seller.item_sold",
  "seller.order_cancelled_by_buyer",
  "seller.dispute_opened",
  "seller.chargeback",
  "seller.dispute_resolved",
  "seller.payout_paid",
] as const;
export type OrderEmailEvent = (typeof ORDER_EMAIL_KEYS)[number];
/** Template column value for an event type: `{role}.{event}.v1` (plan §6). */
export function templateKeyFor(eventType: OrderEmailEvent | string): string {
  return `${eventType}.v1`;
}

/** Payment-deadline outro: a readable UTC deadline when the payload carries
 *  one; date-free copy when it is missing/unparseable. A raw ISO timestamp
 *  never reaches the body. (THI-1585) */
function paymentOutro(paymentDeadline?: string): string | undefined {
  if (paymentDeadline === undefined) return undefined;
  const fmt = paymentDeadline ? formatDeadlineUtc(paymentDeadline) : "";
  return fmt
    ? `Complete payment by ${fmt} or the order is cancelled automatically.`
    : "Complete payment before the deadline or the order is cancelled automatically.";
}

export function renderBuyerOrderPlaced(p: OrderFacts & { paymentDeadline?: string }): RenderedEmail {
  const deadline = paymentOutro(p.paymentDeadline);
  return orderEmail({
    subject: `Order placed: ${p.itemTitle} — Thingery`,
    intro: "You placed an order on Thingery. Here are the details:",
    layout: {
      tag: "Order placed",
      tone: "normal",
      heading: "Your order is placed.",
      paragraph: deadline ? `Here are the details of your order. ${deadline}` : "Here are the details of your order.",
    },
    facts: p,
    outro: paymentOutro(p.paymentDeadline),
  });
}

export function renderBuyerPaymentDeadlineReminder(p: OrderFacts & { paymentDeadline: string }): RenderedEmail {
  return orderEmail({
    subject: `Payment deadline soon: ${p.itemTitle} — Thingery`,
    intro: "Your order is still awaiting payment. The deadline is approaching:",
    layout: {
      tag: "Payment due",
      tone: "normal",
      heading: "Your order awaits payment.",
      paragraph: paymentOutro(p.paymentDeadline) ?? "Your order is still awaiting payment.",
    },
    facts: p,
    outro: paymentOutro(p.paymentDeadline),
  });
}

export function renderBuyerOrderCancelled(p: OrderFacts & { reason: string }): RenderedEmail {
  // Refund follow-up decided on the RAW reason code (the fan-out contract),
  // never on the translated display text. (THI-1585)
  const refundFollows = p.reason.toLowerCase().includes("refund");
  return orderEmail({
    subject: `Order cancelled: ${p.itemTitle} — Thingery`,
    intro: "An order you are part of has been cancelled:",
    layout: {
      tag: "Cancelled",
      tone: "problem",
      heading: "This order was cancelled.",
      paragraph:
        orderReasonText(p.reason) +
        (refundFollows ? " A refund to your original payment method will follow; no action is needed." : ""),
    },
    facts: p,
    details: [["Reason", orderReasonText(p.reason)]],
    outro: refundFollows
      ? "A refund to your original payment method will follow; no action is needed."
      : undefined,
  });
}

export function renderBuyerPaymentReceived(p: OrderFacts): RenderedEmail {
  return orderEmail({
    subject: `Payment received: ${p.itemTitle} — Thingery`,
    intro: "Your payment was received. The seller has been notified and will ship the item:",
    layout: {
      tag: "Paid",
      tone: "normal",
      heading: "Payment received.",
      paragraph: "The seller has been notified and will ship your item.",
    },
    facts: p,
  });
}

export function renderBuyerItemShipped(p: OrderFacts & { carrier?: string; trackingCode?: string }): RenderedEmail {
  // The shipped paragraph mentions the tracking code only when there is one
  // (approved shipped design, THI-1584).
  const tracking = p.trackingCode
    ? `Tracking code ${p.trackingCode}${p.carrier ? ` via ${p.carrier}` : ""}. `
    : "";
  return orderEmail({
    subject: `Your item shipped: ${p.itemTitle} — Thingery`,
    intro: "The seller shipped your order:",
    layout: {
      tag: "On its way",
      tone: "normal",
      heading: "Your order shipped.",
      paragraph: `${tracking}You can follow the shipment on the order page.`,
    },
    facts: p,
    details: [
      ...(p.carrier ? ([["Carrier", p.carrier]] as Array<[string, string]>): []),
      ...(p.trackingCode ? ([["Tracking code", p.trackingCode]] as Array<[string, string]>): []),
    ],
  });
}

export function renderBuyerOrderDelivered(p: OrderFacts & { disputeWindowHours: number }): RenderedEmail {
  const disputeNote =
    `If something is wrong, open a dispute within ${p.disputeWindowHours} hours of delivery ` +
    `from the order page — after that the sale is final.`;
  return orderEmail({
    subject: `Delivered: ${p.itemTitle} — Thingery`,
    intro: "Your order was marked delivered:",
    layout: {
      tag: "Delivered",
      tone: "normal",
      heading: "Your order was delivered.",
      paragraph: disputeNote,
    },
    facts: p,
    outro: disputeNote,
  });
}

export function renderBuyerRefundInitiated(p: OrderFacts & { reason: string }): RenderedEmail {
  return orderEmail({
    subject: `Refund initiated: ${p.itemTitle} — Thingery`,
    intro: "A refund has been initiated for your order:",
    layout: {
      tag: "Refund in progress",
      tone: "info",
      heading: "A refund is on its way.",
      paragraph: "The refund is processing; no action is needed.",
    },
    facts: p,
    details: [["Reason", orderReasonText(p.reason)]],
    outro: "The refund is processing; no action is needed.",
  });
}

export function renderBuyerRefundConfirmed(p: OrderFacts): RenderedEmail {
  return orderEmail({
    subject: `Refund completed: ${p.itemTitle} — Thingery`,
    intro: "Your refund has completed. The amount returns to your original payment method:",
    layout: {
      tag: "Refunded",
      tone: "info",
      heading: "Your refund is complete.",
      paragraph: "The amount returns to your original payment method.",
    },
    facts: p,
  });
}

export function renderBuyerDisputeOutcome(p: OrderFacts & { outcome: string }): RenderedEmail {
  return orderEmail({
    subject: `Dispute resolved: ${p.itemTitle} — Thingery`,
    intro: "Your dispute has been resolved:",
    layout: {
      tag: "Dispute resolved",
      tone: "info",
      heading: "Your dispute has been resolved.",
      paragraph: "The order page shows the final state of the order.",
    },
    facts: p,
    details: [["Outcome", disputeOutcomeText(p.outcome)]],
    outro: "The order page shows the final state of the order.",
  });
}

export function renderSellerOffPlatformOrder(p: OrderFacts): RenderedEmail {
  return orderEmail({
    subject: `New order awaiting confirmation: ${p.itemTitle} — Thingery`,
    intro: "A buyer placed an off-platform order for your item and it awaits your confirmation:",
    layout: {
      tag: "New order",
      tone: "normal",
      heading: "A buyer placed an order.",
      paragraph: "An off-platform order for your item awaits your confirmation.",
    },
    facts: p,
  });
}

export function renderSellerItemSold(p: OrderFacts): RenderedEmail {
  return orderEmail({
    subject: `Sold: ${p.itemTitle} — Thingery`,
    intro: "Your item sold. Payment was received — time to ship:",
    layout: {
      tag: "Sold",
      tone: "normal",
      heading: "Your item sold.",
      paragraph:
        "Payment was received — time to ship. Record tracking on the order page so the buyer can follow the shipment.",
    },
    facts: p,
    outro: "Record tracking on the order page so the buyer can follow the shipment.",
  });
}

export function renderSellerOrderCancelledByBuyer(p: OrderFacts & { reason: string }): RenderedEmail {
  // Refund follow-up decided on the RAW reason code, never the translated
  // display text. (THI-1585)
  const refundFollows = p.reason.toLowerCase().includes("refund");
  return orderEmail({
    subject: `Order cancelled by buyer: ${p.itemTitle} — Thingery`,
    intro: "A buyer cancelled an order for your item:",
    layout: {
      tag: "Cancelled",
      tone: "problem",
      heading: "This order was cancelled.",
      paragraph:
        orderReasonText(p.reason) +
        (refundFollows ? " A refund to the buyer will follow automatically; no action is needed." : ""),
    },
    facts: p,
    details: [["Reason", orderReasonText(p.reason)]],
    outro: refundFollows
      ? "A refund to the buyer will follow automatically; no action is needed."
      : undefined,
  });
}

export function renderSellerDisputeOpened(p: OrderFacts): RenderedEmail {
  return orderEmail({
    subject: `Dispute opened: ${p.itemTitle} — Thingery`,
    intro: "The buyer opened a dispute on this order:",
    layout: {
      tag: "Dispute opened",
      tone: "problem",
      heading: "A dispute was opened.",
      paragraph: "Open the order page to review the case. Disputes are resolved by Thingery admins.",
    },
    facts: p,
    outro: "Open the order page to review the case. Disputes are resolved by Thingery admins.",
  });
}

export function renderSellerChargeback(p: OrderFacts): RenderedEmail {
  return orderEmail({
    subject: `Chargeback filed: ${p.itemTitle} — Thingery`,
    intro: "A chargeback was filed on this order:",
    layout: {
      tag: "Chargeback",
      tone: "problem",
      heading: "A chargeback was filed.",
      paragraph:
        "Thingery will represent the case with the recorded evidence. No action is needed unless we contact you.",
    },
    facts: p,
    outro: "Thingery will represent the case with the recorded evidence. No action is needed unless we contact you.",
  });
}

export function renderSellerDisputeResolved(p: OrderFacts & { outcome: string }): RenderedEmail {
  return orderEmail({
    subject: `Dispute resolved: ${p.itemTitle} — Thingery`,
    intro: "The dispute on this order has been resolved:",
    layout: {
      tag: "Dispute resolved",
      tone: "info",
      heading: "The dispute has been resolved.",
      paragraph: "The order page shows the final state of the order.",
    },
    facts: p,
    details: [["Outcome", disputeOutcomeText(p.outcome)]],
  });
}

export function renderSellerPayoutPaid(p: OrderFacts): RenderedEmail {
  // THI-2294 §S7 (SB-10): flag-selected at render time from the deployment's
  // SELLER_MANUAL_PAYOUTS — under manual payouts the per-order transfer landed
  // on the seller's Thingery balance; the bank move happens from the balance
  // page (whole balance) or automatically at the holding period. Flag off:
  // today's wording (the payout swept to the connected account).
  if (sellerManualPayoutsEnabled()) {
    const balanceUrl = `${new URL(p.orderUrl).origin}/account/balance`;
    return orderEmail({
      subject: `Balance credited: ${p.itemTitle} — Thingery`,
      intro: "The money for this sale is on your Thingery balance:",
      layout: {
        tag: "Balance credited",
        tone: "normal",
        heading: "Your balance was credited.",
        paragraph:
          "The money for this sale is on your Thingery balance. It moves to your bank from the balance page (your whole available balance, any time) or automatically at the holding period.",
      },
      facts: p,
      // The text twin carries the same sentence the layout paragraph renders
      // in HTML (orderEmail puts the paragraph in the HTML body only).
      outro:
        "It moves to your bank from the balance page (your whole available balance, any time) or automatically at the holding period.",
      secondaryExtra: [{ label: "Your balance", url: balanceUrl }],
    });
  }
  return orderEmail({
    subject: `Payout sent: ${p.itemTitle} — Thingery`,
    intro: "Your payout for this sale was sent to your connected account:",
    layout: {
      tag: "Payout sent",
      tone: "normal",
      heading: "Your payout was sent.",
      paragraph: "The payout for this sale was sent to your connected account.",
    },
    facts: p,
  });
}

// THI-780 PR 3: item/account-level events (plan §6). All orders-class
// (prefs-gated transactional), PII-free bodies.

/** `seller.payouts_enabled.v1` — account.updated flipped transfers on.
 *  `baseUrl` (from the deployment base URL) adds the logo + CTA; without it
 *  the layout degrades to header + copy (no absolute link can be built). */
export function renderSellerPayoutsEnabled(baseUrl?: string): RenderedEmail {
  const subject = "Payouts enabled — Thingery";
  const text =
    "Your payout account is set up. Money from your sales can now reach you automatically.\n\n" +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Payouts ready",
    tone: "normal",
    heading: "Payouts are set up.",
    paragraph: "Money from your sales can now reach you automatically.",
    origin: baseUrl ?? "",
    button: baseUrl ? { label: "Open Thingery", url: baseUrl } : undefined,
  });
  return { subject, text, html };
}

// THI-2294 §S4 (SB-6): holding-limit sweep notices. PII-free bodies; amounts
// never appear in the chase/escalation mails (the balance lives on the
// dashboard); sent to platform-account addresses only (RA3).

/** `seller.payout_auto_transfer.v1` — the sweep sent the whole balance to the
 *  bank automatically before the holding limit (§S4 trigger). */
export function renderSellerPayoutAutoTransfer(): RenderedEmail {
  const subject = "Your balance was sent to your bank automatically — Thingery";
  const text =
    "Your balance was sent to your bank automatically (holding limit).\n\n" +
    "Thingery sends sellers their available balance automatically before the " +
    "platform holding limit, so your money reaches your bank without you " +
    "having to request it. Bank transfers usually complete within a few days.\n\n" +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Balance sent",
    origin: "",
    tone: "normal",
    heading: "Your balance was sent to your bank automatically.",
    paragraph:
      "Your available balance was sent to your bank automatically (holding limit). Bank transfers usually complete within a few days.",
  });
  return { subject, text, html };
}

/** `seller.payout_bank_paid.v1` — the bank transfer completed (webhook
 *  `payout.paid`). No order facts; the payout amount is on the dashboard. */
export function renderSellerPayoutBankPaid(): RenderedEmail {
  const subject = "Your bank transfer completed — Thingery";
  const text =
    "Your bank transfer completed — the money is in your bank account.\n\n" +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Transfer complete",
    origin: "",
    tone: "normal",
    heading: "Your bank transfer completed.",
    paragraph: "The payout reached your bank account.",
  });
  return { subject, text, html };
}

/** `seller.payout_add_bank.v1` — balance held with no bank account on file
 *  (sweep chase, O3): money cannot move until a bank is added. */
export function renderSellerPayoutAddBank(baseUrl?: string): RenderedEmail {
  const subject = "Action needed: add your bank details — Thingery";
  const text =
    "Your balance cannot be sent to you because no bank account is connected " +
    "to your payout account. Add your bank details to receive your money; " +
    "Thingery sends available balances automatically before the platform " +
    "holding limit.\n\n" +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Action needed",
    tone: "problem",
    heading: "Add your bank details to receive your balance.",
    paragraph:
      "Your balance is waiting because no bank account is connected to your payout account. Add your bank details and your balance is sent automatically.",
    origin: baseUrl ?? "",
    button: baseUrl ? { label: "Open Thingery", url: baseUrl } : undefined,
  });
  return { subject, text, html };
}

// --- THI-2294 seller-balance SB-2 (spec rev 6 §S1) -------------------------

const REQUIREMENTS_URL_PATH = "/order/payout-setup";

function formatIsoUtc(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace("T", " ").replace("Z", " UTC");
}

/** `seller.payout_requirements.v1` — Stripe asked the connected account for
 *  information (requirements.currently_due / currently_pending / deadline).
 *  With `dashboard: none` Thingery is the only chaser; the email links the
 *  Thingery activation page. Never auto-submits anything — the seller
 *  finishes the steps in Thingery (spec §S1). */
export function renderSellerPayoutRequirements(p: { baseUrl?: string; deadlineIso?: string }): RenderedEmail {
  const subject = "Action needed on your payout account — Thingery";
  const deadline = p.deadlineIso ? formatIsoUtc(p.deadlineIso) : "";
  const paragraph =
    "Stripe needs more information before money from your sales can reach you. " +
    "Payouts stay paused until you finish the steps on your payout page." +
    (deadline ? ` Stripe's deadline for this: ${deadline}.` : "") +
    " We will never ask you to approve account changes anywhere else — finish the steps in Thingery.";
  const activationUrl = p.baseUrl ? `${p.baseUrl}${REQUIREMENTS_URL_PATH}` : "";
  const text =
    "Stripe needs more information before money from your sales can reach you.\n" +
    "Payouts stay paused until you finish the steps on your payout page." +
    (deadline ? ` Stripe's deadline for this: ${deadline}.` : "") +
    (activationUrl ? `\n\nFinish your payout setup: ${activationUrl}` : "") +
    `\n\n— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Action needed",
    tone: "problem",
    heading: "Action needed on your payout account.",
    paragraph,
    origin: p.baseUrl ?? "",
    button: activationUrl ? { label: "Finish your payout setup", url: activationUrl } : undefined,
  });
  return { subject, text, html };
}

/** `seller.payout_escalation.v1` — N3 second notice inside 72h of the
 *  holding period: a pending bank change must be confirmed out-of-band or
 *  the deadline rules take over (§S4 ladder). */
export function renderSellerPayoutEscalation(): RenderedEmail {
  const subject = "Action needed: confirm your bank details — Thingery";
  const text =
    "A bank change is pending on your payout account and your balance cannot " +
    "be sent until it is confirmed. Please verify your bank details now, or " +
    "contact support if you did not request a change. Unverified changes " +
    "block your payout at the platform holding limit.\n\n" +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Action needed",
    origin: "",
    tone: "problem",
    heading: "Confirm your bank details now.",
    paragraph:
      "A bank change is pending on your payout account. Your balance cannot be sent until it is confirmed — verify your bank details, or contact support if you did not request a change.",
  });
  return { subject, text, html };
}

/** `security.bank_change.v1` — the payout bank account was added or replaced.
 *  States the 72-hour payout hold AND its expiry when one applies (spec F4:
 *  "and its expiry"). Security mail: always delivered to both the current
 *  and previous sign-in address (N4). */
export function renderSellerBankChange(p: {
  baseUrl?: string;
  holdUntilIso?: string;
  addedCount?: number;
  removedCount?: number;
}): RenderedEmail {
  const subject = "Bank details changed on your payout account — Thingery";
  const hold = p.holdUntilIso ? formatIsoUtc(p.holdUntilIso) : "";
  const paragraph =
    "The bank account for your payouts on Thingery changed. " +
    (hold
      ? `As a security measure, payouts to your bank are paused for 72 hours — until ${hold}. This delay happens after every bank change and cannot be skipped. `
      : "") +
    "If you made this change, no action is needed. If you did NOT make this change, reply to this email immediately — money moves to the bank on file.";
  const text = paragraph + `\n\n— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Security notice",
    tone: "problem",
    heading: "Bank details changed.",
    paragraph,
    origin: p.baseUrl ?? "",
    button: p.baseUrl ? { label: "Open Thingery", url: p.baseUrl } : undefined,
  });
  return { subject, text, html };
}

/** `security.account_email_change.v1` — the contact email on the
 *  Stripe-connected payout account itself changed (RA3: this notice binds to
 *  the Thingery sign-in address, never the connected-account email). */
export function renderSecurityAccountEmailChange(p: { baseUrl?: string }): RenderedEmail {
  const subject = "Your payout account's contact email changed — Thingery";
  const paragraph =
    "The contact email on the Stripe-connected payout account for your Thingery shop changed. " +
    "If you made this change, no action is needed. If you did NOT make this change, reply to this email immediately — someone may be rerouting your payouts.";
  const text = paragraph + `\n\n— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Security notice",
    tone: "problem",
    heading: "Payout account email changed.",
    paragraph,
    origin: p.baseUrl ?? "",
    button: p.baseUrl ? { label: "Open Thingery", url: p.baseUrl } : undefined,
  });
  return { subject, text, html };
}

/** `security.email_change.v1` — the Thingery sign-in email changed (N4).
 *  The same notice goes to the previous address (the alarm) and the new one
 *  (the confirmation); `perspective` says which copy this row renders. */
export function renderSecurityEmailChange(p: {
  baseUrl?: string;
  perspective: "old" | "new";
  fromEmail: string;
  toEmail: string;
}): RenderedEmail {
  const subject = "Your Thingery sign-in email changed — Thingery";
  const paragraph =
    `The sign-in email on your Thingery account changed from ${p.fromEmail} to ${p.toEmail}. ` +
    (p.perspective === "old"
      ? `Security notices for your account now go to ${p.toEmail}. `
      : "Security notices for your account go to this address. ") +
    "If you made this change, no action is needed. If you did NOT make this change, reply to this email immediately — sign-in and payout emails can be rerouted by whoever controls the address.";
  const text = paragraph + `\n\n— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Security notice",
    tone: "problem",
    heading: "Sign-in email changed.",
    paragraph,
    origin: p.baseUrl ?? "",
    button: p.baseUrl ? { label: "Open Thingery", url: p.baseUrl } : undefined,
  });
  return { subject, text, html };
}

/** `seller.stale_sale_warning.v1` / `seller.stuck_transit_warning.v1` — the
 * sweep's early warning before the hard deadline cancels/refunds. */
export function renderSellerDeadlineWarning(p: OrderFacts & { kind: "stale_sale" | "stuck_transit" }): RenderedEmail {
  const intro =
    p.kind === "stale_sale"
      ? "You sold this item but no shipping has been recorded. If nothing is shipped in time, the order is cancelled and the buyer refunded automatically."
      : "This shipment has not moved for a while. If no carrier event arrives in time, the order is refunded to the buyer automatically.";
  return orderEmail({
    subject:
      p.kind === "stale_sale"
        ? `Action needed: ship your sale — ${p.itemTitle} — Thingery`
        : `Shipping stalled: ${p.itemTitle} — Thingery`,
    intro,
    layout: {
      tag: "Action needed",
      tone: "problem",
      heading: p.kind === "stale_sale" ? "Ship your sale." : "Your shipment has stalled.",
      paragraph: intro,
    },
    facts: p,
  });
}

/** `seller.item_taken_down.v1` — moderation removed a listing. */
export function renderSellerItemTakenDown(p: { itemTitle: string; itemUrl: string; reason: string }): RenderedEmail {
  const subject = subjectSafe(`Listing removed: ${p.itemTitle} — Thingery`);
  const text =
    "A moderator removed your listing from Thingery:\n\n" +
    `Item: ${p.itemTitle}\nReason: ${p.reason}\n` +
    `\n${p.itemUrl}\n\n` +
    `If you believe this was a mistake, contact the marketplace operators.\n\n` +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Listing removed",
    tone: "problem",
    heading: "Your listing was removed.",
    paragraph:
      "A moderator removed your listing from Thingery. If you believe this was a mistake, contact the marketplace operators.",
    origin: safeOrigin(p.itemUrl),
    panelTitle: p.itemTitle,
    panelRows: [{ label: "Reason", value: p.reason }],
    button: { label: "View the item", url: p.itemUrl },
  });
  return { subject, text, html };
}

/** `seller.item_suspended.v1` — moderation suspended (hid, reversibly) a
 *  listing (report-moderation spec PR 2). Same discipline as the takedown
 *  twin: what happened, which listing, the moderator's reason, item link,
 *  and the mistake-remedy line. Reinstatement deliberately emails nothing
 *  (spec open question 2). */
export function renderSellerItemSuspended(p: { itemTitle: string; itemUrl: string; reason: string }): RenderedEmail {
  const subject = subjectSafe(`Listing suspended: ${p.itemTitle} — Thingery`);
  const text =
    "A moderator temporarily suspended your listing on Thingery. It is hidden from the " +
    "marketplace while the operators review it; the listing itself is preserved.\n\n" +
    `Item: ${p.itemTitle}\nReason: ${p.reason}\n` +
    `\n${p.itemUrl}\n\n` +
    `If you believe this was a mistake, contact the marketplace operators.\n\n` +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Listing suspended",
    tone: "problem",
    heading: "Your listing was suspended.",
    paragraph:
      "A moderator temporarily suspended your listing — it is hidden from the marketplace while the " +
      "operators review it. If you believe this was a mistake, contact the marketplace operators.",
    origin: safeOrigin(p.itemUrl),
    panelTitle: p.itemTitle,
    panelRows: [{ label: "Reason", value: p.reason }],
    button: { label: "View the item", url: p.itemUrl },
  });
  return { subject, text, html };
}

/** `buyer.review_hidden.v1` — moderation hid a review the buyer wrote
 *  (order-reviews spec PR 3). */
export function renderBuyerReviewHidden(p: { itemTitle: string; sellerUrl: string; reason: string }): RenderedEmail {
  const subject = subjectSafe(`Review removed: ${p.itemTitle} — Thingery`);
  const text =
    "A moderator removed your review from Thingery:\n\n" +
    `Item: ${p.itemTitle}\nReason: ${p.reason}\n` +
    `\n${p.sellerUrl}\n\n` +
    `If you believe this was a mistake, contact the marketplace operators.\n\n` +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Review removed",
    tone: "problem",
    heading: "Your review was removed.",
    paragraph:
      "A moderator removed your review from Thingery. If you believe this was a mistake, contact the marketplace operators.",
    origin: safeOrigin(p.sellerUrl),
    panelTitle: p.itemTitle,
    panelRows: [{ label: "Reason", value: p.reason }],
    button: { label: "View the seller page", url: p.sellerUrl },
  });
  return { subject, text, html };
}

/** `operator.*.v1` — internal alerts (THI-780 PR 4). Plain, id-first,
 * PII-free: ids, statuses, error strings only. */
export function renderOperatorAlert(p: { title: string; lines: string[] }): RenderedEmail {
  const subject = subjectSafe(p.title);
  const text = p.lines.join("\n") + `\n\n— ${CANONICAL_SENTENCE}\n`;
  const html =
    `<p>${escapeHtml(p.title)}</p>\n<ul>\n${p.lines.map((l) => `  <li>${escapeHtml(l)}</li>`).join("\n")}\n</ul>\n` +
    `<p style="color:#666;font-size:12px">— ${CANONICAL_SENTENCE}</p>\n`;
  return { subject, text, html };
}

/** `ops.seller_notice.v1` (THI-3342 PR 3) — the generic ops notice a
 *  deployment can send to a verified seller address. Deliberately
 *  vocabulary-neutral (BC-1, Security verdict THI-3346): every word of copy,
 *  the kind id and the optional button arrive in the payload — the core has
 *  no opinion on what the notice is about. Layout is the approved email
 *  canvas (tag, heading, one paragraph, facts panel, optional button).
 *
 *  Payload contract (validated; anything malformed throws so the delivery
 *  sweep dead-letters instead of sending a broken email):
 *  - `kind` — required snake-case id (≤64, /^[a-z0-9_.:-]+$/); observability
 *    and dedupe only, never rendered.
 *  - `title` — required 1–200 chars; subject + heading.
 *  - `text` — optional ≤1000 chars; the paragraph.
 *  - `facts` — optional ≤8 rows of {label ≤60, value ≤300}; the panel.
 *  - `button` — optional {label ≤100, url}; url must be an absolute https
 *    URL (≤2000) — ops links may point at external hosted pages, but never
 *    http and never javascript:/data:.
 *  Everything is escapeHtml'd — payload copy can never inject markup. */
export function renderSellerNotice(payload: Record<string, unknown>): RenderedEmail {
  const fail = (why: string): never => {
    throw new Error(`renderOrderEmail: ops.seller_notice.v1 malformed payload — ${why}`);
  };
  const boundedStr = (v: unknown, why: string, max: number): string => {
    if (typeof v !== "string" || v.length < 1 || v.length > max) fail(why);
    return v as string; // runtime-checked above; TS lacks never-call CFA here
  };
  const kind = payload.kind;
  if (typeof kind !== "string" || !/^[a-z0-9_.:-]{1,64}$/.test(kind)) fail("kind must be a snake-case id (≤64 chars)");
  const title = boundedStr(payload.title, "title must be 1–200 chars", 200);
  const text = payload.text === undefined ? undefined : boundedStr(payload.text, "text must be 1–1000 chars", 1000);
  const factsRaw = payload.facts as unknown;
  let facts: PanelRow[] | undefined;
  if (factsRaw !== undefined) {
    const list = Array.isArray(factsRaw) ? (factsRaw as unknown[]) : undefined;
    if (!list || list.length < 1 || list.length > 8) fail("facts must be 1–8 rows");
    facts = (list as unknown[]).map((row) => ({
      label: boundedStr((row as Record<string, unknown>)?.label, "fact label must be 1–60 chars", 60),
      value: boundedStr((row as Record<string, unknown>)?.value, "fact value must be 1–300 chars", 300),
    }));
  }
  const buttonRaw = payload.button as Record<string, unknown> | undefined;
  let button: { label: string; url: string } | undefined;
  if (buttonRaw !== undefined) {
    const label = boundedStr(buttonRaw?.label, "button label must be 1–100 chars", 100);
    const url = boundedStr(buttonRaw?.url, "button url must be 1–2000 chars", 2000);
    if (!/^https:\/\//i.test(url)) fail("button url must be an absolute https URL");
    button = { label, url };
  }

  const subject = subjectSafe(`${title} — Thingery`);
  const textBody =
    `${title}\n\n${typeof text === "string" ? `${text}\n\n` : ""}` +
    (facts ?? []).map((f) => `${f.label}: ${f.value}`).join("\n") +
    ((facts ?? []).length ? "\n\n" : "") +
    (button ? `${button.label}: ${button.url}\n\n` : "") +
    `— ${CANONICAL_SENTENCE}\n`;
  const html = layoutHtml({
    tag: "Notice",
    tone: "info",
    heading: title,
    paragraph: text,
    origin: "",
    panelRows: facts,
    button,
  });
  return { subject, text: textBody, html };
}

/** Registry: a notification payload (the PII-free JSONB the fan-out stores)
 *  → the rendered email for its event type, with deep links built from the
 *  deployment base URL. One source of truth for content: fan-out stores the
 *  subject snapshot, the delivery sweep renders subject+body identically.
 *  Unknown keys throw — the fan-out only emits ORDER_EMAIL_KEYS events, so an
 *  unknown key is a programming error to surface, not silently mail. */
export function renderOrderEmail(
  eventType: string,
  payload: Record<string, unknown>,
  baseUrl: string,
): RenderedEmail {
  const str = (k: string): string | undefined => (typeof payload[k] === "string" ? (payload[k] as string) : undefined);
  const num = (k: string): number | undefined => (typeof payload[k] === "number" ? (payload[k] as number) : undefined);
  // THI-780 PR 2: digest rows carry their own payload shape (items list),
  // not order facts.
  if (eventType === "digest.daily" || eventType === "digest.weekly") {
    return renderDigest({
      frequency: eventType === "digest.daily" ? "daily" : "weekly",
      count: num("count") ?? 0,
      items: Array.isArray(payload.items)
        ? (payload.items as Array<Record<string, unknown>>).map((it) => ({
            eventType: typeof it.event_type === "string" ? it.event_type : "",
            itemTitle: typeof it.item_title === "string" ? it.item_title : undefined,
            url: typeof it.url === "string" ? it.url : undefined,
          }))
        : [],
      unsubscribeUrl: str("unsubscribe_url") ?? baseUrl,
    });
  }
  const facts: OrderFacts = {
    itemTitle: str("item_title") ?? "",
    amountCents: num("amount_cents") ?? 0,
    currency: str("currency") ?? "EUR",
    orderStatus: str("order_status") ?? "",
    orderUrl: str("order_id") ? `${baseUrl}/order/${payload.order_id}` : baseUrl,
    itemUrl: str("item_id") ? `${baseUrl}/item/${payload.item_id}` : undefined,
  };
  switch (eventType) {
    case "buyer.order_placed":
      return renderBuyerOrderPlaced({ ...facts, paymentDeadline: str("payment_deadline") });
    case "buyer.payment_deadline_reminder":
      return renderBuyerPaymentDeadlineReminder({ ...facts, paymentDeadline: str("payment_deadline") ?? "" });
    case "buyer.order_cancelled":
      return renderBuyerOrderCancelled({ ...facts, reason: str("reason") ?? "" });
    case "buyer.payment_received":
      return renderBuyerPaymentReceived(facts);
    case "buyer.item_shipped":
      return renderBuyerItemShipped({ ...facts, carrier: str("carrier"), trackingCode: str("tracking_code") });
    case "buyer.order_delivered":
      return renderBuyerOrderDelivered({ ...facts, disputeWindowHours: num("dispute_window_hours") ?? 48 });
    case "buyer.refund_initiated":
      return renderBuyerRefundInitiated({ ...facts, reason: str("reason") ?? "" });
    case "buyer.refund_confirmed":
      return renderBuyerRefundConfirmed(facts);
    case "buyer.dispute_outcome":
      return renderBuyerDisputeOutcome({ ...facts, outcome: str("outcome") ?? "" });
    case "seller.off_platform_order":
      return renderSellerOffPlatformOrder(facts);
    case "seller.item_sold":
      return renderSellerItemSold(facts);
    case "seller.order_cancelled_by_buyer":
      return renderSellerOrderCancelledByBuyer({ ...facts, reason: str("reason") ?? "" });
    case "seller.dispute_opened":
      return renderSellerDisputeOpened(facts);
    case "seller.chargeback":
      return renderSellerChargeback(facts);
    case "seller.dispute_resolved":
      return renderSellerDisputeResolved({ ...facts, outcome: str("outcome") ?? "" });
    case "seller.payout_paid":
      return renderSellerPayoutPaid(facts);
    // THI-780 PR 3: item/account-level events.
    case "seller.payouts_enabled":
      return renderSellerPayoutsEnabled(baseUrl);
    // THI-2294 §S4 (SB-6): holding-limit sweep notices. Orders-class
    // (prefs-gated transactional), PII-free; sent to platform-account
    // addresses only, never the connected-account email (RA3).
    case "seller.payout_auto_transfer": // the sweep paid the whole balance automatically (holding limit)
      return renderSellerPayoutAutoTransfer();
    case "seller.payout_bank_paid": // a payout landed at the bank (webhook payout.paid)
      return renderSellerPayoutBankPaid();
    case "seller.payout_add_bank": // balance held with no bank on file (sweep chase, O3)
      return renderSellerPayoutAddBank(baseUrl);
    case "seller.payout_escalation": // N3 second notice inside 72h of the holding period
      return renderSellerPayoutEscalation();

    // THI-2294 SB-2: Stripe asked the seller for information — the chase
    // links the Thingery activation page (never auto-submits, spec §S1).
    case "seller.payout_requirements":
      return renderSellerPayoutRequirements({
        baseUrl,
        deadlineIso: str("deadline_iso"),
      });
    // THI-2294 SB-2 security notices (N4): account-less rows, always
    // delivered to both the current and previous sign-in address.
    case "security.bank_change":
      return renderSellerBankChange({
        baseUrl,
        holdUntilIso: str("hold_until_iso"),
        addedCount: num("added_count"),
        removedCount: num("removed_count"),
      });
    case "security.account_email_change":
      return renderSecurityAccountEmailChange({ baseUrl });
    case "security.email_change":
      return renderSecurityEmailChange({
        baseUrl,
        perspective: str("perspective") === "new" ? "new" : "old",
        fromEmail: str("from_email") ?? "",
        toEmail: str("to_email") ?? "",
      });
    case "seller.stale_sale_warning":
      return renderSellerDeadlineWarning({ ...facts, kind: "stale_sale" });
    case "seller.stuck_transit_warning":
      return renderSellerDeadlineWarning({ ...facts, kind: "stuck_transit" });
    case "seller.item_taken_down":
      return renderSellerItemTakenDown({
        itemTitle: str("item_title") ?? "",
        itemUrl: str("item_id") ? `${baseUrl}/item/${payload.item_id}` : baseUrl,
        reason: str("reason") ?? "policy violation",
      });
    // Report-moderation spec PR 2: moderation suspended (hid, reversibly)
    // one of the seller's listings.
    case "seller.item_suspended":
      return renderSellerItemSuspended({
        itemTitle: str("item_title") ?? "",
        itemUrl: str("item_id") ? `${baseUrl}/item/${payload.item_id}` : baseUrl,
        reason: str("reason") ?? "policy review",
      });
    // Order-reviews spec PR 3: moderation hid one of the buyer's reviews.
    case "buyer.review_hidden":
      return renderBuyerReviewHidden({
        itemTitle: str("item_title") ?? "",
        sellerUrl: str("seller_id") ? `${baseUrl}/seller/${payload.seller_id}` : baseUrl,
        reason: str("reason") ?? "policy violation",
      });
    // THI-780 PR 4: operator alerts — account-less rows, bypass account
    // gates (an operator address is not a marketplace account).
    // THI-1537 adds the bounce-suppression observability pair
    // (suppression_self / suppression_volume — src/webhooks-resend.ts).
    case "operator.stuck_money":
    case "operator.stale_dispute":
    case "operator.dispute_lost": // THI-1611 A2: lost chargeback — order refunded terminal, release refused
    case "operator.dead_letter":
    case "operator.payout_failed":
    case "operator.suppression_self":
    case "operator.suppression_volume":
    // THI-1611 §A3/A4: clawback alerts. post_payout_chargeback existed since
    // the A3 webhook arm but its case was never registered — unknown keys
    // throw, so those rows dead-lettered at render until this fix.
    case "operator.post_payout_chargeback":
    case "operator.reversal_failed": // §A4: a transfer reversal failed — tracked debt, rule 11 retries
    case "operator.reversal_escalated": // §A4: bounded retries exhausted — manual recovery
    // THI-2294 §S4 (SB-6): holding-limit invariant arm + deadline ladder.
    case "operator.holding_limit":
    case "operator.deadline_risk":
    case "operator.deadline_escalation":
    case "operator.deadline_withhold": // RA5 fail-secure branch (fraud indicator — never pays)
    case "operator.holding_override": // RA5 audited override (no indicator — payout released)
    case "operator.sweep_payout_error":
    case "operator.balance_sweep_backlog": { // THI-2294 §S4 (SB-6): holding-limit ladder alerts
      const lines = Array.isArray(payload.lines)
        ? (payload.lines as unknown[]).map(String)
        : [];
      return renderOperatorAlert({ title: str("title") ?? "Thingery operator alert", lines });
    }
    // THI-2294 SB-2 payout-security alerts (same plain operator renderer;
    // payload carries title + PII-free lines from the webhook handler).
    case "operator.payout_requirements":
    case "operator.payout_bank_change":
    case "operator.payout_account_email_change":
    case "operator.payout_schedule_not_manual": {
      const lines = Array.isArray(payload.lines)
        ? (payload.lines as unknown[]).map(String)
        : [];
      return renderOperatorAlert({ title: str("title") ?? "Thingery operator alert", lines });
    }
    // THI-1451 (THI-1479 plan Phase C): item-report mirror to the report
    // alias — account-less row, bypasses account gates for the same reason
    // operator.* does. The payload carries the motivation free-text since
    // the report-moderation spec §1: it is the field the reporter wrote for
    // the moderation reader (length-capped at insert; escapeHtml below
    // keeps it inert markup-wise). Ids, reason slug, timestamp unchanged.
    case "ops.item_reported": {
      const itemId = str("item_id") ?? "";
      return renderOperatorAlert({
        title: "New item report — Thingery",
        lines: [
          `Report: ${str("report_id") ?? "?"}`,
          `Item: ${itemId ? `${baseUrl}/item/${itemId}` : "?"}`, 
          `Reason: ${str("reason") ?? "?"}`,
          `Description: ${str("motivation") ?? "(none)"}`,
          `Reported at: ${str("created_at") ?? "?"}`,
        ],
      });
    }
    // THI-3119: weekly seller attribution report mirror. The report job
    // (platform-side) inserts the outbox row with the pre-rendered body;
    // unknown templates throw (→ dead-letter), so a missing fragment is a
    // validation error, not an empty email. Payload: week, report_html,
    // text_lines[], dashboard_url — all server-generated by the job.
    case "ops.seller_report.v1": {
      const reportHtml = str("report_html");
      if (!reportHtml || reportHtml.length > 512 * 1024) {
        throw new Error("renderOrderEmail: ops.seller_report.v1 payload report_html missing or oversized");
      }
      const textLines = Array.isArray(payload.text_lines)
        ? (payload.text_lines as unknown[]).map(String).slice(0, 200)
        : [];
      return renderSellerReport({
        week: str("week") ?? "",
        reportHtml,
        textLines,
        dashboardUrl: str("dashboard_url") ?? baseUrl,
      });
    }
    // THI-3342 PR 3: generic seller ops notice. Delivery stores the template
    // as `ops.seller_notice.v1` and strips `.v1` before lookup (same contract
    // as security.*). All copy comes from the payload; malformed payloads
    // throw → the sweep's dead-letter path (never a broken email, never a
    // crash). See renderSellerNotice for the exact contract.
    case "ops.seller_notice":
    case "ops.seller_notice.v1":
      return renderSellerNotice(payload);
    default:
      throw new Error(`renderOrderEmail: unknown event type ${eventType}`);
  }
}
