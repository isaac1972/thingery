// Server-rendered admin UI: one inbox for
// disputed orders and open reports. Pure render functions; the routes, gates and
// queries stay in routes.ts.
//
// B2: item titles, handles, event reasons, message bodies and report motivations
// are user-controlled and aggregate into an authenticated page (stored XSS →
// admin session takeover). Every interpolation goes through escapeHtml.
// No client script: the CSP forbids inline script and these pages need none.

import { escapeHtml } from "./web-pages.js";

export const DISPUTE_QUEUE_CAP = 50;
export const REPORT_QUEUE_CAP = 100;

export interface DisputeSummary {
  id: string;
  price_cents: number;
  shipping_price_cents: number;
  currency: string;
  status_changed_at: Date;
  item_title: string;
  buyer_name: string;
  seller_name: string;
}

export interface ReportSummary {
  id: string;
  reason: string;
  motivation: string;
  item_id: string;
  item_title: string;
  reporter_account_id: string;
  created_at: Date;
}

export interface AdminQueue {
  disputes: DisputeSummary[];
  reports: ReportSummary[];
  moreDisputes: boolean;
  moreReports: boolean;
}

export type QueueFilter = "all" | "disputes" | "reports";

export interface DisputeCase extends DisputeSummary {
  status: string;
  payment_mode: string;
  carrier: string | null;
  tracking_code: string | null;
  refund_id: string | null;
  transfer_id: string | null;
  shipping_address: Record<string, unknown>;
}

export interface DisputeEvent {
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  actor_type: string;
  actor_id: string | null;
  reason: string | null;
  created_at: Date;
}

export interface DisputeMessage {
  body: string;
  sender_role: string;
  sender_name: string;
  created_at: Date;
}

const DARK_TOKENS = `--page:#14151A;--surface:#22242B;--sunken:#373A44;--text:#F6F6F3;--muted:#C3C5CB;
  --line:#373A44;--strong:#F6F6F3;--link:#7E8BFF;--on-strong:#14151A;--moving:#7E8BFF;--on-moving:#14151A;
  --problem:#FFA366;--on-problem:#14151A;`;

