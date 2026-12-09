// Stripe webhook endpoint (spec THI-3 rev 2 §4.3/§5.4/§6.5; PR-6).
//
// Mount BEFORE the global express.json() (index.ts) — signatures are computed
// over raw bytes, so this router consumes express.raw({ application/json,
// 512kb }) itself (F12: the 100kb default would 413 on provider payloads
// and cause retry loops).
//
// Protocol (§5.4, webhook idempotency lens):
//   verify → store → process → mark, in that order:
//   1. constructEvent (timing-safe, 5-min tolerance) — tried against each
//      configured secret in a fixed order (THI-1611 A1): platform endpoint
//      secret STRIPE_WEBHOOK_SECRET, then the 'Connected accounts'-scoped
//      STRIPE_CONNECT_WEBHOOK_SECRET, then the STRIPE_*_PREVIOUS rotation
//      twins (F13). Bad signature, non-JSON body, empty body → 400, never a
//      crash, never a write (F12).
//   2. Insert into webhook_events (source='stripe', external_id UNIQUE,
//      REDACTED payload, F6) — UNIQUE conflict = already seen → 200, no
//      reprocessing (replay-safe).
//   3. Process transactionally: the transition (conditional UPDATE via the
//      PR-2 core), order_events, column sets, and processed_at commit
//      together. Stale-but-valid transitions (late/duplicate/out-of-order)
//      are NOT errors — 200, no state change; the machine is the arbiter.
//   4. Real failures set process_error and return 500 so Stripe retries.
//
// Acceptance criteria (F5): livemode must match the configured key mode;
// checkout sessions must match the order's stored session id AND
// amount+currency; account.updated only for known connected accounts.

import express, { type Request, type Response, type Router } from "express";
import type Stripe from "stripe";
import type { PoolClient } from "pg";
import { pool } from "./db.js";
import { orderFlowConfig, type OrderFlowConfig } from "./config.js";
import { getStripe, createRefundForOrder, isNothingDueRefund, chargeTotalCents, setManualPayoutSchedule, PayoutScheduleNotManualError } from "./stripe.js";
import { planAccountNotification } from "./notify/items.js";
import { planOperatorAlert } from "./notify/operator.js";
import { applyAccountUpdatedSellerSecurity } from "./notify/seller-security.js";
import { applyTransition, IllegalTransitionError, TERMINAL_STATUSES, type OrderRow, type OrderStatus } from "./orders.js";

/** Spec §6.5 acceptance failure (F5): stored + logged, NO state change, 2xx —
 *  retrying a config mismatch would only produce the same rejection. */
export class WebhookRejectError extends Error {}

export function stripeWebhookRouter(cfg: OrderFlowConfig = orderFlowConfig()): Router {
  const router = express.Router();
  router.post(
    "/api/webhooks/stripe",
    express.raw({ type: "application/json", limit: "512kb" }),
    (req, res) => {
      void handleStripeWebhook(req, res, cfg);
    },
  );
  return router;
}

/** THI-1681: Accounts v2 event-destination endpoint. v2 thin notifications
 *  (capability_status_updated — the payout-ready flip for v2 recipient
 *  accounts) arrive ONLY through an event destination; they never hit the
 *  v1 endpoints above. Same raw-body + verify→store→process→mark protocol,
 *  with the SDK's v2 parseEventNotification (its own destination secret)
 *  and the full account fetched via fetchRelatedObject (thin payloads
 *  carry ids only, F6-friendly: we store ids and statuses, never PII). */

// F6 additive extension (THI-3342 PR 2; Security verdict THI-3346 BC-2
// Option A): subscription-billing event types whose ingest payload may carry
// `object_ids` — the related Stripe object ids the billing reconciler fetches
// authoritative state from the API with (webhooks are triggers, never truth;
// the store keeps no metadata/emails/URLs, so the reconciler MUST have these
// ids to resolve anything fail-closed). Deliberately minimal: only relation
// fields whose values are Stripe ids in unexpanded webhook payloads. The
// order-side `checkout.session.completed` object_id (the cs_ id) was always
// stored; these keys add the subscription/customer/invoice handles.
const BILLING_EVENT_ID_FIELDS: Record<string, string[]> = {
  "checkout.session.completed": ["subscription", "customer"],
  "customer.subscription.created": ["customer"],
  "customer.subscription.updated": ["customer", "latest_invoice"],
  "customer.subscription.deleted": ["customer"],
  "invoice.payment_failed": ["customer", "subscription"],
  "invoice.paid": ["customer", "subscription"],
};

/** Id-prefix guard for the object_ids extractor: a value qualifies only if it
 *  is a string that looks like a Stripe id (cs_/cus_/in_/sub_/pi_). This is
 *  what keeps the extension ids-only forever — an expanded object, an email,
 *  or any other free-form value drops to null instead of being stored. */
const STRIPE_ID_PREFIXES = ["cs_", "cus_", "in_", "sub_", "pi_"];

/** THI-3368: clover-API invoice objects (2025-04-30.basil and later) no longer
 *  carry a top-level `subscription` field — the generating subscription now
 *  rides each invoice line as `lines.data[].subscription` (an id or null per
 *  line). Reads ONLY the delivered payload (single-event locality: no
 *  cross-event correlation, no expansion, no API fetch) and returns the one
 *  DISTINCT `sub_`-prefixed id found across the lines; null when zero or when
 *  several distinct subscriptions share the invoice (ambiguous — fail-closed,
 *  never guess which seller a dunning notice belongs to; the billing engine's
 *  invoice_missing_notice_parts alert keeps that case visible). The returned
 *  value passes the same strict `^sub_` guard as every other subscription id,
 *  so this stays structurally incapable of storing anything but an id. */
function subscriptionIdFromInvoiceLines(obj: Record<string, unknown>): string | null {
  const data = (obj.lines as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) return null;
  const ids = new Set<string>();
  for (const line of data) {
    const value = (line as { subscription?: unknown } | null)?.subscription;
    if (typeof value === "string" && value.startsWith("sub_")) ids.add(value);
  }
  if (ids.size !== 1) return null;
  return ids.values().next().value ?? null;
}

export function stripeV2WebhookRouter(cfg: OrderFlowConfig = orderFlowConfig()): Router {
  const router = express.Router();
  router.post(
    "/api/webhooks/stripe-v2",
    express.raw({ type: "application/json", limit: "512kb" }),
    (req, res) => {
      void handleStripeV2Webhook(req, res, cfg);
    },
  );
  return router;
}

