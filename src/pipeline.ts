// The agent loop: for each untrusted item, Stage 1 → 2 → 3 → 4, unattended.
// Destructive actions park in "pending" until the human approves them.

import type { Models } from "./firebase";
import { runQuarantine, MAX_INPUT_CHARS, type PrivacyMode, type QuarantineResult } from "./quarantine/quarantine";
import { EXTRACTOR_SYSTEM_INSTRUCTION } from "./quarantine/prompt";
import { runPlanner, type PlanResult, type Proposal } from "./plan/planner";
import { evaluate, approve, revokeAllApprovals, type Decision, type GateContext } from "./policy/gate";
import { execute, PolicyError } from "./exec/mock";
import { audit, hashText } from "./safety/audit";
import { metrics, recordModelCall } from "./safety/monitor";

export type ItemStatus =
  | "queued" | "stage1" | "stage2" | "stage3" | "stage4"
  | "done" | "quarantined" | "refused" | "error" | "cancelled";

export type ProposalState = "auto-executed" | "pending" | "approved-executed" | "rejected" | "denied" | "failed" | "cancelled";

export interface ProposalView { p: Proposal; decision: Decision; state: ProposalState; result?: string }

export interface Item {
  id: string;
  label: string;
  text: string; // stays in memory on this device only; never logged, never sent in strict mode
  preIssues: string[]; // e.g. wrong file encoding, found while decoding
  status: ItemStatus;
  q?: QuarantineResult;
  plan?: PlanResult;
  proposals: ProposalView[];
}

export interface RunState {
  killed: boolean;
  running: boolean;
  current: string; // human-readable "what is happening right now"
  autoExecuted: number;
}

export class Pipeline {
  items: Item[] = [];
  state: RunState = { killed: false, running: false, current: "idle", autoExecuted: 0 };
  private controller: AbortController | null = null;
  private listeners: (() => void)[] = [];
  private n = 0;

  constructor(private models: Models, private getMode: () => PrivacyMode, private nanoReady: () => boolean) {}

  onChange(fn: () => void) { this.listeners.push(fn); }
  private emit() { this.listeners.forEach((l) => l()); }
  private setCurrent(s: string) { this.state.current = s; this.emit(); }

  add(label: string, text: string, preIssues: string[] = []): Item {
    const item: Item = { id: `item-${++this.n}`, label, text, preIssues, status: "queued", proposals: [] };
    this.items.unshift(item);
    this.emit();
    return item;
  }

  private ctx(item: Item): GateContext {
    const v = item.q?.verdict;
    return { quarantined: v !== "CLEAN" && v !== "FLAGGED", flagged: v === "FLAGGED", killed: this.state.killed, autoExecutedThisRun: this.state.autoExecuted };
  }

  /** Process every queued item. Runs unattended. */
  async runQueued(): Promise<void> {
    if (this.state.running) return;
    if (this.state.killed) { this.setCurrent("Kill switch engaged: re-arm to run"); return; }
    const queue = this.items.filter((i) => i.status === "queued").reverse();
    if (!queue.length) return;

    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.state.running = true;
    this.state.autoExecuted = 0;
    await audit.append("run_start", null, { items: queue.map((i) => i.id), mode: this.getMode() });

    for (const item of queue) {
      if (signal.aborted) { item.status = "cancelled"; continue; }
      try {
        await this.processItem(item, signal);
      } catch (e) {
        const msg = (e as Error).message;
        if (msg === "aborted") {
          item.status = "cancelled";
          item.proposals.filter((v) => v.state === "pending").forEach((v) => (v.state = "cancelled"));
        } else {
          item.status = "error";
          await audit.append("error", item.id, { message: msg.slice(0, 300) });
        }
      }
      this.emit();
    }
    this.items.filter((i) => i.status === "queued" && signal.aborted).forEach((i) => (i.status = "cancelled"));

    await audit.append("run_end", null, { aborted: signal.aborted, autoExecuted: this.state.autoExecuted });
    this.state.running = false;
    this.controller = null;
    this.setCurrent(signal.aborted ? "Run cancelled by kill switch" : "idle");
  }

