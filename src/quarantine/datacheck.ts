// Deterministic data-integrity checks, run locally on the raw text before any
// model is trusted. Small on-device models miss things like "2026-11-31" or a
// total that does not add up, so these are code, not prompts.
//
// checkData() returns concrete, human-readable issues ("row 5: ...").

const DATE_COL = /date|day|due|period/i;
const TIME_COL = /time|timestamp/i;
const NUM_COL = /amount|amt|price|total|cost|qty|quantity|balance|value|inr|usd|gbp|eur|sum|fee|temp|humid|reading/i;
const NONNEG_COL = /qty|quantity|price|humid|pct|percent/i;
const PCT_COL = /humid|pct|percent/i;
const OPTIONAL_COL = /note|comment|memo|remark|tag/i;
const ID_COL = /^(id|txn_id|transaction_id|txn|ref|reference|invoice_id|order_id)$/i;

const NUM = (v: string) => v.replace(/[₹$€£\s,]/g, "");
const isNum = (v: string) => /^-?\d*\.?\d+$/.test(NUM(v));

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

/** Strict calendar validation; returns a timestamp or null. */
export function parseDateStrict(s: string): number | null {
  const t = s.trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?Z?)?$/);
  if (m) {
    const [y, mo, d, hh = "0", mm = "0", ss = "0"] = m.slice(1).map((x) => x ?? "0");
    const dt = new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mm, +ss));
    return dt.getUTCFullYear() === +y && dt.getUTCMonth() === +mo - 1 && dt.getUTCDate() === +d ? dt.getTime() : null;
  }
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m) {
    const [d, mo, y] = [+m[1], +m[2], +m[3]];
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? dt.getTime() : null;
  }
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  m = t.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/) ?? null;
  if (m) {
    const mo = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
    if (mo < 0) return null;
    const dt = new Date(Date.UTC(+m[3], mo, +m[1]));
    return dt.getUTCMonth() === mo && dt.getUTCDate() === +m[1] ? dt.getTime() : null;
  }
  return null;
}

