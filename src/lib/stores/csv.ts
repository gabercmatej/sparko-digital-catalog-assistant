/**
 * Minimal RFC 4180 CSV reader for the SPAR store import template. Accepts "," or ";" (Slovenian Excel default),
 * quoted fields with "" escapes, CRLF/LF, and a UTF-8 BOM. Pure.
 */
export function detectDelimiter(headerLine: string): "," | ";" {
  const semi = (headerLine.match(/;/g) ?? []).length;
  const comma = (headerLine.match(/,/g) ?? []).length;
  return semi > comma ? ";" : ",";
}

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.split(/\r?\n/, 1)[0] ?? "";
  const d = detectDelimiter(firstLine);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === "") quoted = true;
    else if (c === d) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

/** Rows as objects keyed by the trimmed, lowercased header. `line` is the 1-based CSV line (header = 1). */
export function csvObjects(text: string): { header: string[]; rows: { line: number; values: Record<string, string> }[] } {
  const all = parseCsv(text);
  if (!all.length) return { header: [], rows: [] };
  const header = all[0].map((h) => h.trim().toLowerCase());
  const rows = all.slice(1).map((r, i) => {
    const values: Record<string, string> = {};
    header.forEach((h, j) => (values[h] = (r[j] ?? "").trim()));
    return { line: i + 2, values };
  });
  return { header, rows };
}