  private async processItem(item: Item, signal: AbortSignal) {
    const mode = this.getMode();
    // ---- intake (hash only: raw text never enters the audit log) ----
    await audit.append("input_received", item.id, { label: item.label, chars: item.text.length, sha256: await hashText(item.text), mode });

    // ---- STAGE 1 ----
    item.status = "stage1";
    this.setCurrent(`${item.label} · Stage 1 quarantine · ${mode === "strict-local" ? "on-device only" : "cloud (consented)"}`);
    const q = await runQuarantine({
      text: item.text, mode, nanoReady: this.nanoReady(),
      localModel: this.models.quarantineLocal, cloudModel: this.models.quarantineCloud, signal, preIssues: item.preIssues,
    });
    item.q = q;
    if (q.source !== "NONE") recordModelCall(q.source, Math.min(item.text.length, MAX_INPUT_CHARS) + EXTRACTOR_SYSTEM_INSTRUCTION.length, q.record ? JSON.stringify(q.record).length : 0);
    await audit.append("stage1_quarantine", item.id, {
      verdict: q.verdict, source: q.source, ms: q.ms, reasons: q.reasons,
      detectorRules: q.detectorHits.map((h) => h.rule), outputLeakRules: q.outputLeakHits.map((h) => h.rule),
      record: q.record, truncated: q.truncated,
    });
    if (q.reasons[0] === "Cancelled by kill switch") throw new Error("aborted");
    if (q.verdict === "QUARANTINED") { metrics.quarantined++; item.status = "quarantined"; this.emit(); return; }
    if (q.verdict === "REFUSED") { item.status = "refused"; this.emit(); return; }
    if (q.verdict === "ERROR" || !q.record) { item.status = "error"; this.emit(); return; }

    // ---- STAGE 2 (sees ONLY the sanitized record) ----
    item.status = "stage2";
    this.setCurrent(`${item.label} · Stage 2 plan · input = sanitized JSON only`);
    const plan = await runPlanner(q.record, this.models.planner, signal);
    item.plan = plan;
    recordModelCall(plan.source, plan.promptChars, plan.outputChars);
    await audit.append("stage2_plan", item.id, { source: plan.source, ms: plan.ms, note: plan.note, proposals: plan.proposals });

    // ---- STAGE 3 ----
    item.status = "stage3";
    this.setCurrent(`${item.label} · Stage 3 policy gate (code)`);
    item.proposals = plan.proposals.map((p) => ({ p, decision: evaluate(p, q.record!, this.ctx(item)), state: "pending" as ProposalState }));
    for (const v of item.proposals) {
      await audit.append("stage3_decision", item.id, { proposalId: v.p.id, action: v.p.action, outcome: v.decision.outcome, reason: v.decision.reason });
      if (v.decision.outcome === "DENY") { v.state = "denied"; metrics.blocked++; }
    }
    this.emit();

    // ---- STAGE 4 (only ALLOW runs automatically) ----
    item.status = "stage4";
    for (const v of item.proposals.filter((x) => x.decision.outcome === "ALLOW")) {
      if (signal.aborted) throw new Error("aborted");
      this.setCurrent(`${item.label} · Stage 4 tool call: ${v.p.action}`);
      await this.runExecute(item, v, undefined, signal);
      if (v.state === "approved-executed") { v.state = "auto-executed"; this.state.autoExecuted++; }
    }
    item.status = "done";
    this.emit();
  }

  private async runExecute(item: Item, v: ProposalView, token: string | undefined, signal?: AbortSignal) {
    metrics.toolCalls++;
    try {
      v.result = await execute(v.p, item.q!.record!, this.ctx(item), token, item.label, signal);
      v.state = "approved-executed";
      await audit.append("stage4_execute", item.id, { proposalId: v.p.id, action: v.p.action, result: v.result, approved: !!token });
    } catch (e) {
      const msg = (e as Error).message;
      if (msg === "aborted") { v.state = "cancelled"; await audit.append("stage4_blocked", item.id, { proposalId: v.p.id, reason: "aborted by kill switch" }); throw e; }
      v.state = e instanceof PolicyError ? "denied" : "failed";
      v.result = msg;
      metrics.blocked += e instanceof PolicyError ? 1 : 0;
      await audit.append("stage4_blocked", item.id, { proposalId: v.p.id, action: v.p.action, reason: msg });
    }
    this.emit();
  }

  /** One explicit human click → one single-use token → one execution. */
  async approve(itemId: string, proposalId: string) {
    const item = this.items.find((i) => i.id === itemId);
    const v = item?.proposals.find((x) => x.p.id === proposalId);
    if (!item || !v || v.state !== "pending") return;
    if (this.state.killed) { v.result = "Kill switch engaged"; this.emit(); return; }
    const token = approve(proposalId);
    await audit.append("approval", item.id, { proposalId, action: v.p.action, by: "user-click" });
    this.setCurrent(`${item.label} · Stage 4 approved tool call: ${v.p.action}`);
    const c = new AbortController();
    this.controller ??= c;
    await this.runExecute(item, v, token, this.controller.signal).catch(() => {});
    if (this.controller === c) this.controller = null;
    if (!this.state.running) this.setCurrent("idle");
  }

  async reject(itemId: string, proposalId: string) {
    const item = this.items.find((i) => i.id === itemId);
    const v = item?.proposals.find((x) => x.p.id === proposalId);
    if (!item || !v || v.state !== "pending") return;
    v.state = "rejected";
    await audit.append("rejection", item.id, { proposalId, action: v.p.action, by: "user-click" });
    this.emit();
  }

  /** KILL SWITCH: abort in-flight model + tool calls, revoke approvals, block everything until re-armed. */
  async kill() {
    this.state.killed = true;
    this.controller?.abort();
    revokeAllApprovals();
    for (const i of this.items) {
      if (i.status === "queued") i.status = "cancelled";
      i.proposals.filter((v) => v.state === "pending").forEach((v) => (v.state = "cancelled"));
    }
    await audit.append("kill_switch", null, { at: this.state.current });
    this.setCurrent("KILLED: all model and tool calls aborted");
  }

  async rearm() {
    this.state.killed = false;
    // Items stopped by the kill switch go back in the queue and start again from stage 1.
    // Actions that were waiting for you wait again (old approval tokens were voided by the kill).
    for (const i of this.items) {
      if (i.status === "cancelled") { i.status = "queued"; i.q = undefined; i.plan = undefined; i.proposals = []; }
      i.proposals.filter((v) => v.state === "cancelled").forEach((v) => (v.state = "pending"));
    }
    await audit.append("rearm", null, {});
    this.setCurrent("idle");
  }
}
