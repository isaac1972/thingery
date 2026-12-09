// Fetch-safe layer unit tests — Security verdict THI-3163 constraints
// [B1]/[B2]/[B3] are BINDING here, so every rule has a pinning case: the
// reject-unless-public-unicast address table (incl. the mapped forms the
// verdict names), per-hop redirect re-validation, and query-string redaction.
import { describe, expect, it } from "vitest";
import { assertUrlSafe, isPublicUnicastIp, redactUrl, safeFetch } from "../src/sync/fetch-safe.js";

const SHOP = "https://shop.example";

describe("isPublicUnicastIp — [B2] reject unless public unicast", () => {
  it("accepts public addresses (v4 and global-unicast v6)", () => {
    for (const ip of ["93.184.216.34", "8.8.8.8", "1.1.1.1", "2606:4700::1", "2001:4860:4860::8888", "2a00:1450:4001:81b::200e"]) {
      expect(isPublicUnicastIp(ip), ip).toBe(true);
    }
  });

  it("rejects the verdict's blocked families", () => {
    for (const ip of [
      "127.0.0.1", "127.255.255.255",               // loopback
      "10.0.0.1", "172.16.0.9", "192.168.1.1",      // RFC1918
      "169.254.169.254",                             // cloud metadata (link-local)
      "100.64.0.1", "100.127.255.255",               // CGNAT
      "0.0.0.0", "0.1.2.3",                          // 0.0.0.0/8 — [B2]
      "224.0.0.1", "239.255.255.250",                // multicast
      "255.255.255.255", "240.0.0.1",                // reserved/broadcast
      "198.51.100.7", "203.0.113.9",                 // TEST-NET (not public)
      "::1", "::",                                   // v6 loopback / unspecified
      "fe80::1", "febf::abcd",                       // v6 link-local — [B2]
      "fc00::1", "fd12:3456:789a::1",                // ULA — [B2]
      "ff02::1",                                     // v6 multicast
      "2001:db8::1",                                 // documentation range
      "::ffff:127.0.0.1",                            // mapped loopback — [B2]
      "::ffff:10.0.0.1",                             // mapped RFC1918 — [B2]
      "::ffff:169.254.169.254",                      // mapped metadata — [B2]
      "::7f00:1",                                    // IPv4-compatible loopback
      "2002:7f00:1::",                               // 6to4 embedding 127.0.0.1
    ]) {
      expect(isPublicUnicastIp(ip), ip).toBe(false);
    }
    expect(isPublicUnicastIp("::ffff:255.255.255.255")).toBe(false);
  });

  it("accepts public mapped v6 (public v4 behind ::ffff:)", () => {
    expect(isPublicUnicastIp("::ffff:8.8.8.8")).toBe(true);
  });

  it("rejects non-IP garbage and never throws", () => {
    expect(isPublicUnicastIp("not-an-ip")).toBe(false);
    expect(isPublicUnicastIp("")).toBe(false);
  });
});

describe("assertUrlSafe — [B1] per-hop control set", () => {
  const ok = (raw: string, shopOrigin = SHOP) => expect(assertUrlSafe(raw, shopOrigin).ok).toBe(true);
  const blocked = (raw: string, why: string, shopOrigin = SHOP) => {
    const r = assertUrlSafe(raw, shopOrigin);
    expect(r.ok, raw).toBe(false);
    if (!r.ok) expect(r.detail).toContain(why);
  };

  it("accepts same-origin https URLs", () => {
    ok("https://shop.example/products/foo");
    ok("https://shop.example");
  });

  it("rejects non-https, cross-origin, userinfo, bad parses", () => {
    blocked("http://shop.example/x", "non-https");                 // downgrade
    blocked("https://evil.example/x", "cross-origin");             // [B1] origin equality
    blocked("https://shop.example.evil.com/x", "cross-origin");    // suffix tricks are a different origin
    blocked("https://user:pw@shop.example/x", "userinfo");         // credentials in URL
    // Literal-IP hosts are different origins vs the shop origin (and would
    // also trip the [B2] literal check if the shop origin itself were one).
    blocked("https://127.0.0.1/x", "cross-origin");
    blocked("https://[::1]/x", "cross-origin");
    blocked("::::not-a-url", "url does not parse");
  });

  it("literal private IPs fail the [B2] check when the origin itself is one", () => {
    blocked("https://127.0.0.1/x", "blocked literal address", "https://127.0.0.1");
    blocked("https://[fd00::1]/x", "blocked literal address", "https://[fd00::1]");
    ok("https://[2606:4700::4]/x", "https://[2606:4700::4]");
  });

  it("a broken shop origin is rejected, never guessed", () => {
    expect(assertUrlSafe("https://shop.example/x", "not a url").ok).toBe(false);
  });
});

describe("redactUrl — [B3] credential-URL redaction", () => {
  it("strips query and fragment, keeps origin + path", () => {
    expect(redactUrl("https://shop.example/wp-json/wc/v3/products?consumer_key=ck_x&consumer_secret=cs_y&page=1"))
      .toBe("https://shop.example/wp-json/wc/v3/products?…");
    expect(redactUrl("https://shop.example/p/1#section")).toBe("https://shop.example/p/1");
    expect(redactUrl("https://shop.example/p/1")).toBe("https://shop.example/p/1");
  });

  it("never emits credentials it was given via userinfo", () => {
    const out = redactUrl("https://ck_x:cs_y@shop.example/products");
    expect(out).not.toContain("ck_x");
    expect(out).toBe("https://shop.example/products");
  });

  it("unparseable input becomes a fixed marker", () => {
    expect(redactUrl("::::")).toBe("<unparseable-url>");
  });
});

