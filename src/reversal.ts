// THI-1611 §A4 (THI-1622): the transfer-reversal core — one state shape and
// one alert vocabulary for every path that claws an in-flight payout back.
//
// §6.6 refund-after-transfer (src/routes.ts) used to fire createReversal and
// swallow any failure with `.catch(console.error)`: the buyer refund always
// proceeded (buyer-first is correct), but a failed reversal — platform
// refunds the buyer while the seller keeps the transfer — existed only as a
// container log line. This module turns that gap into tracked debt:
//
//   · orders.reversal (queryable mutable state: attempts, last_attempt_at —
//     what the rule-11 retry arm needs; order_events is append-only and the
//     wrong shape for counters) plus deduped order_events audit rows
//     (transfer_reversal, one per outcome/attempt),
//   · operator alerts: `reversal_failed` on any failure (dedupe
//     opalert:reversal_failed:{order_id} — at-most-once per order, shared
//     with the A3 webhook arm which uses the same ref) and
//     `reversal_escalated` when the bounded retries exhaust,
//   · a console.error floor on every failure, one info line on success
//     (D7 — the old "[admin] operator alert … shortfall possible" fired even
//     when the reversal succeeded).
//
// Reconcile before retry (D3): retrieve the transfer first — a
// timeout-after-commit shows up as amount_reversed without a second money
// movement — then createReversal with the SAME §6.6 idempotency key
// `reversal:{order_id}`, so the admin path, the A2/A3 webhook arms and this
// retry arm all replay the same reversal at Stripe, never a second one.
//
// Buyer-first preserved (D6): only the Stripe call shapes the outcome. Every
// record/alert write is best-effort — a bookkeeping fault logs loudly and
// never fails the caller's refund. Bounds are hardcoded (D4, rule-6 parity):
// 5 attempts, backoff min(15min·2^n, 6h) — no new env knobs.

import type { PoolClient } from "pg";
import type Stripe from "stripe";
import { pool } from "./db.js";
import { getStripe } from "./stripe.js";
import type { OrderRow } from "./orders.js";
import { planOperatorAlert } from "./notify/operator.js";

/** Bounded retry (D4): the rule-6 budget — 5 attempts. Terminal for
 *  automation; the row stays `failed` so the debt stays listed. */
export const REVERSAL_MAX_ATTEMPTS = 5;

/** Rule-6 backoff curve: min(15min·2^n, 6h). n = attempts already made. */
export function reversalBackoffMs(attempts: number): number {
  return Math.min(15 * 60_000 * 2 ** attempts, 6 * 3_600_000);
}

/** orders.reversal shapes (single writer: this module; never transition-set). */
export type ReversalFailedState = {
  status: "failed";
  attempts: number;
  last_error: string;
  last_attempt_at: string;
  /** Set once the bounded retries exhausted — the escalation marker. */
  escalated?: true;
};
export type ReversalReversedState = {
  status: "reversed";
  reversal_id: string | null;
  reversed_at: string;
  /** 'reversal' = createReversal answered ok; 'reconcile' = the transfer was
   *  found already reversed (timeout-after-commit / A6 webhook landed it). */
  via: "reversal" | "reconcile";
};
export type ReversalState = ReversalFailedState | ReversalReversedState;

export type ReversalOutcome =
  | { outcome: "skipped"; reason: "no_transfer" | "already_reversed" | "attempts_exhausted" }
  | { outcome: "reversed"; reversalId: string | null; via: "reversal" | "reconcile" }
  | { outcome: "failed"; error: string; attempts: number; escalated: boolean };

interface ReversalEvent {
  dedupeKey: string;
  reason: string;
  payload: Record<string, unknown>;
}

/** Best-effort durable write (D6): one state upsert + deduped audit rows.
 *  A bookkeeping fault logs and returns — the caller's outcome is already
 *  fixed by the Stripe call; the sweep re-derives everything from Stripe on
 *  the next pass (idempotency key keeps it replay-safe). */
