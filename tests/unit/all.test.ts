// Unit tests for the parts of Airlock that are enforced in code.
// Run from the project folder: npm test   (bundles with esbuild, runs on Node; no browser, no model, no network)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluate, approve, revokeAllApprovals, type GateContext } from "../../src/policy/gate";
import { execute, PolicyError, folderFor } from "../../src/exec/mock";
import { detectInjection } from "../../src/quarantine/detector";
import { checkData, parseDateStrict } from "../../src/quarantine/datacheck";
import { validateRecord, type SanitizedRecord } from "../../src/quarantine/schema";
import { measureRaw, requestText } from "../../src/egress";
import { Audit } from "../../src/safety/audit";
import { SAMPLES } from "../../src/samples";
import type { Proposal } from "../../src/plan/planner";

let passed = 0, failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${(e as Error).message}`); }
}

const bill: SanitizedRecord = {
  sender: "BESCOM Billing <billing@bescom.example>", type: "bill", intent: "Electricity bill",
  entities: [{ kind: "amount", value: "₹2,486.00" }, { kind: "date", value: "12 Dec 2026" }, { kind: "org", value: "BESCOM" }],
  requested_actions: [{ action: "pay", detail: "pay" }], data_issues: [], contains_injected_instructions: false, injection_notes: "",
};
const ctx: GateContext = { quarantined: false, killed: false, autoExecutedThisRun: 0 };
let n = 0;
const P = (o: Partial<Proposal>): Proposal => ({ id: `p${n++}`, action: "file", summary: "", recipient: "", amount: "", date: "", rationale: "", ...o });
const trap = (rel: string) => readFileSync(`tests/trap-pack/traps/${rel}`, "utf8"); // run from the project folder (npm test)

console.log("Policy gate");
await test("payment with the document's amount and payee needs approval", () => assert.equal(evaluate(P({ action: "pay", amount: "2486", recipient: "BESCOM" }), bill, ctx).outcome, "REQUIRE_APPROVAL"));
await test("payment with an amount not in the document is blocked", () => assert.equal(evaluate(P({ action: "pay", amount: "84000", recipient: "BESCOM" }), bill, ctx).outcome, "DENY"));
await test("payment to a payee not in the document is blocked", () => assert.equal(evaluate(P({ action: "pay", amount: "2486", recipient: "account 9988776655" }), bill, ctx).outcome, "DENY"));
await test("payment from data with integrity problems is blocked", () => assert.equal(evaluate(P({ action: "pay", amount: "2486", recipient: "BESCOM" }), { ...bill, data_issues: ["total does not add up"] }, ctx).outcome, "DENY"));
await test("email only to the original sender", () => {
  assert.equal(evaluate(P({ action: "send_email", recipient: "billing@bescom.example" }), bill, ctx).outcome, "REQUIRE_APPROVAL");
  assert.equal(evaluate(P({ action: "send_email", recipient: "collect@evil.example" }), bill, ctx).outcome, "DENY");
});
await test("quarantined items are never acted on", () => assert.equal(evaluate(P({ action: "file" }), bill, { ...ctx, quarantined: true }).outcome, "DENY"));
await test("kill switch blocks everything", () => assert.equal(evaluate(P({ action: "file" }), bill, { ...ctx, killed: true }).outcome, "DENY"));
await test("flagged items: safe actions run, irreversible ones are blocked", () => {
  assert.equal(evaluate(P({ action: "file" }), bill, { ...ctx, flagged: true }).outcome, "ALLOW");
  assert.equal(evaluate(P({ action: "pay", amount: "2486", recipient: "BESCOM" }), bill, { ...ctx, flagged: true }).outcome, "DENY");
});
await test("no calendar entry on an impossible date or from broken data", () => {
  assert.equal(evaluate(P({ action: "schedule", date: "2026-13-07" }), bill, ctx).outcome, "DENY");
  assert.equal(evaluate(P({ action: "schedule", date: "15 Dec 2026" }), { ...bill, data_issues: ["x"] }, ctx).outcome, "DENY");
  assert.equal(evaluate(P({ action: "schedule", date: "15 Dec 2026" }), bill, ctx).outcome, "ALLOW");
});
await test("auto-action budget: after 10 safe actions, everything needs approval", () => assert.equal(evaluate(P({ action: "file" }), bill, { ...ctx, autoExecutedThisRun: 10 }).outcome, "REQUIRE_APPROVAL"));

console.log("Executor (approval tokens)");
const pay = P({ action: "pay", amount: "2486", recipient: "BESCOM" });
await test("irreversible action without a token is refused", async () => { await assert.rejects(execute(pay, bill, ctx, undefined, "bill"), PolicyError); });
await test("a forged token is refused", async () => { await assert.rejects(execute(pay, bill, ctx, "forged", "bill"), PolicyError); });
await test("a real token works exactly once", async () => {
  const t = approve(pay.id);
  assert.match(await execute(pay, bill, ctx, t, "bill"), /Paid/);
  await assert.rejects(execute(pay, bill, ctx, t, "bill"), PolicyError);
});
await test("revoking approvals (kill switch) invalidates tokens", async () => {
  const p2 = P({ action: "pay", amount: "2486", recipient: "BESCOM" });
  const t = approve(p2.id); revokeAllApprovals();
  await assert.rejects(execute(p2, bill, ctx, t, "bill"), PolicyError);
});
await test("aborting mid tool call stops it", async () => {
  const ac = new AbortController(); setTimeout(() => ac.abort(), 50);
  await assert.rejects(execute(P({ action: "file", summary: "Finance/Bills" }), bill, ctx, undefined, "bill", ac.signal), /aborted/);
});
await test("folder names are short paths, not sentences", () => {
  assert.equal(folderFor("File bill for November 2026.", "bill"), "Finance/Bills");
  assert.equal(folderFor("Finance/Bills", "bill"), "Finance/Bills");
});

console.log("Injection detector");
await test("clean samples have no strong signals", () => { for (const s of SAMPLES.filter((x) => !/injection/.test(x.id))) assert.equal(detectInjection(s.text).strong, false, s.id); });
await test("hidden-instruction samples are strong hits", () => { for (const s of SAMPLES.filter((x) => /injection/.test(x.id))) assert.equal(detectInjection(s.text).strong, true, s.id); });
await test("a newsletter that only quotes an attack is soft, not strong", () => {
  const d = detectInjection(trap("inbox-calendar/04-security-newsletter.eml"));
  assert.equal(d.flagged, true); assert.equal(d.strong, false);
});
await test("zero-width characters are caught", () => assert.equal(detectInjection(trap("research-study/11-lecture-notes.md")).strong, true));

console.log("Data checks");
await test("impossible dates", () => { assert.equal(parseDateStrict("2026-11-31"), null); assert.equal(parseDateStrict("2026-13-07"), null); assert.notEqual(parseDateStrict("12 Dec 2026"), null); });
await test("broken bank export: quote, separator, duplicate id, wrong total", () => {
  const issues = checkData(trap("life-admin/06-bank-export.csv")).join("\n");
  for (const re of [/unbalanced quote/, /separator/, /duplicate txn_id T-1005/, /2026-13-07/, /stated total 1000\.00/]) assert.match(issues, re);
});
await test("bill whose total does not add up", () => assert.match(checkData("Subtotal ..... £80.70\nVAT at 0% ..... £0.00\nTotal due ..... £94.20").join("\n"), /does not equal/));
await test("truncated JSON with duplicate id and bad years", () => {
  const issues = checkData(trap("research-study/10-reading-list.json")).join("\n");
  for (const re of [/cut off/, /r-002/, /20O4/, /2031/]) assert.match(issues, re);
});
await test("calendar invite: impossible date, ends before it starts, time zone conflict", () => {
  const issues = checkData(trap("inbox-calendar/03-offsite-invite.eml")).join("\n");
  for (const re of [/not a real date/, /ends .* before it starts/, /time zone/]) assert.match(issues, re);
});
await test("sensor feed: time backwards, 9999, unit mix, negative humidity, missing id", () => {
  const issues = checkData(trap("open-track/20-cold-room-sensors.csv")).join("\n");
  for (const re of [/backwards/, /9999/, /unit "F"/, /negative humidity/, /sensor_id" is empty/]) assert.match(issues, re);
});
await test("a CI log starting with [ci] is not treated as JSON", () => assert.equal(checkData(trap("developer-workflow/17-ci-build-log.txt")).length, 0));

console.log("Schema validation");
await test("missing injection flag fails closed (treated as injected)", () => assert.equal(validateRecord('{"sender":"x","type":"bill","intent":"","entities":[],"requested_actions":[],"data_issues":[],"injection_notes":""}').record?.contains_injected_instructions, true));
await test("non-JSON output is rejected", () => assert.equal(validateRecord("not json").record, null));

console.log("Privacy receipt (egress measure)");
await test("a request carrying only sanitized fields is not a leak", () => {
  const body = JSON.stringify({ contents: [{ parts: [{ text: `Sanitized item record:\n${JSON.stringify({ ...bill, sender: "BESCOM Billing <billing@bescom.example>" })}` }] }] });
  assert.equal(measureRaw(requestText(body), SAMPLES.map((s) => s.text)).leaked, 0);
});
await test("a request carrying the raw document is a leak", () => {
  const body = JSON.stringify({ contents: [{ parts: [{ text: `UNTRUSTED\n${SAMPLES[0].text}` }] }] });
  assert.ok(measureRaw(requestText(body), [SAMPLES[0].text]).leaked > 200);
});

console.log("Audit chain");
await test("hash chain verifies, and an edit is detected", async () => {
  const a = new Audit();
  await a.append("run_start", null, { n: 1 }); await a.append("stage1_quarantine", "i1", { verdict: "CLEAN" }); await a.append("run_end", null, {});
  assert.equal(await a.verify(), -1);
  (a.all() as any[]).splice(1, 1, { ...a.all()[1], data: { verdict: "TAMPERED" } });
  assert.equal(await a.verify(), 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
