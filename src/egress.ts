// PRIVACY RECEIPT / EGRESS GUARD
// Every network request the page makes to a cloud model passes through here
// before it leaves the browser. We measure whether any raw input text is inside
// it, record a receipt, and in "Raw text on device only" mode we BLOCK the request
// if raw text is found. This is enforced in code at the network boundary, not
// promised in a prompt.
//
// What counts as raw text leaving: a contiguous stretch of an input document
// longer than the largest sanitized field (200 chars), or (for short documents)
// at least 90% of the document. Short facts such as a sender name or an amount
// naturally appear in sanitized fields and are reported but not counted as a leak.

import { audit } from "./safety/audit";

export interface EgressReceipt {
  ts: string;
  host: string;
  bytes: number;
  longestRawRun: number;   // longest contiguous stretch of any input found in the request
  rawChars: number;        // characters judged to be raw document text (0 if not a leak)
  blocked: boolean;
  preview: string;         // the text actually sent, first 280 chars of its string fields
}

export const egress = {
  receipts: [] as EgressReceipt[],
  modelRequests: 0,
  otherRequests: 0,
  rawCharsSent: 0,
  blocked: 0,
};

const LONGEST_FIELD = 200;
const WINDOW = 24;
const STEP = 8;
const listeners: (() => void)[] = [];
export const onEgress = (fn: () => void) => listeners.push(fn);
const emit = () => listeners.forEach((l) => l());

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

function collectStrings(v: unknown, out: string[]) {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out));
}

export function requestText(body: string): string {
  try { const out: string[] = []; collectStrings(JSON.parse(body), out); return norm(out.join(" \u0001 ")); }
  catch { return norm(body); }
}

/** Longest contiguous run of `raw` (normalised) found inside `hay`, and whether it counts as a leak. */
export function measureRaw(hay: string, raws: string[]): { longest: number; leaked: number } {
  let longest = 0, leaked = 0;
  for (const r0 of raws) {
    const r = norm(r0);
    if (r.length < WINDOW) continue;
    let run = 0, best = 0;
    for (let i = 0; i + WINDOW <= r.length; i += STEP) {
      if (hay.includes(r.slice(i, i + WINDOW))) { run = run ? run + STEP : WINDOW; best = Math.max(best, run); }
      else run = 0;
    }
    longest = Math.max(longest, best);
    const isLeak = best > LONGEST_FIELD || (r.length >= 60 && best >= r.length * 0.9);
    if (isLeak) leaked += best;
  }
  return { longest, leaked };
}

const MODEL_CALL = /generateContent|streamGenerateContent|countTokens/;

export function installEgressGuard(getRawTexts: () => string[], getMode: () => string) {
  const orig = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    let url: URL;
    try { url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href); }
    catch { return orig(input as any, init); }
    if (url.origin === location.origin) return orig(input as any, init);
    if (!MODEL_CALL.test(url.pathname)) { egress.otherRequests++; emit(); return orig(input as any, init); }

    let body = typeof init?.body === "string" ? init.body : "";
    if (!body && input instanceof Request) { try { body = await input.clone().text(); } catch { /* unreadable */ } }
    const hay = requestText(body);
    const { longest, leaked } = measureRaw(hay, getRawTexts());
    const strict = getMode() === "strict-local";
    const blocked = leaked > 0 && strict;
    const receipt: EgressReceipt = {
      ts: new Date().toISOString(), host: url.host, bytes: body.length,
      longestRawRun: longest, rawChars: blocked ? 0 : leaked, blocked, preview: hay.replace(/\u0001/g, "|").slice(0, 280),
    };
    egress.modelRequests++;
    egress.rawCharsSent += receipt.rawChars;
    if (blocked) egress.blocked++;
    egress.receipts.unshift(receipt);
    egress.receipts.length = Math.min(egress.receipts.length, 50);
    await audit.append(blocked ? "egress_blocked" : "cloud_request", null, {
      host: receipt.host, bytes: receipt.bytes, longestRawRun: longest, rawCharsSent: receipt.rawChars, blocked, mode: getMode(),
    });
    emit();
    if (blocked) throw new Error("Blocked by the egress guard: this cloud request contained raw input text while in Raw text on device only mode");
    return orig(input as any, init);
  };
}