async function handleStripeWebhook(req: Request, res: Response, cfg: OrderFlowConfig): Promise<void> {
  // THI-64 V1 fix: this handler is void-mounted, so a rejection escaping the
  // body would be an unhandled rejection — Node >= 15 crashes the whole
  // process (THI-58 class) on any DB fault during a Stripe delivery. One
  // barrier around the entire body: log, best-effort mark, 500 (Stripe
  // redelivers). `ingest failed:` marks the row for sweep rule 6 (PR-8) so a
  // stored-but-unprocessed row is never swallowed by the dedupe path.
  let eventId: string | null = null;
  try {
    await ingestStripeWebhook(req, res, cfg, (id) => (eventId = id));
  } catch (err) {
    console.error("[webhooks:stripe] ingest failed:", (err as Error).message);
    if (eventId) {
      await pool
        .query(
          "UPDATE webhook_events SET process_error = $2 WHERE source = 'stripe' AND external_id = $1 AND processed_at IS NULL",
          [eventId, `ingest failed: ${(err as Error).message}`.slice(0, 500)],
        )
        .catch(() => undefined);
    }
    if (!res.headersSent) res.status(500).json({ error: "processing failed" });
  }
}

async function ingestStripeWebhook(
  req: Request,
  res: Response,
  cfg: OrderFlowConfig,
  onEventId: (id: string) => void,
): Promise<void> {
  if (!cfg.stripeWebhookReady) {
    // Fail-closed 503 stub (F1): key set but webhook secret unset.
    res.status(503).json({ error: "stripe webhook not configured" });
    return;
  }

  // F12: non-JSON content-type, empty body → 400 before anything is written.
  const contentType = String(req.headers["content-type"] ?? "");
  if (!contentType.includes("application/json") || !Buffer.isBuffer(req.body) || req.body.length === 0) {
    res.status(400).json({ error: "expected application/json body" });
    return;
  }

  const stripe = getStripe();
  const signature = req.headers["stripe-signature"];
  if (!stripe || typeof signature !== "string") {
    res.status(400).json({ error: "missing or invalid signature header" });
    return;
  }

  // F13 + THI-1611 A1: connected-account events (account.updated — the only
  // writer of sellers.stripe_onboarded_at) arrive from the 'Connected
  // accounts'-scoped endpoint and carry its signing secret. Try each
  // configured secret in a fixed order — platform current, Connect current,
  // then the two _PREVIOUS rotation twins — every attempt is the SDK's
  // timing-safe constructEvent; the first success wins; all-fail → 400 and
  // nothing is written (F12). An unset Connect secret yields exactly the
  // old single-secret behavior (platform current, then platform previous).
  //
  // THI-1711 secret↔event-class binding (spec
  // docs/specs/webhook-secret-class-binding.md, Security-approved): each
  // secret family may only verify its own event class — platform family ↔
  // platform-class events (top-level `account` unset), Connect family ↔
  // connect-class events (`account` set to a non-empty `acct_…` string).
  // A verified-but-mismatched delivery is a forgery (an HMAC under one key
  // cannot verify under another), so rejection is FINAL: 400, nothing
  // written, never continue-the-loop (same-value misconfigurations fail
  // loud instead of re-widening acceptance to the union of both families).
  const candidateSecrets = (
    [
      ["STRIPE_WEBHOOK_SECRET", cfg.stripeWebhookSecret],
      ["STRIPE_CONNECT_WEBHOOK_SECRET", cfg.stripeConnectWebhookSecret],
      ["STRIPE_WEBHOOK_SECRET_PREVIOUS", cfg.stripeWebhookSecretPrevious],
      ["STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS", cfg.stripeConnectWebhookSecretPrevious],
    ] as Array<[name: string, secret: string | undefined]>
  ).filter((entry): entry is [string, string] => entry[1] !== undefined);

  let event: Stripe.Event | null = null;
  for (const [name, secret] of candidateSecrets) {
    try {
      const candidate = stripe.webhooks.constructEvent(req.body, signature, secret);
      // THI-1711 binding check (spec Design): the payload itself names its
      // class, and only after signature verification is that trustworthy.
      // Strict `acct_` discriminator — non-`acct_` strings are NOT
      // connect-class (fail-closed format allowlisting; Security decision).
      const connectScoped = typeof candidate.account === "string" && candidate.account.startsWith("acct_");
      const connectFamily = name.startsWith("STRIPE_CONNECT_");
      if (connectScoped !== connectFamily) {
        // Final reject: no store, no onEventId (F12 ordering preserved) —
        // class-violating deliveries cannot pre-burn dedupe keys.
        console.error(
          `[webhooks:stripe] class violation: ${name} verified a ${connectScoped ? "connect" : "platform"}-scoped event ${candidate.type}`,
        );
        res.status(400).json({ error: "signature verification failed" });
        return;
      }
      event = candidate;
      if (name.endsWith("_PREVIOUS")) {
        console.warn(`[webhooks:stripe] verified with ${name} — finish the rotation`);
      }
      break;
    } catch {
      /* try the next configured secret; all-fail → 400 below */
    }
  }

  if (!event) {
    res.status(400).json({ error: "signature verification failed" });
    return;
  }

  // F6: REDACT at ingest — event id, type, mode, and the object ids handlers
  // need. customer_details, addresses, names never touch the store.
  // THI-1711: account_scope records the accepted class (additive key, no
  // schema change) — observability of what the binding let through.
  onEventId(event.id);
  const payload: Record<string, unknown> = {
    id: event.id,
    type: event.type,
    livemode: event.livemode,
    object_id: (event.data.object as { id?: string }).id ?? null,
    object_type: event.data.object.object,
    account_scope:
      typeof event.account === "string" && event.account.startsWith("acct_") ? "connect" : "platform",
  };

  // F6 additive extension (THI-3342 PR 2; Security verdict THI-3346 BC-2
  // Option A): for an explicit allowlist of subscription-billing event types,
  // ALSO store the related object ids the billing reconciler needs to fetch
  // authoritative state from the Stripe API — the ingest store keeps no
  // metadata, no emails, no hosted_invoice_url, nothing free-form. Ids only,
  // and only ids matching the known Stripe id prefixes: anything else (an
  // expanded object, a changed field type) is dropped to null by the strict
  // extractor, so this can never widen into PII storage. Non-allowlisted
  // types keep the exact pre-existing payload key set (pinned by tests).
  const idFields = BILLING_EVENT_ID_FIELDS[event.type];
  if (idFields) {
    const obj = event.data.object as unknown as Record<string, unknown>;
    const objectIds: Record<string, string | null> = {};
    for (const field of idFields) {
      const value = obj[field];
      objectIds[field] = typeof value === "string" && STRIPE_ID_PREFIXES.some((p) => value.startsWith(p))
        ? value
        : null;
    }
    // THI-3368: clover-API invoices deliver no top-level `subscription`, so
    // the direct read above lands null — derive the id from the delivered
    // lines instead. Only when null: a legacy payload's top-level id keeps
    // precedence (backward compat), and the helper re-applies the `sub_`
    // prefix guard on everything it returns.
    if (event.type === "invoice.payment_failed" && objectIds.subscription === null) {
      objectIds.subscription = subscriptionIdFromInvoiceLines(obj);
    }
    payload.object_ids = objectIds;
  }

  // F5 acceptance: a test-mode event must never touch live orders (§6.7).
  if (event.livemode !== (cfg.stripeMode === "live")) {
    await pool.query(
      `INSERT INTO webhook_events (source, external_id, payload, process_error)
       VALUES ('stripe', $1, $2::jsonb, $3) ON CONFLICT (source, external_id) DO NOTHING`,
      [event.id, JSON.stringify(payload), "rejected: livemode mismatch"],
    );
    res.status(200).json({ received: true, rejected: "livemode mismatch" });
    return;
  }

  // Verify → store: UNIQUE conflict means already seen → 200, no reprocessing.
  const stored = await pool.query<{ id: string }>(
    `INSERT INTO webhook_events (source, external_id, payload)
     VALUES ('stripe', $1, $2::jsonb) ON CONFLICT (source, external_id) DO NOTHING RETURNING id`,
    [event.id, JSON.stringify(payload)],
  );
  const storedId = stored.rows[0]?.id;
  if (!storedId) {
    res.status(200).json({ received: true, duplicate: true });
    return;
  }

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    try {
      await processStripeEvent(event, db, cfg);
      await db.query("UPDATE webhook_events SET processed_at = now() WHERE id = $1", [storedId]);
      await db.query("COMMIT");
      res.status(200).json({ received: true });
    } catch (err) {
      if (err instanceof IllegalTransitionError) {
        // Stale-but-valid (§5.4 rule 4): late or out-of-order — not an error.
        await db.query("UPDATE webhook_events SET processed_at = now(), process_error = $2 WHERE id = $1", [
          storedId,
          `stale: ${err.message}`.slice(0, 500),
        ]);
        await db.query("COMMIT");
        res.status(200).json({ received: true, stale: true });
        return;
      }
      if (err instanceof WebhookRejectError) {
        await db.query("UPDATE webhook_events SET processed_at = now(), process_error = $2 WHERE id = $1", [
          storedId,
          `rejected: ${err.message}`.slice(0, 500),
        ]);
        await db.query("COMMIT");
        res.status(200).json({ received: true, rejected: err.message });
        return;
      }
      throw err;
    }
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    // Retry-safe: record the failure so sweep rule 6 can reprocess (PR-8);
    // 500 tells Stripe to redeliver.
    await pool
      .query("UPDATE webhook_events SET process_error = $2 WHERE id = $1", [storedId, (err as Error).message.slice(0, 500)])
      .catch(() => undefined);
    res.status(500).json({ error: "processing failed" });
  } finally {
    db.release();
  }
}

