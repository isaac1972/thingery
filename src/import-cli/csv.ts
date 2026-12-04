// csv.ts — tolerant delimited-file reader for thingery-import (P2-2).
//
// Real-world shop exports are messy: semicolon-delimited Excel dumps from
// Italian refurbishers, quoted comma CSVs from eBay/WooCommerce with embedded
// newlines, UTF-16 exports from legacy POS software, latin-1 accents, CRLF
// line endings, ragged rows, repeated headers. This module reads all of that
// into a normalized table so the mapping layer sees one shape.
//
// Pure and dependency-free on purpose: the CLI must install and run with the
// same zero-surprise footprint as the rest of the package. No SQL, no network,
// no server imports (pg must never enter the CLI's module graph).

export interface RawTable {
  /** First non-empty row, trimmed, duplicates suffixed ".2"/".3" ... */
  headers: string[];
  /** Data rows below the header. May exceed headers.length (ragged rows). */
  records: string[][];
  meta: {
    delimiter: string;
    encoding: string;
    /** Blank lines are dropped by the parser, not surfaced here. */
    /** Rows with fewer cells than the header (padded with ""). */
    paddedRows: number;
    /** Rows with extra non-empty cells beyond the header width. */
    raggedRows: number;
  };
}

export interface ReadOptions {
  /** Explicit delimiter; when omitted the delimiter is sniffed per file. */
  delimiter?: string;
}

const DELIMITER_CANDIDATES = [";", ",", "\t", "|"] as const;

/**
 * Decode a file buffer into text. Order of preference:
 *   1. UTF-8 BOM  → utf-8 (BOM stripped)
 *   2. UTF-16 LE BOM (FF FE, what legacy Windows POS software emits) → utf-16le
 *   3. strict UTF-8 → utf-8
 *   4. anything that fails strict UTF-8 → windows-1252 (superset of latin-1;
 *      covers accented Italian/French/German exports saved by Excel)
 */
export function decodeBuffer(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString("utf-8"), encoding: "utf-8-sig" };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString("utf-16le"), encoding: "utf-16le" };
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "utf-8" };
  } catch {
    return { text: new TextDecoder("windows-1252").decode(buf), encoding: "windows-1252" };
  }
}

/** Count `ch` occurrences that sit outside double-quoted spans. */
function countOutsideQuotes(line: string, ch: string): number {
  let count = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuotes = !inQuotes;
    else if (c === ch && !inQuotes) count++;
  }
  return count;
}

/**
 * Pick the delimiter from the first non-empty lines (max 20). Highest count
 * outside quotes wins; ties resolve in DELIMITER_CANDIDATES order (semicolon
 * first — the Italian Excel default our target shops actually export).
 */
export function sniffDelimiter(text: string): string {
  const lines = text.split(/\r\n|\r|\n/).filter((l) => l.trim().length > 0).slice(0, 20);
  if (lines.length === 0) return ",";
  let best = DELIMITER_CANDIDATES[0] as string;
  let bestCount = -1;
  for (const candidate of DELIMITER_CANDIDATES) {
    let total = 0;
    for (const line of lines) total += countOutsideQuotes(line, candidate);
    if (total > bestCount) {
      bestCount = total;
      best = candidate;
    }
  }
  // A single-column file (no delimiter at all) degenerates to comma; the
  // mapping report will surface that there is nothing to map.
  return bestCount > 0 ? best : ",";
}

/**
 * RFC-4180-style parser: double quotes, "" escapes, embedded delimiters and
 * newlines inside quoted fields, CR/LF/CRLF line endings. Records keep their
 * natural width — alignment against headers happens in readTable.
 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  let fieldWasQuoted = false;
  const pushField = () => {
    // Trim unquoted fields — real exports pad cells with spaces/tabs.
    record.push(fieldWasQuoted ? field : field.trim());
    field = "";
    fieldWasQuoted = false;
  };
  const pushRecord = () => {
    const quoted = fieldWasQuoted;
    pushField();
    // A blank line is not a record (readTable counts them separately); a
    // quoted-empty cell ("";) is real data and survives.
    if (!(record.length === 1 && record[0] === "" && !quoted)) records.push(record);
    record = [];
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field.length === 0 && !fieldWasQuoted) {
      inQuotes = true;
      fieldWasQuoted = true;
      i++;
      continue;
    }
    if (c === delimiter) {
      pushField();
      i++;
      continue;
    }
    if (c === "\n" || c === "\r") {
      // CRLF counts as one terminator.
      if (c === "\r" && text[i + 1] === "\n") i++;
      pushRecord();
      i++;
      continue;
    }
    field += c;
    i++;
  }
  // Trailing field/record without a final newline.
  if (field.length > 0 || record.length > 0 || fieldWasQuoted) pushRecord();
  return records;
}

function isBlank(cells: string[]): boolean {
  return cells.every((c) => c.trim().length === 0);
}

/** "Titolo", "Titolo", "" → ["Titolo", "Titolo.2", "unnamed.3"] */
export function dedupeHeaders(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((h) => {
    const name = h.trim() === "" ? "unnamed" : h.trim();
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name}.${n}`;
  });
}

/** Read delimited text into a RawTable (header normalization + shape meta). */
export function readTable(text: string, options: ReadOptions = {}): RawTable {
  const delimiter = options.delimiter ?? sniffDelimiter(text);
  const rows = parseDelimited(text, delimiter);
  const headerIdx = rows.findIndex((r) => !isBlank(r));
  if (headerIdx === -1) {
    return {
      headers: [],
      records: [],
      meta: { delimiter, encoding: "utf-8", paddedRows: 0, raggedRows: 0 },
    };
  }
  const headers = dedupeHeaders(rows[headerIdx]);
  const width = headers.length;
  let paddedRows = 0;
  let raggedRows = 0;
  const records: string[][] = [];
  for (const row of rows.slice(headerIdx + 1)) {
    if (row.length === 1 && row[0].trim() === "") continue; // defensive; parser drops these
    if (row.length < width) {
      paddedRows++;
      while (row.length < width) row.push("");
    } else if (row.length > width) {
      // Keep the extra cells (harmless), but count the mess so reports show it.
      if (row.slice(width).some((c) => c.trim().length > 0)) raggedRows++;
    }
    records.push(row);
  }
  return {
    headers,
    records,
    meta: { delimiter, encoding: "utf-8", paddedRows, raggedRows },
  };
}
