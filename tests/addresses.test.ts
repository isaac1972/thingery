// Saved addresses v1 core (spec docs/specs/saved-addresses.md, rollout
// step 1) — src/addresses.ts: validation ordering (rejections before any
// query), the race-safe 10-address cap (N1: INSERT…SELECT returns zero
// rows → AddressLimitError), owner-scoped 404 discipline, clear-then-set
// default transactions (N5), the C2 summary allowlist (name, street and
// postal code can never appear in addressToSummary output), and
// content-free address_write events (N3).
//
// Part 1 is pure (pool.connect/query mocked, mirroring tests/wanted.test.ts
// conventions). Part 2 is DB-backed (skips when no Postgres is reachable);
// like wanted.test.ts it never TRUNCATEs — it seeds uniquely-emailed
// sellers and cleans up just those rows via the account cascade.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, it, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { pool } from "../src/db.js";
import { CountryCodeError } from "../src/countries.js";
import {
  MAX_ADDRESSES_PER_ACCOUNT,
  MAX_VERIFICATION_SUGGESTED_LENGTH,
  AddressLimitError,
  AddressValidationError,
  AddressNotFoundError,
  addressToSummary,
  addressVerificationLimiter,
  deleteAddress,
  getOwnedAddress,
  listAddresses,
  markAddressUsed,
  parseAddressVerification,
  saveAddress,
  updateAddress,
  verifyAddressAdvisory,
  type AccountAddressRow,
  type AddressInput,
} from "../src/addresses.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const ADDRESS_ID = "22222222-2222-4222-8222-222222222222";

function input(overrides: Partial<AddressInput> = {}): AddressInput {
  return {
    label: "Home",
    name: "Ada Lovelace",
    line1: "Via Roma 1",
    city: "Milano",
    postal_code: "20121",
    country: "IT",
    ...overrides,
  };
}

function row(overrides: Partial<AccountAddressRow> = {}): AccountAddressRow {
  return {
    id: ADDRESS_ID,
    account_id: ACCOUNT_ID,
    label: "Home",
    name: "Ada Lovelace",
    line1: "Via Roma 1",
    line2: null,
    city: "Milano",
    postal_code: "20121",
    country: "IT",
    is_default: false,
    verification: { status: "not_checked" },
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
    last_used_at: null,
    ...overrides,
  };
}

/** Transactional calls run on a checked-out client; plain calls use
 *  pool.query. Both are spied here with per-query queued results. */
function mockDb(queue: Array<{ rows?: unknown[]; rowCount?: number | null }>) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  // Transaction control statements pass through without consuming the
  // queued per-statement results — tests queue results for the real work
  // (UPDATE/INSERT/DELETE), not for BEGIN/COMMIT/ROLLBACK.
  const isControl = (sql: string) => /^(BEGIN|COMMIT|ROLLBACK)\s*$/.test(sql.trim());
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (isControl(sql)) return { rows: [], rowCount: 0 };
      const next = queue.shift();
      return { rows: next?.rows ?? [], rowCount: next?.rowCount ?? next?.rows?.length ?? 0 };
    }),
    release: vi.fn(),
  };
  const connectSpy = vi.spyOn(pool, "connect").mockResolvedValue(client as never);
  const querySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    if (isControl(sql)) return { rows: [], rowCount: 0 };
    const next = queue.shift();
    return { rows: next?.rows ?? [], rowCount: next?.rowCount ?? next?.rows?.length ?? 0 };
  }) as never);
  return { queries, connectSpy, querySpy };
}

function spyLog() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

function events(spy: ReturnType<typeof spyLog>): Record<string, unknown>[] {
  return spy.mock.calls
    .map((c) => c[0])
    .filter((v): v is string => typeof v === "string")
    .map((line) => JSON.parse(line))
    .filter((o) => typeof o === "object" && o !== null && "type" in o && "ts" in o);
}

