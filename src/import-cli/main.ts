// main.ts — `thingery-import` bin entry (P2-2).
//
// Hand-rolled argument parsing: the CLI must run with zero dependencies
// beyond what the package already ships, and the command surface is small:
//
//   thingery-import init <file> [--mapping mapping.json]
//   thingery-import dry-run <file> --mapping mapping.json [--report-json p] [--limit N]
//   thingery-import sync <file> --mapping mapping.json [--apply] [--yes]
//       [--require-sku] [--delist-missing] [--server URL] [--key KEY]
//       [--key-file PATH] [--state PATH] [--report-json PATH] [--limit N]
//       [--delay-ms N] [--quiet]
//
// Credentials: `--key`, `--key-file` (first line, trimmed) or THINGERY_API_KEY
// (matches the repo's documented convention). Scheduled use should keep the
// key out of the command line (THI-2837 F1): env var or --key-file. The key is
// passed to the MCP client and never printed or persisted; report JSON never
// contains it.
//
// Consented feeds only (plan D3): this tool ingests files the shop itself
// provides. It never fetches marketplace listings from third-party platforms.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cmdInit, cmdDryRun, cmdSync, loadMappingFile, DEFAULT_SERVER, EXIT_OK, EXIT_USAGE } from "./run.js";
import type { MappingFile } from "./mapping.js";

const HELP = `thingery-import — push a shop's existing inventory (CSV/XLSX) into Thingery listings.

Usage:
  thingery-import init <file.csv|file.xlsx> [--mapping <out.json>] [--header-row <n>]
      Write a column-mapping template: headers are auto-mapped (IT/EN) and
      annotated; edit the JSON to fix names, pin constants, add attributes.
      --header-row points at the real header when the export starts with
      banner rows ("Il mio negozio SRL", export dates, blank separator rows).

  thingery-import dry-run <file> --mapping <mapping.json> [options]
      Parse, map and plan against your live listings. NOTHING is written.
      Prints per-row diagnostics: money/condition parsing, facet type checks.

  thingery-import sync <file> --mapping <mapping.json> [--apply] [options]
      Same plan; with --apply it publishes: new SKUs are created, known SKUs
      are updated (skipping unchanged), vanishing rows can be delisted.
      Without --apply it behaves like dry-run with sync's checks.

Options:
  --mapping <path>     mapping file (required for dry-run/sync)
  --apply              sync: actually write listings (default: plan only)
  --yes                skip the interactive confirmation before applying
  --require-sku        treat rows without external_sku as errors
  --delist-missing     set status=deleted for SKUs that left the export
  --server <url>       MCP endpoint (default ${DEFAULT_SERVER}; env THINGERY_MCP_URL)
  --key <thg_...>      seller API key (env THINGERY_API_KEY); never logged
  --key-file <path>    read the key from a file (first line, trimmed) — keeps
                       it out of ps output and shell history
  --state <path>       re-sync state file (default: beside the mapping)
  --report-json <path> machine-readable report for cron/alerting
  --limit <n>          only map/plan the first n rows (try before full runs)
  --delay-ms <n>       pause between write calls (default 250)
  --quiet              suppress per-row progress lines
  --version, --help

Idempotency: re-syncs key on external_sku — the same export can run nightly;
unchanged rows make zero API calls. Sold listings are never resurrected.

Sourcing policy: consented feeds only. Ingest files you own or are allowed
to use; never scrape third-party marketplaces (they forbid it and it poisons
data quality).

Exit codes: 0 ok · 1 row/action failures · 2 usage/config · 3 auth/network.`;

function version(): string {
  // The CLI lives one directory deeper than the server bin (src/import-cli/,
  // dist/import-cli/), so package.json is two levels up in both layouts.
  try {
    const req = createRequire(import.meta.url);
    return String(req("../../package.json").version ?? "unknown");
  } catch {
    return "unknown";
  }
}

interface ParsedArgs {
  command?: string;
  file?: string;
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs | undefined {
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      flags.set("help", true);
      i++;
      continue;
    }
    if (arg === "--version" || arg === "-V") {
      flags.set("version", true);
      i++;
      continue;
    }
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const valueful = new Set(["mapping", "server", "key", "key-file", "state", "report-json", "limit", "delay-ms", "header-row"]);
      if (valueful.has(name)) {
        const value = argv[i + 1];
        if (value === undefined) return undefined;
        flags.set(name, value);
        i += 2;
        continue;
      }
      flags.set(name, true);
      i++;
      continue;
    }
    positional.push(arg);
    i++;
  }
  return { command: positional[0], file: positional[1], flags };
}

