// THI-2837 (F2) regression: thingery-import must warn on stderr when a bearer
// API key would travel over unencrypted HTTP (CWE-319), and stay quiet for
// https:// and loopback http:// URLs (legit self-hosted/LAN setups). The check
// is warn-only — it must never hard-block the run.

import { afterEach, describe, expect, it, vi } from "vitest";
import { isInsecureKeyTransport, McpClient, plaintextKeyWarning } from "../src/import-cli/mcp-client.js";

describe("isInsecureKeyTransport", () => {
  it("flags plain HTTP to non-loopback hosts", () => {
    expect(isInsecureKeyTransport("http://example.test/mcp")).toBe(true);
    expect(isInsecureKeyTransport("http://192.168.1.10:8080/mcp")).toBe(true);
    expect(isInsecureKeyTransport("http://EXAMPLE.test/mcp")).toBe(true); // host match is case-insensitive
  });

  it("allows https:// and loopback http://", () => {
    expect(isInsecureKeyTransport("https://thingery.dev/mcp")).toBe(false);
    expect(isInsecureKeyTransport("http://localhost:3000/mcp")).toBe(false);
    expect(isInsecureKeyTransport("http://127.0.0.1:3000/mcp")).toBe(false);
    expect(isInsecureKeyTransport("http://[::1]:3000/mcp")).toBe(false);
  });

  it("does not flag malformed URLs (fetch reports those, not the warning)", () => {
    expect(isInsecureKeyTransport("not a url")).toBe(false);
  });
});

describe("plaintextKeyWarning", () => {
  it("returns a one-line warning only when a key rides plain HTTP", () => {
    expect(plaintextKeyWarning("http://example.test/mcp", "thg_test")).toMatch(/^warning: API key/);
    expect(plaintextKeyWarning("https://thingery.dev/mcp", "thg_test")).toBeNull();
    expect(plaintextKeyWarning("http://localhost/mcp", "thg_test")).toBeNull();
    expect(plaintextKeyWarning("http://example.test/mcp", undefined)).toBeNull();
  });
});

describe("McpClient constructor warning (single choke point for dry-run and sync)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns on stderr for http://example.test with a key", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    new McpClient({ serverUrl: "http://example.test/mcp", apiKey: "thg_test" });
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0][0])).toContain("unencrypted");
  });

  it("stays quiet for https:// and localhost http://", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    new McpClient({ serverUrl: "https://thingery.dev/mcp", apiKey: "thg_test" });
    new McpClient({ serverUrl: "http://localhost:8080/mcp", apiKey: "thg_test" });
    new McpClient({ serverUrl: "http://127.0.0.1/mcp", apiKey: "thg_test" });
    expect(err).not.toHaveBeenCalled();
  });

  it("stays quiet without a key even over plain HTTP", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    new McpClient({ serverUrl: "http://example.test/mcp" });
    expect(err).not.toHaveBeenCalled();
  });
});
