// Email-outbox delivery sweep (THI-760 plan Phase 1 / THI-763 PR 4; plan
// §2.2/§4 sweep 2). Claims due outbox rows and walks each through the
// explicit state machine:
//
//   pending --send ok--> sent
//   pending --permanent skip (no address / unverified)--> skipped
//   pending --send fail, attempts < MAX--> pending (next_attempt_at = now + backoff)
//   pending --send fail, attempts >= MAX--> dead
//   pending --older than NOTIFY_MAX_AGE_HOURS--> skipped:stale (THI-1043)
//
// Every transition is one guarded UPDATE; rows are claimed with
// FOR UPDATE SKIP LOCKED so a second app instance can never double-send, and
// the claim itself is inside the sweep transaction. Rate caps
// (per-recipient/hour, per-run) leave rows pending — an over-cap recipient is
// never burned an attempt. With NOTIFY_EMAIL_ENABLED=false (the default)
// the sweep claims nothing: outbox rows accumulate pending — the dark-deploy
// posture the board asked for. The same nothing-happens posture applies
// when the flag is on but the mailer is dry-run (THI-1046: the
// enabled-without-RESEND_API_KEY misconfiguration) — a dry-run send must
// never flip a row to the terminal 'sent'.

import { pool } from "../db.js";
import type { PoolClient } from "pg";
import { notifyConfig, type NotifyConfig } from "../config.js";
import type { Mailer, MailSendResult } from "../mailer.js";
import { renderOrderEmail } from "./templates.js";
import { emailAllowedByPrefs, parseNotificationPrefs } from "./prefs.js";
import { planOperatorAlert } from "./operator.js";

/** Claim batch per pass (plan §4: "small batches"; per-run cap default 50
 *  bounds it further). */
const CLAIM_BATCH = 50;
/** Dead-letter after this many failed attempts (plan §2.2: 1m→…→6h ladder). */
export const MAX_ATTEMPTS = 8;
/** Exponential backoff: 1m, 2m, 4m, … capped at 6h. */
export function backoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** (attempts - 1), 6 * 3_600_000);
}

interface OutboxRow {
  id: string;
  notification_id: string | null;
  to_email: string;
  subject: string;
  template: string;
  payload: Record<string, unknown>;
  attempts: number;
}

/** Sender identity per mail class (THI-1280): transactional order lifecycle
 * rows (buyer/seller namespaces) send as the configured transactional from
 * (noreply@ — same identity the verification mail uses via the adapter
 * default); digests and operator alerts send as notifications@ so the
 * market-notification stream stays distinguishable from transactional mail.
 * Replies to both route to support@ (replyToAddress, stamped below and
 * applied adapter-wide for the direct verification path too). */
function senderFor(row: OutboxRow, cfg: NotifyConfig): string {
  return row.template.startsWith("digest.") ||
    row.template.startsWith("operator.") ||
    row.template.startsWith("ops.")
    ? cfg.digestFromAddress
    : cfg.fromAddress;
}

export interface DeliveryReport {
  claimed: number;
  sent: number;
  skipped: number;
  retried: number;
  dead: number;
  rateLimited: number;
  /** Rows bulk-skipped by the staleness cutoff this pass (THI-1043) —
   *  terminal `skipped` with last_error 'skipped:stale'; counted separately
   *  from the gate skips so a post-downtime sweep is legible in the log. */
  staleSkipped: number;
}

type SkipReason = "no_address" | "not_verified" | "bounced" | "opted_out";

// All three markers run on the sweep's transaction client: the claim holds
// FOR UPDATE locks on these rows, so a pool connection would deadlock
// against the sweep's own transaction (and then hit the pool's 3s
// statement_timeout) — same-connection updates never block.
async function markSent(db: PoolClient, id: string, providerMessageId?: string): Promise<void> {
  await db.query(
    `UPDATE email_outbox SET status = 'sent', sent_at = now(), provider_message_id = $2,
            attempts = attempts + 1, last_error = NULL WHERE id = $1`,
    [id, providerMessageId ?? null],
  );
}

async function markSkipped(db: PoolClient, id: string, reason: SkipReason): Promise<void> {
  await db.query(
    `UPDATE email_outbox SET status = 'skipped', attempts = attempts + 1, last_error = $2 WHERE id = $1`,
    [id, `skipped:${reason}`],
  );
}

/** Account gates resolved by `to_email` (unique in sellers): one lookup
 *  returns verification, bounce suppression, and preferences together —
 *  THE one place plan §5's policy classes are enforced (Phase 2 / THI-780):
 *  unverified → skip (Phase 0 gate), bounced → skip (never hammer a
 *  bouncing address), opted-out per class → skip (money class locked on).
 *  Rows whose address matches no account (stale snapshot, removed account)
 *  skip as not_verified — fail closed. */
