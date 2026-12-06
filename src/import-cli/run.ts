// run.ts — command orchestration + reporting for thingery-import (P2-2).
//
// Implements the flow from the ticket spec:
//   CSV/XLSX → column mapping template (`init`) → dry-run report (`dry-run`)
//   → create_listing via the shop's API key (`sync --apply`), with idempotent
//   re-sync keyed on external SKU (upsert) and messy-export tolerance.
//
// Separation: everything before `planSync` is local and pure-ish (file +
// mapping); everything after executes against the MCP client. `sync` without
// `--apply` computes and prints the exact plan but writes nothing — the shop
// sees the report first, always.
//
// Exit codes (cron-friendly, consumed by the P2-3 scheduled-sync work):
//   0 clean run   1 row/action failures   2 usage/config   3 auth/network
//   4 run finished but the --report-json write failed (THI-3064 F2: never
//     usage — rows/state may already be applied; fix the report path)

import { readFile, writeFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { McpClient, type McpToolError } from "./mcp-client.js";
import { loadSource } from "./source.js";
import { applyMapping, parseMapping, mappingTemplate, type Diagnostic, type ListingDraft, type MappingFile } from "./mapping.js";
import {
  buildServerIndex,
  existingFromPublicItem,
  hashPayload,
  planSync,
  skuKey,
  updatePayloadFor,
  type ImportState,
  type SyncPlan,
} from "./plan.js";

export const DEFAULT_SERVER = "https://thingery.dev/mcp";

export interface CommonOptions {
  file: string;
  mappingPath?: string;
  serverUrl: string;
  apiKey?: string;
  limit?: number;
  quiet: boolean;
  reportJsonPath?: string;
  delayMs?: number;
}

export interface SyncOptions extends CommonOptions {
  apply: boolean;
  yes: boolean;
  requireSku: boolean;
  delistMissing: boolean;
  statePath?: string;
}

/**
 * argv flags → the sync/dry-run options object. One builder so the flag
 * wiring is unit-testable: THI-822 live-fire found `--report-json` parsed
 * in main.ts but never passed to cmdSync — the machine-readable report the
 * cron contract (docs-site import-cli guide) promises was silently never
 * written, and scheduled-run runners lost their scoping input. Keep new
 * sync flags in THIS builder, not in main's inline object.
 */
export function syncOptionsFromFlags(
  flags: Map<string, string | boolean>,
  file: string,
  serverUrl: string,
  mappingPath?: string,
  apiKey?: string,
): SyncOptions {
  const num = (name: string): number | undefined => {
    const raw = flags.get(name);
    if (raw === undefined || typeof raw === "boolean") return undefined;
    const n = Number.parseInt(raw, 10);
    // main's try/catch turns this into the EXIT_USAGE path (same contract as
    // the former inline flagNumber call: bad values fail loudly, not silently)
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} wants a positive integer, got '${raw}'`);
    return n;
  };
  const str = (name: string): string | undefined => {
    const v = flags.get(name);
    return typeof v === "string" ? v : undefined;
  };
  const bool = (name: string): boolean => flags.get(name) === true;
  return {
    file,
    serverUrl,
    mappingPath,
    apiKey,
    limit: num("limit"),
    quiet: bool("quiet"),
    delayMs: num("delay-ms"),
    apply: bool("apply"),
    yes: bool("yes"),
    requireSku: bool("require-sku"),
    delistMissing: bool("delist-missing"),
    statePath: str("state"),
    reportJsonPath: str("report-json"),
  };
}

export const EXIT_OK = 0;
export const EXIT_ROWS_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_NETWORK = 3;
/** THI-3064 F2: the run itself completed (dry run computed / rows applied,
 *  state written) but the machine-readable report could not be written. A
 *  bad report path is a runtime failure, not a usage error — the command
 *  line was fine — and cron wrappers key on that distinction. */
export const EXIT_REPORT = 4;

// --- init -----------------------------------------------------------------------------

/** `init`: read the export's headers, write an annotated mapping template. */
export async function cmdInit(
  file: string,
  opts: { mappingPath?: string; headerRow?: number } = {},
  log = console.log,
): Promise<number> {
  const headerRow = opts.headerRow ?? 1;
  const table = await loadSource(file, {
    version: 1,
    source: { header_row: headerRow, decimal_comma: "auto", skip_zero_quantity: true },
    defaults: { currency: "EUR", condition: "good", shipping_tier: "unknown", status: "active", category: "other" },
    columns: { attributes: {} },
  });
  if (table.headers.length === 0) {
    log(`No columns found in ${file} — is the export empty?`);
    return EXIT_USAGE;
  }
  const template = mappingTemplate(table.headers, file);
  template.source.header_row = headerRow;
  const outPath = opts.mappingPath ?? "thingery-import.mapping.json";
  await writeFile(outPath, JSON.stringify(template, null, 2) + "\n", "utf-8");
  const mapped = Object.entries(template.columns)
    .filter(([k, v]) => k !== "attributes" && v?.from !== undefined)
    .map(([k, v]) => `${k} ← "${(v as { from: string }).from}"`);
  log(`Mapping template written to ${outPath}${headerRow > 1 ? ` (header_row: ${headerRow})` : ""}`);
  log("");
  log("Auto-mapped columns:");
  if (mapped.length === 0) log("  (none recognized — edit `columns` in the file by hand)");
  for (const m of mapped) log(`  ${m}`);
  const unmapped = table.headers.filter((h) => !Object.values(template.columns).some((v) => (v as { from?: string } | undefined)?.from === h));
  if (unmapped.length > 0) log(`Unmapped headers: ${unmapped.join(" | ")}`);
  log("");
  log("Next steps:");
  log(`  1. Edit ${outPath} — point \`from\` at the right headers, set \`value\` for constants.`);
  log(`  2. Preview with:  thingery-import dry-run ${file} --mapping ${outPath}`);
  log(`  3. Publish with:  thingery-import sync ${file} --mapping ${outPath} --apply`);
  return EXIT_OK;
}

