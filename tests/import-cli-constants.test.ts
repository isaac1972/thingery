// P2-2 guard: the CLI duplicates the server's canonical value lists so its
// module graph stays pg-free (see src/import-cli/normalize.ts). This test
// pins the copies to src/db.ts so they cannot drift silently.

import { describe, expect, it } from "vitest";
import { CONDITIONS as SERVER_CONDITIONS, SHIPPING_TIERS as SERVER_TIERS } from "../src/db.js";
import { CONDITIONS, SHIPPING_TIERS } from "../src/import-cli/normalize.js";

describe("import-cli canonical constants match the server", () => {
  it("CONDITIONS", () => {
    expect([...CONDITIONS]).toEqual([...SERVER_CONDITIONS]);
  });

  it("SHIPPING_TIERS", () => {
    expect([...SHIPPING_TIERS]).toEqual([...SERVER_TIERS]);
  });
});
