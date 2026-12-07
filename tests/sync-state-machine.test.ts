// Pure availability state machine transitions (spec THI-3122 §3.1). The
// machine and the db/schema.sql CHECKs encode the same rules — this suite
// pins every legal transition and every no-op on the function side, while
// tests/availability-schema.test.ts pins the DDL side.
import { describe, expect, it } from "vitest";
import { stepAvailability, type AvailState, type Trigger } from "../src/sync/state-machine.js";
import type { CheckResult, SignalReason } from "../src/sync/types.js";

const NOW = new Date("2026-12-06T12:00:00Z");
const LATER = new Date("2026-12-06T12:05:00Z");

const live: AvailState = { status: "live", signal_count: 0, last_signal: null, verify_since: null, last_checked_at: NOW };
const verify1: AvailState = { status: "verify", signal_count: 1, last_signal: "http_404", verify_since: NOW, last_checked_at: NOW };
const delisted: AvailState = { status: "delisted", signal_count: 2, last_signal: "http_404", verify_since: null, last_checked_at: NOW };

const check = (result: CheckResult): Trigger => ({ type: "check", result });
const signal = (reason: SignalReason): Trigger => check({ kind: "signal", reason });

describe("stepAvailability — SIGNAL path (fail-closed hiding)", () => {
  it("live + first signal → verify (hidden immediately), row created", () => {
    const out = stepAvailability(live, signal("http_404"), LATER);
    expect(out.event).toEqual({ from: "live", to: "verify", reason: "http_404" });
    expect(out.row).toMatchObject({
      status: "verify", signal_count: 1, last_signal: "http_404",
      verify_since: LATER, last_checked_at: LATER,
    });
  });

  it("null row (never synced) + first signal → verify, same as live", () => {
    const out = stepAvailability(null, signal("qty_zero"), LATER);
    expect(out.event?.from).toBe("live");
    expect(out.row?.status).toBe("verify");
  });

  it("verify + second signal → delisted (confirmed)", () => {
    const out = stepAvailability(verify1, signal("http_404"), LATER);
    expect(out.event).toEqual({ from: "verify", to: "delisted", reason: "http_404" });
    expect(out.row).toMatchObject({ status: "delisted", signal_count: 2, verify_since: null });
  });

  it("delisted + signal → no-op row refresh, NO event (no spam)", () => {
    const out = stepAvailability(delisted, signal("out_of_stock"), LATER);
    expect(out.event).toBeNull();
    expect(out.row).toMatchObject({ status: "delisted", signal_count: 2, last_signal: "out_of_stock", last_checked_at: LATER });
  });
});

describe("stepAvailability — OK path (reappearance / refresh)", () => {
  it("live + ok → no-op, last_checked_at refreshed, no event", () => {
    const out = stepAvailability(live, check({ kind: "ok" }), LATER);
    expect(out.event).toBeNull();
    expect(out.row).toMatchObject({ status: "live", signal_count: 0, last_checked_at: LATER });
  });

  it("null row + ok → live row created, no event (first successful check)", () => {
    const out = stepAvailability(null, check({ kind: "ok" }), LATER);
    expect(out.event).toBeNull();
    expect(out.row).toMatchObject({ status: "live", signal_count: 0, last_checked_at: LATER });
  });

  it("verify + ok → relisted (reappearance), all signal state reset", () => {
    const out = stepAvailability(verify1, check({ kind: "ok" }), LATER);
    expect(out.event).toEqual({ from: "verify", to: "live", reason: "reappearance" });
    expect(out.row).toEqual({ status: "live", signal_count: 0, last_signal: null, verify_since: null, last_checked_at: LATER });
  });

  it("delisted + ok → auto-relisted (reappearance)", () => {
    const out = stepAvailability(delisted, check({ kind: "ok" }), LATER);
    expect(out.event).toEqual({ from: "delisted", to: "live", reason: "reappearance" });
    expect(out.row?.status).toBe("live");
    expect(out.row?.signal_count).toBe(0);
  });
});

describe("stepAvailability — ERROR path and sweep triggers", () => {
  it("any + error → nothing written, no event (ERROR never touches the table)", () => {
    for (const prev of [null, live, verify1, delisted]) {
      const out = stepAvailability(prev, check({ kind: "error", detail: "timeout" }), LATER);
      expect(out.row).toBeNull();
      expect(out.event).toBeNull();
    }
  });

  it("ttl sweep: verify past deadline → delisted (ttl_expired), keeps its one signal", () => {
    const out = stepAvailability(verify1, { type: "ttl" }, LATER);
    expect(out.event).toEqual({ from: "verify", to: "delisted", reason: "ttl_expired" });
    expect(out.row).toMatchObject({ status: "delisted", signal_count: 1, last_signal: "http_404", verify_since: null });
  });

  it("ttl sweep only acts on verify rows", () => {
    for (const prev of [null, live, delisted]) {
      const out = stepAvailability(prev, { type: "ttl" }, LATER);
      expect(out.row).toBeNull();
      expect(out.event).toBeNull();
    }
  });

  it("manual_reset: hidden → live (reason manual_reset)", () => {
    for (const prev of [verify1, delisted]) {
      const out = stepAvailability(prev, { type: "manual_reset" }, LATER);
      expect(out.event).toEqual({ from: prev.status, to: "live", reason: "manual_reset" });
      expect(out.row).toEqual({ status: "live", signal_count: 0, last_signal: null, verify_since: null, last_checked_at: LATER });
    }
  });

  it("manual_reset on live/null is a no-op event-wise", () => {
    const out = stepAvailability(live, { type: "manual_reset" }, LATER);
    expect(out.event).toBeNull();
    expect(out.row?.status).toBe("live");
    expect(stepAvailability(null, { type: "manual_reset" }, LATER).row).toBeNull();
  });
});

describe("stepAvailability — every produced shape satisfies the schema CHECKs", () => {
  // Mirrors of the db/schema.sql item_availability CHECKs, applied to whatever
  // the machine emits. Any drift between the two encodings fails here.
  const guards = (r: NonNullable<ReturnType<typeof stepAvailability>["row"]>): string[] => {
    const errs: string[] = [];
    if (r.status === "verify" && r.verify_since === null) errs.push("verify needs verify_since");
    if (r.status === "verify" && r.signal_count < 1) errs.push("verify needs signal_count>=1");
    if (r.status !== "live" && r.signal_count < 1) errs.push("hidden needs signal_count>=1");
    if (r.status === "delisted" && !(r.signal_count === 2 || r.last_signal !== null)) errs.push("delisted needs 2 signals or a signal");
    if (r.signal_count !== 0 && r.last_signal === null) errs.push("signal_count needs last_signal");
    if (r.signal_count < 0 || r.signal_count > 2) errs.push("signal_count out of range");
    return errs;
  };
  const states = [null, live, verify1, delisted];
  const triggers: Trigger[] = [
    check({ kind: "ok" }),
    check({ kind: "signal", reason: "out_of_stock" }),
    check({ kind: "error", detail: "x" }),
    { type: "ttl" },
    { type: "manual_reset" },
  ];

  it("all (state, trigger) pairs emit guard-clean rows", () => {
    for (const prev of states) {
      for (const t of triggers) {
        const out = stepAvailability(prev, t, LATER);
        if (out.row) expect(guards(out.row), `${prev?.status ?? "null"} × ${t.type}`).toEqual([]);
        if (out.event) expect(out.event.from).not.toBe(out.event.to); // schema: from_status <> to_status
      }
    }
  });
});
