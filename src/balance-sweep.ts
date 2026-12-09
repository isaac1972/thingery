// Holding-limit auto-transfer sweep (seller-balance spec THI-2294 rev 6 §S4,
// SB-6): on SELLER_MANUAL_PAYOUTS deployments the platform itself sends the
// seller's whole available balance to their bank before Stripe's manual-payout
// holding period expires (~90 days in most countries). Money never relies on
// any Stripe forced-payout backstop (O3) — the sweep, its warning arm, and the
// deadline-escalation ladder (N3/RA5) are the backstop.
//
// Posture mirrors src/intent-sweep.ts: single in-process scheduler, boot run
// + daily interval, unref'd; per-account failures log and never stop the run.
// Payouts ride SB-3's createWholeBalancePayout (server-derived whole-balance
// amount O1, per-account single-flight, manual schedule re-asserted, explicit
// `payout:auto` idempotency key family) and ignore any configured manual
// minimum (owner decision 2026-12-01 16:41 — the minimum never gates the
// automatic transfer).
//
// F5: `payout.sweepEnabled === false` (any boot-validation violation) keeps
// the whole sweep off — fail closed, never a silently-too-late auto-transfer.

import { pool } from "./db.js";
import { orderFlowConfig } from "./config.js";
import {
  getStripe,
  createWholeBalancePayout,
  PayoutScheduleNotManualError,
  PayoutFraudHoldError,
  fraudFlagFromMetadata,
} from "./stripe.js";
import { planOperatorAlert } from "./notify/operator.js";
import { planAccountNotification } from "./notify/items.js";
import type Stripe from "stripe";

/** Per-run processing cap (O2): the 200 oldest-anchor accounts pay this run;
 *  the remainder is picked up by the next daily run (a persistent backlog
 *  alerts daily). Ordering happens across the whole scanned candidate set. */
const DEFAULT_RUN_CAP = 200;
/** Ordering probe bound: dwell anchors are computed for at most this many
 *  candidates per run (2 payouts.list calls each, lazily one more read for
 *  payout-less accounts). Launch-scale deployments scan far below this. */
const SCAN_LIMIT = 500;
/** Earliest-transaction pagination bound (balanceTransactions pages of 100):
 *  past it the anchor falls back to account.created — conservative (an older
 *  anchor triggers earlier, never later; the warning arm keeps the invariant
 *  independent of anchor precision). */
const MAX_TX_PAGES = 5;
/** N3: a hold-expiry pass is armed this long after the hold lapses, so the
 *  payout starts moving the moment the hold ends instead of waiting for the
 *  next daily tick. In-process only: a restart falls back to the daily run. */
const HOLD_EXPIRY_PASS_DELAY_MS = 60_000;

export type SweepClassification =
  | "paid"
  | "released_under_override" // RA5 T−24h, no fraud indicator — audited override paid despite the hold
  | "withheld_fraud" // RA5 T−24h, fraud indicator — never pays; extended hold + Stripe-support engagement
  | "bank_change_hold" // RA4: hold-active, deferred to hold expiry (behaving correctly — never paged)
  | "deadline_risk" // N3 ladder tier 1 (T−7d): payout blocked, deadline approaching
  | "deadline_escalation" // N3 ladder tier 2 (T−72h): ops escalation + out-of-band verification + seller email
  | "warned" // F6 invariant arm: stuck balance, holding_limit alert re-armed
  | "no_bank"
  | "requirements_past_due"
  | "account_not_ready"
  | "nothing_to_transfer"
  | "below_trigger"
  | "sweep_error";

export interface SweepAccountState {
  sellerId: string;
  accountId: string;
  classification: SweepClassification;
  /** Ladder tier engaged this run (0 none, 1 T−7d, 2 T−72h, 3 T−24h). */
  deadlineTier: 0 | 1 | 2 | 3;
  dwellAnchorAgeDays: number | null;
  daysUntilLimit: number | null;
  detail?: string;
}

