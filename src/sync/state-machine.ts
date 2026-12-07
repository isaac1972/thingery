// Pure availability state machine (spec THI-3122 §3.1). No I/O, no DB — the
// engine (PR 3) applies the returned row inside one transaction and writes an
// availability_events row whenever `event` is non-null. This function and the
// db/schema.sql CHECKs encode the same machine; the schema side is
// regression-tested in tests/availability-schema.test.ts.
//
//   live ──SIGNAL──▶ verify (hidden from ALL agent results immediately)
//   verify ──SIGNAL──▶ delisted        verify ──72h TTL──▶ delisted
//   verify/delisted ──OK──▶ live (reappearance)
//   live ──OK──▶ live (no-op)          delisted ──SIGNAL──▶ delisted (no-op)
//   any ──ERROR──▶ unchanged (never a transition — shop health only)
//   any ──manual_reset──▶ live (admin rollback tool only)

import type { CheckResult, EventReason, SignalDetail, SignalReason } from "./types.js";

export type AvailStatus = "live" | "verify" | "delisted";

/** The item_availability columns this layer owns. prev === null means "no row
 *  yet" — items without a row are live by default (spec §3.1, no backfill). */
export interface AvailState {
  status: AvailStatus;
  signal_count: number;
  last_signal: SignalReason | null;
  verify_since: Date | null;
  last_checked_at: Date | null;
}

export type Trigger =
  | { type: "check"; result: CheckResult }
  | { type: "ttl" }           // sweep: verify rows past the staleness deadline
  | { type: "manual_reset" }; // admin rollback only (never fed by connectors)

export interface MachineOutcome {
  /** Row to upsert; null when nothing changed at all (ERROR, or ttl/reset on
   *  a status where they do not apply). */
  row: AvailState | null;
  /** availability_events payload (from ≠ to always holds); null = no
   *  transition happened, so no event row (spec §4: no event spam). */
  event: { from: AvailStatus; to: AvailStatus; reason: EventReason; detail?: SignalDetail } | null;
}

const fresh = (now: Date): AvailState => ({
  status: "live", signal_count: 0, last_signal: null, verify_since: null, last_checked_at: now,
});

export function stepAvailability(prev: AvailState | null, trigger: Trigger, now: Date): MachineOutcome {
  // OK checks create the row on first sight ("rows only exist after the first
  // check"); ttl/manual_reset on a missing row are no-ops.
  if (prev === null && (trigger.type === "ttl" || trigger.type === "manual_reset")) {
    return { row: null, event: null };
  }
  const cur: AvailState = prev ?? fresh(now);
  const refresh = (over: Partial<AvailState>): AvailState => ({ ...cur, last_checked_at: now, ...over });

  if (trigger.type === "check") {
    const r = trigger.result;
    if (r.kind === "error") return { row: null, event: null }; // ERROR never touches the table

    if (r.kind === "signal") {
      switch (cur.status) {
        case "live":
          return {
            row: refresh({ status: "verify", signal_count: 1, last_signal: r.reason, verify_since: now }),
            event: { from: "live", to: "verify", reason: r.reason, detail: r.detail },
          };
        case "verify":
          return {
            row: refresh({ status: "delisted", signal_count: 2, last_signal: r.reason, verify_since: null }),
            event: { from: "verify", to: "delisted", reason: r.reason, detail: r.detail },
          };
        case "delisted":
          // Sold-state confirmed; refresh last_signal but no event spam.
          return { row: refresh({ last_signal: r.reason }), event: null };
      }
    }

    // OK: sold-side evidence gone → relist anything hidden; refresh live.
    switch (cur.status) {
      case "live":
        return { row: refresh({}), event: null };
      case "verify":
      case "delisted":
        return {
          row: { status: "live", signal_count: 0, last_signal: null, verify_since: null, last_checked_at: now },
          event: { from: cur.status, to: "live", reason: "reappearance" },
        };
    }
  }

  if (trigger.type === "ttl") {
    // Only verify rows carry a deadline; the sweep feeds only those.
    if (cur.status !== "verify") return { row: null, event: null };
    return {
      // signal_count stays 1 (TTL path keeps its one signal — schema CHECK).
      row: refresh({ status: "delisted", verify_since: null }),
      event: { from: "verify", to: "delisted", reason: "ttl_expired" },
    };
  }

  // manual_reset: force live from any hidden state; on live it is a no-op.
  if (cur.status === "live") return { row: refresh({}), event: null };
  return {
    row: { status: "live", signal_count: 0, last_signal: null, verify_since: null, last_checked_at: now },
    event: { from: cur.status, to: "live", reason: "manual_reset" },
  };
}