// ---------------------------------------------------------------------------
// Accounts v2 event destination (THI-1681)

/** Shared onboarding-flip writer for BOTH account generations: the v1
 *  account.updated handler and the v2 capability_status_updated handler.
 *  Active → NULL→set flip (one badge per Stripe account, idempotent under
 *  redelivery, THI-780 PR 3); not-active → reset (re-off). F5 known-account
 *  guard is inherent: unknown ids match no rows.
 *  THI-1625 B-1: additionally persists the connected account's payout
 *  country (ISO 3166-1 alpha-2, `account.country`) for the D4 allowlist
 *  gate. Same known-account WHERE as the flip; idempotent under redelivery;
 *  never cleared — an account's country is stable data, unlike the
 *  capability flip. Absent/NULL keeps the stored value (legacy accounts
 *  stay NULL until Stripe delivers their next account event).
 *  THI-2294 F3 flip gate (spec rev 6, manual payouts flag): before setting
 *  stripe_onboarded_at, assert the account's balance_settings payout
 *  schedule is `manual`; if not, attempt EXACTLY ONE repair (set manual);
 *  if that fails the account does not become payout-ready (no flip) and a
 *  deduped `schedule_not_manual:{account_id}` opalert fires. This closes
 *  SB-1's carried crash-window (account-id stored before the schedule was
 *  set) at the flip itself, for BOTH event generations — the shared writer
 *  is the one structural place to assert it. Flag-off deployments skip the
 *  gate entirely (O5: byte-identical). Transient Stripe errors on the
 *  assert throw (500 → rule-6 reprocess); only a definitive
 *  PayoutScheduleNotManualError fails the flip closed. */
async function flipSellerOnboarding(
  db: PoolClient,
  accountId: string,
  active: boolean,
  country?: string | null,
  cfg?: OrderFlowConfig,
): Promise<void> {
  if (country) {
    await db.query(
      "UPDATE sellers SET stripe_account_country = $2 WHERE stripe_account_id = $1",
      [accountId, country],
    );
  }
  if (!active) {
    await db.query(
      "UPDATE sellers SET stripe_onboarded_at = NULL WHERE stripe_account_id = $1",
      [accountId],
    );
    return;
  }
  if (cfg?.sellerManualPayouts) {
    const stripe = getStripe();
    if (!stripe) throw new Error("manual payouts enabled but Stripe is not configured");
    const settings = await stripe.balanceSettings.retrieve(undefined, { stripeAccount: accountId });
    if ((settings.payments?.payouts?.schedule?.interval ?? null) !== "manual") {
      try {
        await setManualPayoutSchedule(accountId, stripe); // the ONE repair attempt
      } catch (err) {
        if (err instanceof PayoutScheduleNotManualError) {
          // Fail-closed: no payout-ready flip. Deduped opalert — one row
          // per account, ever, however often Stripe re-asks.
          await planOperatorAlert({
            kind: "payout_schedule_not_manual",
            ref: `schedule_not_manual:${accountId}`,
            subject: "Payout schedule not manual after repair",
            payload: {
              title: "Payout schedule not manual after repair",
              lines: [
                `account=${accountId}`,
                "transfers=active but balance_settings payout schedule is not manual",
                "one repair attempt failed; account NOT payout-ready (no stripe_onboarded_at)",
                "check the Stripe dashboard balance_settings before manual intervention",
              ],
            },
            client: db,
          });
          return;
        }
        throw err; // transient — retryable via rule 6
      }
    }
  }
  const flipped = await db.query<{ id: string; email: string | null }>(
    `UPDATE sellers SET stripe_onboarded_at = $2
      WHERE stripe_account_id = $1 AND $2::timestamptz IS NOT NULL AND stripe_onboarded_at IS NULL
      RETURNING id, email`,
    [accountId, active ? new Date() : null],
  );
  if (flipped.rows[0]) {
    await planAccountNotification({
      recipientId: flipped.rows[0].id,
      toEmail: flipped.rows[0].email,
      eventType: "seller.payouts_enabled",
      role: "seller",
      subject: "Payouts enabled — Thingery",
      payload: {},
      dedupeKey: `payouts_enabled:${accountId}`,
      client: db,
    });
  }
}

async function handleStripeV2Webhook(req: Request, res: Response, cfg: OrderFlowConfig): Promise<void> {
  // Same void-mount barrier as the v1 handler (THI-64): log, best-effort
  // mark, 500 — Stripe redelivers.
  let eventId: string | null = null;
  try {
    await ingestStripeV2Webhook(req, res, cfg, (id) => (eventId = id));
  } catch (err) {
    console.error("[webhooks:stripe-v2] ingest failed:", (err as Error).message);
    if (eventId) {
      await pool
        .query(
          "UPDATE webhook_events SET process_error = $2 WHERE source = 'stripe' AND external_id = $1 AND processed_at IS NULL",
          [eventId, `ingest failed: ${(err as Error).message}`.slice(0, 500)],
        )
        .catch(() => undefined);
    }
    if (!res.headersSent) res.status(500).json({ error: "processing failed" });
  }
}

