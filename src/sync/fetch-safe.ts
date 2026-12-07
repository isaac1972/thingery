// Fetch-safe layer for the sync engine (spec THI-3122 §3.2/§3.3; Security
// verdict THI-3163 constraints [B1][B2][B3] BIND HERE). Every outbound sync
// fetch goes through safeFetch:
//   [B1] https + WHATWG parsed-origin equality to the vetted shop origin,
//        re-validated on EVERY redirect hop (≤3); a cross-origin hop is an
//        ERROR, never followed — one open redirect must not pivot the fetch
//        surface to attacker-chosen origins.
//   [B2] reject unless the post-resolution address is public unicast;
//        IPv4-mapped/compatible/6to4/NAT64/Teredo IPv6 is evaluated as its
//        embedded v4 (::ffff:127.0.0.1 & friends cannot smuggle loopback past
//        the guard).
//   [B3] any URL surfaced in a detail/log is query-stripped (redactUrl).
// Residual (documented, non-gating, filed follow-up): the TCP connection
// itself re-resolves DNS after our gate — IP pinning for the connection is
// the complete fix and is NOT in scope here (vetted origins + caps + no
// query-credential URLs bound the residual).

import { promises as dns } from "node:dns";
import net from "node:net";

const USER_AGENT = "ThingeryAvailabilityBot/1.0 (+https://thingery.dev)";
const MAX_REDIRECTS = 3;

export type SafeFetchResult =
  | { kind: "response"; status: number; body: Buffer; contentType: string }
  | { kind: "error"; detail: string };

// ---------- [B2] reject unless public unicast ----------

function bytesOf(ip: string): number[] | null {
  const host = ip.split("%")[0]; // strip IPv6 zone id
  if (net.isIPv4(host)) return host.split(".").map((o) => Number(o));
  if (!net.isIPv6(host)) return null;
  // A dotted-quad tail inside IPv6 (::ffff:8.8.8.8, 64:ff9b::192.0.2.33) is
  // swapped for two zero groups and re-attached as the embedded v4 bytes.
  let v6 = host;
  let v4Tail: number[] | null = null;
  if (host.includes(".")) {
    const colon = host.lastIndexOf(":");
    if (colon === -1) return null;
    v4Tail = host.slice(colon + 1).split(".").map((o) => Number(o));
    if (v4Tail.length !== 4 || v4Tail.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    v6 = `${host.slice(0, colon + 1)}0:0`;
    if (!net.isIPv6(v6)) return null;
  }
  const groups = new Array(8).fill(0);
  const halves = v6.split("::");
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  if (halves.length > 2 || head.length + tail.length > 8) return null;
  head.forEach((g, i) => (groups[i] = parseInt(g || "0", 16) || 0));
  for (let i = 0; i < tail.length; i++) groups[8 - tail.length + i] = parseInt(tail[i] || "0", 16) || 0;
  const bytes: number[] = [];
  for (const g of groups) bytes.push((g >> 8) & 0xff, g & 0xff);
  if (v4Tail) [bytes[12], bytes[13], bytes[14], bytes[15]] = v4Tail;
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::a.b.c.d) are judged
  // as the embedded v4 address ([B2]: the mapped forms are explicit).
  const v4 = bytes.slice(12);
  if (bytes.slice(0, 10).every((x) => x === 0) && (bytes[10] === 0xff || v4.some((x) => x !== 0))) return v4;
  return bytes;
}

// Byte-wise range compare (works for both 4- and 16-byte arrays).
const cmpBytes = (a: number[], b: number[]) => {
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - (b[i] ?? 0);
    if (d) return d;
  }
  return a.length - b.length;
};
const inRange = (b: number[], lo: number[], hi: number[]) => cmpBytes(b, lo) >= 0 && cmpBytes(b, hi) <= 0;

// Non-public IPv4 space (reject list; everything else is routable public).
const V4_BLOCKED: [string, string][] = [
  ["0.0.0.0", "0.255.255.255"],           // this-network (incl. 0.0.0.0) — [B2]
  ["10.0.0.0", "10.255.255.255"],         // RFC1918
  ["100.64.0.0", "100.127.255.255"],      // CGNAT — [B2]
  ["127.0.0.0", "127.255.255.255"],       // loopback
  ["169.254.0.0", "169.254.255.255"],     // link-local + cloud metadata
  ["172.16.0.0", "172.31.255.255"],       // RFC1918
  ["192.0.0.0", "192.0.0.255"],           // IETF protocol assignments
  ["192.0.2.0", "192.0.2.255"],           // TEST-NET-1
  ["192.88.99.0", "192.88.99.255"],       // 6to4 relay anycast (deprecated)
  ["192.168.0.0", "192.168.255.255"],     // RFC1918
  ["198.18.0.0", "198.19.255.255"],       // benchmarking
  ["198.51.100.0", "198.51.100.255"],     // TEST-NET-2
  ["203.0.113.0", "203.0.113.255"],       // TEST-NET-3
  ["224.0.0.0", "255.255.255.255"],       // multicast + reserved + broadcast
];

const v4Bytes = (dotted: string) => dotted.split(".").map((o) => Number(o));

