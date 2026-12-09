// THI-3481 R2 regression: `createSeller(displayName, apiKey)` was an
// exported auth-module write path that inserted sellers.display_name
// verbatim — no screenDisplayName check (signup screens at the route, so
// the module-level function was a live bypass for any future caller; the
// THI-3462 L1 screen guards the /api/signup path only). The export must
// stay dead: the only app display_name writers left are route-screened
// signup and the screened seed script. This test FAILS against pre-change
// code (the export exists there) and pins its absence forever.
import { describe, expect, it } from "vitest";
import * as auth from "../src/auth.js";

describe("no unscreened display_name write path (THI-3481 R2)", () => {
  it("createSeller is gone from the auth module surface", () => {
    expect((auth as unknown as Record<string, unknown>).createSeller).toBeUndefined();
  });

  it("display_name writers that remain go through screening (seed contract)", async () => {
    // The seed script must keep its screen-before-insert guard even though
    // scripts/ is outside the vitest compile graph: parse its source and
    // assert the guard and the INSERT travel together.
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../scripts/seed.ts", import.meta.url), "utf8");
    expect(src).toContain("screenDisplayName(DEMO_SELLER_NAME)");
    expect(src).toContain("INSERT INTO sellers");
    // No import of the removed helper and no call to it (comment prose
    // excluded — match code shapes only).
    expect(src.match(/import \{[^}]*\} from "\.\.\/src\/auth\.js"/)?.[0]).not.toContain("createSeller");
    expect(src).not.toMatch(/\bcreateSeller\s*\(/);
  });
});