async function ingestStripeV2Webhook(
  req: Request,
  res: Response,
  cfg: OrderFlowConfig,
  onEventId: (id: string) => void,
): Promise<void> {
  if (!cfg.stripePaymentsEnabled || !cfg.stripeEventDestinationSecret) {
    // Fail-closed 503 stub (F1 posture): key or destination secret unset.
    res.status(503).json({ error: "stripe v2 webhook not configured" });
    return;
  }

  // F12: non-JSON content-type, empty body → 400 before anything is written.
  const contentType = String(req.headers["content-type"] ?? "");
  if (!contentType.includes("application/json") || !Buffer.isBuffer(req.body) || req.body.length === 0) {
    res.status(400).json({ error: "expected application/json body" });
    return;
  }

  const stripe = getStripe();
  const signature = req.headers["stripe-signature"];
  if (!stripe || typeof signature !== "string") {
    res.status(400).json({ error: "missing or invalid signature header" });
    return;
  }

  // F13 pattern: the destination's current secret, then the rotation twin —
  // every attempt is the SDK's timing-safe v2 parseEventNotification; the
  // first success wins; all-fail → 400 and nothing is written (F12).
  const candidateSecrets = (
    [
      ["STRIPE_EVENT_DESTINATION_SECRET", cfg.stripeEventDestinationSecret],
      ["STRIPE_EVENT_DESTINATION_SECRET_PREVIOUS", cfg.stripeEventDestinationSecretPrevious],
    ] as Array<[name: string, secret: string | undefined]>
  ).filter((entry): entry is [string, string] => entry[1] !== undefined);

  let notif: Stripe.V2.Core.EventNotification | null = null;
  for (const [name, secret] of candidateSecrets) {
    try {
      notif = stripe.parseEventNotification(req.body, signature, secret);
      if (name.endsWith("_PREVIOUS")) {
        console.warn(`[webhooks:stripe-v2] verified with ${name} — finish the rotation`);
      }
      break;
    } catch {
      /* try the next configured secret; all-fail → 400 below */
    }
  }

  if (!notif) {
    res.status(400).json({ error: "signature verification failed" });
    return;
  }

  // F6 REDACT at ingest: ids, type, mode only. Thin v2 notifications carry
  // no PII to begin with; we never store more than ids and statuses.
  const externalId = `v2:${notif.id}`; // distinct namespace from v1 evt_ ids
  onEventId(externalId);
  // related_object sits on the notification payload for v2 events; some v1
  // variants of the union omit it — read it defensively.
  const relatedObject = (
    notif as { related_object?: { id?: string; type?: string } | null }
  ).related_object;
  const payload = {
    id: notif.id,
    type: notif.type,
    livemode: notif.livemode,
    object_id: relatedObject?.id ?? null,
    object_type: relatedObject?.type ?? null,
  };

  // F5 acceptance: a test-mode event must never touch live rows (§6.7).
  if (notif.livemode !== (cfg.stripeMode === "live")) {
    await pool.query(
      `INSERT INTO webhook_events (source, external_id, payload, process_error)
       VALUES ('stripe', $1, $2::jsonb, $3) ON CONFLICT (source, external_id) DO NOTHING`,
      [externalId, JSON.stringify(payload), "rejected: livemode mismatch"],
    );
    res.status(200).json({ received: true, rejected: "livemode mismatch" });
    return;
  }

  // Verify → store: UNIQUE conflict means already seen → 200, no reprocessing.
  const stored = await pool.query<{ id: string }>(
    `INSERT INTO webhook_events (source, external_id, payload)
     VALUES ('stripe', $1, $2::jsonb) ON CONFLICT (source, external_id) DO NOTHING RETURNING id`,
    [externalId, JSON.stringify(payload)],
  );
  const storedId = stored.rows[0]?.id;
  if (!storedId) {
    res.status(200).json({ received: true, duplicate: true });
    return;
  }

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    try {
      await processStripeV2Notification(notif, db, cfg);
      await db.query("UPDATE webhook_events SET processed_at = now() WHERE id = $1", [storedId]);
      await db.query("COMMIT");
      res.status(200).json({ received: true });
    } catch (err) {
      if (err instanceof WebhookRejectError) {
        await db.query("UPDATE webhook_events SET processed_at = now(), process_error = $2 WHERE id = $1", [
          storedId,
          `rejected: ${err.message}`.slice(0, 500),
        ]);
        await db.query("COMMIT");
        res.status(200).json({ received: true, rejected: err.message });
        return;
      }
      throw err;
    }
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    // Retry-safe: record the failure so sweep rule 6 can reprocess; 500
    // tells Stripe to redeliver.
    await pool
      .query("UPDATE webhook_events SET process_error = $2 WHERE id = $1", [storedId, (err as Error).message.slice(0, 500)])
      .catch(() => undefined);
    res.status(500).json({ error: "processing failed" });
  } finally {
    db.release();
  }
}

/** v2 thin notifications: the delivery proves the event happened; the
 *  fetchRelatedObject round-trip is the source of truth. Only the recipient
 *  capability event matters here — stripe_balance.stripe_transfers reaching
 *  `active` is exactly "the seller can receive payouts" (mirror of the v1
 *  capabilities.transfers check). */
/** Exported for sweep rule 6's v2-aware reprocessor (THI-1698): a stranded
 *  notification is rebuilt from its stored REDACTED payload and re-run
 *  through this exact handler so verify→dedupe semantics cannot drift. */
export async function processStripeV2Notification(
  notif: Stripe.V2.Core.EventNotification,
  db: PoolClient,
  cfg?: OrderFlowConfig,
): Promise<void> {
  if (notif.type !== "v2.core.account[configuration.recipient].capability_status_updated") return;
  const account = (await notif.fetchRelatedObject()) as
    | {
        id?: string;
        country?: string;
        configuration?: {
          recipient?: {
            capabilities?: { stripe_balance?: { stripe_transfers?: { status?: string } } };
          };
        };
      }
    | null;
  if (!account?.id) throw new WebhookRejectError("capability event without a related account");
  const active =
    account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status === "active";
  await flipSellerOnboarding(db, account.id, active, account.country, cfg);
}

// ---------------------------------------------------------------------------
// Event handlers

async function orderBySession(db: PoolClient, sessionId: string): Promise<OrderRow | undefined> {
  const { rows } = await db.query<OrderRow>("SELECT * FROM orders WHERE checkout_session_id = $1", [sessionId]);
  return rows[0];
}

async function orderByPaymentIntent(db: PoolClient, paymentIntentId: string): Promise<OrderRow | undefined> {
  const { rows } = await db.query<OrderRow>("SELECT * FROM orders WHERE payment_intent_id = $1", [paymentIntentId]);
  return rows[0];
}

/**
 * checkout.session.completed / payment_intent.succeeded: pending → sold (#2).
 * On a cancelled order this is NEVER a no-op (F2): full auto-refund under
 * refund:{order_id} idempotency + an unexpected_payment operator alert.
 */