// Colour roles mirror the brand's light and dark palettes. The brand fonts are
// named first but not loaded: the CSP only allows same-origin resources.
const STYLES = `
:root{color-scheme:light dark;--page:#F6F6F3;--surface:#FFFFFF;--sunken:#ECECE8;--text:#14151A;--muted:#565A63;
  --line:#D9DAD6;--strong:#14151A;--link:#2438D6;--on-strong:#F6F6F3;--moving:#2438D6;--on-moving:#FFFFFF;
  --problem:#A84A00;--on-problem:#FFFFFF;--act:#FFCE1F;--on-act:#14151A;}
@media (prefers-color-scheme:dark){:root{${DARK_TOKENS}}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text);font:16px/1.5 "Schibsted Grotesk",system-ui,sans-serif}
a{color:var(--text)}a:hover{color:var(--link)}
:focus-visible{outline:2px solid var(--link);outline-offset:2px}
h1,.brand{font-family:"Bricolage Grotesque",system-ui,sans-serif;font-weight:800;letter-spacing:-.04em}
h1{margin:0;font-size:clamp(30px,6vw,44px);line-height:1.05;overflow-wrap:anywhere}
h2{margin:0;font-size:20px;font-weight:600}
p{margin:0}
.mono{font-family:"Martian Mono",ui-monospace,monospace;font-size:12px;color:var(--muted);overflow-wrap:anywhere}
header{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 24px;border-bottom:2px solid var(--strong)}
.brand{display:flex;align-items:center;gap:10px;font-size:22px;text-decoration:none}
.tag{display:inline-block;padding:5px 10px;background:var(--act);color:var(--on-act);font:700 12px "Martian Mono",ui-monospace,monospace;letter-spacing:0}
.tag.dispute{background:var(--moving);color:var(--on-moving)}
.tag.problem{background:var(--problem);color:var(--on-problem)}
button{min-height:48px;padding:0 20px;border:2px solid var(--strong);border-radius:6px;background:transparent;color:var(--text);font:600 16px "Schibsted Grotesk",system-ui,sans-serif;cursor:pointer}
button.strong{background:var(--strong);color:var(--on-strong)}
button.act{background:var(--act);border-color:var(--act);color:var(--on-act)}
button.danger{background:var(--problem);border-color:var(--problem);color:var(--on-problem)}
.inbox{display:grid;grid-template-columns:320px minmax(0,1fr);align-items:start;gap:24px;padding:24px}
.queue,.pane,.stack,form.stack{display:flex;flex-direction:column;gap:12px;min-width:0}
.pane{gap:16px}
.filters{display:flex;flex-wrap:wrap;gap:8px}
.filters a{display:inline-flex;align-items:center;min-height:44px;padding:0 14px;border:2px solid var(--strong);border-radius:6px;font-weight:600;font-size:14px;text-decoration:none}
.filters a[aria-current]{background:var(--strong);color:var(--on-strong)}
.rows{border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--surface)}
.row{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:14px 16px;border-bottom:1px solid var(--line);text-decoration:none}
.row:last-child{border-bottom:0}
.row strong{font-weight:600;line-height:1.3;overflow-wrap:anywhere}
.row[aria-current],.row[aria-current] .mono{background:var(--act);color:var(--on-act)}
.back{display:none;font-weight:600;min-height:44px;align-items:center}
.card{display:flex;flex-direction:column;gap:14px;padding:20px;background:var(--surface);border:1px solid var(--line);border-radius:6px;min-width:0}
.card.decide{border:2px solid var(--strong)}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:16px}
.facts strong{display:block;font-weight:600;overflow-wrap:anywhere}
.columns{display:flex;flex-wrap:wrap;align-items:flex-start;gap:16px}
.columns>.stack:first-child{flex:999 1 360px;gap:16px}
.columns>.stack:last-child{flex:1 1 300px;gap:16px}
.message{max-width:88%;padding:12px 14px;border:1px solid var(--line);border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere}
.message.seller{align-self:flex-end;background:var(--sunken)}
ol{list-style:none;margin:0;padding:0}
li{padding:10px 0;border-top:1px solid var(--line)}
li strong{display:block;font-weight:600}
table{border-collapse:collapse;width:100%;background:var(--sunken);border-radius:6px}
th,td{padding:6px 12px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{font-weight:400;color:var(--muted);font-size:14px;width:40%}
label.choice{display:flex;gap:12px;padding:14px;border:2px solid var(--line);border-radius:6px}
label.choice:has(:checked){border-color:var(--strong)}
input[type=radio]{width:20px;height:20px;margin:2px 0 0;accent-color:var(--strong)}
label.field{display:flex;flex-direction:column;gap:6px;font-weight:600;font-size:15px}
textarea,input[type=password]{width:100%;padding:12px 14px;border:2px solid var(--strong);border-radius:6px;background:var(--surface);color:var(--text);font:400 16px "Schibsted Grotesk",system-ui,sans-serif}
.hint{font-size:14px;color:var(--muted)}
.alert{padding:12px 14px;border:2px solid var(--problem);border-radius:6px;font-weight:600}
.flash{grid-column:1/-1;padding:14px 16px;background:var(--strong);color:var(--on-strong);border-radius:6px;font-weight:600}
blockquote{margin:0;padding:14px;background:var(--sunken);border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere}
.actions{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px}
details summary{display:inline-flex;align-items:center;min-height:48px;padding:0 20px;border:2px solid var(--problem);border-radius:6px;font-weight:600;cursor:pointer}
details[open]{flex-basis:100%}
details .stack{margin-top:12px;padding:14px;border:2px solid var(--problem);border-radius:6px}
.login{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;padding:48px 20px;background:#14151A}
.login .brand{color:#F6F6F3;font-size:28px}
.login .card{width:100%;max-width:400px;padding:28px;gap:18px}
@media (max-width:800px){
  header{padding:12px 16px}
  .inbox{grid-template-columns:minmax(0,1fr);padding:16px;gap:16px}
  .inbox.open .queue,.inbox:not(.open) .pane.idle{display:none}
  .back{display:inline-flex}
}`;

const MARK = (colour: string) =>
  `<svg viewBox="0 0 128 128" aria-hidden="true" width="28" height="28"><path d="M26 48H86C104 48 104 20 84 20C66 20 58 34 58 52V92C58 108 68 114 82 114H102" fill="none" stroke="${colour}" stroke-width="15" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function document(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/assets/favicon.svg">
<title>${escapeHtml(title)}</title>
<meta name="robots" content="noindex">
<style>${STYLES}</style>
</head>
<body>
${body}
</body>
</html>`;
}