async function accountGate(
  db: PoolClient,
  row: OutboxRow,
): Promise<{ ok: true } | { ok: false; reason: SkipReason }> {
  // Internal operator rows (notification_id NULL, operator.* / ops.*
  // template) ride the outbox for delivery/retry but are not account mail —
  // no account gates apply (operator-alerts PR of this phase; ops.* is the
  // THI-1451 item-report mirror — the report alias is an internal mailbox,
  // not a marketplace account, so the Phase 0 gate deliberately bypasses it).
  // THI-2294 SB-2 (spec rev 6 N4): account-less security.* rows get the same
  // exemption — these are the security notices (bank change, email change).
  // They MUST NOT be suppressible: the account gate resolves by to_email,
  // which for the previous-address copy belongs to no account (fail-closed
  // skip would silence the exact alarm N4 exists for), and an attacker with
  // a hijacked session can flip prefs/bounce state — security mail is the
  // one class that must land regardless. PII discipline F6: payloads carry
  // ids, addresses and hold timestamps only.
  if (row.notification_id === null &&
      (row.template.startsWith("operator.") || row.template.startsWith("ops.") ||
       row.template.startsWith("security."))) {
    return { ok: true };
  }
  const acct = await db.query<{ verified: boolean; bounced: boolean; prefs: unknown }>(
    `SELECT (email_verified_at IS NOT NULL) AS verified,
            (email_bounced_at IS NOT NULL) AS bounced,
            profile->'notification_prefs' AS prefs
       FROM sellers WHERE email = $1`,
    [row.to_email],
  );
  const a = acct.rows[0];
  if (!a || !a.verified) return { ok: false, reason: "not_verified" };
  if (a.bounced) return { ok: false, reason: "bounced" };
  if (!emailAllowedByPrefs(parseNotificationPrefs(a.prefs), row.template)) {
    return { ok: false, reason: "opted_out" };
  }
  return { ok: true };
}

async function markFailure(db: PoolClient, row: OutboxRow, error: string): Promise<"retried" | "dead"> {
  const attempts = row.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await db.query(
      `UPDATE email_outbox SET status = 'dead', attempts = $2, last_error = $3 WHERE id = $1`,
      [row.id, attempts, error],
    );
    // THI-780 PR 4: dead-letters surface in the operator mailbox too (once
    // per outbox row, opalert dedupe; same transaction — the alert and the
    // dead status commit together). Log-only posture when the env is unset.
    await planOperatorAlert({
      kind: "dead_letter",
      ref: row.id,
      subject: `Email dead-lettered (${row.template}) — Thingery`,
      payload: {
        title: `Outbox row dead after ${MAX_ATTEMPTS} attempts`,
        lines: [
          `Outbox: ${row.id}`,
          `To: ${row.to_email || "(no address)"}`,
          `Template: ${row.template}`,
          `Error: ${error.slice(0, 300)}`,
        ],
      },
      client: db,
    });
    return "dead";
  }
  await db.query(
    `UPDATE email_outbox SET attempts = $2, last_error = $3, next_attempt_at = now() + ($4 || ' milliseconds')::interval
      WHERE id = $1`,
    [row.id, attempts, error, String(backoffMs(attempts))],
  );
  return "retried";
}

/**
 * One delivery pass. Pure-ish seams: `mailer` and `now` are injectable so
 * tests drive every transition without a provider.
 */