async function handlePaymentSuccess(db: PoolClient, event: Stripe.Event, cfg: OrderFlowConfig, session?: Stripe.Checkout.Session): Promise<void> {
  const paymentIntentId =
    session?.payment_intent ?? ((event.data.object as Stripe.PaymentIntent).id as string | undefined);
  if (!paymentIntentId) return;

  let order = session ? await orderBySession(db, session.id) : undefined;
  if (!order && paymentIntentId) order = await orderByPaymentIntent(db, String(paymentIntentId));
  if (!order) return; // not our session — stored, logged, nothing to do

  if (session) {
    // F5 defense in depth: the session must match the order's stored
    // checkout_session_id (checked by resolution) AND the amount+currency.
    // chargeTotalCents (§3): flat orders price+shipping, quote-mode orders
    // price+label — the exact figure the Checkout lines were built from.
    const sessionAmount = (session as unknown as { amount_total?: number }).amount_total;
    const sessionCurrency = (session as unknown as { currency?: string }).currency;
    if (sessionAmount !== chargeTotalCents(order) || sessionCurrency !== order.currency.toLowerCase()) {
      throw new WebhookRejectError(
        `session amount/currency mismatch: expected ${chargeTotalCents(order)} ${order.currency}, got ${sessionAmount} ${sessionCurrency}`,
      );
    }
  }

  if (order.status === "pending") {
    await applyTransition({
      orderId: order.id,
      trigger: "stripe_payment",
      actor: { type: "stripe", id: event.id },
      reason: `paid (${event.type})`,
      sets: { payment_intent_id: String(paymentIntentId) },
      client: db,
    });
    return;
  }

  if (order.status === "cancelled" && !order.refund_id) {
    // F2: late payment on a cancelled order — refund, never strand money.
    // §6 policy include_label: this order was cancelled from `pending` —
    // no label can have been bought, so the full charge (label line
    // included) goes back to the buyer.
    const stripe = getStripe();
    if (!stripe) throw new Error("stripe unavailable for unexpected-payment refund");
    const refund = await createRefundForOrder(order, String(paymentIntentId), stripe, "include_label");
    // B1 (THI-1013): a nothing-due remainder (another site already returned
    // the full charge) settles with no new refund — the event records the
    // outcome; writing a null refund_id onto the row would be a no-op anyway.
    const nothingDue = isNothingDueRefund(refund);
    if (refund.id) {
      await db.query("UPDATE orders SET refund_id = $2 WHERE id = $1", [order.id, refund.id]);
    }
    await db.query(
      `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
       VALUES ($1, 'unexpected_payment', 'stripe', $2, 'auto-refund on cancelled order', $3::jsonb)`,
      [order.id, event.id, JSON.stringify({ refund_id: refund.id, nothing_due: nothingDue })],
    );
    console.error(
      nothingDue
        ? `[webhooks:stripe] operator alert: unexpected payment on cancelled order ${order.id} — nothing due (charge already returned), no new refund`
        : `[webhooks:stripe] operator alert: unexpected payment on cancelled order ${order.id} — auto-refunded ${refund.id}`,
    );
    return;
  }

  // sold (replay across types), refunding, disputed… — the machine already
  // recorded the state; nothing to do.
}