export interface BalanceSweepOptions {
  /** Injectable clock (tests). */
  now?: number;
  /** Injectable per-run cap (tests; production default 200, O2). */
  cap?: number;
  stripe?: Stripe;
  /** Injectable hold-expiry pass scheduler (tests assert instead of timers).
   *  Default arms an unref'd in-process setTimeout for that single account. */
  scheduleHoldExpiryPass?: (sellerId: string, delayMs: number, reason: string) => void;
  /** Process only this seller (hold-expiry passes; tests). */
  sellerFilter?: string;
}

/** UTC day bucket for the F6 re-arm keys: an alert re-arms every 24h while
 *  its condition holds (one outbox row per account per UTC day, at-most-once
 *  inside the day via the dedupe key's UNIQUE). */
function utcDayBucket(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function utcHourBucket(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 13);
}

interface Candidate {
  sellerId: string;
  accountId: string;
  email: string | null;
  holdUntil: Date | null;
}

/** Dwell anchor (§S1, spec open question 2): created time of the most recent
 *  settled (paid) payout on the account — a whole-balance payout empties the
 *  balance, so that is when money currently sitting arrived at risk. Without
 *  a paid payout, the earliest available balance transaction (lazy — probed
 *  only for payout-less accounts), else `account.created`. The probe bound
 *  makes the fallback deterministic; the F6 warning arm keeps the holding
 *  invariant independent of anchor precision either way. Returns the anchor
 *  in unix seconds, or null when the account has no usable timestamp. */
async function dwellAnchorSeconds(accountId: string, stripe: Stripe): Promise<number | null> {
  const paid = await stripe.payouts.list({ status: "paid", limit: 1 }, { stripeAccount: accountId });
  const latestPaid = paid.data[0]?.created;
  if (typeof latestPaid === "number") return latestPaid;
  // No settled payout yet: lazily walk balanceTransactions (newest-first)
  // to the oldest known transaction, bounded by MAX_TX_PAGES.
  let after: string | undefined;
  let oldest: number | null = null;
  for (let page = 0; page < MAX_TX_PAGES; page++) {
    const tx = await stripe.balanceTransactions.list(
      { limit: 100, ...(after ? { starting_after: after } : {}) },
      { stripeAccount: accountId },
    );
    if (tx.data.length === 0) break;
    oldest = tx.data[tx.data.length - 1].created ?? oldest;
    if (!tx.has_more || tx.data.length < 100) break;
    after = tx.data[tx.data.length - 1].id;
  }
  if (oldest !== null) return oldest;
  // Last resort (never probed before — no payouts AND no balance history):
  // account.created. Conservative: an older anchor triggers earlier, never
  // later.
  const account = await stripe.accounts.retrieve(accountId);
  return typeof (account as { created?: number }).created === "number"
    ? (account as { created: number }).created
    : null;
}

interface AccountFacts {
  transfersActive: boolean;
  country: string | null;
  pastDue: string[];
  bankCount: number;
  fraudFlag: boolean;
}

async function accountFacts(accountId: string, stripe: Stripe): Promise<AccountFacts> {
  const account = (await stripe.accounts.retrieve(accountId)) as Stripe.Account & {
    metadata?: Record<string, string>;
    requirements?: { past_due?: string[] | null };
    external_accounts?: { data?: unknown[] };
  };
  return {
    transfersActive:
      (account as { payouts_enabled?: boolean }).payouts_enabled === true ||
      account.capabilities?.transfers === "active",
    country: account.country ?? null,
    pastDue: account.requirements?.past_due ?? [],
    bankCount: account.external_accounts?.data?.length ?? 0,
    fraudFlag: fraudFlagFromMetadata(account.metadata),
  };
}

/** Decision-time fraud re-check (Security review THI-2659 F1): the
 *  ordering-phase factsCache can be minutes stale on a capped run (a
 *  200-account pass spans minutes of Stripe I/O), and ops fraud decisions
 *  land through the same mid-run channel as bank changes — which already get
 *  a fresh read at decision time. Every payout path re-reads the flag
 *  immediately before paying (one retrieve per *paying* account; a failed
 *  re-check throws into sweep_error, so it fails closed). */