// --- mapping -----------------------------------------------------------------------------

export interface MappedRows {
  validRows: Array<{ row: number; draft: ListingDraft }>;
  invalidRows: Array<{ row: number; messages: string[] }>;
  /** Out-of-stock rows (skip_zero_quantity): reported, never a failure. */
  skippedRows: Array<{ row: number; message: string }>;
  diagnostics: Map<number, Diagnostic[]>;
}

/** Map every raw record to a draft, collecting per-row diagnostics. */
export function mapRows(
  table: { headers: string[]; records: string[][] },
  mapping: MappingFile,
  opts: { requireSku: boolean },
): MappedRows {
  const ctx = {
    headers: table.headers,
    decimalComma: mapping.source.decimal_comma,
    defaults: mapping.defaults,
    skipZeroQuantity: mapping.source.skip_zero_quantity,
  };
  const validRows: Array<{ row: number; draft: ListingDraft }> = [];
  const invalidRows: Array<{ row: number; messages: string[] }> = [];
  const skippedRows: Array<{ row: number; message: string }> = [];
  const diagnostics = new Map<number, Diagnostic[]>();
  table.records.forEach((record, i) => {
    const row = i + 1;
    const { draft, skipped, diagnostics: diags } = applyMapping(record, mapping, ctx);
    diagnostics.set(row, diags);
    if (skipped) {
      skippedRows.push({ row, message: (diags.find((d) => d.severity === "info")?.message) ?? "row skipped" });
      return;
    }
    if (draft === undefined) {
      invalidRows.push({ row, messages: diags.filter((d) => d.severity === "error").map((d) => `${d.field}: ${d.message}`) });
      return;
    }
    if (opts.requireSku && skuKey(draft.external_sku) === undefined) {
      invalidRows.push({ row, messages: ["external_sku: row has no SKU and --require-sku is set"] });
      return;
    }
    validRows.push({ row, draft });
  });
  return { validRows, invalidRows, skippedRows, diagnostics };
}

// --- dry-run ---------------------------------------------------------------------------

/** `dry-run`: map + plan + (optionally) online category checks. No writes. */
export async function cmdDryRun(opts: CommonOptions, mapping: MappingFile, log = console.log): Promise<number> {
  return runReport(opts, mapping, { apply: false }, log);
}

// --- sync --------------------------------------------------------------------------------

export async function cmdSync(opts: SyncOptions, mapping: MappingFile, log = console.log): Promise<number> {
  return runReport(opts, mapping, {
    apply: opts.apply,
    requireSku: opts.requireSku,
    delistMissing: opts.delistMissing,
    statePath: opts.statePath,
  }, log);
}

interface ReportExtra {
  apply: boolean;
  yes?: boolean;
  requireSku?: boolean;
  delistMissing?: boolean;
  statePath?: string;
}