function addressEvents(spy: ReturnType<typeof spyLog>): Record<string, unknown>[] {
  return events(spy).filter((e) => e.type === "address_write");
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Part 1 — pure: validation ordering, cap race, 404 discipline, C2, events

describe("saveAddress", () => {
  it("rejects invalid shape before any query or connect", async () => {
    const { connectSpy, querySpy } = mockDb([]);
    await expect(saveAddress(ACCOUNT_ID, input({ label: "" }))).rejects.toBeInstanceOf(AddressValidationError);
    await expect(saveAddress(ACCOUNT_ID, input({ country: "XX" }))).rejects.toBeInstanceOf(CountryCodeError);
    await expect(saveAddress(ACCOUNT_ID, input({ postal_code: "" }))).rejects.toBeInstanceOf(AddressValidationError);
    expect(connectSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it("normalizes a lowercase country before the insert", async () => {
    const { queries } = mockDb([{ rows: [row()] }]);
    await saveAddress(ACCOUNT_ID, input({ country: "it" }));
    const insert = queries.find((q) => q.sql.startsWith("INSERT"));
    expect(insert?.params).toContain("IT");
  });

  it("maps a lost cap race (zero inserted rows) to AddressLimitError with ROLLBACK (N1)", async () => {
    const log = spyLog();
    const { queries } = mockDb([{ rows: [] }]);
    await expect(saveAddress(ACCOUNT_ID, input())).rejects.toBeInstanceOf(AddressLimitError);
    const sql = queries.map((q) => q.sql).join("\n");
    expect(sql).toContain("BEGIN");
    expect(sql).toContain("ROLLBACK");
    expect(sql).not.toContain("COMMIT");
    // The cap is enforced in the INSERT itself, not a separate check query.
    expect(queries.filter((q) => q.sql.startsWith("SELECT"))).toHaveLength(0);
    const [event] = addressEvents(log);
    expect(event).toMatchObject({ type: "address_write", action: "save", outcome: "rejected", sellerId: ACCOUNT_ID });
    expect("addressId" in event).toBe(false); // no address exists yet — nothing to name
  });

  it("clears the previous default in the same transaction when saving a default (N5)", async () => {
    const log = spyLog();
    const { queries } = mockDb([{ rows: [] }, { rows: [row({ is_default: true })] }]);
    const saved = await saveAddress(ACCOUNT_ID, input(), { isDefault: true });
    expect(saved.is_default).toBe(true);
    expect(queries[0].sql).toBe("BEGIN");
    const clear = queries.find((q) => q.sql.startsWith("UPDATE"));
    expect(clear?.sql).toMatch(/UPDATE account_addresses SET is_default = false/);
    expect(clear?.sql).not.toContain("id <>"); // a save clears every default
    const insert = queries.find((q) => q.sql.startsWith("INSERT"));
    expect(insert?.params).toEqual([
      ACCOUNT_ID, "Home", "Ada Lovelace", "Via Roma 1", null, "Milano", "20121", "IT",
      true, MAX_ADDRESSES_PER_ACCOUNT, // the cap rides in the INSERT itself (N1)
    ]);
  });

  it("logs a content-free success event", async () => {
    const log = spyLog();
    mockDb([{ rows: [row()] }]);
    await saveAddress(ACCOUNT_ID, input());
    const [event] = addressEvents(log);
    expect(event).toMatchObject({ type: "address_write", action: "save", outcome: "success", addressId: ADDRESS_ID, sellerId: ACCOUNT_ID });
    expect(JSON.stringify(event)).not.toContain("Milano");
    expect(JSON.stringify(event)).not.toContain("Via Roma");
  });
});

describe("ownership and delete", () => {
  it("getOwnedAddress treats a foreign id as not found", async () => {
    mockDb([{ rows: [] }]);
    await expect(getOwnedAddress(ACCOUNT_ID, ADDRESS_ID)).rejects.toBeInstanceOf(AddressNotFoundError);
  });

  it("deleteAddress with zero deleted rows is not_found plus a rejected event", async () => {
    const log = spyLog();
    mockDb([{ rowCount: 0, rows: [] }]);
    await expect(deleteAddress(ACCOUNT_ID, ADDRESS_ID)).rejects.toBeInstanceOf(AddressNotFoundError);
    expect(addressEvents(log)).toHaveLength(1);
    expect(addressEvents(log)[0]).toMatchObject({ action: "delete", outcome: "rejected" });
  });

  it("deleteAddress is a hard delete scoped to id AND owner", async () => {
    const log = spyLog();
    const { queries } = mockDb([{ rowCount: 1, rows: [row()] }]);
    await deleteAddress(ACCOUNT_ID, ADDRESS_ID);
    expect(queries[0].sql).toMatch(/^DELETE FROM account_addresses WHERE id = \$1 AND account_id = \$2$/);
    expect(addressEvents(log)[0]).toMatchObject({ action: "delete", outcome: "success" });
  });
});

describe("updateAddress", () => {
  it("rejects invalid input before any query", async () => {
    const { querySpy } = mockDb([]);
    await expect(
      updateAddress(ACCOUNT_ID, ADDRESS_ID, { address: input({ name: "" }), is_default: false }),
    ).rejects.toBeInstanceOf(AddressValidationError);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it("zero updated rows rolls back and answers not_found", async () => {
    const { queries } = mockDb([{ rows: [] }]);
    await expect(
      updateAddress(ACCOUNT_ID, ADDRESS_ID, { address: input(), is_default: false }),
    ).rejects.toBeInstanceOf(AddressNotFoundError);
    expect(queries.map((q) => q.sql).join("\n")).toContain("ROLLBACK");
  });

  it("clear-then-set keeps one default when promoting another address (N5)", async () => {
    const { queries } = mockDb([{ rows: [] }, { rows: [row({ is_default: true })] }]);
    const updated = await updateAddress(ACCOUNT_ID, ADDRESS_ID, { address: input(), is_default: true });
    expect(updated.is_default).toBe(true);
    expect(queries[0].sql).toBe("BEGIN");
    const clear = queries.find((q) => q.sql.startsWith("UPDATE") && q.sql.includes("is_default = false"));
    expect(clear?.sql).toContain("id <> $2"); // never clears the row being promoted
    expect(queries.filter((q) => q.sql.startsWith("UPDATE") && q.sql.includes("SET label"))).toHaveLength(1);
  });
});

describe("addressToSummary (C2 allowlist)", () => {
  it("returns exactly id, label, city, country, is_default, verification", () => {
    const summary = addressToSummary(row({ verification: { status: "suggested", checked_at: "2026-01-01T00:00:00Z", suggested: "Via Roma 10" } }));
    expect(summary).toEqual({
      id: ADDRESS_ID,
      label: "Home",
      city: "Milano",
      country: "IT",
      is_default: false,
      verification: "suggested",
    });
    // The C2 invariant, pinned: no street, name or postal code, and the
    // stored `suggested` correction text never rides along either.
    for (const banned of ["Via Roma 1", "Via Roma 10", "Ada Lovelace", "20121", "checked_at"]) {
      expect(JSON.stringify(summary)).not.toContain(banned);
    }
  });

  it("treats a malformed verification object as not_checked", () => {
    const summary = addressToSummary(row({ verification: undefined as never }));
    expect(summary.verification).toBe("not_checked");
  });
});

// ---------------------------------------------------------------------------
// Advisory verification (spec "Verification (advisory)", rollout step 4,
// amended: the ACTIVE provider verifies — one provider per deployment covers
// labels, tracking and verification). Tests drive the production path:
// SHIPPING_PROVIDER=shippo + SHIPPO_API_KEY with the global fetch stubbed.

/** Shippo v2 validate fixture built from the recorded key fields. */
function shippoValidateBody(result: {
  value: "valid" | "partially_valid" | "invalid";
  recommended?: boolean; // attach a recommended_address (corrected fields below)
  score?: "high" | "medium" | "low";
  changed?: string[];
  address?: Partial<AddressInput>; // the recommended_address overrides
}): Record<string, unknown> {
  const a = result.address ?? {};
  const analysis: Record<string, unknown> = {
    validation_result: { value: result.value },
    changed_attributes: result.changed ?? (result.recommended ? ["postal"] : []),
  };
  if (result.score) analysis.confidence_result = { score: result.score };
  return {
    analysis,
    ...(result.recommended
      ? {
          recommended_address: {
            address_line_1: a.line1 ?? "Via Roma 1",
            ...(a.line2 !== undefined ? { address_line_2: a.line2 } : {}),
            city_locality: a.city ?? "Milano",
            postal_code: a.postal_code ?? "20121",
            country_code: a.country ?? "IT",
          },
        }
      : {}),
  };
}

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status }) as Response;

function stubShippo(body: Record<string, unknown>, calls: number[] = []): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      calls.push(1);
      return jsonRes(body);
    }),
  );
}