// --- safeFetch: fake fetch + lookup, no network. Bodies come from real
// Response objects so the byte-cap reader path is exercised for real.
const PUBLIC = { address: "93.184.216.34" };
const resp = (status: number, body: string | null = null, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });

const baseDeps = (fetchImpl: typeof fetch, lookup: () => Promise<{ address: string }[]> = async () => [PUBLIC]) => ({
  shopOrigin: SHOP,
  deps: { fetchImpl, lookup },
});

describe("safeFetch", () => {
  it("returns a 200 response body on the happy path", async () => {
    const calls: string[] = [];
    const out = await safeFetch("https://shop.example/feed.csv", baseDeps(async (url) => {
      calls.push(String(url));
      return resp(200, "sku\nA1\nA2");
    }));
    expect(out).toMatchObject({ kind: "response", status: 200 });
    if (out.kind === "response") expect(out.body.toString()).toContain("A1");
    expect(calls).toHaveLength(1);
  });

  it("[B1] follows a same-origin redirect hop with full re-validation", async () => {
    const calls: string[] = [];
    const out = await safeFetch("https://shop.example/a", baseDeps(async (url) => {
      calls.push(String(url));
      if (calls.length === 1) return resp(302, null, { location: "https://shop.example/b" });
      return resp(200, "ok-body");
    }));
    expect(out).toMatchObject({ kind: "response", status: 200 });
    expect(calls).toEqual(["https://shop.example/a", "https://shop.example/b"]);
  });

  it("[B1] refuses a cross-origin redirect hop (open-redirect SSRF pivot)", async () => {
    let secondOriginCalled = false;
    const out = await safeFetch("https://shop.example/a", baseDeps(async (url) => {
      if (String(url).startsWith("https://evil.example")) {
        secondOriginCalled = true;
        return resp(200, "pwned");
      }
      return resp(302, null, { location: "https://evil.example/grab" });
    }));
    expect(out.kind).toBe("error");
    if (out.kind === "error") expect(out.detail).toContain("cross-origin");
    expect(secondOriginCalled).toBe(false); // the hop was never followed
  });

  it("[B1] rejects a redirect Location that fails its own URL checks", async () => {
    const out = await safeFetch("https://shop.example/a", baseDeps(async () => resp(302, null, { location: "http://shop.example/downgrade" })));
    expect(out.kind).toBe("error");
    if (out.kind === "error") expect(out.detail).toContain("non-https");
  });

  it("[B1] caps redirect hops at 3", async () => {
    const out = await safeFetch("https://shop.example/a", baseDeps(async () => resp(302, null, { location: "https://shop.example/next" })));
    expect(out.kind).toBe("error");
    if (out.kind === "error") expect(out.detail).toContain("too many redirects");
  });

  it("[B2] refuses when DNS resolves to a non-public address", async () => {
    const out = await safeFetch("https://shop.example/a", baseDeps(async () => resp(200, "x"), async () => [{ address: "10.0.0.1" }]));
    expect(out.kind).toBe("error");
    if (out.kind === "error") expect(out.detail).toContain("non-public address 10.0.0.1");
  });

  it("maps DNS failure, network failure and timeout to plain errors", async () => {
    const dnsFail = await safeFetch("https://shop.example/a", baseDeps(async () => resp(200, "x"), async () => { throw new Error("ENOTFOUND"); }));
    expect(dnsFail).toMatchObject({ kind: "error" });
    const netFail = await safeFetch("https://shop.example/a", baseDeps(async () => { throw new Error("ECONNRESET"); }));
    expect(netFail).toMatchObject({ kind: "error" });
    const timeout = await safeFetch("https://shop.example/a", {
      ...baseDeps(async (_url, init) => {
        // Simulate a hung request honoring the abort signal.
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }, async () => [PUBLIC]),
      timeoutMs: 50,
    });
    expect(timeout).toMatchObject({ kind: "error" });
  });

  it("enforces the byte cap mid-stream", async () => {
    const big = "x".repeat(2_100_000);
    const out = await safeFetch("https://shop.example/feed.csv", { ...baseDeps(async () => resp(200, big)), maxBytes: 1_048_576 });
    expect(out.kind).toBe("error");
    if (out.kind === "error") expect(out.detail).toContain("byte cap");
  });

  it("passes non-redirect statuses through as responses (404 is connector-visible)", async () => {
    const out = await safeFetch("https://shop.example/item", baseDeps(async () => resp(404, null)));
    expect(out).toMatchObject({ kind: "response", status: 404 });
  });

  it("[B3] every error detail is query-redacted", async () => {
    const out = await safeFetch(
      "https://shop.example/wp-json/wc/v3/products?consumer_key=ck_SECRET&consumer_secret=cs_SECRET",
      baseDeps(async () => { throw new Error("ECONNRESET"); }),
    );
    expect(out.kind).toBe("error");
    if (out.kind === "error") {
      expect(out.detail).toContain("?…");
      expect(out.detail).not.toContain("ck_SECRET");
      expect(out.detail).not.toContain("cs_SECRET");
    }
  });

  it("blocks the fetch before any network I/O when the input URL fails [B1]/[B2]", async () => {
    let called = false;
    const out = await safeFetch("https://evil.example/x", baseDeps(async () => { called = true; return resp(200, "x"); }));
    expect(out.kind).toBe("error");
    expect(called).toBe(false);
  });
});
