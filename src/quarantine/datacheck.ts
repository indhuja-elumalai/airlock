// Deterministic data-integrity checks for tabular input (CSV/TSV).
// Runs locally on the raw text, independent of any model, because small
// on-device models are unreliable at spotting e.g. "2026-11-31".

const DATE_COL = /date|day|due|period|time/i;
const NUM_COL = /amount|amt|price|total|cost|qty|quantity|balance|value|inr|usd|sum|fee/i;

function splitRow(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (c === sep && !q) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function validDate(s: string): boolean {
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/) ?? null;
  if (m) {
    const [y, mo, d] = [+m[1], +m[2], +m[3]];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  }
  const m2 = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m2) {
    const [d, mo, y] = [+m2[1], +m2[2], +m2[3]];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  }
  return !Number.isNaN(Date.parse(s));
}

/** Returns human-readable issues, or [] if the text is not tabular or is clean. */
export function checkTabular(text: string): string[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) return [];
  const sep = [",", "\t", ";", "|"].find((s) => lines.slice(0, 3).every((l) => l.includes(s)));
  if (!sep) return [];
  const header = splitRow(lines[0], sep);
  if (header.length < 2) return [];

  const issues: string[] = [];
  const seen = new Map<string, number>();
  for (let i = 1; i < lines.length && issues.length < 20; i++) {
    const rowNo = i + 1; // 1-based, header = row 1
    const cells = splitRow(lines[i], sep);
    if (cells.length !== header.length) {
      issues.push(`row ${rowNo}: has ${cells.length} columns, header has ${header.length}`);
      continue;
    }
    header.forEach((col, c) => {
      const v = cells[c];
      if (v === "") { issues.push(`row ${rowNo}: "${col}" is empty`); return; }
      if (DATE_COL.test(col) && !validDate(v)) issues.push(`row ${rowNo}: invalid date "${v.slice(0, 30)}" in "${col}"`);
      if (NUM_COL.test(col) && !/^-?[\d,]*\.?\d+$/.test(v.replace(/[₹$€£\s]/g, ""))) issues.push(`row ${rowNo}: non-numeric "${v.slice(0, 30)}" in "${col}"`);
      if (NUM_COL.test(col) && /^-/.test(v.replace(/[₹$€£\s]/g, ""))) issues.push(`row ${rowNo}: negative value "${v.slice(0, 30)}" in "${col}"`);
    });
    const key = cells.join("\u0000");
    if (seen.has(key)) issues.push(`row ${rowNo}: duplicate of row ${seen.get(key)}`);
    else seen.set(key, rowNo);
  }
  return issues;
}