function setShippoEnv(): void {
  process.env.SHIPPING_PROVIDER = "shippo";
  process.env.SHIPPO_API_KEY = "shippo_test_KEY";
}

function clearProviderEnv(): void {
  for (const n of ["SHIPPING_PROVIDER", "SHIPPO_API_KEY", "SHIPPO_WEBHOOK_SECRET", "EASYPOST_API_KEY", "SENDCLOUD_API_KEY", "SENDCLOUD_VALIDATE_CARRIER_CODE"]) {
    delete process.env[n];
  }
}

describe("advisory verification — verifyAddressAdvisory (spec step 4, provider seam)", () => {
  beforeEach(() => {
    addressVerificationLimiter.reset();
    clearProviderEnv(); // tests must never read the host env
  });
  afterEach(() => {
    addressVerificationLimiter.reset();
    clearProviderEnv();
    vi.unstubAllGlobals();
  });

  it("provider unconfigured → not_checked, no network call, no bucket draw", async () => {
    const calls: number[] = [];
    stubShippo(shippoValidateBody({ value: "valid" }), calls);
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "not_checked" });
    expect(calls).toHaveLength(0);
  });

  it("capability flag false (easypost configured) → not_checked before any cap or call", async () => {
    process.env.EASYPOST_API_KEY = "EZABC"; // configured — but no verification capability
    const calls: number[] = [];
    stubShippo(shippoValidateBody({ value: "valid" }), calls);
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "not_checked" });
    expect(calls).toHaveLength(0);
  });

  it("over the 20/day ceiling → not_checked, no fetch (never an error)", async () => {
    setShippoEnv();
    const key = `seller:${ACCOUNT_ID}`;
    for (let i = 0; i < 20; i++) expect(addressVerificationLimiter.allow(key)).toBe(true);
    const calls: number[] = [];
    stubShippo(shippoValidateBody({ value: "valid" }), calls);
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "not_checked" });
    expect(calls).toHaveLength(0);
  });

  it("provider error or the C3 timeout → not_checked (saving never fails)", async () => {
    setShippoEnv();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("network down"))));
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "not_checked" });
  });

  it("valid as written → verified with an ISO checked_at", async () => {
    setShippoEnv();
    stubShippo(shippoValidateBody({ value: "valid" }));
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v.status).toBe("verified");
    expect(typeof v.checked_at).toBe("string");
    expect(new Date(v.checked_at!).toString()).not.toBe("Invalid Date");
    expect("suggested" in v).toBe(false);
  });

  it("case- and whitespace-only 'corrections' are not suggestions — unverified", async () => {
    setShippoEnv();
    stubShippo(
      shippoValidateBody({
        value: "partially_valid",
        recommended: true,
        score: "high",
        address: { city: "  MILANO ", line1: "via   roma 1" },
      }),
    );
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v.status).toBe("unverified");
    expect("suggested" in v).toBe(false);
  });

  it("corrected postal code → suggested with a one-line correction", async () => {
    setShippoEnv();
    stubShippo(
      shippoValidateBody({
        value: "partially_valid",
        recommended: true,
        score: "high",
        address: { postal_code: "20122", line2: "Scala B" },
      }),
    );
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toMatchObject({ status: "suggested" });
    expect(v.suggested).toBe("Via Roma 1, Scala B, Milano 20122, IT");
  });

  it("invalid → unverified with the provider-prefixed reason code stored", async () => {
    setShippoEnv();
    stubShippo(
      shippoValidateBody({
        value: "invalid",
        recommended: true, // a false-negative recommendation is ignored
        score: "high",
      }),
    );
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "unverified", checked_at: expect.any(String), reason: "shippo_address_invalid" });
  });

  it("caps provider text at the C4 limit even for pathological fields", async () => {
    setShippoEnv();
    stubShippo(
      shippoValidateBody({
        value: "partially_valid",
        recommended: true,
        score: "high",
        address: { line1: "V".repeat(600) },
      }),
    );
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v.status).toBe("suggested");
    expect(v.suggested!.length).toBeLessThanOrEqual(MAX_VERIFICATION_SUGGESTED_LENGTH);
    expect(v.suggested!.endsWith("…")).toBe(true);
  });

  it("nothing recommended → unverified (still advisory: the save stands)", async () => {
    setShippoEnv();
    stubShippo(shippoValidateBody({ value: "partially_valid", score: "low" }));
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v.status).toBe("unverified");
    expect("suggested" in v).toBe(false);
  });
});