// Exported for sweep rule 6 reprocessing (§4.5): re-fetches the event by id
// from the Stripe API (the stored payload is redacted, F6) and re-applies it.
export async function processStripeEvent(event: Stripe.Event, db: PoolClient, cfg: OrderFlowConfig): Promise<void> {
  // F5 defense-in-depth (THI-1694 R2): the ingest livemode gate (§6.7) runs
  // only on delivery — sweep rule 6 re-fetches stored events by id and lands
  // here directly, bypassing it, so a mismatched-mode event must be refused
  // here too. Same 'rejected: livemode mismatch' semantics as ingest: the
  // route marks the row rejected (final, 200) via WebhookRejectError, and
  // rule 6's rejected:% final filter retires its own attempt-tagged rows.
  if (event.livemode !== (cfg.stripeMode === "live")) {
    throw new WebhookRejectError("livemode mismatch");
  }
  // SDK v23's event union predates/omits some transfer event names — the
  // spec names transfer.paid; Stripe's API emits transfer.created/updated
  // when funds land. All three map to #20; the transition is the arbiter.
  const type = event.type as string;
  const object = event.data.object as unknown as Record<string, unknown>;
  switch (type) {
    case "checkout.session.completed": {
      const session = event.data.object as unknown as Stripe.Checkout.Session;
      // THI-3342 PR 2: subscription-mode sessions (the billing tier flow) are
      // not order money — the billing reconciler owns them via its own
      // Stripe-API fetch keyed on the stored object ids. Skip cleanly here:
      // stored + acknowledged with no process_error noise, the order handler
      // never sees them. (Today it would also no-op — subscription sessions
      // carry no payment_intent — but the skip is explicit, pinned by test,
      // and future-proof against handler drift.)
      if (session.mode !== undefined && session.mode !== "payment") return;
      if (session.payment_status !== "paid") return; // F5: processing ≠ paid
      await handlePaymentSuccess(db, event, cfg, session);
      return;
    }
    case "payment_intent.succeeded": {
      await handlePaymentSuccess(db, event, cfg);
      return;
    }
    case "charge.refunded": {
      // The event object is the Charge; the Refund rides in charge.refunds.
      const charge = object as unknown as Stripe.Charge & { refunds?: { data?: Array<{ id?: string }> } };
      const refundId = charge.refunds?.data?.[0]?.id ?? null;
      const paymentIntentId = (charge.payment_intent as string | null) ?? null;
      const { rows } = await db.query<OrderRow>(
        "SELECT * FROM orders WHERE refund_id = $1 OR payment_intent_id = $2",
        [refundId, paymentIntentId],
      );
      const order = rows[0];
      if (!order) return;
      await applyTransition({
        orderId: order.id,
        trigger: "refund_confirmed",
        actor: { type: "stripe", id: event.id },
        ...(order.refund_id || !refundId ? {} : { sets: { refund_id: refundId } }),
        client: db,
      });
      return;
    }
    case "transfer.paid":
    case "transfer.created":
    case "transfer.updated": {
      // A6 verified (THI-1624): at the pinned API version (2026-09-30.endive,
      // OpenAPI v2526) transfer.paid is NOT in the webhook_endpoints
      // enabled_events enum — no longer a subscribable event type. The
      // runbook (§5.3) no longer names it; this alias stays as a defensive
      // case so a legacy-subscribed delivery is never silently dropped
      // (webhook-idempotency lens). transfer.created/updated are the
      // payout-landed signal; the transition is the arbiter.
      const transfer = object as unknown as Stripe.Transfer;
      const { rows } = await db.query<OrderRow>("SELECT * FROM orders WHERE transfer_id = $1", [transfer.id]);
      if (!rows[0]) return;
      await applyTransition({
        orderId: rows[0].id,
        trigger: "transfer_paid",
        actor: { type: "stripe", id: event.id },
        client: db,
      });
      return;
    }
    case "transfer.reversed": {
      // A6 (THI-1624): A3/A4's SUCCESS signal — the platform clawed the
      // transfer back. No order transition applies (the refund/dispute path
      // already settled the order state); this is the durable reconciliation
      // marker: an order_events.transfer_reversed row tells the A4 retry
      // arm the reversal completed (stops duplicate reversal attempts) and
      // closes the tracked debt. Replay-safe: webhook_events UNIQUE + the
      // surrounding transaction (one row per reversal event, ever).
      // Partial reversals arrive as transfer.updated, never this event —
      // Stripe fires transfer.reversed only on FULL reversal.
      const reversed = object as unknown as Stripe.Transfer & { amount_reversed?: number };
      const { rows } = await db.query<OrderRow>("SELECT * FROM orders WHERE transfer_id = $1", [reversed.id]);
      if (!rows[0]) return; // unknown transfer — stored, logged, nothing to do
      await db.query(
        `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
         VALUES ($1, 'transfer_reversed', 'stripe', $2, $3, $4::jsonb)`,
        [
          rows[0].id,
          event.id,
          `transfer ${reversed.id} fully reversed`,
          JSON.stringify({
            transfer_id: reversed.id,
            amount: reversed.amount ?? null,
            amount_reversed: reversed.amount_reversed ?? null,
            currency: reversed.currency ?? null,
          }),
        ],
      );
      console.error(
        `[webhooks:stripe] operator signal: transfer ${reversed.id} reversed on order ${rows[0].id} — reversal debt closed`,
      );
      return;
    }
    case "payout.failed": {
      // A6 (THI-1624): a stuck seller payout must be visible, not silent.
      // The payout is the seller-side leg (transfers already landed in the
      // seller's Stripe balance; orders are paid_out — no order transition
      // applies). Minimum durable handling per spec: console.error floor +
      // deduped operator alert (opalert:payout_failed:{payout id} —
      // at-most-once per payout across redeliveries and reprocessing).
      // Connected-account event: arrives via the Connect-scoped endpoint
      // (A1, THI-1619); an account id of null means the PLATFORM's own
      // payout failed — alert either way, money-path visibility wins.
      const payout = object as unknown as {
        id?: string;
        amount?: number;
        currency?: string;
        failure_code?: string;
        failure_message?: string | null;
      };
      if (!payout.id) return;
      const accountId = event.account ?? null;
      let sellerId: string | null = null;
      if (accountId) {
        const s = await db.query<{ id: string }>("SELECT id FROM sellers WHERE stripe_account_id = $1", [accountId]);
        sellerId = s.rows[0]?.id ?? null;
      }
      const failure = [payout.failure_code ?? "unknown", payout.failure_message ?? ""].join(" ").trim();
      console.error(
        `[webhooks:stripe] operator alert: payout.failed ${payout.id} (account ${accountId ?? "platform"}) — ${failure}`,
      );
      // Rides the webhook transaction: the alert row commits iff the event
      // commits; an alert failure never breaks the handler (planAccountless
      // swallow rules).
      await planOperatorAlert({
        kind: "payout_failed",
        ref: `payout_failed:${payout.id}`,
        subject: `Seller payout failed: ${payout.id} — Thingery`,
        payload: {
          title: `Payout ${payout.id} failed${sellerId ? ` (seller ${sellerId})` : ""}`,
          lines: [
            `Payout: ${payout.id}`,
            `Account: ${accountId ?? "platform"}`,
            ...(sellerId ? [`Seller: ${sellerId}`] : []),
            `Amount: ${payout.amount ?? "?"} ${(payout.currency ?? "").toUpperCase()}`.trim(),
            `Failure: ${failure}`,
            "Action: seller must fix payout details in their Stripe dashboard (funds stay in their Stripe balance); reconcile via Stripe API once resolved",
          ],
        },
        client: db,
      });
      return;
    }
    case "payout.paid": {
      // THI-2294 §S4 (SB-6): the seller-side bank transfer completed — tell
      // the seller ("your bank transfer completed", at-most-once per payout
      // via `payout_paid:{payout_id}` riding the webhook_events dedupe).
      // A6 posture: the orders are already paid_out and no order transition
      // applies — no order-row writes. Flag-gated (O5): this notification is
      // a §S4 behavior; flag-off deployments keep byte-identical handling
      // (falls through to the unknown-case default).
      if (!cfg.sellerManualPayouts) return;
      const paid = object as unknown as {
        id?: string;
        amount?: number;
        currency?: string;
        arrival_date?: number;
      };
      if (!paid.id) return;
      const paidAccountId = event.account ?? null;
      if (!paidAccountId) return; // platform payout — no seller to notify
      const seller = await db.query<{ id: string; email: string | null }>(
        "SELECT id, email FROM sellers WHERE stripe_account_id = $1",
        [paidAccountId],
      );
      const sellerId = seller.rows[0]?.id;
      if (!sellerId || !seller.rows[0].email) {
        console.info(`[webhooks:stripe] payout.paid ${paid.id}: no seller match for ${paidAccountId} — nothing to notify`);
        return;
      }
      await planAccountNotification({
        recipientId: sellerId,
        toEmail: seller.rows[0].email,
        eventType: "seller.payout_bank_paid",
        role: "seller",
        subject: "Your bank transfer completed — Thingery",
        payload: {
          payout_id: paid.id,
          amount: paid.amount ?? null,
          currency: paid.currency ?? null,
        },
        dedupeKey: `payout_paid:${paid.id}`,
        client: db,
      });
      return;
    }
    case "account.updated": {
      const account = object as unknown as Stripe.Account & { capabilities?: { transfers?: string } };
      // F5: known connected accounts only — unknown ids change nothing.
      // THI-780 PR 3: badge the seller exactly once per Stripe account on the
      // NULL→set flip (plan §5): re-off cycles never re-badge, and the
      // notification is idempotent under webhook redelivery. The F3 flip
      // gate (manual payouts flag) lives inside the shared writer.
      await flipSellerOnboarding(db, account.id, account.capabilities?.transfers === "active", account.country, cfg);
      // THI-2294 SB-2: requirements chase + bank-change notice/hold +
      // connected-email change — flag-gated inside (O5), riding this event's
      // transaction (commit or roll back with the event).
      await applyAccountUpdatedSellerSecurity({ db, cfg, event, account });
      return;
    }
    case "charge.dispute.created": {
      const dispute = object as unknown as Stripe.Dispute;
      const { rows } = await db.query<OrderRow>(
        "SELECT * FROM orders WHERE payment_intent_id = $1",
        [dispute.payment_intent as string | null],
      );
      const order = rows[0];
      if (!order) return;
      // A3 (THI-1611 §A3): on a terminal order #22 has no legal transition —
      // but the event must never drop silently: durable record + operator
      // alert + transfer recovery attempt (handleTerminalOrderDispute).
      if (TERMINAL_STATUSES.includes(order.status)) {
        await handleTerminalOrderDispute(db, order, dispute, event, "created");
        return;
      }
      await applyTransition({
        orderId: order.id,
        trigger: "chargeback",
        actor: { type: "stripe", id: event.id },
        reason: `dispute ${dispute.id} (${dispute.reason ?? "unspecified"})`,
        client: db,
      });
      return;
    }
    case "charge.dispute.closed": {
      const dispute = object as unknown as Stripe.Dispute;
      const { rows } = await db.query<OrderRow>(
        "SELECT * FROM orders WHERE payment_intent_id = $1",
        [dispute.payment_intent as string | null],
      );
      const order = rows[0];
      if (!order) return;
      // A3 (THI-1611 §A3): a closure landing on a terminal order is the same
      // never-silent story as created (alert + recovery; a WON representment
      // skips the reversal — the charge stood, the payout is legitimate).
      if (TERMINAL_STATUSES.includes(order.status)) {
        await handleTerminalOrderDispute(db, order, dispute, event, "closed");
        return;
      }
      // A2 (THI-1611): a lost / charge_refunded closure is the buyer winning
      // the chargeback — Stripe has refunded (or is refunding) the charge, so
      // the refund path does NOT own this unwind. The verdict itself must
      // terminalize the order (see handleDisputeLost). warning closures
      // (never a dispute on Stripe's books) stay stored no-ops. Terminal
      // orders are handled above (A3) and never reach this branch.
      if (dispute.status !== "won") {
        if (dispute.status === "lost" || dispute.status === "charge_refunded") {
          await handleDisputeLost(db, event, dispute);
        }
        return;
      }
      if (order.status !== "disputed") return;
      // Restore the recorded pre-dispute state (§2.3 #22 note): the #22
      // transition event carries from_status; pending chargebacks restore
      // to sold (the charge completing is what made it disputable).
      const origin = await db.query<{ from_status: string }>(
        `SELECT from_status FROM order_events
         WHERE order_id = $1 AND event_type = 'transition' AND to_status = 'disputed'
         ORDER BY created_at DESC LIMIT 1`,
        [order.id],
      );
      const from = origin.rows[0]?.from_status as OrderStatus | undefined;
      if (!from) return;
      const target = from === "pending" ? "sold" : from;
      await applyTransition({
        orderId: order.id,
        trigger: "dispute_won",
        actor: { type: "stripe", id: event.id },
        reason: `dispute ${dispute.id} won — restoring ${target}`,
        restoreTo: target,
        client: db,
      });
      return;
    }
    default:
      // Unhandled types are stored (redacted) and acknowledged — providers
      // retry anything that isn't a 2xx.
      return;
  }
}

