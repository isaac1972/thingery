// THI-760 plan Phase 1 / THI-763, PR 2: order email templates. Snapshot-style
// assertions (subject/body content, deep links, canonical footer) and the F6
// no-PII rule: emails carry item title, amount, status and links ONLY — tests
// assert no address-like or contact-like content can appear, and that HTML
// escapes user-controlled values (item title). Pure functions — no DB.

import { describe, expect, it, afterEach } from "vitest";
import {
  ORDER_EMAIL_KEYS,
  formatMoney,
  formatDeadlineUtc,
  templateKeyFor,
  orderStatusText,
  renderBuyerOrderPlaced,
  renderBuyerPaymentDeadlineReminder,
  renderBuyerOrderCancelled,
  renderBuyerPaymentReceived,
  renderBuyerItemShipped,
  renderBuyerOrderDelivered,
  renderBuyerRefundInitiated,
  renderBuyerRefundConfirmed,
  renderBuyerDisputeOutcome,
  renderSellerOffPlatformOrder,
  renderSellerItemSold,
  renderSellerOrderCancelledByBuyer,
  renderSellerDisputeOpened,
  renderSellerChargeback,
  renderSellerDisputeResolved,
  renderSellerPayoutPaid,
  renderOrderEmail,
  renderDigest,
  renderSellerReport,
  renderEmailVerification,
  renderSellerNotice,
  EMAIL_TEMPLATE_KEYS,
} from "../src/notify/templates.js";

const BASE = "https://thingery.dev";
const facts = {
  itemTitle: "Vintage denim jacket",
  amountCents: 1234,
  currency: "EUR",
  orderStatus: "sold",
  orderUrl: `${BASE}/order/00000000-0000-0000-0000-000000000001`,
  itemUrl: `${BASE}/item/00000000-0000-0000-0000-000000000002`,
};
const CANONICAL =
  "Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods.";