/** [B2]: true only for public unicast addresses. */
export function isPublicUnicastIp(ip: string): boolean {
  const b = bytesOf(ip);
  if (b === null) return false;
  if (b.length === 4) return !V4_BLOCKED.some(([lo, hi]) => inRange(b, v4Bytes(lo), v4Bytes(hi)));
  const allZero = b.every((x) => x === 0);
  if (allZero) return false;                                   // unspecified ::
  if (b[0] === 0xff) return false;                             // multicast ff00::/8
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return false;   // link-local fe80::/10
  if ((b[0] & 0xfe) === 0xfc) return false;                    // ULA fc00::/7
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false; // doc 2001:db8::/32
  // Only global unicast 2000::/3 beyond that…
  if ((b[0] & 0xe0) !== 0x20) return false;
  // …with transition-mechanism embedded-v4 addresses judged as the v4 side.
  const embedded = (offset: number) => {
    const v4 = b.slice(offset, offset + 4);
    return !V4_BLOCKED.some(([lo, hi]) => inRange(v4, v4Bytes(lo), v4Bytes(hi)));
  };
  if (b[0] === 0x20 && b[1] === 0x02) return embedded(2);                    // 6to4 2002::/16
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) {
    return embedded(12);                                                     // NAT64 64:ff9b::/96
  }
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return embedded(12); // Teredo 2001::/32
  return true;
}

// ---------- [B1] per-hop URL control set ----------

export type UrlCheck = { ok: true; url: URL } | { ok: false; detail: string };

/** Full per-hop control set: https, WHATWG parsed-origin equality to the
 *  shop origin, no userinfo, and literal-IP hosts already gated by [B2]
 *  (DNS-resolved hosts are gated per-connection in safeFetch). */
export function assertUrlSafe(raw: string, shopOrigin: string): UrlCheck {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, detail: "url does not parse" };
  }
  if (u.protocol !== "https:") return { ok: false, detail: "non-https scheme" };
  let origin: string;
  try {
    origin = new URL(shopOrigin).origin;
  } catch {
    return { ok: false, detail: "shop url does not parse" };
  }
  if (u.origin !== origin) return { ok: false, detail: "cross-origin url" };
  if (u.username !== "" || u.password !== "") return { ok: false, detail: "userinfo in url" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicUnicastIp(host)) return { ok: false, detail: "blocked literal address" };
  return { ok: true, url: u };
}

// ---------- [B3] credential-URL redaction ----------

/** Query string stripped ([B3]): Woo key/secret-style credentials live in
 *  query parameters, so no redacted form can ever reconstruct them. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = ""; // fragments can carry credentials (e.g. OAuth implicit) — dropped silently
    return `${u.origin}${u.pathname}${u.search ? "?…" : ""}`;
  } catch {
    return "<unparseable-url>";
  }
}

// ---------- the fetch itself ----------

export interface SafeFetchOpts {
  shopOrigin: string;
  timeoutMs?: number;   // default 10 s (spec §3.3 politeness)
  maxBytes?: number;    // default 1 MiB page cap; feeds pass 5 MiB
  /** Optional pre-built Authorization header (tier-1 Basic auth). Never
   *  logged, never echoed into any error detail. */
  authorization?: string;
  deps?: { fetchImpl?: typeof fetch; lookup?: (host: string) => Promise<{ address: string }[]> };
}

/** Never throws — every failure mode is a `{kind:"error", detail}` with the
 *  URL already redacted ([B3]). Redirect hops are validated with the complete
 *  control set ([B1]) and each hop's host is DNS-gated ([B2]). */
export async function safeFetch(raw: string, opts: SafeFetchOpts): Promise<SafeFetchResult> {
  const fetchImpl = opts.deps?.fetchImpl ?? fetch;
  const lookup = opts.deps?.lookup ?? ((host: string) => dns.lookup(host, { all: true, verbatim: true }));
  const maxBytes = opts.maxBytes ?? 1_048_576;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let current = raw;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const checked = assertUrlSafe(current, opts.shopOrigin);
    if (!checked.ok) return { kind: "error", detail: `fetch blocked: ${checked.detail} (${redactUrl(current)})` };

    let addrs: { address: string }[];
    try {
      addrs = await lookup(checked.url.hostname.replace(/^\[|\]$/g, ""));
    } catch {
      return { kind: "error", detail: `dns failure (${redactUrl(current)})` };
    }
    if (addrs.length === 0) return { kind: "error", detail: `dns returned no addresses (${redactUrl(current)})` };
    const bad = addrs.find((a) => !isPublicUnicastIp(a.address));
    if (bad) return { kind: "error", detail: `fetch blocked: non-public address ${bad.address} (${redactUrl(current)})` };

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(checked.url, {
        redirect: "manual",
        signal: ac.signal,
        headers: {
          "user-agent": USER_AGENT,
          accept: "*/*",
          ...(opts.authorization ? { authorization: opts.authorization } : {}),
        },
      });
    } catch (e) {
      clearTimeout(timer);
      const name = (e as Error).name;
      return { kind: "error", detail: `fetch failed: ${name === "AbortError" ? "timeout" : "network error"} (${redactUrl(current)})` };
    }
    clearTimeout(timer);

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) return { kind: "error", detail: `redirect without location (${redactUrl(current)})` };
      try {
        current = new URL(loc, checked.url).toString();
      } catch {
        return { kind: "error", detail: `unparseable redirect target (${redactUrl(loc)})` };
      }
      continue; // next hop re-runs the full [B1]+[B2] gate
    }

    let body: Buffer;
    try {
      if (res.body === null) {
        body = Buffer.alloc(0);
      } else {
        const chunks: Buffer[] = [];
        let total = 0;
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            return { kind: "error", detail: `response exceeds ${maxBytes}-byte cap (${redactUrl(current)})` };
          }
          chunks.push(Buffer.from(value));
        }
        body = Buffer.concat(chunks);
      }
    } catch {
      return { kind: "error", detail: `body read failed (${redactUrl(current)})` };
    }
    return { kind: "response", status: res.status, body, contentType: res.headers.get("content-type") ?? "" };
  }
  return { kind: "error", detail: `too many redirects (>${MAX_REDIRECTS}) (${redactUrl(raw)})` };
}