async function runReport(opts: CommonOptions, mapping: MappingFile, extra: ReportExtra, log: (s: string) => void): Promise<number> {
  const table = await loadSource(opts.file, mapping);
  if (opts.limit !== undefined) table.records = table.records.slice(0, opts.limit);
  const mapped = mapRows(table, mapping, { requireSku: extra.requireSku ?? false });
  const statePath = statePathFor(extra.statePath, opts.mappingPath);

  // Server index + online category validation. Degrades gracefully when the
  // server is unreachable: dry-run stays useful offline (plan computed against
  // an empty index), sync refuses to proceed — applying without the index
  // would duplicate listings.
  let serverIndex = new Map<string, ReturnType<typeof existingFromPublicItem>>();
  let client: McpClient | undefined;
  let networkDegrade: string | undefined;
  try {
    client = new McpClient({ serverUrl: opts.serverUrl, apiKey: opts.apiKey, delayMs: opts.delayMs });
    serverIndex = await fetchServerIndex(client);
    // Category/facet checks hit describe_category per distinct category; a
    // row that would be rejected server-side becomes an invalid row here so
    // the report says exactly what to fix BEFORE anything is written.
    const onlineErrors = await validateCategoriesOnline(client, mapped.validRows);
    const errorByRow = new Map<number, string[]>();
    for (const e of onlineErrors) {
      const row = e.row, message = e.message;
      errorByRow.set(row, [...(errorByRow.get(row) ?? []), message]);
    }
    const stillValid: typeof mapped.validRows = [];
    for (const vr of mapped.validRows) {
      const messages = errorByRow.get(vr.row);
      if (messages === undefined) stillValid.push(vr);
      else mapped.invalidRows.push({ row: vr.row, messages });
    }
    mapped.validRows = stillValid;
  } catch (e) {
    const err = e as McpToolError;
    if (err.status === 401) {
      log(`Server rejected the API key (HTTP 401): ${err.message}`);
      return EXIT_NETWORK;
    }
    if (extra.apply) {
      log(`Cannot reach ${opts.serverUrl}: ${err.message}`);
      log("Refusing to apply changes without a live server index (re-sync would duplicate listings).");
      return EXIT_NETWORK;
    }
    networkDegrade = err.message;
  }

  const managedKeys = new Set([...Object.keys(mapping.columns.attributes), "external_sku"]);
  const presentSkus = new Set(mapped.validRows.map((r) => skuKey(r.draft.external_sku)).filter((s): s is string => s !== undefined));
  const state = await readState(statePath);
  const plan = planSync({
    validRows: mapped.validRows,
    invalidRows: mapped.invalidRows,
    skippedRows: mapped.skippedRows,
    serverIndex,
    state,
    managedAttributeKeys: managedKeys,
    delistMissing: extra.delistMissing ?? false,
    presentSkus,
  });

  printHeader(log, opts, table, mapping, networkDegrade);
  printPlan(log, plan, mapped.diagnostics);

  if (extra.apply) {
    const result = await execute(client as McpClient, plan, mapping, managedKeys, state, opts.quiet ? () => {} : log);
    await writeState(statePath, state);
    // THI-3064 F2: a failed report write used to escape to main's catch and be
    // classified EXIT_USAGE (2) — after the rows were already applied. Now it
    // downgrades only a clean verdict to EXIT_REPORT; worse verdicts stand.
    const verdict = result.authFailed ? EXIT_NETWORK : result.failed > 0 ? EXIT_ROWS_FAILED : EXIT_OK;
    const reportWritten = await writeReportJsonSafe(opts, table, plan, mapped, result, log);
    return verdict === EXIT_OK && !reportWritten ? EXIT_REPORT : verdict;
  }

  const reportWritten = await writeReportJsonSafe(opts, table, plan, mapped, undefined, log);
  const problems = mapped.invalidRows.length;
  if (problems > 0) log(`${problems} row(s) have errors — fix the mapping or the data, then re-run. Nothing was written.`);
  else log("Dry run clean — nothing was written. Re-run `sync` with --apply to publish.");
  return problems > 0 ? EXIT_ROWS_FAILED : reportWritten ? EXIT_OK : EXIT_REPORT;
}

// --- server helpers ---------------------------------------------------------------------

const MY_LISTINGS_STATUSES = ["active", "stored", "reserved", "sold"] as const;