async function freshFraudFlag(accountId: string, stripe: Stripe): Promise<boolean> {
  const account = (await stripe.accounts.retrieve(accountId)) as Stripe.Account & {
    metadata?: Record<string, string>;
  };
  return fraudFlagFromMetadata(account.metadata);
}

/** Security-notice addresses for a seller: the platform account email always;
 *  the previous address too when the SB-2 `prev_email` column is migrated in
 *  (N4/RA3 — notices reach both; on a pre-SB-2 schema the guarded read is a
 *  no-op). Never the connected-account email (RA3: attacker-mutable). */
async function sellerNoticeAddresses(sellerId: string): Promise<string[]> {
  const main = await pool.query<{ email: string | null }>("SELECT email FROM sellers WHERE id = $1", [sellerId]);
  const addresses: string[] = [];
  const email = main.rows[0]?.email;
  if (email) addresses.push(email);
  try {
    const prev = await pool.query<{ prev_email: string | null }>(
      "SELECT prev_email FROM sellers WHERE id = $1",
      [sellerId],
    );
    const prevEmail = prev.rows[0]?.prev_email;
    if (prevEmail && prevEmail !== email) addresses.push(prevEmail);
  } catch {
    // Column not present yet (SB-2 not migrated) — current address only.
  }
  return addresses;
}

/** One whole-balance payout at the trigger, ignoring any configured manual
 *  minimum (§S4: the minimum never gates the automatic transfer). */
async function payWholeBalance(
  accountId: string,
  nowMs: number,
  stripe: Stripe,
): Promise<{ id: string; amount: number; currency: string }[]> {
  const result = await createWholeBalancePayout(
    accountId,
    { keyFamily: "payout:auto", manualMinEurCents: 0, nowMs },
    stripe,
  );
  return result.payouts.map((p) => ({ id: p.id, amount: p.amount, currency: p.currency }));
}

/** RA5 fail-secure withholding (THI-2343): an ACTIVE fraud indicator never
 *  pays — not at T−24h, not after the extended hold lapses, ever. Extends the
 *  hold past the Stripe period (7 days, reset every withholding run) and
 *  audits the withholding in the same chain as the override twin. Ops never
 *  judges in the hot path: the metadata flag set during the T−72h out-of-band
 *  verification (docs/deploy-vps.md §5.7) is the only input, and clearing it
 *  (ops confirms the bank change was legitimate) makes the very next pass
 *  pay normally — recovery is automatic, never a silent drop. */
async function withholdForFraud(
  candidate: Candidate,
  alertRefs: string[],
  now: number,
): Promise<void> {
  const day = utcDayBucket(now);
  const extended = new Date(now + 7 * 86400_000);
  await pool.query(
    `UPDATE sellers SET payout_hold_until = $2
      WHERE id = $1 AND (payout_hold_until IS NULL OR payout_hold_until < $2)`,
    [candidate.sellerId, extended],
  );
  const ref = `deadline_withhold:${candidate.accountId}:${day}`;
  await planOperatorAlert({
    kind: "deadline_withhold",
    ref,
    subject: `Payout withheld (fraud indicator): ${candidate.accountId} — Thingery`,
    payload: {
      title: `RA5 withhold past the Stripe holding period — account ${candidate.accountId}`,
      lines: [
        `Account: ${candidate.accountId} (seller ${candidate.sellerId})`,
        "Reason: fraud indicator active (out-of-band verification failed/contradicted, unauthorized report, or support/reports flag).",
        "Action: engage Stripe support about the bank change; money stays on the seller's balance (recoverable). Clear metadata.payout_fraud_hold to resume automatic payouts.",
        `Ladder alert ids: ${alertRefs.join(", ") || "none"}`,
      ],
    },
  });
}

/** One daily sweep pass. Bounded, idempotent (day-bucketed dedupe keys),
 *  oldest-anchor-first under the run cap (O2); per-account failures never
 *  stop the run. Returns the per-account states for tests + logging. */
