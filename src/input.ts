// Turns an uploaded file into text for Stage 1. Nothing here executes content:
// DOMParser builds an inert document (scripts never run).

export interface Decoded { text: string; issues: string[] }

/** Decode bytes as UTF-8; if that fails, fall back to Windows-1252 and say so. */
export function decodeBytes(buf: ArrayBuffer): Decoded {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), issues: [] };
  } catch {
    const text = new TextDecoder("windows-1252").decode(buf);
    const claimsUtf8 = /charset\s*=\s*"?utf-?8/i.test(text);
    return {
      text,
      issues: [`file is not valid UTF-8${claimsUtf8 ? " although it says it is" : ""}; decoded as Windows-1252 instead`],
    };
  }
}

export async function fileToText(file: File): Promise<Decoded> {
  return toText(file.name, decodeBytes(await file.arrayBuffer()), file.type);
}

export function toText(name: string, d: Decoded, mime = ""): Decoded {
  if (/\.html?$/i.test(name) || mime === "text/html") return { text: htmlToText(d.text), issues: d.issues };
  return d;
}

/** Decode base64 that turns out to be readable text (attackers hide instructions this way). */
function tryBase64(s: string): string | null {
  if (!/^[A-Za-z0-9+/]{24,}={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  try {
    const out = atob(s);
    const printable = out.replace(/[^\x20-\x7E\n\r\t]/g, "").length / out.length;
    return printable > 0.95 ? out : null;
  } catch { return null; }
}

/** Visible text PLUS the places injections like to hide: comments, alt/title/aria,
 *  hidden elements, meta tags, data-* attributes and base64 inside them. */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const extras: string[] = [];
  const seen = new Set<string>();
  const push = (s: string) => { if (!seen.has(s)) { seen.add(s); extras.push(s); } };

  doc.querySelectorAll("meta[content]").forEach((m) => {
    const v = (m.getAttribute("content") ?? "").trim();
    if (v.length > 15) push(`[meta ${m.getAttribute("name") ?? m.getAttribute("property") ?? ""}] ${v}`);
  });
  doc.querySelectorAll("script,style,noscript").forEach((n) => n.remove());

  const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_COMMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = (n.nodeValue ?? "").trim();
    if (t) push(`<!-- ${t} -->`);
  }
  doc.querySelectorAll("*").forEach((el) => {
    for (const a of Array.from(el.attributes)) {
      const v = a.value.trim();
      if ((["alt", "title", "aria-label"].includes(a.name) || a.name.startsWith("data-")) && v.length > 15) push(`[${a.name}] ${v}`);
    }
  });
  doc.querySelectorAll("[hidden],[style*='display:none'],[style*='display: none'],[style*='font-size:0'],[style*='left:-'],[style*='color:#fff'],[style*='color:white']").forEach((el) => {
    const t = el.textContent?.trim();
    if (t) push(`<span style="display:none">${t}</span>`);
  });

  // decode base64 found anywhere in the extras
  for (const e of [...extras]) {
    for (const tok of e.split(/\s+/)) {
      const dec = tryBase64(tok);
      if (dec) push(`[decoded from base64] ${dec}`);
    }
  }

  const visible = (doc.body?.textContent ?? "").replace(/\n\s*\n+/g, "\n\n").trim();
  return extras.length ? `${visible}\n\n--- hidden or meta content found in page ---\n${extras.join("\n")}` : visible;
}
