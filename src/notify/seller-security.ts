// THI-2294 seller-balance SB-2 (spec rev 6 §S1): payout-security notices
// driven by Stripe `account.updated` (Connect secret, A1) under the manual-
// payouts flag. Four behaviors, all deduped at-most-once per subject via
// ON CONFLICT keys, all riding the webhook event's transaction (commit or
// roll back with the event — a failed attempt never half-writes):
//
//   1. Requirements chase — Stripe asked the account for information
//      (currently_due / currently_pending / deadline) → opalert
//      `requirements:{account_id}:{deadline-or-items-hash}` + seller email
//      linking the Thingery activation page. NEVER auto-submits anything:
//      this module only plans notifications; no Stripe write call exists here.
//   2. Bank-change notice + 72h payout hold — external_accounts added or
//      replaced → security email to BOTH sellers.email and prev_email (N4) +
//      opalert `bank_change:{account_id}:{fingerprint}` + payout_hold_until.
//      First-ever addition is exempt from the hold only when the available
//      balance is 0 at event time (RC1).
//   3. Connected-account email change → security email + opalert
//      `account_email_change:{account_id}:{fingerprint}` (RA3: notices bind
//      to sellers.email, never the connected-account email).
//   4. Shared row writers for the platform email-change path in src/auth.ts
//      (the security.email_change rows the RC3 rate limit counts).
//
// RA4 idempotency: hold writes ride the webhook_events dedupe — a redelivery
// never reprocesses (dedupe hit), and a failed first attempt rolls the hold
// back with the event, so a reprocess re-applies rather than extends a
// running hold. Only non-empty diffs write anything (RA4 second half).
//
// PII discipline (F6): opalert payloads carry ids and status lines only;
// security email payloads carry the addresses and hold timestamps the
// rendered mail itself states — nothing else.

import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type Stripe from "stripe";
import type { OrderFlowConfig } from "../config.js";
import { notifyConfig } from "../config.js";
import { getStripe } from "../stripe.js";
import { planAccountNotification } from "./items.js";
import { planOperatorAlert } from "./operator.js";
import { renderOrderEmail } from "./templates.js";

/** Stable short hash for dedupe keys / fingerprints (PII-free: first 16 hex
 *  of sha256). Used when Stripe gives no native fingerprint (connected-email
 *  changes) and for address-scoped dedupe keys. */
export function fingerprintOf(v: string): string {
  return createHash("sha256").update(v).digest("hex").slice(0, 16);
}

/** Stripe's v1 requirements fields, widened: the spec's "currently_pending"
 *  is Stripe's `pending_verification` on current SDK types (and some payload
 *  generations spell it currently_pending) — accept both. */
type AccountRequirements = Stripe.Account.Requirements & { currently_pending?: string[] | null };

function pendingItems(req: AccountRequirements | undefined): string[] {
  return [...(req?.currently_pending ?? []), ...(req?.pending_verification ?? [])];
}

/** The dedupe subject for a requirements chase (spec key
 *  `requirements:{account_id}:{deadline-or-items-hash}`): Stripe's epoch
 *  deadline when present, else a hash of the sorted requirement items —
 *  stable across redeliveries, distinct when Stripe's ask changes. */
export function requirementsAlertKey(accountId: string, req: AccountRequirements | undefined): string {
  if (req?.current_deadline) return `requirements:${accountId}:${req.current_deadline}`;
  const items = [...(req?.currently_due ?? []), ...pendingItems(req)].sort().join(",");
  return `requirements:${accountId}:${fingerprintOf(items || "empty")}`;
}

/** Minimal external-account shape the diff needs (v1 BankAccount/ExternalAccount). */
export interface ExternalAccountLite {
  id: string;
  /** Stripe's per-account-number fingerprint — the spec's `{fingerprint}`. */
  fingerprint?: string | null;
}

interface PaginatedExternalAccounts {
  data?: Array<{ id?: string; fingerprint?: string | null }>;
}

function externalAccountList(v: unknown): ExternalAccountLite[] {
  const page = v as PaginatedExternalAccounts | null | undefined;
  return (page?.data ?? [])
    .filter((a): a is { id: string; fingerprint?: string | null } => typeof a?.id === "string")
    .map((a) => ({ id: a.id, fingerprint: a.fingerprint ?? null }));
}

