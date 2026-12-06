// xlsx.ts — optional .xlsx support for thingery-import (P2-2).
//
// The CLI stays dependency-free: CSV/TSV are parsed natively (csv.ts), and
// .xlsx workbooks are read through whatever Excel library the user already has
// installed. We try `exceljs` first (actively maintained on npm), then `xlsx`
// (SheetJS). When neither is present the caller gets a precise, actionable
// error naming the install command — never a stack trace.
//
// Rationale for not shipping a pinned parser: the only npm-registry SheetJS
// release (0.18.5) carries known prototype-pollution/ReDoS advisories fixed
// only in their CDN distribution, and exceljs pulls a large dependency tree —
// neither belongs in the dependency graph of the MCP server package that also
// ships this CLI. The dynamic import means the server never loads either.

import { readFile } from "node:fs/promises";
import type { RawTable } from "./csv.js";

export type ExcelModule = "exceljs" | "xlsx";

/** Rows from an .xlsx sheet, shaped like a delimited table (header + records). */
export interface SheetTable {
  headers: string[];
  records: string[][];
}

async function tryImport(name: ExcelModule): Promise<unknown | undefined> {
  try {
    return await import(/* @vite-ignore */ name);
  } catch {
    return undefined;
  }
}

function cellToString(cell: unknown): string {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "string") return cell;
  if (typeof cell === "number" || typeof cell === "boolean") return String(cell);
  if (typeof cell === "object") {
    const o = cell as { text?: unknown; result?: unknown };
    // exceljs rich-text cells and formula cells
    if (typeof o.text === "string") return o.text;
    if (o.result !== undefined) return cellToString(o.result);
  }
  return String(cell);
}

/** Pure, dependency-injectable core: workbook rows → SheetTable. */
export function sheetFromRows(rows: unknown[][]): SheetTable {
  if (rows.length === 0) return { headers: [], records: [] };
  const width = Math.max(...rows.map((r) => (Array.isArray(r) ? r.length : 0)));
  const normalized = rows.map((r) => {
    const cells = Array.isArray(r) ? r.map(cellToString) : [];
    while (cells.length < width) cells.push("");
    return cells;
  });
  // Drop leading fully-empty rows (scanned exports often start with blank
  // header bands); the first non-empty row becomes the header.
  let headerIdx = normalized.findIndex((r) => r.some((c) => c.trim() !== ""));
  if (headerIdx === -1) return { headers: [], records: [] };
  const headers = normalized[headerIdx].map((h, i) => (h.trim() === "" ? `column.${i + 1}` : h.trim()));
  const records = normalized.slice(headerIdx + 1).filter((r) => r.some((c) => c.trim() !== ""));
  return { headers, records };
}

/** Read an .xlsx file into a RawTable using an installed Excel library. */
export async function readXlsx(path: string, sheet?: string | number): Promise<RawTable> {
  const buf = await readFile(path);
  const exceljs = (await tryImport("exceljs")) as
    | { Workbook: new () => { xlsx: { load: (b: Buffer) => Promise<void> }; worksheets: Array<{ name: string; rowCount: number; columnCount: number; getRow: (n: number) => { values: unknown[] } }> } }
    | undefined;
  if (exceljs) {
    const wb = new exceljs.Workbook();
    await wb.xlsx.load(buf);
    const ws = pickSheet(wb.worksheets, sheet);
    const rows: unknown[][] = [];
    for (let r = 1; r <= ws.rowCount; r++) {
      const values = ws.getRow(r).values ?? [];
      // exceljs row.values is 1-indexed (index 0 unused)
      rows.push(values.slice(1));
    }
    const table = sheetFromRows(rows);
    return finalize(table);
  }

  const sheetjs = (await tryImport("xlsx")) as
    | { read: (b: Buffer, opts?: unknown) => { SheetNames: string[]; Sheets: Record<string, { [key: string]: unknown }> }; utils: { sheet_to_json: (ws: unknown, opts?: unknown) => unknown[][] } }
    | undefined;
  if (sheetjs) {
    const wb = sheetjs.read(buf, { type: "buffer" });
    const name = typeof sheet === "number" ? wb.SheetNames[sheet - 1] : typeof sheet === "string" ? sheet : wb.SheetNames[0];
    const ws = name !== undefined ? wb.Sheets[name] : undefined;
    if (!ws) {
      throw new Error(`sheet '${String(sheet)}' not found in ${path} — sheets present: ${wb.SheetNames.join(", ")}`);
    }
    const rows = sheetjs.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" }) as unknown[][];
    const table = sheetFromRows(rows);
    return finalize(table);
  }

  throw new Error(
    `reading '${path}' needs an Excel library — install one next to the CLI:\n` +
      "  npm install exceljs\n" +
      "then re-run the command (CSV/TSV files need no library).",
  );
}

function pickSheet<T extends { name: string }>(sheets: T[], sheet?: string | number): T {
  if (sheets.length === 0) throw new Error("workbook has no sheets");
  if (typeof sheet === "number") {
    const byIndex = sheets[sheet - 1];
    if (!byIndex) throw new Error(`sheet #${sheet} not found — workbook has ${sheets.length} sheet(s)`);
    return byIndex;
  }
  if (typeof sheet === "string") {
    const byName = sheets.find((s) => s.name === sheet);
    if (!byName) throw new Error(`sheet '${sheet}' not found — sheets present: ${sheets.map((s) => s.name).join(", ")}`);
    return byName;
  }
  return sheets[0];
}

function finalize(table: SheetTable): RawTable {
  return {
    headers: table.headers,
    records: table.records,
    meta: { delimiter: "xlsx", encoding: "xlsx", paddedRows: 0, raggedRows: 0 },
  };
}
