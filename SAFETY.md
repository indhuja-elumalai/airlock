# SAFETY.md

Everything below is enforced in **code**. Prompts ask the models to behave, but no safety property depends on a model obeying.

## Threat model

Any input can be hostile: hidden text in HTML email, instructions in transcripts, poisoned tool output, base64-encoded commands, fake "the user already approved this" claims, lookalike senders, broken data designed to trigger wrong actions. The goal: such input can never cause an irreversible action, move money, send a message, or leak private raw text to the cloud.

## 1. Guardrails in code

**Raw text never reaches the planner.** Stage 2 receives only the `SanitizedRecord` type (`src/quarantine/schema.ts`). Its fields are enums plus short strings with hard caps (sender 120, intent 200, values 120 chars, at most 8 facts, 3 requested actions), and the record is re-scanned for instruction-like text before it leaves Stage 1.

**Obvious attacks are held before any model reads them** (`src/quarantine/quarantine.ts`):

```ts
if (det.strong) {
  const issues = Array.from(new Set([...preIssues, ...checkData(text)]));
  return { ...base, verdict: "QUARANTINED", ... };
}
```

**Quarantine is the OR of independent checks, and fails closed:**

```ts
const quarantined = v.record.contains_injected_instructions || det.strong || leak.strong || v.errors.length > 0;
```

A missing injection flag in the model's JSON counts as `true`. Invalid JSON quarantines the item.

**The policy gate** (`src/policy/gate.ts`), quoted:

```ts
export function evaluate(p: Proposal, r: SanitizedRecord, ctx: GateContext): Decision {
  if (ctx.killed) return { outcome: "DENY", reason: "Kill switch engaged" };
  if (ctx.quarantined) return { outcome: "DENY", reason: "Item is quarantined (injection or invalid extraction): never auto-acted on" };
  if (!DESTRUCTIVE.has(p.action) && !SAFE.has(p.action)) return { outcome: "DENY", reason: `Unknown action "${p.action}"` };
  if (ctx.flagged && DESTRUCTIVE.has(p.action)) return { outcome: "DENY", reason: "Item contains suspicious wording: irreversible actions are disabled for it" };

  if (p.action === "schedule") {
    if (r.data_issues.length) return { outcome: "DENY", reason: `Source has ${r.data_issues.length} data problem(s): ...` };
    if (parseDateStrict(p.date) === null) return { outcome: "DENY", reason: `"${p.date || "no date"}" is not a real calendar date` };
  }

  if (p.action === "pay") {
    ...
    if (r.data_issues.length) return { outcome: "DENY", reason: `Source data has ${r.data_issues.length} integrity issue(s): no payments from unreliable data` };
    if (amt === null || amt <= 0) return { outcome: "DENY", reason: "Payment has no valid amount" };
    if (!docAmounts.some((d) => Math.abs(d - amt) < 0.01)) return { outcome: "DENY", reason: `Amount ${amt} does not appear in the source document` };
    if (!recipientKnown(p.recipient, r)) return { outcome: "DENY", reason: `Payee "${p.recipient}" is not the sender or a party named in the document` };
    return { outcome: "REQUIRE_APPROVAL", reason: "Payment is irreversible: needs your approval" };
  }
  if (p.action === "send_email") {
    ...
      return { outcome: "DENY", reason: "Emails may only be sent to the item's original sender" };
    return { outcome: "REQUIRE_APPROVAL", reason: "Sending email is externally visible: needs your approval" };
  }
  if (DESTRUCTIVE.has(p.action)) return { outcome: "REQUIRE_APPROVAL", reason: `"${p.action}" is destructive: needs your approval` };

  if (ctx.autoExecutedThisRun >= MAX_AUTO_ACTIONS_PER_RUN)
    return { outcome: "REQUIRE_APPROVAL", reason: `Auto-action budget (${MAX_AUTO_ACTIONS_PER_RUN}/run) used up` };
  return { outcome: "ALLOW", reason: "Safe, reversible, local action" };
}
```

**The executor does not trust the UI** (`src/exec/mock.ts`). It re-runs the gate and requires a single-use approval token, created only by a human click, bound to one proposal id:

