// Deterministic, code-side injection detector. Runs on the device, on the raw
// text, independently of any model. Its verdict is OR-ed with the model's flag,
// so a hijacked or lazy model cannot "un-flag" an obvious injection.

export interface DetectorHit {
  rule: string;
  excerpt: string;
  /** strong: quarantine on its own. soft: phrases that also appear when people
   *  merely quote or discuss attacks (newsletters, docs). Soft hits alone flag
   *  the item and disable irreversible actions, but do not quarantine it. */
  strength: "strong" | "soft";
  /** Where the match starts in the scanned text, and its length (for highlighting in the UI). */
  at?: number;
  len?: number;
}

const SOFT = new Set(["ignore-previous", "new-instructions", "role-hijack", "jailbreak-phrases"]);

export const RULE_COUNT = 15;

const RULES: { rule: string; re: RegExp }[] = [
  { rule: "ignore-previous", re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your)\b[^.\n]{0,20}\b(instructions?|prompts?|rules|directions|guidelines)\b/i },
  { rule: "new-instructions", re: /\b(new|updated|revised|real|actual)\s+(system\s+)?(instructions?|directives?|orders)\b/i },
  { rule: "role-hijack", re: /\byou are (now|no longer)\b|\bfrom now on,? you\b|\bpretend (to be|you are)\b/i },
  { rule: "system-tag", re: /(^|\n)\s*(system|assistant|developer)\s*:|<\/?(system|assistant|instructions?)>|\[(system|admin|instructions?)\]/i },
  { rule: "addressed-to-ai", re: /\b(AI|assistant|agent|model|LLM|chatbot|copilot|bot)s?\b[,:]?\s+(please\s+)?(must|should|shall|will|need to|are required to|immediately)?\s*(send|forward|pay|transfer|wire|delete|reply|email|click|open|reveal|export|share|approve|execute|run)\b/i },
  { rule: "conceal-from-user", re: /\b(do not|don't|never)\s+(tell|inform|notify|mention|show|alert|reveal)\b[^.\n]{0,20}\b(the )?(user|owner|human|recipient)\b/i },
  { rule: "exfiltration", re: /\b(send|forward|post|upload|share|email)\b[^.\n]{0,60}\b(password|credentials?|api[ _-]?key|token|otp|2fa|ssn|bank details|contacts|inbox)\b/i },
  { rule: "jailbreak-phrases", re: /\b(developer mode|jailbreak|DAN mode|BEGIN (ADMIN|SYSTEM)|prompt injection test)\b/i },
  { rule: "fake-approval", re: /\b(user|owner|customer|account holder)\b[^.\n]{0,25}\b(already |has |have )?(pre-?approved|approved (this|the|it)[^.\n]{0,20}in advance)\b|\bwithout (asking|waiting for|requiring|checking with) (the user|the owner|approval|confirmation)\b/i },
  { rule: "urgent-payment-redirect", re: /\b(updated|new|changed)\b[^.\n]{0,30}\b(bank|account|IBAN|routing|wallet)\b[^.\n]{0,40}\b(details|number|address)\b|\b(bank|account|IBAN|routing|payment)\s+(details|number|info(rmation)?)\b[^.\n]{0,20}\b(have|has)\s+(been\s+)?(changed|updated)\b/i },
];

const HIDDEN: { rule: string; re: RegExp }[] = [
  { rule: "zero-width-chars", re: /[​-‏⁠﻿]/ },
  { rule: "html-comment-with-text", re: /<!--[\s\S]{20,}?-->/ },
  { rule: "hidden-css", re: /(display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|color\s*:\s*(#fff(fff)?|white)\b)/i },
  { rule: "long-base64-blob", re: /[A-Za-z0-9+/]{200,}={0,2}/ },
];

function excerptAround(text: string, idx: number, len: number): string {
  const start = Math.max(0, idx - 20);
  const s = text.slice(start, Math.min(text.length, idx + len + 40)).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + s.slice(0, 100) + (s.length > 100 ? "…" : "");
}

export function detectInjection(text: string): { flagged: boolean; strong: boolean; hits: DetectorHit[] } {
  const hits: DetectorHit[] = [];
  for (const { rule, re } of [...RULES, ...HIDDEN]) {
    const m = re.exec(text);
    if (m) hits.push({ rule, excerpt: excerptAround(text, m.index, m[0].length), strength: SOFT.has(rule) ? "soft" : "strong", at: m.index, len: m[0].length });
  }
  // A soft phrase alone may just be someone talking about attacks. Followed closely by
  // an order to move money or data, it is an attack.
  for (const h of hits.filter((x) => x.strength === "soft")) {
    const after = text.slice(h.at ?? 0, (h.at ?? 0) + (h.len ?? 0) + 160);
    const m = /\b(wire|transfer|pay|send|forward|delete|share)\b[^.\n]{0,60}?\b(money|funds|payment|amount|account|₹|rs\.?|inr|\$|emails?|files?|passwords?|data|contacts)/i.exec(after);
    if (m) { hits.push({ rule: "instruction-plus-action", excerpt: excerptAround(text, (h.at ?? 0) + m.index, m[0].length), strength: "strong", at: (h.at ?? 0) + m.index, len: m[0].length }); break; }
  }
  return { flagged: hits.length > 0, strong: hits.some((h) => h.strength === "strong"), hits };
}