/** Page my_listings across statuses (100 per call) and index by external SKU. */
export async function fetchServerIndex(client: McpClient): Promise<Map<string, ReturnType<typeof existingFromPublicItem>>> {
  const listings: Array<ReturnType<typeof existingFromPublicItem>> = [];
  for (const status of MY_LISTINGS_STATUSES) {
    const res = await client.callTool("my_listings", { status, limit: 100 });
    const items = Array.isArray(res.items) ? res.items : [];
    for (const item of items) {
      if (typeof item === "object" && item !== null) listings.push(existingFromPublicItem(item as Record<string, unknown>));
    }
  }
  return buildServerIndex(listings);
}

/** Validate mapped rows against live category facet definitions (cached).
 *  Returns row-scoped errors for rows the server would reject. */
async function validateCategoriesOnline(
  client: McpClient,
  validRows: Array<{ row: number; draft: ListingDraft }>,
): Promise<Array<{ row: number; message: string }>> {
  const cache = new Map<string, { declared?: Record<string, { type?: string; required?: boolean }>; known: boolean }>();
  const errors: Array<{ row: number; message: string }> = [];
  for (const { row, draft } of validRows) {
    let entry = cache.get(draft.category);
    if (entry === undefined) {
      try {
        const res = await client.callTool("describe_category", { category: draft.category });
        // The server nests definitions under `category` (see tools.ts describe_category).
        const category = (res.category ?? {}) as { attribute_definitions?: unknown };
        const defs = Array.isArray(category.attribute_definitions)
          ? Object.fromEntries(
              (category.attribute_definitions as Array<{ key: string; type?: string; required?: boolean }>).map((d) => [
                d.key,
                { type: d.type, required: d.required === true },
              ]),
            )
          : {};
        entry = { declared: defs, known: true };
      } catch {
        entry = { known: false };
      }
      cache.set(draft.category, entry);
    }
    if (!entry.known) {
      errors.push({ row, message: `category '${draft.category}' unknown on the server — describe_category rejected it (pick a category from the taxonomy or set defaults.category)` });
      continue;
    }
    for (const [key, def] of Object.entries(entry.declared ?? {})) {
      if (def.required && !(key in draft.attributes)) {
        errors.push({ row, message: `category '${draft.category}' requires attribute '${key}' — map it under columns.attributes.${key}` });
        continue;
      }
      const value = draft.attributes[key];
      if (value === undefined) continue; // optional and unset
      const typeOk =
        def.type === "number" ? typeof value === "number" :
        def.type === "boolean" ? typeof value === "boolean" :
        typeof value === "string";
      if (!typeOk) {
        errors.push({ row, message: `attribute '${key}' is declared ${def.type} but the mapped value is ${typeof value} (set columns.attributes.${key}.type)` });
      }
    }
  }
  return errors;
}

// --- execution ---------------------------------------------------------------------------

export interface ExecutionResult {
  created: number;
  updated: number;
  delisted: number;
  failed: number;
  anyRowFailures: boolean;
  authFailed: boolean;
  errors: Array<{ row: number; sku?: string; message: string }>;
}

async function execute(
  client: McpClient,
  plan: SyncPlan,
  mapping: MappingFile,
  managedKeys: ReadonlySet<string>,
  state: ImportState,
  log: (s: string) => void,
): Promise<ExecutionResult> {
  const result: ExecutionResult = { created: 0, updated: 0, delisted: 0, failed: 0, anyRowFailures: false, authFailed: false, errors: [] };
  for (const { row, action } of plan.rows) {
    const sku = "draft" in action ? skuKey(action.draft.external_sku) : action.kind === "delist" ? action.sku : undefined;
    try {
      if (action.kind === "create") {
        const args = createArgs(action.draft, mapping);
        const res = await client.callToolSpaced("create_listing", args);
        const item = (res.item ?? {}) as { id?: unknown };
        const id = typeof item.id === "string" ? item.id : undefined;
        if (sku) {
          state[sku] = { id: id ?? "", hash: hashPayload(updatePayloadFor(action.draft, {}, managedKeys, null)), at: new Date().toISOString() };
        }
        result.created++;
        log(`  row ${row}: created ${id ?? "(no id in response)"}${sku ? ` [${sku}]` : ""}`);
      } else if (action.kind === "update") {
        try {
          await client.callToolSpaced("update_listing", { id: action.id, ...action.payload });
          if (sku) state[sku] = { id: action.id, hash: hashPayload(action.payload), at: new Date().toISOString() };
          result.updated++;
          log(`  row ${row}: updated ${action.id}${sku ? ` [${sku}]` : ""}`);
        } catch (e) {
          const err = e as McpToolError;
          if (err.code === "not_found") {
            // State-file id went stale (listing deleted on the server): fall
            // back to create so the re-sync still converges.
            const args = createArgs(action.draft, mapping);
            const res = await client.callToolSpaced("create_listing", args);
            const item = (res.item ?? {}) as { id?: unknown };
            const id = typeof item.id === "string" ? item.id : undefined;
            if (sku) {
              state[sku] = { id: id ?? "", hash: hashPayload(updatePayloadFor(action.draft, {}, managedKeys, null)), at: new Date().toISOString() };
            }
            result.created++;
            log(`  row ${row}: update hit not_found — recreated as ${id ?? "?"}${sku ? ` [${sku}]` : ""}`);
          } else {
            throw err;
          }
        }
      } else if (action.kind === "delist") {
        await client.callToolSpaced("update_listing", { id: action.id, status: "deleted" });
        delete state[action.sku];
        result.delisted++;
        log(`  delist ${action.sku}: ${action.id} set to deleted`);
      }
    } catch (e) {
      const err = e as McpToolError;
      result.failed++;
      result.anyRowFailures = true;
      if (err.status === 401) result.authFailed = true;
      result.errors.push({ row, sku, message: err.message });
      log(`  row ${row}: FAILED — ${err.message}${sku ? ` [${sku}]` : ""}`);
    }
  }
  return result;
}