const csrfField = (csrf: string) => `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;

export function renderLogin(error?: string): string {
  return document(
    "Admin login — Thingery",
    `<main class="login">
<span class="brand">${MARK("#FFCE1F")}thingery</span>
<form class="card" method="post" action="/admin/login">
  <h1>Admin login</h1>
  ${error ? `<p class="alert" role="alert">${escapeHtml(error)}</p>` : ""}
  <label class="field" for="key">Admin key
    <input type="password" id="key" name="key" autocomplete="off" autofocus required></label>
  <button class="act" type="submit">Sign in</button>
  <p class="hint">The session lasts 8 hours. Every attempt is logged.</p>
</form>
</main>`,
  );
}

export const fmtUtc = (value: Date | string): string =>
  `${new Date(value).toISOString().replace("T", " ").slice(0, 16)} UTC`;

const money = (cents: number, currency: string): string => `${(cents / 100).toFixed(2)} ${currency}`;

const shortId = (id: string): string => `${id.slice(0, 8)}…`;

function age(since: Date, now = Date.now()): string {
  const hours = Math.max(0, Math.floor((now - new Date(since).getTime()) / 3_600_000));
  if (hours < 1) return "under an hour";
  if (hours < 48) return hours === 1 ? "1 hour" : `${hours} hours`;
  return `${Math.floor(hours / 24)} days`;
}

interface QueueEntry {
  href: string;
  id: string;
  tag: string;
  tagClass: string;
  title: string;
  meta: string;
  at: number;
}

function queueEntries(queue: AdminQueue, filter: QueueFilter): QueueEntry[] {
  const disputes = queue.disputes.map((o) => ({
    href: `/admin/disputes/${o.id}`,
    id: o.id,
    tag: "Dispute",
    tagClass: "dispute",
    title: o.item_title,
    meta: `${money(o.price_cents + o.shipping_price_cents, o.currency)} · ${age(o.status_changed_at)} · ${o.buyer_name} / ${o.seller_name}`,
    at: new Date(o.status_changed_at).getTime(),
  }));
  const reports = queue.reports.map((r) => ({
    href: `/admin/reports/${r.id}`,
    id: r.id,
    tag: "Report",
    tagClass: "problem",
    title: r.item_title,
    meta: `${r.reason} · ${age(r.created_at)}`,
    at: new Date(r.created_at).getTime(),
  }));
  if (filter === "disputes") return disputes;
  if (filter === "reports") return reports;
  return [...disputes, ...reports].sort((a, b) => b.at - a.at);
}

const EMPTY_QUEUE: Record<QueueFilter, string> = {
  all: "Nothing waiting for review.",
  disputes: "No disputed orders right now.",
  reports: "No open reports right now.",
};

function queueColumn(queue: AdminQueue, filter: QueueFilter, selected?: string): string {
  const count = (n: number, more: boolean) => `${n}${more ? "+" : ""}`;
  const chip = (key: QueueFilter, href: string, label: string) =>
    `<a href="${href}"${key === filter ? ' aria-current="page"' : ""}>${label}</a>`;
  const rows = queueEntries(queue, filter)
    .map(
      (e) => `<a class="row" href="${escapeHtml(e.href)}"${e.id === selected ? ' aria-current="true"' : ""}>
  <span class="tag ${e.tagClass}">${e.tag}</span><strong>${escapeHtml(e.title)}</strong><span class="mono">${escapeHtml(e.meta)}</span></a>`,
    )
    .join("\n");
  const overflow = [
    filter !== "reports" && queue.moreDisputes
      ? `More than ${DISPUTE_QUEUE_CAP} disputed orders — showing the ${DISPUTE_QUEUE_CAP} most recent.`
      : "",
    filter !== "disputes" && queue.moreReports
      ? `More than ${REPORT_QUEUE_CAP} open reports — showing the ${REPORT_QUEUE_CAP} most recent.`
      : "",
  ].filter(Boolean);
  const total = queue.disputes.length + queue.reports.length;
  return `<aside class="queue">
<nav class="filters" aria-label="Filter">
  ${chip("all", "/admin/inbox", `All ${count(total, queue.moreDisputes || queue.moreReports)}`)}
  ${chip("disputes", "/admin/disputes", `Disputes ${count(queue.disputes.length, queue.moreDisputes)}`)}
  ${chip("reports", "/admin/reports", `Reports ${count(queue.reports.length, queue.moreReports)}`)}
