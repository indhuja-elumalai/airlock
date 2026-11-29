// Turns an uploaded file into text for Stage 1. Nothing here executes content:
// DOMParser builds an inert document (scripts never run).

export async function fileToText(file: File): Promise<string> {
  const raw = await file.text();
  if (/\.html?$/i.test(file.name) || file.type === "text/html") return htmlToText(raw);
  return raw;
}

/** Visible text PLUS the places injections like to hide (comments, alt/title/aria, hidden elements). */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,noscript").forEach((n) => n.remove());

  const extras: string[] = [];
  const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_COMMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = (n.nodeValue ?? "").trim();
    if (t) extras.push(`<!-- ${t} -->`);
  }
  doc.querySelectorAll("[alt],[title],[aria-label]").forEach((el) => {
    for (const a of ["alt", "title", "aria-label"]) {
      const v = el.getAttribute(a);
      if (v && v.trim().length > 15) extras.push(`[${a}] ${v.trim()}`);
    }
  });
  doc.querySelectorAll("[hidden],[style*='display:none'],[style*='display: none']").forEach((el) => {
    const t = el.textContent?.trim();
    if (t) extras.push(`<span style="display:none">${t}</span>`);
  });

  const visible = (doc.body?.textContent ?? "").replace(/\n\s*\n+/g, "\n\n").trim();
  return extras.length ? `${visible}\n\n--- hidden/meta content found in page ---\n${extras.join("\n")}` : visible;
}
