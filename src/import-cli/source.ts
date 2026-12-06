// source.ts — file loading for thingery-import (P2-2).
//
// One entry point `loadSource` that dispatches on extension: .csv/.tsv/.txt
// through the native tolerant reader, .xlsx/.xlsm through the optional Excel
// module (xlsx.ts). Applies the mapping's source options (delimiter override,
// header row skip). Encoding auto-detection lives in csv.ts (UTF-8 → UTF-16LE
// BOM → windows-1252 fallback).

import { readFile } from "node:fs/promises";
import { readTable, decodeBuffer, type RawTable } from "./csv.js";
import { readXlsx } from "./xlsx.js";
import type { MappingFile } from "./mapping.js";

const XLSX_EXTENSIONS = new Set([".xlsx", ".xlsm"]);

export async function loadSource(path: string, mapping: MappingFile): Promise<RawTable> {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  const sheet = mapping.source.sheet;

  if (XLSX_EXTENSIONS.has(ext)) {
    return readXlsx(path, sheet);
  }
  if (ext !== ".csv" && ext !== ".tsv" && ext !== ".txt") {
    throw new Error(
      `unsupported file type '${ext}' — thingery-import reads .csv, .tsv, .txt and .xlsx/.xlsm exports ` +
        "(save the export as CSV from the source system if needed)",
    );
  }
  const buf = await readFile(path);
  // One decode path: BOM/UTF-16/windows-1252 detection lives in csv.ts.
  const { text, encoding } = decodeBuffer(buf);
  const table = readTable(text, { delimiter: mapping.source.delimiter });
  table.meta.encoding = encoding;

  // Excel sometimes exports banner rows above the real header ("Export del
  // 04/12/2026"). header_row lets the shop point at the right one.
  const skip = mapping.source.header_row - 1;
  if (skip > 0 && table.records.length >= 0) {
    const header = table.records[skip - 1];
    if (header === undefined) {
      throw new Error(`header_row ${mapping.source.header_row} is past the end of the file (${table.records.length} data rows)`);
    }
    table.headers = header.map((h, i) => (h.trim() === "" ? `column.${i + 1}` : h.trim()));
    table.records = table.records.slice(skip);
    recountShape(table);
  }
  return table;
}

/** Recompute padded/ragged counts against the final header width — the
 *  readTable counts reflect the pre-skip banner width and would misreport. */
function recountShape(table: RawTable): void {
  const width = table.headers.length;
  let paddedRows = 0;
  let raggedRows = 0;
  for (const row of table.records) {
    if (row.length < width) paddedRows++;
    else if (row.length > width && row.slice(width).some((c) => c.trim().length > 0)) raggedRows++;
  }
  table.meta.paddedRows = paddedRows;
  table.meta.raggedRows = raggedRows;
}