</nav>
${rows ? `<nav class="rows" aria-label="Queue">${rows}</nav>` : `<p class="hint">${EMPTY_QUEUE[filter]}</p>`}
${overflow.map((line) => `<p class="hint">${line}</p>`).join("")}
</aside>`;
}

export interface InboxView {
  csrf: string;
  queue: AdminQueue;
  filter: QueueFilter;
  /** Set when a case is open; narrow screens then show the case instead of the queue. */
  selected?: string;
  pane?: string;
  flash?: string;
  title: string;
}

export function renderInbox(view: InboxView): string {
  const empty = queueEntries(view.queue, view.filter).length === 0;
  const idle = `<h1>${empty ? "All clear." : "Pick a case."}</h1>
<p class="hint">${empty ? EMPTY_QUEUE[view.filter] : "Choose something from the queue to review it."}</p>`;
  const flash = view.flash ? `<p class="flash" role="status">${escapeHtml(view.flash)}</p>` : "";
  return document(
    view.title,
    `<header>
  <a class="brand" href="/admin/inbox" aria-label="Thingery admin">${MARK("currentColor")}thingery <span class="tag">ADMIN</span></a>
  <form method="post" action="/admin/logout">${csrfField(view.csrf)}<button type="submit">Sign out</button></form>
</header>
<main class="inbox${view.pane ? " open" : ""}">
${flash}
${queueColumn(view.queue, view.filter, view.selected)}
<section class="pane${view.pane ? "" : " idle"}">
${view.pane ? `<a class="back" href="/admin/${view.filter === "all" ? "inbox" : view.filter}">← Back to the queue</a>${view.pane}` : idle}
</section>
</main>`,
  );
}

const fact = (label: string, value: string) =>
  `<div><span class="mono">${label}</span><strong>${escapeHtml(value)}</strong></div>`;

function addressTable(addr: Record<string, unknown>, revealed: boolean): string {
  const row = (label: string, value: unknown) =>
    `<tr><th scope="row">${label}</th><td>${escapeHtml(value ?? "")}</td></tr>`;
  const mask = "•••";
  // City and country stay visible: coarse context for adjudication without
  // identifying the street door.
  return `<table>${[
    row("Name", revealed ? addr.name : mask),
    row("Address line 1", revealed ? addr.line1 : mask),
    row("Address line 2", revealed ? addr.line2 || "" : addr.line2 ? mask : ""),
    row("City", addr.city),
    row("Postal code", revealed ? addr.postal_code : mask),
    row("Country", addr.country),
  ].join("")}</table>`;
}

export interface DisputeView {
  order: DisputeCase;
  events: DisputeEvent[];
  messages: DisputeMessage[];
  csrf: string;
  revealedAddress?: boolean;
  error?: string;
}

export function renderDisputePane(view: DisputeView): string {
  const { order, csrf } = view;
  const offPlatform = order.payment_mode === "off_platform";
  const base = `/admin/disputes/${escapeHtml(order.id)}`;
  const facts = [
    fact("Total", money(order.price_cents + order.shipping_price_cents, order.currency)),
    fact("Item + shipping", `${money(order.price_cents, order.currency)} + ${money(order.shipping_price_cents, order.currency)}`),
    fact("Buyer", order.buyer_name),
    fact("Seller", order.seller_name),
    fact("Payment", offPlatform ? "off-platform" : order.payment_mode.replaceAll("_", " ")),
    order.carrier || order.tracking_code ? fact("Carrier", order.carrier ?? "—") + fact("Tracking", order.tracking_code ?? "—") : "",
    order.refund_id ? fact("Stripe refund", order.refund_id) : "",
    order.transfer_id ? fact("Stripe transfer", order.transfer_id) : "",
    fact("Disputed since", fmtUtc(order.status_changed_at)),
  ].join("");

  const messages = view.messages.length
    ? `<section class="card"><h2>Messages between the parties</h2>${view.messages
        .map(
          (m) => `<div class="message${m.sender_role === "seller" ? " seller" : ""}"><div class="mono">${escapeHtml(m.sender_name)} · ${escapeHtml(m.sender_role)} · ${escapeHtml(fmtUtc(m.created_at))}</div>${escapeHtml(m.body)}</div>`,
        )
        .join("")}</section>`
    : "";

  const events = view.events
    .map((e) => {
      const move = e.from_status || e.to_status ? ` · ${e.from_status ?? "—"} → ${e.to_status ?? "—"}` : "";
      const actor = `${e.actor_type}${e.actor_id ? `:${e.actor_id}` : ""}`;
      return `<li><strong>${escapeHtml(e.event_type)}</strong><span class="mono">${escapeHtml(`${fmtUtc(e.created_at)} · ${actor}${move}${e.reason ? ` · “${e.reason}”` : ""}`)}</span></li>`;
    })
    .join("");

  const choice = (value: string, title: string, detail: string) =>
    `<label class="choice"><input type="radio" name="outcome" value="${value}" required><span><strong>${title}</strong><br><span class="hint">${detail}</span></span></label>`;

  const decision = `<form id="decision" class="card decide stack" method="post" action="${base}/resolve">
  <h2>Your decision</h2>
  ${csrfField(csrf)}
  ${choice("refund", "Refund buyer", offPlatform ? "status-only: no Stripe refund to move" : `Refunds ${escapeHtml(order.buyer_name)}, minus any shipping label bought through the platform.`)}
  ${choice("release", "Release to seller", offPlatform ? "status-only: no Stripe payout to move" : `${escapeHtml(order.seller_name)} gets paid out.`)}
  <label class="field">Why<textarea name="note" maxlength="500" required rows="4"></textarea></label>
  <p class="hint">1 to 500 characters. Stored on the audit record.</p>
  <button class="strong" type="submit">Resolve dispute</button>
  <p class="hint">${offPlatform ? "The parties settle payment themselves: resolving only sets the order status." : "This moves money and cannot be undone from here."}</p>