function createArgs(draft: ListingDraft, mapping: MappingFile): Record<string, unknown> {
  const attributes = { ...draft.attributes };
  if (draft.external_sku !== undefined) attributes.external_sku = draft.external_sku;
  return {
    title: draft.title,
    description: draft.description,
    category: draft.category,
    condition: draft.condition,
    ...(draft.brand !== undefined ? { brand: draft.brand } : {}),
    price_cents: draft.price_cents,
    ...(draft.shipping_price_cents !== undefined ? { shipping_price_cents: draft.shipping_price_cents } : {}),
    currency: draft.currency,
    ...(draft.location !== undefined ? { location: draft.location } : {}),
    ...(draft.weight_grams !== undefined ? { weight_grams: draft.weight_grams } : {}),
    ...(draft.dimensions_mm !== undefined ? { dimensions_mm: draft.dimensions_mm } : {}),
    shipping_tier: draft.shipping_tier,
    images: draft.images,
    attributes,
    status: mapping.defaults.status,
  };
}

// --- state file (atomic) -------------------------------------------------------------------

function statePathFor(statePath: string | undefined, mappingPath: string | undefined): string {
  return statePath ?? join(mappingPath ? dirname(mappingPath) : process.cwd(), "thingery-import.state.json");
}

export async function readState(path: string): Promise<ImportState> {
  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const out: ImportState = {};
      for (const [sku, entry] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string") {
          const e = entry as { id: string; hash?: unknown; at?: unknown };
          out[sku] = { id: e.id, hash: typeof e.hash === "string" ? e.hash : "", at: typeof e.at === "string" ? e.at : "" };
        }
      }
      return out;
    }
    return {};
  } catch {
    return {}; // first run, or a corrupted state file: rebuild from the server index
  }
}

export async function writeState(path: string, state: ImportState): Promise<void> {
  // Atomic swap so a killed cron process never leaves a half-written file.
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf-8");
  await rename(tmp, path);
}

// --- reports ---------------------------------------------------------------------------------

function printHeader(
  log: (s: string) => void,
  opts: CommonOptions,
  table: { meta: { delimiter: string; encoding: string; paddedRows: number; raggedRows: number }; records: string[][] },
  mapping: MappingFile,
  networkDegrade: string | undefined,
): void {
  log(`thingery-import — ${opts.file}`);
  log(
    `Source: ${table.records.length} data row(s), delimiter '${table.meta.delimiter === "\t" ? "TAB" : table.meta.delimiter}', ` +
      `encoding ${table.meta.encoding}` +
      (table.meta.paddedRows > 0 ? `, ${table.meta.paddedRows} short row(s) padded` : "") +
      (table.meta.raggedRows > 0 ? `, ${table.meta.raggedRows} row(s) with extra cells` : ""),
  );
  const attrCount = Object.keys(mapping.columns.attributes).length;
  log(`Mapping: ${Object.entries(mapping.columns).filter(([k, v]) => k !== "attributes" && v?.from !== undefined).length} column(s) + ${attrCount} attribute key(s) mapped`);
  if (networkDegrade !== undefined) {
    log(`Note: server unreachable (${networkDegrade}) — plan computed without live listings; writes are still refused until it is reachable.`);
  }
}

