// mcp-client.ts — minimal stateless MCP-over-HTTP client for thingery-import.
//
// The CLI talks to the hosted server exactly like examples/quickstart does:
// stateless JSON-RPC 2.0 POSTs to the /mcp endpoint (no initialize handshake —
// the server is stateless, POST-only), `Authorization: Bearer thg_...` for
// seller tools. Responses arrive as application/json OR as Server-Sent Events;
// both are parsed. Tool results carry JSON on content[0].text.
//
// The API key is handled here and only here: it is read from the environment
// (or --key/--key-file), sent as a bearer header, and NEVER logged, echoed
// into reports, or written to the state file.

export interface McpClientOptions {
  serverUrl: string;
  /** Bearer API key (thg_...); required only for seller tools. */
  apiKey?: string;
  timeoutMs?: number;
  /** Pause between write calls — stay gentle on shared infrastructure. */
  delayMs?: number;
}

export interface McpToolError extends Error {
  /** Machine-readable server code when present (unauthorized, rate_limited...). */
  code?: string;
  /** HTTP status when the transport itself failed. */
  status?: number;
  /** Retry-After hint (ms) when the server sent one with HTTP 429. */
  retryAfterMs?: number;
  retryable: boolean;
}

export function mcpToolError(message: string, opts: { code?: string; status?: number; retryable?: boolean } = {}): McpToolError {
  const e = new Error(message) as McpToolError;
  e.code = opts.code;
  e.status = opts.status;
  e.retryable = opts.retryable ?? (opts.status === 429 || (opts.status !== undefined && opts.status >= 500));
  return e;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  error?: { code: number; message: string; data?: unknown };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Plaintext key transport warning (THI-2837 / F2, CWE-319) ---
// A bearer key sent over plain HTTP can be read by anything on the path.
// Self-hosted LAN deployments are legitimate, so this warns on stderr and
// never blocks: https:// and http:// to a loopback host are considered safe.

/** Loopback hosts allowed over plain HTTP (local development endpoints). */
const LOOPBACK_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** True when `serverUrl` is plain HTTP to a non-loopback host (key would travel unencrypted). */
export function isInsecureKeyTransport(serverUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    return false; // malformed URLs are fetch's problem, not a transport warning
  }
  if (url.protocol === "https:") return false;
  if (url.protocol !== "http:") return false;
  return !LOOPBACK_HTTP_HOSTS.has(url.hostname.toLowerCase());
}

/** The one-line warning for plaintext key transport, or null when none applies. */
export function plaintextKeyWarning(serverUrl: string, apiKey: string | undefined): string | null {
  if (!apiKey || !isInsecureKeyTransport(serverUrl)) return null;
  return (
    `warning: API key will be sent unencrypted over HTTP to ${serverUrl} — ` +
    "prefer https:// (or a localhost URL for local testing) unless this is a trusted self-hosted/LAN deployment."
  );
}

export class McpClient {
  private nextId = 1;
  private readonly serverUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly delayMs: number;

  constructor(options: McpClientOptions) {
    this.serverUrl = options.serverUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.delayMs = options.delayMs ?? 250;
    // F2 (THI-2837): the constructor is the single choke point both dry-run and
    // sync go through — warn on stderr, never block.
    const warning = plaintextKeyWarning(this.serverUrl, this.apiKey);
    if (warning) console.error(warning);
  }

  /** One JSON-RPC POST. Retries retryable transport failures (429/5xx) up to
   *  3 times with backoff, honouring Retry-After when the server sends one. */
  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    let lastError: McpToolError | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0 && lastError) {
        const wait = lastError.status === 429 && lastError.retryAfterMs ? lastError.retryAfterMs : 1000 * attempt;
        await sleep(Math.min(wait, 15_000));
      }
      try {
        return await this.callOnce(name, args);
      } catch (e) {
        const err = e as McpToolError;
        if (!err.retryable) throw err;
        lastError = err;
      }
    }
    throw lastError ?? mcpToolError(`${name} failed after retries`);
  }

  /** Sequential-friendly wrapper: small pause after each call. */
  async callToolSpaced(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await this.callTool(name, args);
    if (this.delayMs > 0) await sleep(this.delayMs);
    return result;
  }

  private async callOnce(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      // required by the MCP Streamable HTTP transport
      accept: "application/json, text/event-stream",
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.serverUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method: "tools/call", params: { name, arguments: args } }),
        signal: controller.signal,
      });
    } catch (e) {
      throw mcpToolError(`cannot reach ${this.serverUrl} (${(e as Error).message})`, { status: 0, retryable: true });
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401) {
      throw mcpToolError(
        `server rejected the API key for ${name} (HTTP 401) — check THINGERY_API_KEY/--key`,
        { status: 401, code: "unauthorized", retryable: false },
      );
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after") ?? "0");
      const err = mcpToolError(`rate limited by server during ${name} (HTTP 429)`, { status: 429, retryable: true });
      if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterMs = retryAfter * 1000;
      throw err;
    }
    if (!res.ok) {
      throw mcpToolError(`HTTP ${res.status} from ${name}: ${(await res.text()).slice(0, 200)}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 408,
      });
    }

    const body = await res.text();
    const message = parseJsonRpcBody(body);
    if (message.error) {
      throw mcpToolError(`${name} failed: ${message.error.message ?? JSON.stringify(message.error)}`, { retryable: false });
    }
    const content = message.result?.content ?? [];
    const text = content.find((c) => c.type === "text")?.text;
    if (text === undefined) return {};
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { raw: text };
    }
    // Tool-level error envelope: the server returns HTTP 200 with
    // { error: "message", code: "machine_code" } inside the result.
    if (typeof data.error === "string" && data.error.length > 0) {
      throw mcpToolError(`${name}: ${data.error}${typeof data.code === "string" ? ` [${data.code}]` : ""}`, {
        code: typeof data.code === "string" ? data.code : undefined,
        retryable: data.code === "rate_limited",
      });
    }
    return data;
  }
}

/** Extract the JSON-RPC response from a plain-JSON or SSE body. */
export function parseJsonRpcBody(body: string): JsonRpcResponse {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as JsonRpcResponse;
  // SSE: one JSON object per `data:` line — take the last complete one.
  let parsed: JsonRpcResponse | null = null;
  for (const line of trimmed.split("\n")) {
    if (line.startsWith("data: ")) parsed = JSON.parse(line.slice(6)) as JsonRpcResponse;
  }
  if (!parsed) throw mcpToolError(`unparseable server response: ${body.slice(0, 200)}`, { retryable: true });
  return parsed;
}