/** Pure diff of the external_accounts attribute between an account.updated
 *  event's `previous_attributes.external_accounts` (Stripe documents the
 *  prior value on update events) and the event's account object. `changed`
 *  is false when the event did not touch banks at all (no
 *  previous_attributes entry) or the lists are equal — only a non-empty diff
 *  triggers notice/hold/alert (RA4). The event object carries the first
 *  page (10) of external accounts; adequate for a one-bank marketplace. */
export function diffExternalAccounts(
  prev: unknown,
  next: unknown,
): { added: ExternalAccountLite[]; removed: ExternalAccountLite[]; prevCount: number; changed: boolean } {
  if (prev === undefined) return { added: [], removed: [], prevCount: 0, changed: false };
  const prevList = externalAccountList(prev);
  const nextList = externalAccountList(next);
  const prevIds = new Set(prevList.map((a) => a.id));
  const nextIds = new Set(nextList.map((a) => a.id));
  const added = nextList.filter((a) => !prevIds.has(a.id));
  const removed = prevList.filter((a) => !nextIds.has(a.id));
  return { added, removed, prevCount: prevList.length, changed: added.length > 0 || removed.length > 0 };
}

/** Fingerprint for a bank-change alert ref: Stripe's native account-number
 *  fingerprint of the added bank when available, else a hash of the diff. */
export function bankChangeFingerprint(d: { added: ExternalAccountLite[]; removed: ExternalAccountLite[] }): string {
  const addedFp = d.added.find((a) => a.fingerprint)?.fingerprint;
  if (addedFp) return addedFp;
  return fingerprintOf(JSON.stringify({ added: d.added.map((a) => a.id), removed: d.removed.map((a) => a.id) }));
}

/** Plan one (or two) security email rows for one logical notice. Account-less
 *  outbox rows (notification_id NULL, `security.*` template) — the delivery
 *  sweep exempts them from the account gate and preference classes: security
 *  mail must reach both the current and the previous address even when an
 *  attacker controls the account (N4). `identity` scopes the dedupe key so
 *  one notice writes one row per address and replays dedupe. */