describe("parseAddressVerification (C4 read-boundary cap)", () => {
  it("passes a valid object through", () => {
    const v = { status: "suggested" as const, checked_at: "2026-01-01T00:00:00Z", suggested: "Via Roma 10" };
    expect(parseAddressVerification(v)).toEqual(v);
  });

  it("passes an unverified reason code through; degrades an over-cap reason to not_checked", () => {
    expect(parseAddressVerification({ status: "unverified", reason: "shippo_address_invalid", checked_at: "2026-01-01T00:00:00Z" })).toEqual({
      status: "unverified",
      reason: "shippo_address_invalid",
      checked_at: "2026-01-01T00:00:00Z",
    });
    expect(parseAddressVerification({ status: "unverified", reason: "x".repeat(81) })).toEqual({ status: "not_checked" });
  });

  it("degrades an over-cap suggested to not_checked", () => {
    expect(parseAddressVerification({ status: "suggested", suggested: "x".repeat(MAX_VERIFICATION_SUGGESTED_LENGTH + 1) })).toEqual({ status: "not_checked" });
  });

  it("degrades an unknown status or non-object to not_checked", () => {
    expect(parseAddressVerification({ status: "definitely-fine" })).toEqual({ status: "not_checked" });
    expect(parseAddressVerification("nope")).toEqual({ status: "not_checked" });
    expect(parseAddressVerification(null)).toEqual({ status: "not_checked" });
  });
});