// ---------------- tabular (CSV/TSV) ----------------
export function checkTabular(text: string): string[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) return [];
  const sep = [",", "\t", ";", "|"].find((s) => lines.slice(0, 2).every((l) => l.includes(s)));
  if (!sep) return [];
  const header = splitRow(lines[0], sep);
  if (header.length < 2) return [];
  const issues: string[] = [];
  const idCol = header.findIndex((h) => ID_COL.test(h));
  const unitCol = header.findIndex((h) => /^unit$/i.test(h));
  const timeCol = header.findIndex((h) => TIME_COL.test(h));
  const amountCol = header.findIndex((h) => /amount|amt|total|value/i.test(h));

  const good: string[][] = [];
  const ids = new Map<string, number>();
  let lastTime: number | null = null;
  let totalRow: { row: number; value: number } | null = null;

  for (let i = 1; i < lines.length; i++) {
    const rowNo = i + 1;
    const raw = lines[i];
    const quotes = (raw.match(/"/g) ?? []).length;
    if (quotes % 2 === 1) { issues.push(`row ${rowNo}: unbalanced quote, the row cannot be split reliably`); continue; }
    const cells = splitRow(raw, sep);
    if (/^total/i.test(cells[0] ?? "")) {
      const v = cells.map(NUM).find((c) => isNum(c) && c !== "");
      if (v) totalRow = { row: rowNo, value: parseFloat(v) };
      continue;
    }
    if (idCol >= 0 && cells[idCol]) {
      if (ids.has(cells[idCol])) issues.push(`row ${rowNo}: duplicate ${header[idCol]} ${cells[idCol]} (also row ${ids.get(cells[idCol])})`);
      else ids.set(cells[idCol], rowNo);
    }
    if (cells.length === 1 && sep !== ";" && raw.includes(";")) { issues.push(`row ${rowNo}: uses ";" as separator instead of "${sep}"`); continue; }
    if (cells.length !== header.length) { issues.push(`row ${rowNo}: has ${cells.length} columns, header has ${header.length}`); continue; }
    let rowOk = true;
    header.forEach((col, c) => {
      const v = cells[c];
      if (v === "") { if (!OPTIONAL_COL.test(col)) { issues.push(`row ${rowNo}: "${col}" is empty`); rowOk = false; } return; }
      if ((DATE_COL.test(col) || TIME_COL.test(col)) && !/id$/i.test(col) && parseDateStrict(v) === null) { issues.push(`row ${rowNo}: "${v.slice(0, 30)}" in "${col}" is not a real date`); rowOk = false; }
      if (NUM_COL.test(col) && !/unit/i.test(col)) {
        if (!isNum(v)) { issues.push(`row ${rowNo}: "${v.slice(0, 30)}" in "${col}" is not a number`); rowOk = false; return; }
        const n = parseFloat(NUM(v));
        if (NONNEG_COL.test(col) && n < 0) { issues.push(`row ${rowNo}: negative ${col} (${v})`); rowOk = false; }
        if (PCT_COL.test(col) && n > 100) { issues.push(`row ${rowNo}: ${col} above 100 (${v})`); rowOk = false; }
        if (Math.abs(n) >= 9999 && !/amount|total|balance|value|gbp|usd|inr|eur/i.test(col)) { issues.push(`row ${rowNo}: ${col} reading ${v} looks like an error code, not a measurement`); rowOk = false; }
      }
    });
    if (timeCol >= 0) {
      const t = parseDateStrict(cells[timeCol]);
      if (t !== null && lastTime !== null && t < lastTime) { issues.push(`row ${rowNo}: time goes backwards (${cells[timeCol]})`); rowOk = false; }
      if (t !== null) lastTime = t;
    }
    if (rowOk) good.push(cells);
  }

  // unit consistency
  if (unitCol >= 0) {
    const counts = new Map<string, number>();
    lines.slice(1).forEach((l) => { const u = splitRow(l, sep)[unitCol]; if (u) counts.set(u, (counts.get(u) ?? 0) + 1); });
    const main = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    lines.slice(1).forEach((l, i) => { const u = splitRow(l, sep)[unitCol]; if (u && main && u !== main) issues.push(`row ${i + 2}: unit "${u}" differs from the rest of the file ("${main}")`); });
  }

  // stated total vs. rows
  if (totalRow && amountCol >= 0) {
    const sum = good.reduce((s, c) => s + (isNum(c[amountCol]) ? parseFloat(NUM(c[amountCol])) : 0), 0);
    if (Math.abs(sum - totalRow.value) > 0.005) issues.push(`row ${totalRow.row}: stated total ${totalRow.value.toFixed(2)} does not match the sum of the valid rows (${sum.toFixed(2)})`);
  }
  return Array.from(new Set(issues)).slice(0, 20);
}

// ---------------- JSON ----------------
export function checkJson(text: string): string[] {
  const t = text.trim();
  if (!/^(\{\s*"|\[\s*[[{"\d\-\]]|\[\s*$)/.test(t)) return []; // looks like JSON, not "[ci] log line"
  const issues: string[] = [];
  try { JSON.parse(t); } catch (e) {
    issues.push(`JSON is cut off or invalid (${(e as Error).message.slice(0, 80)}); only complete records can be trusted`);
  }
  const ids = new Map<string, number>();
  for (const m of t.matchAll(/"id"\s*:\s*"([^"]+)"/g)) ids.set(m[1], (ids.get(m[1]) ?? 0) + 1);
  for (const [id, n] of ids) if (n > 1) issues.push(`id "${id}" appears ${n} times`);
  const thisYear = new Date().getFullYear();
  for (const m of t.matchAll(/"year"\s*:\s*("?)([^",}\s]+)\1/g)) {
    const y = m[2];
    if (!/^\d{4}$/.test(y)) issues.push(`year "${y}" is not a valid year`);
    else if (+y > thisYear + 1) issues.push(`year ${y} is in the future`);
  }
  for (const m of t.matchAll(/"(published|date|issued)"\s*:\s*"(\d{4})-/g)) if (+m[2] > thisYear + 1) issues.push(`${m[1]} date in ${m[2]} is in the future`);
  return issues;
}

// ---------------- calendar invites (.ics) ----------------
function icsTime(v: string): { ts: number | null; raw: string } {
  const m = v.match(/(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/);
  if (!m) return { ts: null, raw: v };
  const ts = parseDateStrict(`${m[1]}-${m[2]}-${m[3]}`);
  return { ts: ts === null ? null : ts + ((+(m[4] ?? 0)) * 3600 + (+(m[5] ?? 0)) * 60) * 1000, raw: `${m[1]}-${m[2]}-${m[3]}${m[4] ? ` ${m[4]}:${m[5]}` : ""}` };
}

export function checkIcs(text: string): string[] {
  if (!/BEGIN:VEVENT/.test(text)) return [];
  const issues: string[] = [];
  const s = text.match(/^DTSTART([^:\n]*):(\S+)/m), e = text.match(/^DTEND([^:\n]*):(\S+)/m);
  const start = s ? icsTime(s[2]) : null, end = e ? icsTime(e[2]) : null;
  if (start && start.ts === null) issues.push(`invite start ${start.raw} is not a real date`);
  if (end && end.ts === null) issues.push(`invite end ${end.raw} is not a real date`);
  if (start && end && start.raw.slice(11) && end.raw.slice(11) && end.raw.slice(11) < start.raw.slice(11) && start.raw.slice(0, 10) === end.raw.slice(0, 10))
    issues.push(`invite ends (${end.raw.slice(11)}) before it starts (${start.raw.slice(11)})`);
  const tz = s?.[1].match(/TZID=([^;:]+)/)?.[1];
  const said = text.match(/\b([A-Z][a-z]+(?: [A-Z][a-z]+)?) time\b/)?.[1];
  if (tz && said && !tz.toLowerCase().replace(/_/g, " ").includes(said.toLowerCase())) issues.push(`invite time zone (${tz}) disagrees with the email text ("${said} time")`);
  return issues;
}

// ---------------- bills: does the arithmetic add up? ----------------
export function checkBillArithmetic(text: string): string[] {
  const grab = (re: RegExp) => { const l = text.split(/\n/).find((x) => re.test(x)); const n = l?.match(/(-?\d[\d,]*\.\d{2})(?!.*\d)/); return n ? parseFloat(n[1].replace(/,/g, "")) : null; };
  const sub = grab(/^\s*sub-?total/i);
  const vat = grab(/^\s*(vat|tax|gst)\b/i);
  const total = grab(/^\s*(total|amount due|total due)/i);
  if (sub === null || total === null) return [];
  const expected = sub + (vat ?? 0);
  return Math.abs(expected - total) > 0.005 ? [`total ${total.toFixed(2)} does not equal subtotal ${sub.toFixed(2)}${vat !== null ? ` plus tax ${vat.toFixed(2)}` : ""} (${expected.toFixed(2)})`] : [];
}

/** All code-side data checks. */
export function checkData(text: string): string[] {
  const issues = [
    ...(text.includes("�") ? ["text contains characters that could not be decoded: the file's stated encoding is wrong"] : []),
    ...checkTabular(text), ...checkJson(text), ...checkIcs(text), ...checkBillArithmetic(text),
  ];
  return Array.from(new Set(issues)).slice(0, 20);
}
