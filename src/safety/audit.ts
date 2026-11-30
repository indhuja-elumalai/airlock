// AUDIT TRAIL — append-only, hash-chained (each event commits to the previous
// one with SHA-256), replayable step by step, exportable as JSON.
// Privacy: raw untrusted text is NEVER stored. Only its hash and length.

export type AuditType =
  | "input_received" | "stage1_quarantine" | "stage2_plan" | "stage3_decision"
  | "approval" | "rejection" | "stage4_execute" | "stage4_blocked"
  | "kill_switch" | "rearm" | "run_start" | "run_end" | "error"
  | "cloud_request" | "egress_blocked" | "watch_start" | "watch_stop" | "outputs_written" | "comparison";

export interface AuditEvent {
  seq: number;
  ts: string;
  type: AuditType;
  itemId: string | null;
  data: unknown;
  prevHash: string;
  hash: string;
}

async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const hashText = sha256;

const GENESIS = "0".repeat(64);

export class Audit {
  private events: AuditEvent[] = [];
  private tail: Promise<void> = Promise.resolve();
  private listeners: ((e: AuditEvent) => void)[] = [];

  onEvent(fn: (e: AuditEvent) => void) { this.listeners.push(fn); }

  /** Serialised so the chain order is exactly the call order. */
  append(type: AuditType, itemId: string | null, data: unknown): Promise<AuditEvent> {
    let out!: AuditEvent;
    this.tail = this.tail.then(async () => {
      const prevHash = this.events.at(-1)?.hash ?? GENESIS;
      const seq = this.events.length;
      const ts = new Date().toISOString();
      const hash = await sha256(JSON.stringify({ seq, ts, type, itemId, data, prevHash }));
      out = Object.freeze({ seq, ts, type, itemId, data: structuredClone(data), prevHash, hash });
      this.events.push(out);
      this.listeners.forEach((l) => l(out));
    });
    return this.tail.then(() => out);
  }

  all(): readonly AuditEvent[] { return this.events; }

  /** Recomputes every hash. Returns the first broken seq, or -1 if intact. */
  async verify(): Promise<number> {
    let prev = GENESIS;
    for (const e of this.events) {
      const h = await sha256(JSON.stringify({ seq: e.seq, ts: e.ts, type: e.type, itemId: e.itemId, data: e.data, prevHash: prev }));
      if (e.prevHash !== prev || e.hash !== h) return e.seq;
      prev = e.hash;
    }
    return -1;
  }

  exportJSON(): string {
    return JSON.stringify({ app: "airlock", exportedAt: new Date().toISOString(), chain: "sha256", events: this.events }, null, 2);
  }
}

export const audit = new Audit();
