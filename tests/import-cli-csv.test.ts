// P2-2 unit tests: messy-export tolerance of the thingery-import CSV layer.

import { describe, expect, it } from "vitest";
import { decodeBuffer, sniffDelimiter, parseDelimited, dedupeHeaders, readTable } from "../src/import-cli/csv.js";

describe("decodeBuffer", () => {
  it("passes through clean utf-8", () => {
    const buf = Buffer.from("a,b\n1,2\n", "utf-8");
    expect(decodeBuffer(buf)).toEqual({ text: "a,b\n1,2\n", encoding: "utf-8" });
  });

  it("strips a utf-8 BOM", () => {
    const buf = Buffer.from("\uFEFFa,b\n", "utf-8");
    expect(decodeBuffer(buf)).toEqual({ text: "a,b\n", encoding: "utf-8-sig" });
  });

  it("transcodes utf-16le BOM files (Excel 'Unicode text' exports)", () => {
    const buf = Buffer.from("\uFEFFa;b\n1;2\n", "utf-16le");
    const { text, encoding } = decodeBuffer(buf);
    expect(encoding).toBe("utf-16le");
    expect(text).toBe("a;b\n1;2\n");
  });

  it("falls back to windows-1252 for latin-1 bytes (Italian exports)", () => {
    // "Poké Città" in windows-1252: é=0xE9, à=0xE0 — invalid as UTF-8.
    const buf = Buffer.from("Pok\xE9 Citt\xE0", "binary");
    const { text, encoding } = decodeBuffer(buf);
    expect(encoding).toBe("windows-1252");
    expect(text).toBe("Poké Città");
  });
});

describe("sniffDelimiter", () => {
  it("prefers semicolon (most common Italian/Excel delimiter)", () => {
    expect(sniffDelimiter('a;b;c\n1;2;3\n')).toBe(";");
  });
  it("detects comma", () => {
    expect(sniffDelimiter("a,b,c\n1,2,3\n")).toBe(",");
  });
  it("detects tab and pipe", () => {
    expect(sniffDelimiter("a\tb\n1\t2\n")).toBe("\t");
    expect(sniffDelimiter("a|b\n1|2\n")).toBe("|");
  });
  it("ignores delimiters inside quoted cells", () => {
    expect(sniffDelimiter('"a;b",c\n"d;e",f\n')).toBe(",");
  });
  it("defaults to comma when nothing distinguishes", () => {
    expect(sniffDelimiter("abc\ndef\n")).toBe(",");
  });
});

describe("parseDelimited", () => {
  it("handles quoted cells with embedded separators and newlines", () => {
    const rows = parseDelimited('name;desc;price\n"Termosifone; bianco";"line1\nline2";12,50\n', ";");
    expect(rows).toEqual([["name", "desc", "price"], ["Termosifone; bianco", "line1\nline2", "12,50"]]);
  });

  it("doubles escaped quotes inside quoted cells", () => {
    const rows = parseDelimited('a,b\n"He said ""hi""",x\n', ",");
    expect(rows[1]).toEqual(['He said "hi"', "x"]);
  });

  it("drops CRLF and trailing empty lines", () => {
    const rows = parseDelimited("a;b\r\n1;2\r\n\r\n", ";");
    expect(rows).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("dedupeHeaders", () => {
  it("renames duplicate headers deterministically (Excel style)", () => {
    expect(dedupeHeaders(["Titolo", "Prezzo", "Titolo"])).toEqual(["Titolo", "Prezzo", "Titolo.2"]);
  });

  it("normalizes empty header names", () => {
    expect(dedupeHeaders(["", "col", ""])).toEqual(["unnamed", "col", "unnamed.2"]);
  });
});

describe("readTable", () => {
  it("skips blank rows and pads meta", () => {
    const table = readTable("a;b\n1;2\n\n\n3;4\n", { delimiter: ";" });
    expect(table.headers).toEqual(["a", "b"]);
    expect(table.records).toEqual([["1", "2"], ["3", "4"]]);
  });

  it("pads short rows and counts ragged ones", () => {
    const table = readTable("a;b;c\n1;2\n3;4;5;6\n", { delimiter: ";" });
    expect(table.records[0]).toEqual(["1", "2", ""]);
    expect(table.records[1]).toEqual(["3", "4", "5", "6"]); // natural width kept
    expect(table.meta.paddedRows).toBe(1);
    expect(table.meta.raggedRows).toBe(1);
  });
});
