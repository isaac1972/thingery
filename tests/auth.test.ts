import { describe, expect, it } from "vitest";
import type { Request } from "express";
import {
  hashPassword,
  verifyPassword,
  signSession,
  parseSession,
  sellerFromSession,
  sellerFromSessionBearer,
  SESSION_COOKIE,
  SESSION_MAX_AGE_S,
} from "../src/auth.js";

describe("password hashing", () => {
  it("round-trips a correct password and rejects a wrong one", () => {
    const stored = hashPassword("correct horse battery");
    expect(verifyPassword("correct horse battery", stored)).toBe(true);
    expect(verifyPassword("wrong password", stored)).toBe(false);
  });

  it("salts: two hashes of the same password differ", () => {
    expect(hashPassword("same")).not.toBe(hashPassword("same"));
  });

  it("rejects malformed or missing hashes", () => {
    expect(verifyPassword("x", null)).toBe(false);
    expect(verifyPassword("x", "garbage")).toBe(false);
  });
});

describe("session tokens (THI-115: server-side expiry + epoch; RC2: random sid)", () => {
  const DAY_MS = 24 * 3600 * 1000;

  it("signs and parses a seller id (round-trip at the default epoch)", () => {
    const token = signSession("11111111-2222-3333-4444-555555555555");
    expect(parseSession(token)).toBe("11111111-2222-3333-4444-555555555555");
  });

  it("emits sellerId.iat.sid.mac with iat pinned to the issue time", () => {
    const now = Date.now();
    const parts = signSession("seller-a", 0, now).split(".");
    expect(parts).toHaveLength(4);
    expect(parts[1]).toBe(String(Math.floor(now / 1000)));
    expect(parts[2].length).toBeGreaterThan(0); // random sid (RC2)
  });

  it("RC2: two mints in the same millisecond carry different sids (rotation)", () => {
    const now = Date.now();
    const a = signSession("seller-a", 0, now);
    const b = signSession("seller-a", 0, now);
    expect(a).not.toBe(b); // the deterministic pre-RC2 mint collided here
    expect(a.split(".")[2]).not.toBe(b.split(".")[2]);
  });

  it("rejects tokens older than 30 days (server-side expiry)", () => {
    expect(parseSession(signSession("seller-a", 0, Date.now() - (SESSION_MAX_AGE_S + 60) * 1000))).toBeNull();
    // Just inside the window still validates.
    expect(parseSession(signSession("seller-a", 0, Date.now() - 29 * DAY_MS))).toBe("seller-a");
  });

  it("rejects a tampered iat — the MAC covers it", () => {
    const [sellerId, , sid, mac] = signSession("seller-a").split(".");
    // Same MAC, forged later issue time: not expired, so only the MAC can reject it.
    const forged = `${sellerId}.${Math.floor(Date.now() / 1000) + 3600}.${sid}.${mac}`;
    expect(parseSession(forged)).toBeNull();
  });

  it("rejects tampered tokens", () => {
    const [, iat, sid, mac] = signSession("seller-a").split(".");
    const forged = `seller-b.${iat}.${sid}.${mac}`;
    expect(parseSession(forged)).toBeNull();
    expect(parseSession("nonsense")).toBeNull();
    expect(parseSession(undefined)).toBeNull();
  });

  it("rejects a tampered sid — the MAC covers it too (RC2)", () => {
    const [sellerId, iat, sid, mac] = signSession("seller-a").split(".");
    const forged = `${sellerId}.${iat}.${sid}x.${mac}`;
    expect(parseSession(forged)).toBeNull();
  });

  it("rejects the pre-THI-115 two-part and pre-RC2 three-part cookie formats", () => {
    // Legacy shapes parse to null at the boundary (fail closed) — every
    // existing cookie logs in again once on deploy (documented trade-off).
    expect(parseSession(`seller-a.${"A".repeat(43)}`)).toBeNull();
    expect(parseSession(`seller-a.${Math.floor(Date.now() / 1000)}.${"A".repeat(43)}`)).toBeNull();
  });

  it("rejects a non-numeric or negative iat, and an empty sid", () => {
    const mac = "A".repeat(43);
    expect(parseSession(`seller-a.notanumber.xxxxxx.${mac}`)).toBeNull();
    expect(parseSession(`seller-a.-5.xxxxxx.${mac}`)).toBeNull();
    expect(parseSession(`seller-a..xxxxxx.${mac}`)).toBeNull();
    expect(parseSession(`seller-a.${Math.floor(Date.now() / 1000)}.${mac}`)).toBeNull(); // missing sid
  });

  it("epoch bump invalidates old cookies; re-signing at the new epoch works", () => {
    expect(parseSession(signSession("seller-a", 0), 1)).toBeNull(); // bumped → revoked
    expect(parseSession(signSession("seller-a", 1), 1)).toBe("seller-a");
  });

  it("sellerFromSessionBearer resolves only from a thgs_ bearer header", async () => {
    const reqWith = (headers: Record<string, string>): Request => ({ headers }) as unknown as Request;
    const bearer = `thgs_${signSession("11111111-2222-3333-4444-555555555555")}`;
    // No header / wrong scheme / API-key prefix / cookie: rejected before any
    // DB access (header-shape gate), so this test runs without Postgres.
    await expect(sellerFromSessionBearer(reqWith({}))).resolves.toBeNull();
    await expect(sellerFromSessionBearer(reqWith({ authorization: `Bearer ${bearer}` }))).resolves.toBeNull(); // thg_ API key shape
    await expect(sellerFromSessionBearer(reqWith({ authorization: `thgs_${bearer}` }))).resolves.toBeNull(); // not Bearer
    // A valid thgs_ bearer with a NON-UUID seller id is rejected by the same
    // UUID gate as cookies (no 22P02 throw).
    const bad = `Bearer thgs_seller-a.${Math.floor(Date.now() / 1000)}.xxxxxxxxxxxx.${"A".repeat(43)}`;
    await expect(sellerFromSessionBearer(reqWith({ authorization: bad }))).resolves.toBeNull();
  });
});

describe("sellerFromSession trust-boundary gate (THI-122 finding 1)", () => {
  const reqWith = (cookie: string): Request => ({ headers: { cookie } }) as unknown as Request;

  it("rejects a non-UUID sellerId segment before the SELECT (no 22P02 throw)", async () => {
    // Review PoC, pre-fix: this cookie reached the UUID-typed SELECT and threw
    // `invalid input syntax for type uuid` → 500 + security_event on /oauth.
    const poc = `${SESSION_COOKIE}=not-a-uuid.1750000000.${"A".repeat(43)}`;
    await expect(sellerFromSession(reqWith(poc))).resolves.toBeNull();
    // Same for other 3-part-but-not-UUID shapes.
    await expect(
      sellerFromSession(reqWith(`${SESSION_COOKIE}=seller.a.1750000000.${"A".repeat(43)}`)),
    ).resolves.toBeNull();
  });
});