export async function runNotifyDelivery(
  cfg: NotifyConfig = notifyConfig(),
  mailer: Mailer,
  now: Date = new Date(),
): Promise<DeliveryReport> {
  const report: DeliveryReport = { claimed: 0, sent: 0, skipped: 0, retried: 0, dead: 0, rateLimited: 0, staleSkipped: 0 };
  if (!cfg.emailEnabled) return report; // dark deploy: claim nothing
  // THI-1046 (Security review THI-1042 — fail-securely): flag on but mailer
  // dry-run is exactly the "enabled without RESEND_API_KEY" boot state
  // (buildMailer fails closed to DryRunMailer, whose send() always reports
  // ok with no provider id). Claiming here would flip rows to the terminal
  // 'sent' with nothing delivered — silent loss plus a false-positive ops
  // check on "pending → sent". Misconfiguration window = dark window:
  // transition nothing, leave rows pending (recoverable); the THI-1043
  // staleness cutoff ages the backlog out on the first healthy sweep after
  // the key lands. The buildMailer boot error is the operator's signal.
  if (mailer.kind !== "provider") return report;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Staleness cutoff (THI-1043), before the claim: pending rows older than
    // NOTIFY_MAX_AGE_HOURS (default 48h) are bulk-skipped so that enabling
    // email after a dark period never sends old notices — and so an old
    // backlog cannot crowd fresh rows out of the claim batch. Age is judged
    // against the injectable `now`; due-ness is irrelevant (a rate-limited
    // row left pending for days is just as stale). Same SKIP LOCKED
    // concurrency contract as the claim below (multi-instance safe);
    // 'skipped:stale' keeps the reason distinguishable from gate skips
    // (no_address/not_verified/bounced/opted_out) and from manual ops skips.
    const cutoff = new Date(now.getTime() - cfg.maxAgeHours * 3_600_000);
    const stale = await client.query(
      `UPDATE email_outbox o
          SET status = 'skipped', attempts = o.attempts + 1, last_error = 'skipped:stale'
         FROM (SELECT id FROM email_outbox
                WHERE status = 'pending' AND created_at < $1
                FOR UPDATE SKIP LOCKED) s
        WHERE o.id = s.id`,
      [cutoff],
    );
    report.staleSkipped = stale.rowCount ?? 0;
    // Claim due rows (SKIP LOCKED: multi-instance safe), oldest first.
    const claimed = await client.query<OutboxRow>(
      `SELECT id, notification_id, to_email, subject, template, payload, attempts
         FROM email_outbox
        WHERE status = 'pending' AND next_attempt_at <= now()
        ORDER BY created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [Math.min(CLAIM_BATCH, cfg.maxSendsPerSweep)],
    );
    report.claimed = claimed.rows.length;
    if (claimed.rows.length === 0) {
      await client.query("COMMIT");
      return report;
    }

    // Group by recipient — per-recipient hourly cap (default 6/h) counts
    // sends already recorded in this hour; over-cap rows stay pending
    // WITHOUT burning an attempt.
    const sentThisHour = new Map<string, number>();
    if (cfg.maxEmailsPerRecipientPerHour > 0) {
      const counts = await client.query<{ to_email: string; c: string }>(
        `SELECT to_email, count(*)::text AS c FROM email_outbox
          WHERE status = 'sent' AND sent_at > now() - interval '1 hour'
          GROUP BY to_email`,
      );
      for (const r of counts.rows) sentThisHour.set(r.to_email, Number(r.c));
    }

    for (const row of claimed.rows) {
      if (row.to_email === "") {
        await markSkipped(client, row.id, "no_address");
        report.skipped++;
        continue;
      }
      // Account gates — Phase 0 verification, bounce suppression, and the
      // Phase 2 preference policy classes, all in one place (accountGate):
      // not_verified / bounced / opted_out are permanent skips.
      const gate = await accountGate(client, row);
      if (!gate.ok) {
        await markSkipped(client, row.id, gate.reason);
        report.skipped++;
        continue;
      }
      const used = sentThisHour.get(row.to_email) ?? 0;
      if (used >= cfg.maxEmailsPerRecipientPerHour) {
        report.rateLimited++; // leave pending; next sweep re-claims
        continue;
      }

      let result: MailSendResult;
      try {
        const rendered = renderOrderEmail(row.template.replace(/\.v1$/, ""), row.payload, cfg.publicBaseUrl);
        // THI-780 PR 2: opt-in mail (digests) carries a one-click unsubscribe
        // URL in its payload — stamp the standard headers when present. The
        // body always carries the link too (provider header-stripping hedge).
        const unsubscribeUrl =
          typeof row.payload.unsubscribe_url === "string" ? row.payload.unsubscribe_url : undefined;
        result = await mailer.send({
          to: row.to_email,
          from: senderFor(row, cfg),
          replyTo: cfg.replyToAddress,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
          idempotencyKey: `outbox-${row.id}`, // stable across retries
          ...(unsubscribeUrl
            ? {
                headers: {
                  "List-Unsubscribe": `<${unsubscribeUrl}>`,
                  "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
                },
              }
            : {}),
        });
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (result.ok) {
        await markSent(client, row.id, result.providerMessageId);
        sentThisHour.set(row.to_email, used + 1);
        report.sent++;
      } else {
        const outcome = await markFailure(client, row, result.error);
        report[outcome]++;
      }
    }
    await client.query("COMMIT");
    return report;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Boot run + interval, same posture as the fan-out timer. */
export function startNotifyDeliveryTimer(cfg: NotifyConfig = notifyConfig(), mailer: Mailer): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await runNotifyDelivery(cfg, mailer);
      if (r.claimed > 0 || r.staleSkipped > 0) console.log(`[notify-delivery] ${JSON.stringify(r)}`);
    } catch (err) {
      console.error("[notify-delivery] sweep failed:", err);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), cfg.sweepIntervalMinutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
