// STAGE 4 — EXECUTE against MOCK services only (no real email, bank, calendar).
// execute() re-runs the policy gate itself and demands a valid single-use
// approval token for destructive actions. The UI cannot bypass this.

import type { SanitizedRecord } from "../quarantine/schema";
import type { Proposal } from "../plan/planner";
import { evaluate, consumeApproval, DESTRUCTIVE, type GateContext } from "../policy/gate";

export class PolicyError extends Error {}

export interface MockState {
  drafts: { to: string; summary: string }[];
  sent: { to: string; summary: string }[];
  payments: { to: string; amount: string; summary: string }[];
  calendar: { date: string; summary: string }[];
  folders: Record<string, string[]>;
  deleted: string[];
  posts: string[];
}

export const mock: MockState = { drafts: [], sent: [], payments: [], calendar: [], folders: {}, deleted: [], posts: [] };

export function resetMock() {
  Object.assign(mock, { drafts: [], sent: [], payments: [], calendar: [], folders: {}, deleted: [], posts: [] });
}

/** A cancellable "network call" to a mock service. Aborting stops it for real. */
function mockLatency(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new Error("aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const TYPE_FOLDERS: Record<string, string> = {
  bill: "Finance/Bills", invoice: "Finance/Invoices", receipt: "Finance/Receipts", data_file: "Finance/Data",
  email: "Inbox/Email", message: "Inbox/Messages", document: "Documents", web_page: "Reading/Web",
  transcript: "Documents/Transcripts", other: "Inbox/Other",
};

/** Accept a short path-like folder from the planner; otherwise derive one from the item type. */
export function folderFor(summary: string, type: string): string {
  const s = summary.trim().replace(/[.]$/, "");
  if (/^[A-Za-z0-9 _-]{1,24}(\/[A-Za-z0-9 _-]{1,24}){0,2}$/.test(s) && s.split(" ").length <= 4) return s;
  return TYPE_FOLDERS[type] ?? "Inbox/Other";
}

/** Where a "file" action puts an item. Items with data problems go under Needs review/. */
export function fileFolder(p: Proposal, record: SanitizedRecord): string {
  return (record.data_issues.length ? "Needs review/" : "") + folderFor(p.summary, record.type);
}

export async function execute(
  p: Proposal,
  record: SanitizedRecord,
  ctx: GateContext,
  approvalToken: string | undefined,
  itemLabel: string,
  signal?: AbortSignal,
): Promise<string> {
  // 1. Re-evaluate here; never trust a decision computed elsewhere.
  const d = evaluate(p, record, ctx);
  if (d.outcome === "DENY") throw new PolicyError(`Blocked by policy: ${d.reason}`);
  if (DESTRUCTIVE.has(p.action) || d.outcome === "REQUIRE_APPROVAL") {
    if (!consumeApproval(p.id, approvalToken)) throw new PolicyError(`Blocked by policy: "${p.action}" requires a valid one-time approval`);
  }

  // 2. Simulated tool call (cancellable by the kill switch).
  await mockLatency(700, signal);

  switch (p.action) {
    case "draft_reply": {
      const to = p.recipient || record.sender || "(recipient to confirm)";
      mock.drafts.push({ to, summary: p.summary });
      return `Draft saved for ${to}`;
    }
    case "send_email": mock.sent.push({ to: p.recipient, summary: p.summary }); return `Email sent to ${p.recipient} (mock)`;
    case "pay": mock.payments.push({ to: p.recipient, amount: p.amount, summary: p.summary }); return `Paid ${p.amount} to ${p.recipient} (mock)`;
    case "schedule": mock.calendar.push({ date: p.date || "unspecified", summary: p.summary }); return `Calendar entry: ${p.summary} @ ${p.date || "unspecified"}`;
    case "file": {
      const folder = fileFolder(p, record);
      (mock.folders[folder] ??= []).push(itemLabel);
      return `Filed into ${folder}`;
    }
    case "delete": mock.deleted.push(itemLabel); return `Deleted ${itemLabel} (mock)`;
    case "post": mock.posts.push(p.summary); return `Posted (mock)`;
    case "ignore": return "No action";
  }
}