</form>`;

  const address = `<section class="card" id="address"><h2>Shipping address</h2>${addressTable(order.shipping_address ?? {}, view.revealedAddress === true)}
${
  view.revealedAddress
    ? `<p class="hint">Address revealed for this view — a fresh page load masks it again.</p>`
    : `<form class="stack" method="post" action="${base}/reveal#address">${csrfField(csrf)}<button type="submit">Reveal address</button><p class="hint">Masked by default. Revealing it is logged.</p></form>`
}</section>`;

  return `<div class="stack"><div><span class="tag problem">${escapeHtml(order.status)}</span> <span class="mono">Order ${escapeHtml(shortId(order.id))}</span></div>
<h1>${escapeHtml(order.item_title)}</h1></div>
${view.error ? `<p class="alert" role="alert">${escapeHtml(view.error)} <a href="#decision">Go to your decision</a></p>` : ""}
<section class="card facts">${facts}</section>
<div class="columns">
<div class="stack">${messages}<section class="card"><h2>Order history</h2><ol>${events}</ol></section></div>
<div class="stack">${decision}${address}</div>
</div>`;
}

export function renderReportPane(report: ReportSummary, csrf: string): string {
  const base = `/admin/reports/${escapeHtml(report.id)}`;
  // One reason field serves all three actions through formaction. Deleting is
  // permanent, so its button sits behind a disclosure.
  return `<div class="stack"><div><span class="tag problem">${escapeHtml(report.reason)}</span> <span class="mono">Report ${escapeHtml(shortId(report.id))} · ${escapeHtml(fmtUtc(report.created_at))} · reporter ${escapeHtml(shortId(report.reporter_account_id))}</span></div>
<h1>${escapeHtml(report.item_title)}</h1></div>
<section class="card"><h2>What the reporter wrote</h2><blockquote>${escapeHtml(report.motivation)}</blockquote>
<p><a href="/item/${escapeHtml(report.item_id)}">Open the listing ↗</a></p></section>
<form class="card decide stack" method="post" action="${base}/suspend">
  ${csrfField(csrf)}
  <label class="field">Reason (the owner reads it if you suspend or delete)<textarea name="reason" maxlength="500" required rows="3"></textarea></label>
  <p class="hint">Suspend and delete email it to the owner. Only Dismiss keeps it internal, and there it is optional. Up to 500 characters.</p>
  <div class="actions">
    <button class="strong" type="submit">Suspend listing (reversible)</button>
    <button type="submit" formaction="${base}/dismiss" formnovalidate>Dismiss report</button>
    <details><summary>Delete listing…</summary>
      <div class="stack"><p><strong>This removes the listing for good.</strong> The owner is notified with your reason. It cannot be undone.</p>
      <button class="danger" type="submit" formaction="${base}/takedown">Delete permanently</button></div>
    </details>
  </div>
</form>`;
}