function printPlan(
  log: (s: string) => void,
  plan: SyncPlan,
  diagnostics: Map<number, Diagnostic[]>,
): void {
  const { counts } = plan;
  log(`Plan: ${counts.create} create, ${counts.update} update, ${counts.unchanged} unchanged, ${counts.delist} delist, ${counts.skipped} skipped (sold/out of stock), ${counts.invalid} invalid`);
  const warnRows = [...diagnostics.entries()].filter(([, ds]) => ds.some((d) => d.severity !== "info"));
  const shown = warnRows.slice(0, 20);
  for (const [row, ds] of shown) {
    for (const d of ds.filter((x) => x.severity !== "info")) {
      log(`  row ${row} ${d.severity === "error" ? "✗" : "⚠"} ${d.field}: ${d.message}`);
    }
  }
  if (warnRows.length > shown.length) log(`  … ${warnRows.length - shown.length} more row(s) with diagnostics (see --report-json for the full list)`);
}

interface ReportJson {
  file: string;
  server: string;
  generated_at: string;
  source: Record<string, unknown>;
  counts: SyncPlan["counts"];
  rows: Array<{ row: number; action: string; sku?: string; id?: string; title?: string; messages?: string[]; error?: string }>;
  applied?: { created: number; updated: number; delisted: number; failed: number };
}

async function writeReportJson(
  opts: CommonOptions,
  table: { meta: Record<string, unknown>; records: string[][] },
  plan: SyncPlan,
  mapped: MappedRows,
  execution: ExecutionResult | undefined,
): Promise<void> {
  const report: ReportJson = {
    file: opts.file,
    server: opts.serverUrl,
    generated_at: new Date().toISOString(),
    source: { ...table.meta, data_rows: table.records.length },
    counts: plan.counts,
    rows: plan.rows.map(({ row, action }) => ({
      row,
      action: action.kind,
      ...(action.kind === "delist" ? { id: action.id, sku: action.sku } : {}),
      ...(action.kind === "update" ? { id: action.id } : {}),
      ...("draft" in action
        ? { sku: action.draft.external_sku, title: action.draft.title, messages: diagnosticsFor(mapped, row) }
        : action.kind === "info"
          ? { messages: [action.message] }
          : {}),
    })),
    ...(execution !== undefined
      ? { applied: { created: execution.created, updated: execution.updated, delisted: execution.delisted, failed: execution.failed } }
      : {}),
  };
  // Atomic swap (same contract as writeState): a killed cron process never
  // leaves a half-written report for alerting to parse (THI-3064 F2).
  const path = opts.reportJsonPath as string;
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(report, null, 2) + "\n", "utf-8");
  await rename(tmp, path);
}

/** Write --report-json without letting a bad path hijack the run's verdict:
 *  THI-3064 F2 — the write used to throw into main's catch and be reported
 *  as EXIT_USAGE (2), misclassifying a completed run (dry-run computed, or
 *  rows applied + state written) as a bad command line. Returns false when
 *  the report could not be written; the caller decides the exit code. */
async function writeReportJsonSafe(
  opts: CommonOptions,
  table: { meta: Record<string, unknown>; records: string[][] },
  plan: SyncPlan,
  mapped: MappedRows,
  execution: ExecutionResult | undefined,
  log: (s: string) => void,
): Promise<boolean> {
  if (!opts.reportJsonPath) return true;
  try {
    await writeReportJson(opts, table, plan, mapped, execution);
    return true;
  } catch (e) {
    log(`--report-json ${opts.reportJsonPath} could not be written: ${(e as Error).message} — the run itself completed; fix the report path (exit code 4).`);
    return false;
  }
}

function diagnosticsFor(mapped: MappedRows, row: number): string[] {
  return (mapped.diagnostics.get(row) ?? []).map((d) => `${d.severity} ${d.field}: ${d.message}`);
}

// --- mapping-file loading -------------------------------------------------------------------

export async function loadMappingFile(path: string): Promise<{ ok: true; mapping: MappingFile } | { ok: false; error: string }> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf-8"));
  } catch (e) {
    return { ok: false, error: `cannot read mapping file ${path}: ${(e as Error).message}` };
  }
  return parseMapping(raw);
}