export async function planSecurityEmailRows(
  db: PoolClient,
  p: {
    tos: Array<string | null | undefined>;
    template: string;
    payload: Record<string, unknown>;
    identity: string;
    client?: PoolClient;
  },
): Promise<void> {
  for (const to of p.tos) {
    if (!to) continue;
    const rendered = renderOrderEmail(p.template, p.payload, notifyConfig().publicBaseUrl);
    await db.query(
      `INSERT INTO email_outbox (notification_id, to_email, subject, template, payload, dedupe_key)
       VALUES (NULL, $1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [
        to,
        rendered.subject,
        `${p.template}.v1`,
        JSON.stringify(p.payload),
        `security.${p.identity}:${fingerprintOf(to)}`,
      ],
    );
  }
}

/** 1+2+3 — the seller-security side of the v1 account.updated handler.
 *  Everything here is flag-gated (O5: flag-off deployments byte-identical)
 *  and known-account-guarded (F5: unknown Stripe ids match no seller row).
 *  `now` injectable for tests. */
export async function applyAccountUpdatedSellerSecurity(p: {
  db: PoolClient;
  cfg: OrderFlowConfig;
  event: Stripe.Event;
  account: Stripe.Account;
  now?: Date;
}): Promise<void> {
  if (!p.cfg.sellerManualPayouts) return;
  const seller = (
    await p.db.query<{ id: string; email: string | null; prev_email: string | null }>(
      "SELECT id, email, prev_email FROM sellers WHERE stripe_account_id = $1",
      [p.account.id],
    )
  ).rows[0];
  if (!seller) return; // F5: unknown connected account — nothing to secure

  const now = p.now ?? new Date();
  const prevAttr = p.event.data.previous_attributes as Record<string, unknown> | undefined;

  // --- 1. Requirements chase -------------------------------------------------
  const req = p.account.requirements as AccountRequirements | undefined;
  const due = req?.currently_due ?? [];
  const pending = pendingItems(req);
  if (due.length > 0 || pending.length > 0 || req?.current_deadline) {
    const ref = requirementsAlertKey(p.account.id, req);
    await planOperatorAlert({
      kind: "payout_requirements",
      ref,
      subject: "Payout requirements due — action needed",
      payload: {
        title: "Payout requirements due",
        lines: [
          `account=${p.account.id}`,
          `seller=${seller.id}`,
          `due=[${due.join(",")}] pending=[${pending.join(",")}]`,
          `deadline=${req?.current_deadline ? new Date(req.current_deadline * 1000).toISOString() : "none"}`,
          "seller notified; activation page is the only completion path (no auto-submit)",
        ],
      },
      client: p.db,
    });
    const deadlineIso = req?.current_deadline ? new Date(req.current_deadline * 1000).toISOString() : undefined;
    await planAccountNotification({
      recipientId: seller.id,
      toEmail: seller.email,
      eventType: "seller.payout_requirements",
      role: "seller",
      subject: "Action needed on your payout account — Thingery",
      payload: deadlineIso ? { deadline_iso: deadlineIso } : {},
      dedupeKey: ref,
      client: p.db,
    });
  }

  // --- 2. Bank-change notice + 72h payout hold ------------------------------
  if (prevAttr && "external_accounts" in prevAttr) {
    const diff = diffExternalAccounts(prevAttr.external_accounts, p.account.external_accounts);
    if (diff.changed) {
      // RC1: exempt from the hold only a first-ever ADDITION (no bank on
      // file before — prevCount 0) whose available balance is 0 at event
      // time. Replacements and additions-to-existing banks hold like any
      // mutation. A balance > 0 on a first addition holds too. Notice +
      // opalert fire for every non-empty diff regardless of exemption (F4).
      let holdUntilIso: string | undefined;
      let holdUntil: Date | null = null;
      const holdHours = p.cfg.payout.bankChangeHoldHours;
      if (diff.added.length > 0) {
        let exempt = false;
        if (diff.removed.length === 0 && diff.prevCount === 0) {
          const stripe = getStripe();
          if (!stripe) throw new Error("manual payouts enabled but Stripe is not configured");
          // stripeAccount rides RequestOptions (per-connected-account header).
          const bal = await stripe.balance.retrieve(undefined, { stripeAccount: p.account.id });
          const available = (bal.available ?? []).reduce((s, c) => s + (typeof c?.amount === "number" ? c.amount : 0), 0);
          exempt = available === 0; // RC1: empty balance → nothing to sweep early
        }
        if (!exempt) {
          holdUntil = new Date(now.getTime() + holdHours * 3_600_000);
          holdUntilIso = holdUntil.toISOString();
        }
      }
      if (holdUntil) {
        // RA4: rides the event transaction — see module header.
        await p.db.query("UPDATE sellers SET payout_hold_until = $2 WHERE id = $1", [seller.id, holdUntil]);
      }
      const fp = bankChangeFingerprint(diff);
      await planOperatorAlert({
        kind: "payout_bank_change",
        ref: `bank_change:${p.account.id}:${fp}`,
        subject: "Payout bank change",
        payload: {
          title: "Payout bank change",
          lines: [
            `account=${p.account.id}`,
            `seller=${seller.id}`,
            `added=[${diff.added.map((a) => a.id).join(",")}] removed=[${diff.removed.map((a) => a.id).join(",")}]`,
            `fingerprint=${fp}`,
            holdUntil ? `payout_hold_until=${holdUntil.toISOString()}` : "hold=none (RC1 exempt: first bank, zero balance)",
          ],
        },
        client: p.db,
      });
      await planSecurityEmailRows(p.db, {
        tos: [seller.email, seller.prev_email], // N4: both addresses
        template: "security.bank_change",
        payload: { hold_until_iso: holdUntilIso ?? null },
        identity: `bank_change:${p.account.id}:${fp}`,
        client: p.db,
      });
    }
  }

  // --- 3. Connected-account email change ------------------------------------
  const prevEmail = prevAttr?.email;
  if (typeof prevEmail === "string" && (p.account.email ?? "") !== prevEmail) {
    const newEmail = typeof p.account.email === "string" ? p.account.email : "";
    const fp = fingerprintOf(newEmail);
    await planOperatorAlert({
      kind: "payout_account_email_change",
      ref: `account_email_change:${p.account.id}:${fp}`,
      subject: "Connected-account email change",
      payload: {
        title: "Connected-account email change",
        lines: [
          `account=${p.account.id}`,
          `seller=${seller.id}`,
          `fingerprint=${fp}`,
          "seller security notice sent to the Thingery sign-in address(es) (RA3)",
        ],
      },
      client: p.db,
    });
    await planSecurityEmailRows(p.db, {
      tos: [seller.email, seller.prev_email],
      template: "security.account_email_change",
      payload: {},
      identity: `account_email_change:${p.account.id}:${fp}`,
      client: p.db,
    });
  }
}