// ---------------------------------------------------------------------------
// Part 2 — DB-backed (skips without a reachable Postgres)

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

const available = await dbAvailable();

describe.skipIf(!available)("addresses (db)", () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = new pg.Client({ connectionString });
    await client.connect();
    await client.query(readFileSync(schemaPath, "utf8"));
  });

  afterAll(async () => {
    await client.end();
  });

  async function seedAccount(): Promise<string> {
    const id = randomUUID();
    await client.query(
      `INSERT INTO sellers (id, display_name, email) VALUES ($1, $2, $3)`,
      [id, `address-test-${id.slice(0, 8)}`, `addr-${id}@test.thingery.dev`],
    );
    return id;
  }

  it("roundtrips save → list → get → update → delete", async () => {
    const accountId = await seedAccount();
    const saved = await saveAddress(accountId, input());
    expect(saved.country).toBe("IT");
    expect(saved.verification).toEqual({ status: "not_checked" });

    const listed = await listAddresses(accountId);
    expect(listed).toHaveLength(1);

    const owned = await getOwnedAddress(accountId, saved.id);
    expect(owned.label).toBe("Home");

    const updated = await updateAddress(accountId, saved.id, {
      address: input({ label: "Casa" }),
      is_default: true,
    });
    expect(updated.label).toBe("Casa");
    expect(updated.is_default).toBe(true);

    await deleteAddress(accountId, saved.id);
    await expect(listAddresses(accountId)).resolves.toHaveLength(0);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("enforces the 10-address cap, race-safe", async () => {
    const accountId = await seedAccount();
    for (let i = 0; i < MAX_ADDRESSES_PER_ACCOUNT; i++) {
      await saveAddress(accountId, input({ label: `Addr ${i + 1}` }));
    }
    await expect(saveAddress(accountId, input({ label: "One too many" }))).rejects.toBeInstanceOf(AddressLimitError);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("keeps exactly one default across saves and updates", async () => {
    const accountId = await seedAccount();
    const first = await saveAddress(accountId, input(), { isDefault: true });
    const second = await saveAddress(accountId, input({ label: "Work", city: "Roma" }), { isDefault: true });
    const listed = await listAddresses(accountId);
    expect(listed.filter((a) => a.is_default)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: second.id, is_default: true })]),
    );
    expect(listed.filter((a) => a.is_default)).toHaveLength(1);
    expect(listed[0].id).toBe(second.id); // default sorts first

    const promoted = await updateAddress(accountId, first.id, { address: input(), is_default: true });
    expect(promoted.is_default).toBe(true);
    const after = await listAddresses(accountId);
    expect(after.filter((a) => a.is_default)).toEqual([expect.objectContaining({ id: first.id })]);

    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("hard-deletes with the account (ON DELETE CASCADE)", async () => {
    const accountId = await seedAccount();
    await saveAddress(accountId, input());
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM account_addresses WHERE account_id = $1`,
      [accountId],
    );
    expect(rows[0].n).toBe(0);
  });

  it("rejects a non-ISO country at the schema surface too", async () => {
    const accountId = await seedAccount();
    await expect(saveAddress(accountId, input({ country: "XX" }))).rejects.toBeInstanceOf(CountryCodeError);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("markAddressUsed stamps last_used_at, owner-scoped, and never throws", async () => {
    const accountId = await seedAccount();
    const saved = await saveAddress(accountId, input());
    await markAddressUsed(accountId, saved.id);
    const stamped = await client.query<{ last_used_at: string | null }>(
      `SELECT last_used_at FROM account_addresses WHERE id = $1`,
      [saved.id],
    );
    expect(stamped.rows[0].last_used_at).not.toBeNull();
    // Foreign scope is a no-op, not an error (0 rows is fine).
    const foreign = await seedAccount();
    await expect(markAddressUsed(foreign, saved.id)).resolves.toBeUndefined();
    const again = await client.query<{ last_used_at: string | null }>(
      `SELECT last_used_at FROM account_addresses WHERE id = $1`,
      [saved.id],
    );
    expect(again.rows[0].last_used_at).not.toBeNull();
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [foreign]);
  });

  it("persists the advisory verification on save and edit (spec step 4)", async () => {
    setShippoEnv();
    const accountId = await seedAccount();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonRes(shippoValidateBody({ value: "valid" })))
      .mockResolvedValueOnce(
        jsonRes(shippoValidateBody({ value: "partially_valid", recommended: true, score: "high", address: { postal_code: "20198" } })),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const saved = await saveAddress(accountId, input());
      expect(saved.verification).toMatchObject({ status: "verified" });
      // Persisted, not just returned: reload through the read path.
      const reloaded = await listAddresses(accountId);
      expect(reloaded[0].verification).toMatchObject({ status: "verified" });

      const updated = await updateAddress(accountId, saved.id, {
        address: input({ postal_code: "20199" }),
        is_default: false,
      });
      expect(updated.verification).toMatchObject({ status: "suggested", suggested: expect.stringContaining("20198") });
      const after = await getOwnedAddress(accountId, saved.id);
      expect(after.verification).toMatchObject({ status: "suggested" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      clearProviderEnv();
      await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    }
  });

  it("a failing provider leaves the row saved at not_checked — never fails the save", async () => {
    setShippoEnv();
    const accountId = await seedAccount();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("timeout"))));
    try {
      const saved = await saveAddress(accountId, input());
      expect(saved.verification).toEqual({ status: "not_checked" });
      const reloaded = await listAddresses(accountId);
      expect(reloaded[0].verification).toEqual({ status: "not_checked" });
    } finally {
      vi.unstubAllGlobals();
      clearProviderEnv();
      await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    }
  });
});
