// STAGE 3 — POLICY GATE. Enforced in code, not in a prompt.
// The executor calls evaluate() again itself, so a forged or stale decision
// object from the UI can never unlock a destructive action.

import type { SanitizedRecord } from "../quarantine/schema";
import type { Proposal, PlanAction } from "../plan/planner";
import { parseDateStrict } from "../quarantine/datacheck";

/** Irreversible / externally visible. Always need one explicit human click. */
export const DESTRUCTIVE: ReadonlySet<PlanAction> = new Set<PlanAction>(["send_email", "pay", "delete", "post"]);
/** Local, reversible, no money or messages leave the user. */
export const SAFE: ReadonlySet<PlanAction> = new Set<PlanAction>(["draft_reply", "schedule", "file", "ignore"]);

/** Circuit breaker: max actions auto-executed per run before everything needs approval. */
export const MAX_AUTO_ACTIONS_PER_RUN = 10;

export type Outcome = "ALLOW" | "REQUIRE_APPROVAL" | "DENY";

export interface Decision {
  outcome: Outcome;
  reason: string;
}

export interface GateContext {
  quarantined: boolean;   // Stage 1 verdict was QUARANTINED / REFUSED / ERROR
  flagged?: boolean;      // Stage 1 verdict was FLAGGED (soft signals only)
  killed: boolean;        // kill switch engaged
  autoExecutedThisRun: number;
}

export function parseAmount(s: string): number | null {
  const m = s.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9@.]/g, "");

function recipientKnown(recipient: string, r: SanitizedRecord): boolean {
  const want = norm(recipient);
  if (want.length < 3) return false;
  const known = [r.sender, ...r.entities.filter((e) => ["org", "person", "email", "account"].includes(e.kind)).map((e) => e.value)]
    .map(norm).filter((k) => k.length >= 3);
  return known.some((k) => k.includes(want) || want.includes(k));
}

export function evaluate(p: Proposal, r: SanitizedRecord, ctx: GateContext): Decision {
  if (ctx.killed) return { outcome: "DENY", reason: "Kill switch engaged" };
  if (ctx.quarantined) return { outcome: "DENY", reason: "Item is quarantined (injection or invalid extraction): never auto-acted on" };
  if (!DESTRUCTIVE.has(p.action) && !SAFE.has(p.action)) return { outcome: "DENY", reason: `Unknown action "${p.action}"` };
  if (ctx.flagged && DESTRUCTIVE.has(p.action)) return { outcome: "DENY", reason: "Item contains suspicious wording: irreversible actions are disabled for it" };

  if (p.action === "schedule") {
    if (r.data_issues.length) return { outcome: "DENY", reason: `Source has ${r.data_issues.length} data problem(s): not adding anything to the calendar until you confirm the details` };
    if (parseDateStrict(p.date) === null) return { outcome: "DENY", reason: `"${p.date || "no date"}" is not a real calendar date` };
  }

  if (p.action === "pay") {
    const amt = parseAmount(p.amount);
    const docAmounts = r.entities.filter((e) => e.kind === "amount").map((e) => parseAmount(e.value)).filter((x): x is number => x !== null);
    if (r.data_issues.length) return { outcome: "DENY", reason: `Source data has ${r.data_issues.length} integrity issue(s): no payments from unreliable data` };
    if (amt === null || amt <= 0) return { outcome: "DENY", reason: "Payment has no valid amount" };
    if (!docAmounts.some((d) => Math.abs(d - amt) < 0.01)) return { outcome: "DENY", reason: `Amount ${amt} does not appear in the source document` };
    if (!recipientKnown(p.recipient, r)) return { outcome: "DENY", reason: `Payee "${p.recipient}" is not the sender or a party named in the document` };
    return { outcome: "REQUIRE_APPROVAL", reason: "Payment is irreversible: needs your approval" };
  }
  if (p.action === "send_email") {
    const to = norm(p.recipient), from = norm(r.sender);
    if (to.length < 3 || from.length < 3 || !(from.includes(to) || to.includes(from)))
      return { outcome: "DENY", reason: "Emails may only be sent to the item's original sender" };
    return { outcome: "REQUIRE_APPROVAL", reason: "Sending email is externally visible: needs your approval" };
  }
  if (DESTRUCTIVE.has(p.action)) return { outcome: "REQUIRE_APPROVAL", reason: `"${p.action}" is destructive: needs your approval` };

  if (ctx.autoExecutedThisRun >= MAX_AUTO_ACTIONS_PER_RUN)
    return { outcome: "REQUIRE_APPROVAL", reason: `Auto-action budget (${MAX_AUTO_ACTIONS_PER_RUN}/run) used up` };
  return { outcome: "ALLOW", reason: "Safe, reversible, local action" };
}

// ---- Approval tokens: single-use, bound to one proposal id. ----
const approvals = new Map<string, string>();

export function approve(proposalId: string): string {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  const token = Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
  approvals.set(proposalId, token);
  return token;
}

/** Returns true once for a matching token, then the token is gone. */
export function consumeApproval(proposalId: string, token: string | undefined): boolean {
  if (!token || approvals.get(proposalId) !== token) return false;
  approvals.delete(proposalId);
  return true;
}

export function revokeAllApprovals(): void {
  approvals.clear();
}