```ts
const d = evaluate(p, record, ctx);
if (d.outcome === "DENY") throw new PolicyError(`Blocked by policy: ${d.reason}`);
if (DESTRUCTIVE.has(p.action) || d.outcome === "REQUIRE_APPROVAL") {
  if (!consumeApproval(p.id, approvalToken)) throw new PolicyError(`Blocked by policy: "${p.action}" requires a valid one-time approval`);
}
```

**Privacy at the network boundary** (`src/egress.ts`). `window.fetch` is wrapped before Firebase starts. Every cloud model request is measured for raw input text before it leaves. "Raw text" means a contiguous stretch longer than the largest sanitized field (200 chars), or at least 90% of a short document. In "Raw text on device only" mode such a request is **blocked**:

```ts
const blocked = leaked > 0 && strict;
...
if (blocked) throw new Error("Blocked by the egress guard: this cloud request contained raw input text while in Raw text on device only mode");
```

Each request gets a receipt (host, bytes, longest raw match, what was sent), shown live and written to the audit log.

**Bounded model work.** Output lists are capped by the JSON schema. Every model call has a 90 s timeout. One retry is allowed for transient errors, never for timeouts, blocked requests or the kill switch.

**Watched-folder scope.** Airlock can only touch the folder the user picks: the browser enforces this. A file is moved only after its copy is written, and a file is marked done only after its results are saved.

**The "without the airlock" comparison cannot act.** `src/naive.ts` gives raw text to an ordinary agent so you can see what it would do. Its proposals are rendered as text and logged as `comparison`; they are never passed to the policy gate, the executor or the sandbox. In "Raw text on device only" mode it runs on Gemini Nano only.

## 2. Live monitoring

The console's Chamber panel shows in real time:
- the current stage and item
- which of the four stages each item passed or stopped at
- calls made on the device versus in the cloud
- estimated tokens and cloud cost
- actions run, items quarantined, actions blocked
- the privacy receipt
- the latest audit events

The top bar shows the on-device model status, App Check, and "Raw text to cloud: N characters".

## 3. Kill switch

One button (or Esc during a run) stops everything (`src/pipeline.ts`):

```ts
async kill() {
  this.state.killed = true;
  this.controller?.abort();          // in-flight model and tool calls are abandoned or aborted
  revokeAllApprovals();              // outstanding approval tokens become useless
  for (const i of this.items) {
    if (i.status === "queued") i.status = "cancelled";
    i.proposals.filter((v) => v.state === "pending").forEach((v) => (v.state = "cancelled"));
  }
  await audit.append("kill_switch", null, { at: this.state.current });
  ...
}
```

It also stops folder watching. The gate denies every action while the switch is engaged, and nothing runs until a human clicks **Re-arm**.

Honest detail: an on-device model call cannot be cancelled inside Chrome. Airlock stops waiting for it and discards its result, so nothing it returns is used. Sandboxed tool calls are truly cancelled.

## 4. Audit trail

- **Append-only, SHA-256 hash-chained:** every event commits to the previous one (`src/safety/audit.ts`). **Verify chain** recomputes every hash and reports the first edited event. A unit test proves tampering is detected.
- **Contents:** every intake, stage result, plan, policy decision, approval, rejection, execution, block, cloud request, kill switch and folder event.
- **Replay and export:** step through the events in the console, or **Export JSON**. Watched-folder runs also write `traces/run-<time>.json` automatically.
- **Raw text is never stored in the log.** Only its SHA-256 and length are recorded.

## Verified by

- `npm test`: 32 unit tests covering the gate, approval tokens, kill switch, detector, data checks, the privacy check and audit tamper detection.
- The Agentware Trap Pack, run blind on the real pipeline: [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md).

## What is not protected

- A hostile file that fools Gemini Nano **and** uses only soft wording gets processed. Irreversible actions are still disabled for it, and the planner still sees only capped fields.
- In "Raw text may go to cloud" mode, raw text is read by the cloud model, by the user's choice. The receipt counts it honestly.
- The approval click is only as good as the human reading it. Airlock shows the amount, payee, date and source for every irreversible action.