// ---------------------------------------------------------------------------
// A3 (THI-1611 spec §A3): disputes landing on terminal orders.

/**
 * A dispute event whose order is already terminal (paid_out, refunded,
 * cancelled, completed): transition #22 correctly refuses non-terminal-only
 * sources, but the money story is not over — on paid_out the seller keeps the
 * payout on a charge the buyer is disputing. Defined handling, never a silent
 * drop:
 *
 *   1. Durable record (order_events `terminal_dispute`) + operator alert —
 *      on created AND closed phases, any closure status.
 *   2. Recovery: full `transfers.createReversal` of the order's transfer —
 *      Stripe lands it as a negative connected-account balance recovered from
 *      the seller's future earnings. The attempt outcome is recorded durably
 *      on the order (`transfer_reversal` row: succeeded | already_reversed |
 *      failed); a failed reversal escalates with its own always-firing alert —
 *      real money, not a log line.
 *
 * Reversal is skipped when: the representment was WON (the charge stood —
 * clawing back would strand the seller; the alert still fires), the buyer was
 * already refunded (refund_id — a reversal on top would double-recover), or
 * there is no transfer to pull from.
 *
 * Replay-safety (webhook idempotency lens): order_events rows dedupe per
 * Stripe event id (`terminal_dispute:{event.id}`, `reversal_attempt:{event.id}`)
 * so rule-6 reprocessing never double-writes; the Stripe call reuses the §6.6
 * idempotency key `reversal:{order_id}` so every path (this recovery and the
 * admin refund-after-transfer) replays the SAME reversal, never a second one.
 * Alerts dedupe per event id (post-payout) / per order (escalation).
 */
async function handleTerminalOrderDispute(
  db: PoolClient,
  order: OrderRow,
  dispute: Stripe.Dispute,
  event: Stripe.Event,
  phase: "created" | "closed",
): Promise<void> {
  const disputeStatus = dispute.status ?? "unspecified";
  await db.query(
    `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload, dedupe_key)
     VALUES ($1, 'terminal_dispute', 'stripe', $2, $3, $4::jsonb, $5)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [
      order.id,
      event.id,
      `dispute ${dispute.id} (${dispute.reason ?? "unspecified"}, ${disputeStatus}) ${phase} on ${order.status} order`,
      JSON.stringify({
        dispute_id: dispute.id,
        dispute_status: disputeStatus,
        reason: dispute.reason ?? null,
        phase,
        order_status: order.status,
      }),
      `terminal_dispute:${event.id}`,
    ],
  );
  const lines = [
    `Order: ${order.id} (${order.status})`,
    `Dispute: ${dispute.id} (${dispute.reason ?? "unspecified"}, ${disputeStatus}) — ${phase}`,
    "Action: inspect in Stripe dashboard — payout recovery engaged (docs/deploy-vps.md §5.3)",
  ];
  console.error(
    `[webhooks:stripe] operator alert: dispute ${dispute.id} (${disputeStatus}) ${phase} on terminal order ${order.id} (${order.status})`,
  );
  await planOperatorAlert({
    kind: "post_payout_chargeback",
    ref: `post_payout_chargeback:${event.id}`,
    subject: `Chargeback on ${order.status} order ${order.id} — Thingery`,
    payload: { title: "Chargeback on a terminal order — payout recovery engaged", lines },
    client: db,
  });

  if (phase === "closed" && disputeStatus === "won") return; // charge stood — payout is legitimate
  if (order.payment_mode !== "stripe" || !order.transfer_id || order.refund_id) return;
  const stripe = getStripe();
  if (!stripe) throw new Error("payments_not_configured");

  let outcome: "succeeded" | "already_reversed" | "failed";
  let reversalId: string | null = null;
  let error: string | null = null;
  try {
    const transfer = await stripe.transfers.retrieve(order.transfer_id);
    if (transfer.amount_reversed) {
      outcome = "already_reversed"; // reconcile-don't-recreate (F3)
    } else {
      // §6.6 idempotency key: dispute recovery and admin refund replay the
      // same reversal — never a second money movement for one order.
      const reversal = await stripe.transfers.createReversal(
        order.transfer_id,
        {},
        { idempotencyKey: `reversal:${order.id}` },
      );
      reversalId = reversal.id ?? null;
      outcome = "succeeded";
    }
  } catch (err) {
    outcome = "failed";
    error = (err as Error).message.slice(0, 300);
  }
  await db.query(
    `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload, dedupe_key)
     VALUES ($1, 'transfer_reversal', 'stripe', $2, $3, $4::jsonb, $5)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [
      order.id,
      event.id,
      `reversal of transfer ${order.transfer_id}: ${outcome}${error ? ` (${error})` : ""}`,
      JSON.stringify({
        transfer_id: order.transfer_id,
        reversal_id: reversalId,
        outcome,
        error,
        dispute_id: dispute.id,
      }),
      `reversal_attempt:${event.id}`,
    ],
  );
  if (outcome === "failed") {
    console.error(
      `[webhooks:stripe] operator alert: reversal of ${order.transfer_id} FAILED on charged-back order ${order.id} — ${error} (manual recovery via Stripe dashboard; the seller's future earnings carry the negative balance)`,
    );
    await planOperatorAlert({
      kind: "reversal_failed",
      ref: `reversal_failed:${order.id}`,
      subject: `REVERSAL FAILED: order ${order.id} — Thingery`,
      payload: {
        title: "Transfer reversal failed on a charged-back order — money is still with the seller",
        lines: [
          ...lines,
          `Transfer: ${order.transfer_id}`,
          `Error: ${error}`,
          "Action: reverse manually via Stripe dashboard / reconcile — escalate, real money at stake",
        ],
      },
      client: db,
    });
  }
}