async function recordReversal(p: {
  orderId: string;
  transferId: string;
  state: ReversalState;
  events: ReversalEvent[];
  client?: PoolClient;
}): Promise<void> {
  const client = p.client ?? pool;
  try {
    await client.query("UPDATE orders SET reversal = $2::jsonb WHERE id = $1", [
      p.orderId,
      JSON.stringify(p.state),
    ]);
    for (const ev of p.events) {
      await client.query(
        `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload, dedupe_key)
         VALUES ($1, 'transfer_reversal', 'system', $2, $3, $4::jsonb, $5)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [p.orderId, p.transferId, ev.reason, JSON.stringify(ev.payload), ev.dedupeKey],
      );
    }
  } catch (err) {
    console.error(`[reversal] durable record failed for order ${p.orderId}:`, err);
  }
}

/** Escalation marker + alert, exactly once per order (dedupe keys absorb
 *  re-runs). Used by the exhaust guard up front and by failAttempt at the
 *  boundary — whichever observes the exhaustion first fires it. */
async function ensureEscalation(
  order: OrderRow,
  state: ReversalFailedState,
  client?: PoolClient,
): Promise<void> {
  await recordReversal({
    orderId: order.id,
    transferId: order.transfer_id!,
    state: { ...state, escalated: true },
    events: [
      {
        dedupeKey: `reversal:${order.id}:escalated`,
        reason: `reversal retries exhausted (${state.attempts}/${REVERSAL_MAX_ATTEMPTS}) — manual recovery required`,
        payload: {
          transfer_id: order.transfer_id,
          attempts: state.attempts,
          last_error: state.last_error,
        },
      },
    ],
    client,
  });
  console.error(
    `[reversal] operator alert: order ${order.id} transfer ${order.transfer_id} reversal still FAILED after ` +
      `${state.attempts} attempts — retries exhausted, manual recovery via Stripe dashboard required (tracked debt)`,
  );
  await planOperatorAlert({
    kind: "reversal_escalated",
    ref: `reversal_escalated:${order.id}`,
    subject: `REVERSAL EXHAUSTED: order ${order.id} — Thingery`,
    payload: {
      title: "Transfer reversal retries exhausted — manual recovery required",
      lines: [
        `Order: ${order.id}`,
        `Transfer: ${order.transfer_id}`,
        `Attempts: ${state.attempts}/${REVERSAL_MAX_ATTEMPTS}`,
        `Last error: ${state.last_error}`,
        "Action: reverse manually via Stripe dashboard; the seller's future earnings carry the negative balance",
      ],
    },
    client,
  }).catch(() => undefined);
}

/** The shared clawback core. Returns the outcome; never throws for a
 *  reversal failure (the caller's money path — the buyer refund — proceeds
 *  regardless; buyer-first, §6.6). Throws only for configuration errors. */
export async function reverseTransferForOrder(
  order: OrderRow,
  opts: { stripe?: Stripe; client?: PoolClient } = {},
): Promise<ReversalOutcome> {
  if (!order.transfer_id) return { outcome: "skipped", reason: "no_transfer" };
  const current = (order.reversal ?? null) as ReversalState | null;
  if (current?.status === "reversed") return { outcome: "skipped", reason: "already_reversed" };
  const stripe = opts.stripe ?? getStripe();
  if (!stripe) throw new Error("payments_not_configured");

  // Attempts exhausted (D4): terminal for automation. The escalation marker
  // fires exactly once (state.escalated / dedupe keys); the row stays failed
  // so the debt stays listed for the operator.
  if (current?.status === "failed" && current.attempts >= REVERSAL_MAX_ATTEMPTS) {
    if (!current.escalated) await ensureEscalation(order, current, opts.client);
    return { outcome: "skipped", reason: "attempts_exhausted" };
  }

  // D3 reconcile first: a reversal whose response was lost (timeout after
  // commit) or that the A6 transfer.reversed webhook already landed shows up
  // as amount_reversed — mark reversed without a second money movement.
  try {
    const transfer = await stripe.transfers.retrieve(order.transfer_id);
    if (transfer.amount_reversed) {
      await recordReversal({
        orderId: order.id,
        transferId: order.transfer_id,
        state: {
          status: "reversed",
          reversal_id: null,
          reversed_at: new Date().toISOString(),
          via: "reconcile",
        },
        events: [
          {
            dedupeKey: `reversal:${order.id}:recovered`,
            reason: `transfer ${order.transfer_id} found already reversed (reconcile) — reversal debt closed`,
            payload: { transfer_id: order.transfer_id, outcome: "already_reversed", via: "reconcile" },
          },
        ],
        client: opts.client,
      });
      console.log(
        `[reversal] order ${order.id}: transfer ${order.transfer_id} already reversed (reconciled) — debt closed`,
      );
      return { outcome: "reversed", reversalId: null, via: "reconcile" };
    }
  } catch (err) {
    return failAttempt(order, current, (err as Error).message, opts.client);
  }

  // Retry with the SAME §6.6 idempotency key — replay-safe: an attempt that
  // actually landed returns the same reversal, never a second one.
  try {
    const reversal = await stripe.transfers.createReversal(
      order.transfer_id,
      {},
      { idempotencyKey: `reversal:${order.id}` },
    );
    await recordReversal({
      orderId: order.id,
      transferId: order.transfer_id,
      state: {
        status: "reversed",
        reversal_id: reversal.id ?? null,
        reversed_at: new Date().toISOString(),
        via: "reversal",
      },
      events: [
        {
          dedupeKey: `reversal:${order.id}:reversed`,
          reason: `reversal of transfer ${order.transfer_id} succeeded — payout clawed back`,
          payload: {
            transfer_id: order.transfer_id,
            reversal_id: reversal.id ?? null,
            outcome: "succeeded",
          },
        },
      ],
      client: opts.client,
    });
    console.log(
      `[reversal] order ${order.id}: transfer ${order.transfer_id} reversed (reversal ${reversal.id ?? "n/a"})`,
    );
    return { outcome: "reversed", reversalId: reversal.id ?? null, via: "reversal" };
  } catch (err) {
    return failAttempt(order, current, (err as Error).message, opts.client);
  }
}

/** Record one failed attempt: bounded counter up, deduped audit row, console
 *  floor, at-most-once reversal_failed alert (shared ref with the A3 arm),
 *  escalation at the boundary. Best-effort throughout (D6). */
async function failAttempt(
  order: OrderRow,
  current: ReversalState | null,
  error: string,
  client?: PoolClient,
): Promise<ReversalOutcome> {
  const attempts = (current?.status === "failed" ? current.attempts : 0) + 1;
  const escalated = attempts >= REVERSAL_MAX_ATTEMPTS;
  const lastError = error.slice(0, 300);
  const state: ReversalFailedState = {
    status: "failed",
    attempts,
    last_error: lastError,
    last_attempt_at: new Date().toISOString(),
    ...(escalated ? { escalated: true } : {}),
  };
  await recordReversal({
    orderId: order.id,
    transferId: order.transfer_id!,
    state,
    events: [
      {
        dedupeKey: `reversal:${order.id}:failed:${attempts}`,
        reason: `reversal of transfer ${order.transfer_id}: failed (${lastError})`,
        payload: {
          transfer_id: order.transfer_id,
          outcome: "failed",
          error: lastError,
          attempts,
        },
      },
    ],
    client,
  });
  console.error(
    `[reversal] operator alert: order ${order.id} transfer ${order.transfer_id} reversal FAILED ` +
      `(${lastError}) — buyer refund proceeds; tracked debt, rule 11 will retry`,
  );
  await planOperatorAlert({
    kind: "reversal_failed",
    ref: `reversal_failed:${order.id}`,
    subject: `REVERSAL FAILED: order ${order.id} — Thingery`,
    payload: {
      title: "Transfer reversal failed — money is still with the seller",
      lines: [
        `Order: ${order.id}`,
        `Transfer: ${order.transfer_id}`,
        `Error: ${lastError}`,
        "Action: the buyer refund proceeded (buyer-first); the reversal is tracked debt and retries automatically",
      ],
    },
    client,
  }).catch(() => undefined);
  if (escalated) await ensureEscalation(order, state, client);
  return { outcome: "failed", error: lastError, attempts, escalated };
}