describe("order email templates (THI-763 PR 2)", () => {
  it("every event key renders with subject, facts, all three deep links, footer", () => {
    const cases = [
      renderBuyerOrderPlaced({ ...facts, paymentDeadline: "2026-11-20T12:00:00.000Z" }),
      renderBuyerPaymentDeadlineReminder({ ...facts, paymentDeadline: "2026-11-20T12:00:00.000Z" }),
      renderBuyerOrderCancelled({ ...facts, reason: "payment_deadline_passed" }),
      renderBuyerPaymentReceived(facts),
      renderBuyerItemShipped({ ...facts, carrier: "DHL", trackingCode: "9400111899223197428490" }),
      renderBuyerOrderDelivered({ ...facts, disputeWindowHours: 48 }),
      renderBuyerRefundInitiated({ ...facts, reason: "not_shipped_or_transit_issue" }),
      renderBuyerRefundConfirmed(facts),
      renderBuyerDisputeOutcome({ ...facts, outcome: "refunded" }),
      renderSellerOffPlatformOrder(facts),
      renderSellerItemSold(facts),
      renderSellerOrderCancelledByBuyer({ ...facts, reason: "buyer_requested_refund" }),
      renderSellerDisputeOpened(facts),
      renderSellerChargeback(facts),
      renderSellerDisputeResolved({ ...facts, outcome: "released_to_seller" }),
      renderSellerPayoutPaid(facts),
    ];
    expect(cases).toHaveLength(ORDER_EMAIL_KEYS.length);
    for (const email of cases) {
      expect(email.subject).toContain("Thingery");
      for (const body of [email.text, email.html]) {
        expect(body).toContain("Vintage denim jacket");
        expect(body).toContain("€12.34");
        expect(body).toContain("Paid — awaiting shipment");
        expect(body).toContain(`${BASE}/order/00000000-0000-0000-0000-000000000001`);
        expect(body).toContain(`${BASE}/item/00000000-0000-0000-0000-000000000002`);
        expect(body).toContain(`${BASE}/browse`);
        expect(body).toContain(CANONICAL);
      }
    }
  });

  it("snapshot: representative subjects and bodies are stable", () => {
    const sold = renderSellerItemSold(facts);
    expect(sold.subject).toBe("Sold: Vintage denim jacket — Thingery");
    expect(sold.text).toContain("Your item sold. Payment was received — time to ship:");
    expect(sold.text).toContain("Amount: €12.34");
    const placed = renderBuyerOrderPlaced({ ...facts, paymentDeadline: "2026-11-20T12:00:00.000Z" });
    expect(placed.subject).toBe("Order placed: Vintage denim jacket — Thingery");
    expect(placed.text).toContain("Complete payment by 20 Nov 2026, 12:00 UTC");
    expect(placed.text).not.toContain("Pay here");
    expect(placed.text).not.toContain("2026-11-20T");
    const delivered = renderBuyerOrderDelivered({ ...facts, disputeWindowHours: 48 });
    expect(delivered.text).toContain("open a dispute within 48 hours");
    const shipped = renderBuyerItemShipped({ ...facts, carrier: "DHL", trackingCode: "TRACK123" });
    expect(shipped.text).toContain("Tracking code: TRACK123");
  });

  it("raw codes never reach the body: reasons, outcomes and statuses translate (THI-1585)", () => {
    const cancelled = renderBuyerOrderCancelled({ ...facts, reason: "payment_deadline_passed" });
    expect(cancelled.text).toContain("Reason: The payment deadline passed");
    expect(cancelled.text).not.toContain("payment_deadline_passed");
    // The refund-outro decision stays on the RAW code; the display text is
    // the translation.
    const buyerRefund = renderBuyerOrderCancelled({ ...facts, orderStatus: "refunding", reason: "you_requested_refund" });
    expect(buyerRefund.text).toContain("Reason: You requested a refund");
    expect(buyerRefund.text).toContain("A refund to your original payment method will follow");
    expect(buyerRefund.text).not.toContain("you_requested_refund");
    const sellerRefund = renderSellerOrderCancelledByBuyer({ ...facts, reason: "buyer_requested_refund" });
    expect(sellerRefund.text).toContain("Reason: The buyer requested a refund");
    expect(sellerRefund.text).toContain("A refund to the buyer will follow automatically");
    // Unknown codes fall back to neutral copy — never the raw code — and do
    // not trip the raw-code refund heuristic.
    const unknown = renderBuyerOrderCancelled({ ...facts, reason: "mystery_code_42" });
    expect(unknown.text).toContain("Reason: Not specified");
    expect(unknown.text).not.toContain("mystery_code_42");
    expect(unknown.text).not.toContain("A refund");
    // Statuses translate; label_issued never renders as a shipping claim.
    const shipped = renderBuyerItemShipped({ ...facts, orderStatus: "label_issued" });
    expect(shipped.text).toContain("Order status: Label issued — awaiting carrier pickup");
    expect(shipped.text).not.toContain("label_issued");
    const unknownStatus = renderSellerItemSold({ ...facts, orderStatus: "status_from_the_future" });
    expect(unknownStatus.text).toContain("Order status: In progress");
    expect(unknownStatus.text).not.toContain("status_from_the_future");
    // Dispute outcomes translate.
    const outcome = renderBuyerDisputeOutcome({ ...facts, outcome: "released_to_seller" });
    expect(outcome.text).toContain("Outcome: Funds released to the seller");
    expect(outcome.text).not.toContain("released_to_seller");
    const sellerOutcome = renderSellerDisputeResolved({ ...facts, outcome: "cancelled" });
    expect(sellerOutcome.text).toContain("Outcome: Refund to the buyer — order cancelled");
  });

  it("deadline renders as readable UTC, deterministic, never raw (THI-1585)", () => {
    const reminder = renderBuyerPaymentDeadlineReminder({ ...facts, paymentDeadline: "2026-11-20T12:00:00.000Z" });
    expect(reminder.text).toContain("Complete payment by 20 Nov 2026, 12:00 UTC");
    expect(reminder.text).not.toContain("2026-11-20T");
    // Unparseable values degrade to date-free copy, never raw output.
    const bad = renderBuyerPaymentDeadlineReminder({ ...facts, paymentDeadline: "not-a-date" });
    expect(bad.text).toContain("Complete payment before the deadline or the order is cancelled automatically.");
    expect(bad.text).not.toContain("not-a-date");
    // Deterministic — no Intl/ICU drift (same standard as formatMoney).
    expect(formatDeadlineUtc("2026-03-05T07:05:00Z")).toBe("5 Mar 2026, 07:05 UTC");
    expect(formatDeadlineUtc("not-a-date")).toBe("");
  });

  it("F6 no-PII: no address or contact fields exist in any rendered body", () => {
    // The template param types admit only title/amount/status/urls/tracking;
    // nothing feeds an address or counterparty contact value in. The
    // assertions below pin that for every key at once.
    const all = [
      renderBuyerOrderPlaced(facts).text + renderBuyerOrderPlaced(facts).html,
      renderBuyerPaymentDeadlineReminder({ ...facts, paymentDeadline: "x" }).text,
      renderBuyerOrderCancelled({ ...facts, reason: "payment_expired" }).text,
      renderBuyerPaymentReceived(facts).text,
      renderBuyerItemShipped(facts).text,
      renderBuyerOrderDelivered({ ...facts, disputeWindowHours: 48 }).text,
      renderBuyerRefundInitiated({ ...facts, reason: "r" }).text,
      renderBuyerRefundConfirmed(facts).text,
      renderBuyerDisputeOutcome({ ...facts, outcome: "refunded" }).text,
      renderSellerOffPlatformOrder(facts).text,
      renderSellerItemSold(facts).text,
      renderSellerOrderCancelledByBuyer({ ...facts, reason: "r" }).text,
      renderSellerDisputeOpened(facts).text,
      renderSellerChargeback(facts).text,
      renderSellerDisputeResolved({ ...facts, outcome: "released" }).text,
      renderSellerPayoutPaid(facts).text,
    ];
    const banned = [
      "shipping_address", "shipping address", "street", "postal", "zip",
      "phone", "tel:", "mailto:", "@example.", "buyer@",
    ];
    for (const [i, body] of all.entries()) {
      for (const marker of banned) {
        expect(body.toLowerCase(), `template #${i} leaked "${marker}"`).not.toContain(marker);
      }
    }
  });

  it("HTML escapes user-controlled item titles (injection-safe)", () => {
    const hostile = renderSellerItemSold({ ...facts, itemTitle: `<script>alert("x")</script> & Co` });
    expect(hostile.html).not.toContain("<script>");
    expect(hostile.html).toContain("&lt;script&gt;");
    expect(hostile.html).toContain("&amp; Co");
    expect(hostile.subject).not.toContain("<script>");
  });

  it("money formatting is deterministic (no Intl/ICU drift)", () => {
    expect(formatMoney(1234, "EUR")).toBe("€12.34");
    expect(formatMoney(5, "USD")).toBe("$0.05");
    expect(formatMoney(99999, "CHF")).toBe("Fr 999.99");
    expect(formatMoney(1000, "SEK")).toBe("SEK 10.00");
    expect(formatMoney(0, "EUR")).toBe("€0.00");
  });

  it("template keys follow {role}.{event}.v1 for every Phase-1 event", () => {
    expect(templateKeyFor("seller.item_sold")).toBe("seller.item_sold.v1");
    for (const key of ORDER_EMAIL_KEYS) {
      expect(key).toMatch(/^(buyer|seller)\.[a-z_]+$/);
      expect(templateKeyFor(key)).toBe(`${key}.v1`);
    }
  });

  it("approved layout: table-based, one hosted logo from the base URL, escaped panel (THI-1586)", () => {
    const sold = renderSellerItemSold(facts);
    // Table-based, inline styles: no flexbox/SVG/web-font loading anywhere.
    expect(sold.html).toContain("<table");
    expect(sold.html).not.toMatch(/display:\s*flex|<svg|@font-face|<link/i);
    // One image: the Thread mark, hosted from the deployment's own base URL
    // (self-hosters never reference thingery.dev) with alt text.
    expect(sold.html.match(/<img /g)).toHaveLength(1);
    expect(sold.html).toContain('src="https://thingery.dev/assets/email-logo.png"');
    expect(sold.html).toContain('alt="Thingery"');
    // White panel carries the facts; mono amount; divider color from the spec.
    expect(sold.html).toContain("Paid — awaiting shipment");
    expect(sold.html).toContain("Martian Mono");
    expect(sold.html).toContain("#D9DAD6");
    // One primary button (yellow, ink text) + secondary links.
    expect(sold.html.match(/border-radius:6px/g)).toHaveLength(2);
    expect(sold.html).toContain(">Open the order</a>");
    expect(sold.html).toContain(">View the item</a>");
    expect(sold.html).toContain(">Browse</a>");
    // Footer: support line + canonical sentence under the 2px ink rule.
    expect(sold.html).toContain("Questions? Reply to this email and it reaches support.");
    expect(sold.html).toContain("border-top:2px solid #14151A");
    // renderOrderEmail passes the deployment base URL through to the logo.
    const viaRegistry = renderOrderEmail(
      "seller.item_sold",
      {
        item_title: facts.itemTitle,
        amount_cents: facts.amountCents,
        currency: facts.currency,
        order_status: facts.orderStatus,
        order_id: "o1",
        item_id: "i1",
      },
      BASE,
    );
    expect(viaRegistry.html).toContain(`src="${BASE}/assets/email-logo.png"`);
  });

  it("every inline style survives HTML parsing: one per tag, never cut by a quote", () => {
    const emails = [
      renderSellerItemSold(facts),
      renderEmailVerification({ verifyUrl: "https://thingery.dev/api/verify-email?token=t", ttlHours: 48 }),
      renderDigest({
        frequency: "weekly",
        count: 2,
        items: [{ eventType: "e", itemTitle: "Pen", url: "https://thingery.dev/item/1" }],
        unsubscribeUrl: "https://thingery.dev/unsubscribe",
      }),
      renderSellerReport({
        week: "2026-W50",
        reportHtml: '<table role="presentation" style="width:100%"><tr><td style="font-size:14px">Q</td></tr></table>',
        textLines: ["Click-outs: 12"],
        dashboardUrl: "https://thingery.dev/account/reports",
      }),
    ];
    for (const { html } of emails) {
      for (const tag of html.match(/<[a-z][^>]*>/g) ?? []) {
        expect(tag.match(/\sstyle="/g)?.length ?? 0).toBeLessThanOrEqual(1);
        // A well-formed tag is nothing but name="value" pairs.
        expect(tag).toMatch(/^<[a-z0-9]+(\s+[a-z:-]+="[^"]*")*\s*\/?>$/);
      }
    }
  });

  it("seller report (THI-3119): fragment passes through verbatim, brand canvas around it, text twin readable", () => {
    const fragment = '<p style="color:#14151A">Report body &amp; numbers — <b>12</b></p>';
    const { subject, text, html } = renderSellerReport({
      week: "2026-W50",
      reportHtml: fragment,
      textLines: ["Queries matched: 34", "Click-outs: 12"],
      dashboardUrl: "https://thingery.dev/account/reports",
    });
    expect(subject).toContain("2026-W50");
    // Trusted slot: the job's fragment lands unescaped (it IS our markup).
    expect(html).toContain(fragment);
    // Brand canvas still applied around it.
    expect(html).toContain("Weekly report");
    expect(html).toContain("Open your dashboard");
    expect(html).toContain('href="https://thingery.dev/account/reports"');
    // Plain-text twin carries the same numbers, never an empty shell.
    expect(text).toContain("Queries matched: 34");
    expect(text).toContain("Full report: https://thingery.dev/account/reports");
    expect(text).toContain(CANONICAL);
  });

  it("seller report via registry (ops.seller_report.v1): payload contract, validation errors dead-letter", () => {
    const payload = {
      week: "2026-W50",
      report_html: "<p style=\"color:#14151A\">body</p>",
      text_lines: ["Click-outs: 12"],
      dashboard_url: "https://thingery.dev/account/reports",
    };
    const viaRegistry = renderOrderEmail("ops.seller_report.v1", payload, BASE);
    expect(viaRegistry.html).toContain("body");
    expect(viaRegistry.subject).toContain("2026-W50");
    // Missing fragment → validation error (outbox sweep dead-letters), never a blank email.
    expect(() => renderOrderEmail("ops.seller_report.v1", { week: "w" }, BASE)).toThrow();
    // Oversized fragment rejected before it reaches the provider.
    expect(() =>
      renderOrderEmail("ops.seller_report.v1", { ...payload, report_html: "x".repeat(513 * 1024) }, BASE),
    ).toThrow();
  });

  it("declares its own dark mode and leaves ink text on yellow", () => {
    const { html } = renderSellerItemSold(facts);
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    const darkCss = html.match(/@media \(prefers-color-scheme:dark\)\{(.*)\}/)?.[1] ?? "";
    const used = [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => (m[1] ?? "").split(" "));
    for (const name of ["th-page", "th-ink", "th-muted", "th-panel", "th-line", "th-rule"]) {
      expect(used).toContain(name);
      expect(darkCss).toContain(`.${name}{`);
    }
    expect(darkCss).not.toContain(".th-normal{");
    expect(html).toMatch(/<a href="[^"]*\/order\/[^"]*" style="[^"]*color:#14151A/);
  });
});

describe("ops.seller_notice.v1 — generic seller ops notice (THI-3342 PR 3)", () => {
  const good = {
    kind: "tier_change_demo",
    title: "Your shop's listing allowance changed",
    text: "An operator updated your shop settings.",
    facts: [
      { label: "Effective", value: "2027-01-01" },
      { label: "Detail", value: "See your shop page for the current allowance" },
    ],
    button: { label: "Open your shop", url: "https://thingery.dev/account" },
  };

  it("happy path: approved layout, escaping intact, text twin carries everything", () => {
    const { subject, text, html } = renderSellerNotice(good);
    expect(subject).toBe("Your shop's listing allowance changed — Thingery");
    expect(html).toContain("Your shop's listing allowance changed");
    expect(html).toContain("An operator updated your shop settings.");
    expect(html).toContain("Effective");
    expect(html).toContain('href="https://thingery.dev/account"');
    expect(html).toContain("Open your shop");
    expect(html).toContain("Notice");
    expect(text).toContain("Effective: 2027-01-01");
    expect(text).toContain("Open your shop: https://thingery.dev/account");
    expect(text).toContain(CANONICAL);
  });

  it("registry wiring: both the stored-with-.v1 and delivery-stripped keys render identically", () => {
    const direct = renderOrderEmail("ops.seller_notice.v1", good, BASE);
    const stripped = renderOrderEmail("ops.seller_notice", good, BASE); // delivery.ts strips .v1
    expect(direct.subject).toBe(stripped.subject);
    expect(direct.html).toBe(stripped.html);
    expect(EMAIL_TEMPLATE_KEYS.opsSellerNotice).toBe("ops.seller_notice.v1");
  });

  it("copy is 100% payload-driven — the renderer adds no topic vocabulary (BC-1)", () => {
    const { subject, text, html } = renderSellerNotice({ kind: "x", title: "Completely arbitrary subject line" });
    expect(subject).toContain("Completely arbitrary subject line");
    expect(html).not.toContain("billing");
    expect(text).not.toContain("billing");
  });

  it("malformed payload variants all throw (sweep dead-letters, never sends broken mail)", () => {
    expect(() => renderSellerNotice({ ...good, kind: "BAD KIND" })).toThrow(/kind/);
    expect(() => renderSellerNotice({ ...good, kind: "" })).toThrow(/kind/);
    expect(() => renderSellerNotice({ title: "no kind" })).toThrow(/kind/);
    expect(() => renderSellerNotice({ kind: "x" })).toThrow(/title/);
    expect(() => renderSellerNotice({ ...good, title: "x".repeat(201) })).toThrow(/title/);
    expect(() => renderSellerNotice({ ...good, text: "" })).toThrow(/text/);
    expect(() => renderSellerNotice({ ...good, text: "x".repeat(1001) })).toThrow(/text/);
    expect(() => renderSellerNotice({ ...good, facts: [] })).toThrow(/facts/);
    expect(() => renderSellerNotice({ ...good, facts: Array.from({ length: 9 }, () => ({ label: "l", value: "v" })) })).toThrow(/facts/);
    expect(() => renderSellerNotice({ ...good, facts: [{ label: "", value: "v" }] })).toThrow(/label/);
    expect(() => renderSellerNotice({ ...good, facts: [{ label: "l", value: "x".repeat(301) }] })).toThrow(/value/);
    expect(() => renderSellerNotice({ ...good, button: { label: "b", url: "http://thingery.dev/x" } })).toThrow(/https/);
    expect(() => renderSellerNotice({ ...good, button: { label: "b", url: "javascript:alert(1)" } })).toThrow(/https/);
    expect(() => renderSellerNotice({ ...good, button: { label: "", url: "https://thingery.dev" } })).toThrow(/label/);
  });

  it("escaping: hostile payload copy cannot inject markup or header breaks", () => {
    const { subject, text, html } = renderSellerNotice({
      kind: "xss_probe",
      title: '<script>alert("x")</script>',
      text: 'try <img src=x onerror="alert(1)">',
      facts: [{ label: "<b>bold</b>", value: "a & b" }],
    });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("a &amp; b");
    // subject is header-safe (subjectSafe strips angle brackets + CR/LF);
    // the text twin is plain text — raw copy is fine there, it renders as text
    expect(subject).not.toContain("<");
    expect(text).toContain('<script>alert("x")</script>');
  });
});

// THI-2294 §S7 (SB-10): the payout copy surfaces select their text by the
// deployment's SELLER_MANUAL_PAYOUTS flag at render time — flag on says the
// money is on the Thingery balance (bank move from the balance page or
// automatically at the holding period); flag off keeps today's wording. Env
// is toggled per test and always restored so the flag-off pins above and in
// other suites stay exact.
describe("SB-10 flag-selected payout copy (render-time selection)", () => {
  const FLAG = "SELLER_MANUAL_PAYOUTS";

  afterEach(() => {
    delete process.env[FLAG];
  });

  it("flag off (default): status text keeps today's wording", () => {
    delete process.env[FLAG];
    expect(orderStatusText("paid_out")).toBe("Seller paid");
    expect(orderStatusText("payout_pending")).toBe("Seller payout scheduled");
    expect(orderStatusText("sold")).toBe("Paid — awaiting shipment");
  });

  it("flag on: the two balance-mode states select the balance wording", () => {
    process.env[FLAG] = "1";
    expect(orderStatusText("paid_out")).toBe("Paid to seller's Thingery balance");
    expect(orderStatusText("payout_pending")).toBe("Transfer to seller's balance pending");
    // Every other state is untouched in both modes.
    expect(orderStatusText("sold")).toBe("Paid — awaiting shipment");
    expect(orderStatusText("delivered")).toBe("Delivered — dispute window open");
  });

  it("flag on: seller.payout_paid email points at the balance page, not the connected account", () => {
    process.env[FLAG] = "1";
    const mail = renderSellerPayoutPaid(facts);
    expect(mail.subject).toBe(`Balance credited: ${facts.itemTitle} — Thingery`);
    expect(mail.text).toContain("on your Thingery balance");
    expect(mail.text).toContain("holding period");
    expect(mail.text).toContain(`${BASE}/account/balance`);
    expect(mail.html).toContain(`${BASE}/account/balance`);
    const everything = `${mail.subject}\n${mail.text}\n${mail.html}`;
    expect(everything).not.toContain("connected account");
    // The registry routes the payout_paid key through the same selection
    // (payload shape like the fan-out stores it).
    const routed = renderOrderEmail(
      "seller.payout_paid",
      {
        item_title: facts.itemTitle,
        amount_cents: facts.amountCents,
        currency: facts.currency,
        order_status: "paid_out",
        order_id: "00000000-0000-0000-0000-000000000001",
        item_id: "00000000-0000-0000-0000-000000000002",
      },
      BASE,
    );
    expect(routed.subject).toBe(mail.subject);
    expect(routed.text).toContain("on your Thingery balance");
  });

  it("flag off: seller.payout_paid email keeps today's payout-sent wording", () => {
    delete process.env[FLAG];
    const mail = renderSellerPayoutPaid(facts);
    expect(mail.subject).toBe(`Payout sent: ${facts.itemTitle} — Thingery`);
    expect(mail.text).toContain("sent to your connected account");
    expect(mail.text).not.toContain("/account/balance");
  });

  it("flag parsing matches the CARD_ONLY_MODE pattern (1/true case-insensitive, junk off)", () => {
    process.env[FLAG] = "TRUE";
    expect(orderStatusText("paid_out")).toBe("Paid to seller's Thingery balance");
    process.env[FLAG] = "yes";
    expect(orderStatusText("paid_out")).toBe("Seller paid");
    process.env[FLAG] = "0";
    expect(orderStatusText("paid_out")).toBe("Seller paid");
  });
});