/**
 * A2 (THI-1611): charge.dispute.closed with status `lost` / `charge_refunded`
 * — the buyer won the chargeback and Stripe returns the money. The order goes
 * to the `refunded` terminal (#22l) the moment the verdict lands: admin
 * release (#19) and the payout sweep become impossible on it, the item frees
 * for relist (same rationale as #18), the refund id is recorded when Stripe
 * provides one, and the operator is alerted. An in-flight transfer (the
 * verdict can land after #19 release or #16 window elapsed moved the order to
 * payout_pending) is reversed best-effort with a durable outcome record — a
 * failed reversal is tracked debt for the A4 retry/reconcile machinery, never
 * a reason to keep the order releasable. Stale verdicts (already terminal, or
 * refunding — the refund path owns those) surface as IllegalTransitionError →
 * §5.4 stale, 200.
 */
async function handleDisputeLost(db: PoolClient, event: Stripe.Event, dispute: Stripe.Dispute): Promise<void> {
  const { rows } = await db.query<OrderRow>(
    "SELECT * FROM orders WHERE payment_intent_id = $1",
    [dispute.payment_intent as string | null],
  );
  const order = rows[0];
  if (!order) return; // not our charge — stored, logged, nothing to do
  const refundId = await lostDisputeRefundId(dispute);
  const next = await applyTransition({
    orderId: order.id,
    trigger: "dispute_lost",
    actor: { type: "stripe", id: event.id },
    reason: `dispute ${dispute.id} ${dispute.status} — terminal refund, release refused`,
    ...(refundId ? { sets: { refund_id: refundId } } : {}),
    client: db,
  });
  // THI-1660 (security review THI-1650): the reversal decision reads the
  // transition's RETURNING row, not the pre-transition SELECT above — that
  // snapshot is stale by construction (the CAS re-SELECTed). A payout writer
  // (#19 admin release / sweep rule 4 / #17 release_funds) that committed
  // transfer_id between the two reads has it only on `next`. The mirror arm
  // — transfer_id landing AFTER this transition commits — is closed by the
  // status-guarded transfer_id writes (releaseWithReconcile / attemptPayout /
  // releaseFunds), which refuse to mark a row that left payout_pending.
  if (next.transfer_id) await reverseInFlightTransfer(db, event, dispute, next);
  console.error(
    `[webhooks:stripe] operator alert: order ${order.id} — dispute ${dispute.id} ${dispute.status}; ` +
      `refunded terminal, release refused${next.transfer_id ? ` (transfer ${next.transfer_id} reversal recorded)` : ""}`, 
  );
  await planOperatorAlert({
    kind: "dispute_lost",
    ref: order.id,
    subject: `Chargeback lost: order ${order.id} refunded, release refused — Thingery`,
    payload: {
      title: `Chargeback lost (${dispute.status}): order ${order.id} → refunded`,
      lines: [
        `Order: ${order.id}`,
        `Dispute: ${dispute.id} (${dispute.status})`,
        `Refund: ${refundId ?? "by Stripe (auto)"}`,
        ...(next.transfer_id ? [`Transfer ${next.transfer_id}: reversal attempted — see order events if it failed`] : []),
        "Action: none, unless a transfer_reversal_failed event follows",
      ],
    },
    client: db,
  });
}

/** Best-effort: the dispute object carries no refund id — the auto-refund
 * rides on the charge. Any failure keeps the verdict authoritative: the
 * order still terminalizes (#22l), only the id stays unset. */
async function lostDisputeRefundId(dispute: Stripe.Dispute): Promise<string | null> {
  const stripe = getStripe();
  const charge = dispute.charge;
  const chargeId = typeof charge === "string" ? charge : (charge?.id ?? null);
  if (!stripe || !chargeId) return null;
  try {
    const full = await stripe.charges.retrieve(chargeId);
    return full.refunds?.data?.[0]?.id ?? null;
  } catch {
    return null;
  }
}

/** The race arm: the lost verdict can land while a payout is already in
 * flight (#19 release / #16 window elapsed precede it). Reverse the transfer
 * (idempotency key `reversal:{order_id}` — shared with the admin refund
 * path, so at most one reversal per order exists at Stripe) and record the
 * outcome durably; a failure alerts and is retried by the A4 machinery. */
async function reverseInFlightTransfer(
  db: PoolClient,
  event: Stripe.Event,
  dispute: Stripe.Dispute,
  order: OrderRow,
): Promise<void> {
  const transferId = order.transfer_id;
  const stripe = getStripe();
  if (!stripe || !transferId) return;
  try {
    const reversal = await stripe.transfers.createReversal(transferId, {}, { idempotencyKey: `reversal:${order.id}` });
    await db.query(
      `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload, dedupe_key)
       VALUES ($1, 'transfer_reversed', 'stripe', $2, 'dispute lost — in-flight transfer reversed', $3::jsonb, $4)`,
      [
        order.id,
        event.id,
        JSON.stringify({ transfer_id: transferId, dispute_id: dispute.id, reversal_id: reversal.id ?? null, amount: reversal.amount ?? null }),
        `dispute_lost_reversal:${order.id}`,
      ],
    );
  } catch (err) {
    // Durable failure record + alert; the terminal order state already
    // blocks release — this is tracked debt, not a lost log line.
    await db
      .query(
        `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload, dedupe_key)
       VALUES ($1, 'transfer_reversal_failed', 'stripe', $2, $3, $4::jsonb, $5)`,
        [
          order.id,
          event.id,
          `dispute lost — transfer ${transferId} reversal failed`,
          JSON.stringify({ transfer_id: transferId, dispute_id: dispute.id, error: (err as Error).message.slice(0, 200) }),
          `dispute_lost_reversal_failed:${order.id}`,
        ],
      )
      .catch(() => undefined);
    console.error(
      `[webhooks:stripe] order ${order.id}: transfer ${transferId} reversal failed after lost dispute ${dispute.id}: ` +
        `${(err as Error).message} — tracked debt, needs operator action`,
    );
  }
}