export async function runBalanceSweep(opts: BalanceSweepOptions = {}): Promise<SweepAccountState[]> {
  const cfg = orderFlowConfig();
  const now = opts.now ?? Date.now();
  const cap = opts.cap ?? DEFAULT_RUN_CAP;
  const stripe = opts.stripe ?? getStripe();
  const states: SweepAccountState[] = [];

  if (!cfg.sellerManualPayouts) return states; // flag off: inert (O5 — byte-identical self-hosted behavior)
  if (!cfg.payout.sweepEnabled) {
    // F5: boot validation failed — sweep stays off (fail closed). The
    // violations were logged at boot; this run-level line keeps daily ops
    // visibility without paging (a config bug is not a money event).
    console.error(
      `[balance-sweep] disabled: F5 boot validation failed (${cfg.payout.violations.length} violation(s)) — fix the PAYOUT_* env to re-enable the holding-limit guarantee.`,
    );
    return states;
  }
  if (!stripe) return states; // no Stripe key: nothing to sweep

  const day = utcDayBucket(now);
  const cfgPayout = cfg.payout;

  // Candidates: payout-ready sellers on this deployment (A1 flipped
  // stripe_onboarded_at; the activation state machine's last step).
  const candidateRows = await pool.query<Candidate>(
    `SELECT id AS "sellerId", stripe_account_id AS "accountId", email, payout_hold_until AS "holdUntil"
       FROM sellers
      WHERE stripe_account_id IS NOT NULL AND stripe_onboarded_at IS NOT NULL
      ${opts.sellerFilter ? "AND id = $1" : ""}
      ORDER BY id
      LIMIT ${SCAN_LIMIT + 1}`,
    opts.sellerFilter ? [opts.sellerFilter] : [],
  );
  let candidates = opts.sellerFilter ? candidateRows.rows : candidateRows.rows.slice(0, SCAN_LIMIT);
  const scannedCount = candidates.length;

  // Ordering phase (O2): dwell anchors computed across the whole scanned set,
  // then the oldest `cap` processed this run — the remainder waits for the
  // next run (never the nearest-deadline accounts).
  const anchors = new Map<string, number | null>();
  const factsCache = new Map<string, AccountFacts>();
  const withAnchors: Array<{ candidate: Candidate; anchorS: number | null }> = [];
  for (const candidate of candidates) {
    try {
      const stripeClient = stripe;
      const [anchorS, facts] = await Promise.all([
        dwellAnchorSeconds(candidate.accountId, stripeClient),
        accountFacts(candidate.accountId, stripeClient),
      ]);
      anchors.set(candidate.accountId, anchorS);
      factsCache.set(candidate.accountId, facts);
      withAnchors.push({ candidate, anchorS });
    } catch (err) {
      states.push({
        sellerId: candidate.sellerId,
        accountId: candidate.accountId,
        classification: "sweep_error",
        deadlineTier: 0,
        dwellAnchorAgeDays: null,
        daysUntilLimit: null,
        detail: (err as Error).message,
      });
    }
  }
  withAnchors.sort((a, b) => (a.anchorS ?? Number.MAX_SAFE_INTEGER) - (b.anchorS ?? Number.MAX_SAFE_INTEGER));

  // Per-run cap (O2): the `cap` oldest anchors pay this run; the rest is
  // deferred to the next run with a daily backlog alert (persistent backlog
  // = revisit the cap/cadence; ordering keeps deadline accounts first).
  const processable = opts.sellerFilter ? withAnchors : withAnchors.slice(0, cap);
  const backlog = Math.max(0, scannedCount - processable.length);
  if (backlog > 0 && !opts.sellerFilter) {
    await planOperatorAlert({
      kind: "balance_sweep_backlog",
      ref: `balance_sweep_backlog:${day}`,
      subject: `Balance sweep backlog: ${backlog} account(s) past the run cap — Thingery`,
      payload: {
        title: "Holding-limit sweep hit its per-run cap",
        lines: [
          `Scanned: ${scannedCount} payout-ready seller(s); processed this run: ${processable.length}; deferred to next run: ${backlog}.`,
          "Action: ordering is oldest-anchor-first, but a persistent daily backlog means the run cap (200) or the cadence needs revisiting.",
        ],
      },
    });
  }

  // Processing phase, oldest anchor first.
  for (const { candidate, anchorS } of processable) {
    const state: SweepAccountState = {
      sellerId: candidate.sellerId,
      accountId: candidate.accountId,
      classification: "below_trigger",
      deadlineTier: 0,
      dwellAnchorAgeDays: null,
      daysUntilLimit: null,
    };
    states.push(state);
    try {
      const facts = factsCache.get(candidate.accountId)!;
      const ageDays = anchorS !== null ? Math.max(0, (now / 1000 - anchorS) / 86400) : null;
      state.dwellAnchorAgeDays = ageDays;
      state.daysUntilLimit = ageDays !== null ? cfgPayout.holdingLimitDays - ageDays : null;

      // Fresh hold read at decision time (a bank change can land mid-run).
      const hold = await pool.query<{ payout_hold_until: Date | null }>(
        "SELECT payout_hold_until FROM sellers WHERE id = $1",
        [candidate.sellerId],
      );
      const holdUntil = hold.rows[0]?.payout_hold_until ?? null;
      const holdActive = holdUntil !== null && holdUntil.getTime() > now;

      const balance = await stripe.balance.retrieve({}, { stripeAccount: candidate.accountId });
      const availableCents = (balance.available ?? []).reduce((sum, b) => sum + b.amount, 0);
      if (availableCents <= 0) {
        state.classification = "nothing_to_transfer";
        continue;
      }

      // Failure-matrix blocking reasons (O3). Requirements past due pauses
      // payouts Stripe-side; the §S1 chase (SB-2) owns the seller notices —
      // the sweep only skips and keeps the deadline ladder armed.
      const blocked: "hold" | "requirements" | "no_bank" | null = holdActive
        ? "hold"
        : facts.pastDue.length > 0
          ? "requirements"
          : facts.bankCount === 0
            ? "no_bank"
            : null;
      const triggerMet = ageDays !== null && ageDays >= cfgPayout.autoTransferDays;
      const warnMet = ageDays !== null && ageDays >= cfgPayout.limitWarnDays;
      const daysToLimit = state.daysUntilLimit;

      // N3/RA5 deadline-escalation ladder (blocked accounts with money at
      // risk only): tier gates are deterministic off daysToLimit.
      const tier: 0 | 1 | 2 | 3 =
        blocked !== null && daysToLimit !== null
          ? daysToLimit <= 1
            ? 3
            : daysToLimit <= 3
              ? 2
              : daysToLimit <= cfgPayout.escalationDays
                ? 1
                : 0
          : 0;
      const alertRefs: string[] = [];
      if (tier >= 1) {
        const ref = `deadline_risk:${candidate.accountId}:${day}`;
        alertRefs.push(ref);
        await planOperatorAlert({
          kind: "deadline_risk",
          ref,
          subject: `Payout deadline risk: ${candidate.accountId} — Thingery`,
          payload: {
            title: `Holding-period deadline approaching — account ${candidate.accountId}`,
            lines: [
              `Account: ${candidate.accountId} (seller ${candidate.sellerId})`,
              `Days until the Stripe holding period: ${daysToLimit?.toFixed(1)}`,
              `Blocked by: ${blocked === "hold" ? "bank-change hold" : blocked === "requirements" ? "past-due requirements (§S1 chase)" : "no bank account on file"}`,
              "Action: verify the pending bank change out-of-band with the seller before the deadline (N3 ladder).",
            ],
          },
        });
      }
      if (tier >= 2) {
        const ref = `deadline_escalation:${candidate.accountId}:${day}`;
        alertRefs.push(ref);
        await planOperatorAlert({
          kind: "deadline_escalation",
          ref,
          subject: `Payout deadline escalation (<72h): ${candidate.accountId} — Thingery`,
          payload: {
            title: `Deadline escalation — account ${candidate.accountId}`,
            lines: [
              `Account: ${candidate.accountId} (seller ${candidate.sellerId})`,
              `Days until the Stripe holding period: ${daysToLimit?.toFixed(1)}`,
              "Action: out-of-band verification of the pending bank change NOW (the F4 notice asked the seller to confirm); at T−24h the RA5 rule applies — no fraud indicator pays, a fraud indicator withholds.",
            ],
          },
        });
        // Second seller email to both platform addresses (N4/RA3).
        for (const to of await sellerNoticeAddresses(candidate.sellerId)) {
          await planAccountNotification({
            recipientId: candidate.sellerId,
            toEmail: to,
            eventType: "seller.payout_escalation",
            role: "seller",
            subject: "Action needed: confirm your bank details — Thingery",
            payload: {
              days_until_limit: daysToLimit !== null ? Math.max(0, Math.round(daysToLimit)) : null,
            },
            dedupeKey: `payout_escalation:${candidate.accountId}:${to}:${day}`,
          });
        }
      }

      // RA5 fail-secure: an active fraud indicator NEVER pays — regardless
      // of hold state or ladder tier (a lapsed extended hold does not resume
      // payouts while the flag is set; every run re-arms the withholding).
      if (facts.fraudFlag) {
        state.classification = "withheld_fraud";
        state.deadlineTier = tier;
        await withholdForFraud(candidate, alertRefs, now);
        continue;
      }

      if (blocked === "hold") {
        // RA4: hold-active accounts are classified bank_change_hold — a
        // deferred account is behaving correctly and is never paged as a
        // stuck balance (the ladder above is the only deadline noise).
        state.classification = "bank_change_hold";
        state.deadlineTier = tier;
        if (triggerMet) {
          // Defer to hold expiry and arm an immediate pass for that account
          // (N3): money starts moving the moment the hold lapses.
          const delay = Math.max(
            30_000,
            (holdUntil!.getTime() - now) + HOLD_EXPIRY_PASS_DELAY_MS,
          );
          (opts.scheduleHoldExpiryPass ?? defaultScheduleHoldExpiryPass)(
            candidate.sellerId,
            delay,
            `hold_expiry:${candidate.accountId}`,
          );
          if (tier >= 3) {
            // T−24h deterministic branch (RA5). Decision-time fraud re-check
            // first (review F1): the ordering cache can be stale — a flag
            // landing mid-run stops the override like any other payout.
            if (await freshFraudFlag(candidate.accountId, stripe)) {
              state.classification = "withheld_fraud";
              state.deadlineTier = tier;
              state.detail = "fraud flag raised mid-run (decision-time re-check)";
              await withholdForFraud(candidate, alertRefs, now);
              continue;
            }
            // Flagged accounts never reach here (withheld above), so this is
            // the documented override: pay to the credential-auth verified
            // bank on file, audited with actor, reason and the ladder alert
            // ids.
            const payouts = await payWholeBalance(candidate.accountId, now, stripe);
            state.classification = "released_under_override";
            const ref = `holding_override:${candidate.accountId}:${day}`;
            await planOperatorAlert({
              kind: "holding_override",
              ref,
              subject: `RA5 override payout released despite hold: ${candidate.accountId} — Thingery`,
              payload: {
                title: `T−24h override released the payout — account ${candidate.accountId}`,
                lines: [
                  `Account: ${candidate.accountId} (seller ${candidate.sellerId})`,
                  `Payouts: ${payouts.map((p) => `${p.id} ${p.amount} ${p.currency.toUpperCase()}`).join(", ") || "none"}`,
                  "Actor: balance-sweep RA5 deterministic rule (no fraud indicator).",
                  "Reason: holding-period deadline reached during an active bank-change hold; paid to the credential-auth verified bank on file.",
                  `Ladder alert ids: ${alertRefs.join(", ") || "none"}`,
                ],
              },
            });
            await notifyAutoTransfer(candidate, payouts, now);
          }
        }
        continue;
      }

      if (!facts.transfersActive) {
        state.classification = "account_not_ready";
        continue;
      }

      if (blocked === "requirements") {
        state.classification = "requirements_past_due";
        if (warnMet) await armHoldingLimitAlert(candidate, daysToLimit, day, "past-due requirements");
        continue;
      }

      if (blocked === "no_bank") {
        state.classification = "no_bank";
        // O3: money stays on the balance — chase the seller; the holding_limit
        // alert keeps re-arming while the condition holds (F6).
        for (const to of await sellerNoticeAddresses(candidate.sellerId)) {
          await planAccountNotification({
            recipientId: candidate.sellerId,
            toEmail: to,
            eventType: "seller.payout_add_bank",
            role: "seller",
            subject: "Action needed: add your bank details — Thingery",
            payload: { balance_held: true },
            dedupeKey: `payout_add_bank:${candidate.accountId}:${to}:${day}`,
          });
        }
        if (warnMet) await armHoldingLimitAlert(candidate, daysToLimit, day, "no bank account on file");
        continue;
      }

      if (!triggerMet) {
        // F6 invariant arm: stuck balance near the limit with no payout —
        // re-arms every 24h while the condition holds (day-bucketed key).
        if (warnMet) {
          state.classification = "warned";
          await armHoldingLimitAlert(candidate, daysToLimit, day, "no payout created");
        }
        continue;
      }

      // Trigger: whole-balance payout regardless of any configured minimum.
      try {
        // Decision-time fraud re-check (review F1): never pay on the cached
        // ordering-phase facts alone — the invariant is absolute (RA5).
        if (await freshFraudFlag(candidate.accountId, stripe)) {
          state.classification = "withheld_fraud";
          state.deadlineTier = tier;
          state.detail = "fraud flag raised mid-run (decision-time re-check)";
          await withholdForFraud(candidate, alertRefs, now);
          continue;
        }
        const payouts = await payWholeBalance(candidate.accountId, now, stripe);
        state.classification = "paid";
        await notifyAutoTransfer(candidate, payouts, now);
      } catch (err) {
        if (err instanceof PayoutFraudHoldError) {
          // Choke-point race (THI-2662 PR-B): the flag landed between this
          // path's decision-time re-check above and the gate's own fresh
          // read inside createWholeBalancePayout. The gate refused before
          // any money moved (fail closed) — classify as the RA5 withhold
          // NOW (hold extension + deadline_withhold alert), not on the
          // next daily run. Same flag ⇒ same handling on every path.
          state.classification = "withheld_fraud";
          state.deadlineTier = tier;
          state.detail = "fraud flag raised at the payout gate (choke-point race)";
          await withholdForFraud(candidate, alertRefs, now);
        } else if (err instanceof PayoutScheduleNotManualError) {
          // Schedule drift (§S1): F3's flip gate + the endpoints assert
          // manual; the sweep re-asserts via createWholeBalancePayout and a
          // failure here means the repair path is broken — page once/day.
          state.classification = "sweep_error";
          await planOperatorAlert({
            kind: "sweep_payout_error",
            ref: `sweep_payout_error:${candidate.accountId}:${day}`,
            subject: `Balance sweep could not pay ${candidate.accountId}: schedule not manual — Thingery`,
            payload: {
              title: `Auto-transfer failed — account ${candidate.accountId}`,
              lines: [
                "The payout schedule could not be confirmed manual; the holding-limit guarantee is not enforceable for this account until repaired.",
                "Action: inspect balance_settings on the account and the F3 flip-gate logs; the sweep retries on the next daily run.",
              ],
            },
          });
        } else {
          // Transient (balance conflict, Stripe 5xx): the next daily run
          // retries automatically (O3 recovery — no operator hand-off).
          state.classification = "sweep_error";
          state.detail = (err as Error).message;
          console.error(`[balance-sweep] payout create failed for ${candidate.accountId}:`, (err as Error).message);
        }
      }
    } catch (err) {
      if (err instanceof PayoutFraudHoldError) {
        // Outer choke-point race (THI-2662 PR-B): covers the T−24h override
        // path (payWholeBalance is not in the inner try) and any other
        // PayoutFraudHoldError escaping this account's block — e.g. the
        // flag landing between the override's decision-time re-check and
        // the gate's fresh read. The gate refused before any money moved;
        // withhold now (hold extension + deadline_withhold alert) instead
        // of a bare sweep_error that would delay the re-arm a day.
        // (tier/alertRefs are inner-try locals — the withhold alert simply
        // reports "no ladder alert ids" from here; deadlineTier stays 0.)
        state.classification = "withheld_fraud";
        state.detail = "fraud flag raised at the payout gate (choke-point race)";
        await withholdForFraud(candidate, [], now);
      } else {
        state.classification = "sweep_error";
        state.detail = (err as Error).message;
        console.error(`[balance-sweep] account ${candidate.accountId} failed:`, (err as Error).message);
      }
    }
  }

  console.log(
    `[balance-sweep] run complete: ${states.length} account(s) processed` +
      (backlog > 0 ? `, ${backlog} deferred to the next run` : "") +
      ` — ${states.map((s) => s.classification).join(",")}`,
  );
  return states;
}