function flagString(flags: Map<string, string | boolean>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function flagNumber(flags: Map<string, string | boolean>, name: string): number | undefined {
  const v = flagString(flags, name);
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`--${name} wants a positive integer, got '${v}'`);
  }
  return n;
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === undefined) {
    console.error("Bad arguments — see `thingery-import --help`.");
    return EXIT_USAGE;
  }
  if (parsed.flags.get("help") === true) {
    console.log(HELP);
    return EXIT_OK;
  }
  if (parsed.flags.get("version") === true) {
    console.log(version());
    return EXIT_OK;
  }
  const { command, file } = parsed;
  if (command === undefined || file === undefined) {
    console.error("Usage: thingery-import <init|dry-run|sync> <file> [...]\n       thingery-import --help");
    return EXIT_USAGE;
  }

  try {
    if (command === "init") {
      return await cmdInit(file, { mappingPath: flagString(parsed.flags, "mapping"), headerRow: flagNumber(parsed.flags, "header-row") });
    }

    if (command === "dry-run" || command === "sync") {
      const mappingPath = flagString(parsed.flags, "mapping");
      if (mappingPath === undefined) {
        console.error("--mapping <path> is required for dry-run/sync — run `thingery-import init <file>` first.");
        return EXIT_USAGE;
      }
      const loaded = await loadMappingFile(mappingPath);
      if (!loaded.ok) {
        console.error(loaded.error);
        return EXIT_USAGE;
      }
      const keyFlag = flagString(parsed.flags, "key");
      const keyFile = flagString(parsed.flags, "key-file");
      if (keyFlag !== undefined && keyFile !== undefined) {
        console.error("Pass either --key or --key-file, not both (env THINGERY_API_KEY also works).");
        return EXIT_USAGE;
      }
      const serverUrl = flagString(parsed.flags, "server") ?? process.env.THINGERY_MCP_URL ?? DEFAULT_SERVER;
      let apiKey = keyFlag ?? process.env.THINGERY_API_KEY;
      if (keyFile !== undefined) {
        // THI-2837 F1: file-sourced key for scheduled/shared use (no `ps`/history exposure).
        const raw = (await readFile(keyFile, "utf8")).trim();
        if (raw.length === 0) {
          console.error(`--key-file ${keyFile} is empty — put the thg_... key on its first line.`);
          return EXIT_USAGE;
        }
        apiKey = raw;
      }
      if (command === "sync" && parsed.flags.get("apply") === true && apiKey === undefined) {
        console.error("sync --apply needs a seller API key: pass --key thg_..., --key-file <path> or set THINGERY_API_KEY.");
        return EXIT_USAGE;
      }
      const delayMs = flagNumber(parsed.flags, "delay-ms");
      const limit = flagNumber(parsed.flags, "limit");
      const quiet = parsed.flags.get("quiet") === true;
      if (command === "dry-run") {
        return await cmdDryRun({ file, mappingPath, serverUrl, apiKey, limit, quiet, delayMs }, loaded.mapping);
      }
      const apply = parsed.flags.get("apply") === true;
      const delistMissing = parsed.flags.get("delist-missing") === true;
      if (apply && delistMissing && parsed.flags.get("yes") !== true && process.stdin.isTTY) {
        console.error(
          "--delist-missing will set status=deleted for every known SKU that is not in this export.\n" +
            "Re-run with --yes if that is intended (or preview first without --apply).",
        );
        return EXIT_USAGE;
      }
      return await cmdSync(
        {
          file,
          mappingPath,
          serverUrl,
          apiKey,
          limit,
          quiet,
          delayMs,
          apply,
          yes: parsed.flags.get("yes") === true,
          requireSku: parsed.flags.get("require-sku") === true,
          delistMissing,
          statePath: flagString(parsed.flags, "state"),
        },
        loaded.mapping,
      );
    }

    console.error(`Unknown command '${command}' — see --help.`);
    return EXIT_USAGE;
  } catch (e) {
    console.error(`thingery-import failed: ${(e as Error).message}`);
    return EXIT_USAGE;
  }
}

const code = await main();
process.exit(code);