/** F6 invariant arm alert: `holding_limit:{account_id}`, re-armed every 24h
 *  while the condition holds (day-bucketed dedupe key). Hold-active accounts
 *  never reach this (RA4 — they are classified bank_change_hold). */
async function armHoldingLimitAlert(
  candidate: Candidate,
  daysToLimit: number | null,
  day: string,
  reason: string,
): Promise<void> {
  await planOperatorAlert({
    kind: "holding_limit",
    ref: `holding_limit:${candidate.accountId}:${day}`,
    subject: `Holding limit warning: ${candidate.accountId} — Thingery`,
    payload: {
      title: `Stuck seller balance — account ${candidate.accountId}`,
      lines: [
        `Account: ${candidate.accountId} (seller ${candidate.sellerId})`,
        `Days until the Stripe holding period: ${daysToLimit !== null ? Math.max(0, daysToLimit).toFixed(1) : "unknown"}`,
        `Reason: ${reason} (re-arms daily while the condition holds, F6)`,
        "Action: unblock the automatic transfer — the next sweep run pays the whole balance once the blocker clears (O3 recovery).",
      ],
    },
  });
}

/** Seller notification + email for an automatic (holding-limit) transfer:
 *  "your balance was sent to your bank automatically (holding limit)". */
async function notifyAutoTransfer(
  candidate: Candidate,
  payouts: Array<{ id: string; amount: number; currency: string }>,
  now: number,
): Promise<void> {
  if (!candidate.email) return;
  await planAccountNotification({
    recipientId: candidate.sellerId,
    toEmail: candidate.email,
    eventType: "seller.payout_auto_transfer",
    role: "seller",
    subject: "Your balance was sent to your bank — Thingery",
    payload: {
      payouts: payouts.map((p) => ({
        id: p.id,
        amount: p.amount,
        currency: p.currency,
        amount_display: (p.amount / 100).toFixed(2),
        currency_display: p.currency.toUpperCase(),
      })),
      reason: "holding_limit",
    },
    dedupeKey: `payout_auto_transfer:${candidate.accountId}:${utcHourBucket(now)}`,
  });
}

/** Default in-process hold-expiry pass (N3): one unref'd timer for that
 *  account. A process restart loses the timer by design — the next daily
 *  sweep run is the fallback path. */
function defaultScheduleHoldExpiryPass(sellerId: string, delayMs: number, reason: string): void {
  const timer = setTimeout(() => {
    runBalanceSweep({ sellerFilter: sellerId })
      .then((states) => console.log(`[balance-sweep] hold-expiry pass done (${reason}):`, states.map((s) => s.classification).join(",") || "none"))
      .catch((err) => console.error(`[balance-sweep] hold-expiry pass failed (${reason}):`, (err as Error).message));
  }, delayMs);
  timer.unref();
}

/** Boot run + daily interval, unref'd — same posture as the other sweeps.
 *  Every gate lives inside runBalanceSweep, so the timer is cheap for
 *  flag-off deployments (O5). */
export function startBalanceSweepTimer(): void {
  runBalanceSweep().catch((err) => console.error("[balance-sweep] boot run failed:", (err as Error).message));
  const timer = setInterval(() => {
    runBalanceSweep().catch((err) => console.error("[balance-sweep] daily run failed:", (err as Error).message));
  }, 24 * 60 * 60 * 1000);
  timer.unref();
}
