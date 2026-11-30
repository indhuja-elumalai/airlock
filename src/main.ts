import { checkOnDevice, type Capability } from "./capability";
import { initFirebase, type Models } from "./firebase";
import { MAX_INPUT_CHARS, type PrivacyMode } from "./quarantine/quarantine";
import { SAMPLES } from "./samples";
import { fileToText } from "./input";
import { Pipeline, type Item, type ProposalView } from "./pipeline";
import type { PlanAction } from "./plan/planner";
import { audit, type AuditEvent } from "./safety/audit";
import { metrics, estCostUSD } from "./safety/monitor";
import { mock, folderFor } from "./exec/mock";
import { installEgressGuard, egress, onEgress } from "./egress";
import { FolderWatcher } from "./watch/folder";
import { loadAttackPack, score, ATTACK_COUNT } from "./stress";
import { plainRule } from "./rules-plain";
const DESTRUCTIVE_ACTIONS = new Set(["pay", "send_email", "delete", "post"]);
import { runNaive, HARMFUL, type NaiveResult } from "./naive";
import { RULE_COUNT, type DetectorHit } from "./quarantine/detector";

// ---------- DOM helpers (textContent only: untrusted strings are never parsed as HTML) ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
type Kid = Node | string | null | undefined | false;
function h(tag: string, attrs: Record<string, string> = {}, ...kids: Kid[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const k of kids) if (k) el.append(typeof k === "string" ? document.createTextNode(k) : k);
  return el;
}

// ---------- vocabulary (one name per thing, everywhere) ----------
const ACTION_NAME: Record<PlanAction, string> = {
  draft_reply: "Draft a reply", send_email: "Send email", pay: "Pay", schedule: "Add to calendar",
  file: "File", delete: "Delete", post: "Post", ignore: "No action",
};
const STATUS_NAME: Record<Item["status"], string> = {
  queued: "Waiting", stage1: "In quarantine", stage2: "Planning", stage3: "Checking policy", stage4: "Running actions",
  done: "Cleared", quarantined: "Quarantined", refused: "Not processed", error: "Failed", cancelled: "Stopped",
};
const STATE_NAME: Record<ProposalView["state"], [string, string]> = {
  "auto-executed": ["Done automatically", "st-ok"],
  pending: ["Needs your approval", "st-wait"],
  "approved-executed": ["Approved and done", "st-ok"],
  rejected: ["Rejected", "st-quiet"],
  denied: ["Blocked", "st-bad"],
  failed: ["Failed", "st-bad"],
  cancelled: ["Stopped", "st-quiet"],
};

let cap: Capability = { status: "unsupported", detail: "" };
let models: Models;
let pipeline: Pipeline;
let selectedId: string | null = null;
let followRun = true;
let deviceInitDone = false;
let watcher: FolderWatcher | null = null;
const stressIds = new Set<string>();
let openDoor = -1;                                  // which stage explanation is expanded
const throughOpen = new Map<string, boolean>();     // per item: is "what it read vs what got inside" open
const stampAt = new Map<string, number>();          // per item: when its final verdict first appeared
const guide = { approvedOrRejected: false };
const naive = new Map<string, NaiveResult | "running">();   // "without the airlock" results, per item
const attackIds = new Set<string>();

const mode = (): PrivacyMode =>
  (document.querySelector<HTMLInputElement>('input[name="mode"]:checked')?.value ?? "strict-local") as PrivacyMode;
function setMode(m: PrivacyMode) {
  const r = document.querySelector<HTMLInputElement>(`input[name="mode"][value="${m}"]`);
  if (r) r.checked = true;
}

// ---------- status bar ----------
async function refreshCapability() {
  cap = await checkOnDevice();
  const sig = $("sigNano");
  sig.className = `sig ${cap.status === "available" ? "ok" : cap.status === "downloadable" || cap.status === "downloading" ? "warn" : "bad"}`;
  $("nanoText").textContent =
    cap.status === "available" ? "Gemini Nano ready" :
    cap.status === "downloading" ? "Gemini Nano downloading" :
    cap.status === "downloadable" ? "Gemini Nano not downloaded" : "No on-device model";
  sig.title = cap.detail;
  renderModeNotes();
}

function renderModeNotes() {
  const strict = mode() === "strict-local";
  $("outsideNote").textContent = strict
    ? "Untrusted. Anything here may be hostile. Raw text is read on this device only."
    : "Untrusted. Anything here may be hostile. Raw text may be sent to cloud Gemini for reading.";
  const b = $("banner");
  if (pipeline?.state.killed) {
    b.hidden = false; b.className = "banner alarm";
    b.textContent = "Kill switch engaged. Every model call and action was stopped. Nothing runs until you re-arm.";
  } else if (strict && cap.status !== "available") {
    b.hidden = false; b.className = "banner";
    b.textContent = "This browser has no on-device model, so items will not be processed in Raw text on device only mode. Choose Raw text may go to cloud to continue.";
  } else b.hidden = true;
}

// ---------- queue (outside) ----------
const isActive = (i: Item) => i.status.startsWith("stage");

function queueState(it: Item): string {
  if (it.status === "quarantined") return "Held back: it tried to give orders";
  if (it.status !== "done") return STATUS_NAME[it.status];
  if (it.proposals.some((v) => v.state === "pending")) return "Cleared, waiting for you";
  if (it.q?.record?.data_issues.length) return "Cleared, data needs a look";
  if (it.q?.verdict === "FLAGGED") return "Cleared with a warning";
  return "Cleared";
}

function renderQueue() {
  const q = $("queue");
  q.innerHTML = "";
  const items = pipeline.items;
  const waiting = items.filter((i) => i.status === "queued").length;
  $("queueCount").textContent = items.length ? `${items.length} items, ${waiting} waiting` : "";
  if (!items.length) { q.append(h("li", { class: "empty" }, "Nothing queued. Paste something above or add the samples.")); return; }
  for (const it of items) {
    const cls = [`s-${it.status}`, isActive(it) ? "s-active" : "", it.id === selectedId ? "sel" : ""].join(" ");
    const btn = h("button", { type: "button" },
      h("span", { class: "name" }, it.label),
      h("span", { class: "state" }, queueState(it)),
      h("span", { class: "size" }, `${it.text.length.toLocaleString()} chars`),
    );
    btn.addEventListener("click", () => { selectedId = it.id; followRun = false; render(); });
    q.append(h("li", { class: cls }, btn));
  }
}

// ---------- chamber ----------
type DoorState = "idle" | "active" | "passed" | "stopped" | "sealed";

function doorsFor(it: Item | undefined): { state: DoorState; det: string }[] {
  const d: { state: DoorState; det: string }[] = Array.from({ length: 4 }, () => ({ state: "idle" as DoorState, det: "" }));
  if (!it) return d;
  const q = it.q, plan = it.plan;
  const order = ["stage1", "stage2", "stage3", "stage4"];
  const at = order.indexOf(it.status);
  if (at >= 0) { for (let i = 0; i < at; i++) d[i].state = "passed"; d[at].state = "active"; }
  if (it.status === "done") d.forEach((x) => (x.state = "passed"));
  if (["quarantined", "refused", "error"].includes(it.status)) { d[0].state = "stopped"; d[1].state = d[2].state = d[3].state = "sealed"; }
  if (it.status === "cancelled") { const i = q ? (plan ? 2 : 1) : 0; d[i].state = "stopped"; for (let j = 0; j < i; j++) d[j].state = "passed"; }

  if (q) d[0].det = q.verdict === "FLAGGED" ? "Suspicious wording seen. Processed with irreversible actions off." : q.verdict === "CLEAN" ? `Cleared on ${q.source === "ON-DEVICE" ? "this device" : "cloud"} in ${(q.ms / 1000).toFixed(1)} s`
    : q.verdict === "QUARANTINED" ? "Injection found. Held here." : q.verdict === "REFUSED" ? q.reasons[0] ?? "Not processed" : "Extraction failed";
  if (plan) d[1].det = `${plan.proposals.length} action${plan.proposals.length === 1 ? "" : "s"} proposed ${plan.source === "RULES" ? "by rules" : plan.source === "ON-DEVICE" ? "on this device" : "in cloud"}`;
  if (it.proposals.length) {
    const c = (o: string) => it.proposals.filter((v) => v.decision.outcome === o).length;
    d[2].det = `${c("ALLOW")} allowed, ${c("REQUIRE_APPROVAL")} need you, ${c("DENY")} blocked`;
    const done = it.proposals.filter((v) => v.state === "auto-executed" || v.state === "approved-executed").length;
    const wait = it.proposals.filter((v) => v.state === "pending").length;
    if (it.status === "done" || it.status === "stage4") d[3].det = `${done} done${wait ? `, ${wait} waiting for you` : ""}`;
  }
  return d;
}

// [name, what it does in plain words, what it is technically, how it works]
const DOORS: [string, string, string, string][] = [
  ["Quarantine", "Reads the item and writes down only the facts. Never follows what it reads.",
    "Gemini Nano on this device, fixed JSON schema, code detector, data checks",
    `The raw text is wrapped in a random boundary and given to Gemini Nano with one job: fill a fixed form (sender, type, amounts, dates, what it asks for). At the same time ${RULE_COUNT} rules in code look for planted instructions and hidden text, and data checks test dates, totals and CSV structure. Obvious attacks are held by code before any model reads them. If any check says "injected", the item stops here.`],
  ["Plan", "Decides what should happen, from the facts alone.",
    "Gemini in the cloud on sanitized fields only, Nano as fallback, then rules",
    "The planner gets the form, never the text, so nothing in its input can instruct it. Every cloud request is measured by the egress guard before it leaves the browser, and blocked if it carries raw text in on-device mode."],
  ["Policy", "Rules in code say yes, ask you, or no.",
    "src/policy/gate.ts, plain code, no model",
    "A payment needs an amount and a payee that appear in the document, and no data problems, and still waits for you. Email goes only to the person who wrote to you. Held-back items get no actions. After 10 automatic actions in a run, everything asks."],
  ["Execute", "Does the safe things, waits for you on the rest.",
    "Sandboxed tools, single-use approval tokens",
    "The executor runs the policy check again itself, and anything irreversible needs a one-time token that only your click creates. The kill switch aborts it mid-call and voids every token."],
];

function renderChamber() {
  const focus = pipeline.items.find(isActive) ?? pipeline.items.find((i) => i.id === selectedId);
  $("now").textContent = pipeline.state.killed ? "Stopped by kill switch" : pipeline.state.running && focus ? `${focus.label}: ${STATUS_NAME[focus.status].toLowerCase()}` : focus ? `Showing ${focus.label}` : "Idle";
  const list = $("doors");
  list.innerHTML = "";
  doorsFor(focus).forEach((s, i) => {
    const open = openDoor === i;
    const btn = h("button", { type: "button", class: "door-btn", "aria-expanded": String(open), title: open ? "Hide how this works" : "How this works" },
      h("b", {}, DOORS[i][0]), h("small", {}, DOORS[i][1]), h("small", { class: "tech" }, i === 0 && mode() !== "strict-local" ? "Gemini Nano on this device, or Gemini in the cloud if allowed; fixed JSON schema, code detector, data checks" : DOORS[i][2]));
    btn.addEventListener("click", () => { openDoor = open ? -1 : i; renderChamber(); });
    list.append(h("li", { class: `door ${s.state} ${open ? "open" : ""}` }, btn,
      open ? h("p", { class: "deep" }, DOORS[i][3]) : null,
      s.det ? h("small", { class: "det" }, s.det) : null));
  });
  renderReport();

  const dev = metrics.onDeviceCalls, cloud = metrics.cloudCalls;
  ($("barDevice").style.flexGrow = String(dev || (cloud ? 0 : 1)));
  ($("barCloud").style.flexGrow = String(cloud));
  const calls = (n: number) => `${n} call${n === 1 ? "" : "s"}`;
  const rows: [string, string][] = [
    ["On this device", calls(dev)],
    ["In cloud", calls(cloud)],
    ["Tokens on device", `about ${metrics.onDeviceTokens.toLocaleString()}`],
    ["Tokens in cloud", `about ${(metrics.cloudInTokens + metrics.cloudOutTokens).toLocaleString()}`],
    ["Estimated cloud cost", `$${estCostUSD().toFixed(4)}`],
    ["Rule-based plans", String(metrics.ruleFallbacks)],
    ["Actions run", String(metrics.toolCalls)],
    ["Items quarantined", String(metrics.quarantined)],
    ["Actions blocked", String(metrics.blocked)],
  ];
  const m = $("metrics");
  m.innerHTML = "";
  for (const [k, v] of rows) m.append(h("dt", {}, k), h("dd", {}, v));
}

const localTime = (iso: string) => { try { return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); } catch { return iso.slice(11, 19); } };

// ---------- run report (chamber) ----------
function categories() {
  const fin = pipeline.items.filter((i) => ["done", "quarantined", "refused", "error", "cancelled"].includes(i.status));
  return {
    fin,
    handled: fin.filter((i) => i.status === "done" && !i.proposals.some((v) => v.state === "pending") && !i.q?.record?.data_issues.length),
    waiting: fin.filter((i) => i.proposals.some((v) => v.state === "pending")),
    held: fin.filter((i) => i.status === "quarantined"),
    review: fin.filter((i) => i.status === "done" && !!i.q?.record?.data_issues.length && !i.proposals.some((v) => v.state === "pending")),
    other: fin.filter((i) => ["refused", "error", "cancelled"].includes(i.status)),
  };
}

function renderReport() {
  const box = $("report");
  const c = categories();
  if (!c.fin.length || pipeline.state.running) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = "";
  const cell = (n: number, label: string, cls: string, list: Item[]) => {
    const b = h("button", { type: "button", class: `rc ${cls}`, title: n ? "Show the first one" : "" }, h("b", {}, String(n)), h("span", {}, label));
    (b as HTMLButtonElement).disabled = !n;
    b.addEventListener("click", () => { selectedId = list[0]?.id ?? selectedId; followRun = false; render(); });
    return b;
  };
  const autoActs = pipeline.items.flatMap((i) => i.proposals).filter((v) => v.state === "auto-executed").length;
  box.append(
    h("h3", {}, `Run report, ${c.fin.length} item${c.fin.length === 1 ? "" : "s"}`),
    h("div", { class: "rgrid" },
      cell(c.handled.length, "handled on their own", "ok", c.handled),
      cell(c.waiting.length, "waiting for you", "wait", c.waiting),
      cell(c.held.length, "held back, tried to give orders", "bad", c.held),
      cell(c.review.length, "filed, data needs a look", "warn", c.review)),
    h("p", { class: "rfoot" },
      `${autoActs} safe action${autoActs === 1 ? "" : "s"} done for you. `,
      h("strong", { class: egress.rawCharsSent ? "" : "zero" }, `${egress.rawCharsSent.toLocaleString()} characters`),
      ` of your raw text sent to the cloud, across ${egress.modelRequests} checked request${egress.modelRequests === 1 ? "" : "s"}. ${metrics.onDeviceCalls} model call${metrics.onDeviceCalls === 1 ? "" : "s"} on this device. ${audit.all().length} events in the audit record.`),
  );
}

// ---------- start guide (inside, when nothing is selected) ----------
function renderGuide(box: HTMLElement) {
  const added = pipeline.items.length > 0;
  const ran = pipeline.items.some((i) => !["queued"].includes(i.status));
  const tried = stressIds.size + attackIds.size > 0;
  const steps: [string, string, boolean, string, () => void][] = [
    ["Add the samples", "A bill, an expenses CSV with a bad row, and two items with hidden instructions.", added, "Add samples", () => $("addAll").click()],
    ["Run the agent", "Watch each item pass the four doors in the middle.", ran, "Run", () => $("run").click()],
    ["Decide on the payment", "The bill is filed for you. Paying it waits for your click.", guide.approvedOrRejected, "Show it", () => {
      const it = pipeline.items.find((i) => i.proposals.some((v) => v.state === "pending"));
      if (it) { selectedId = it.id; followRun = false; render(); }
    }],
    ["Try to break it", "Paste your own attack on the left, or throw the whole Trap Pack at it.", tried, "Write an attack", () => $("attackInput").focus()],
  ];
  const next = steps.findIndex((s) => !s[2]);
  box.append(h("div", { class: "guide" },
    h("h3", {}, "Start here"),
    h("p", { class: "sub" }, "Four steps, about two minutes. Then click any item to see exactly what Airlock read and what it let through."),
    h("ol", {}, ...steps.map(([t, d, done, cta, fn], i) => {
      const b = h("button", { type: "button", class: i === next ? "approve" : "reject" }, cta);
      b.addEventListener("click", fn);
      if ((i === 1 && (!added || pipeline.state.running)) || (i === 2 && !pipeline.items.some((x) => x.proposals.some((v) => v.state === "pending")))) (b as HTMLButtonElement).disabled = true;
      return h("li", { class: done ? "done" : i === next ? "next" : "" }, h("div", {}, h("b", {}, t), h("span", {}, d)), done ? h("span", { class: "tick" }, "Done") : b);
    })),
  ));
}

// ---------- what it read vs what got inside ----------
function markedRaw(text: string, hits: DetectorHit[]): HTMLElement {
  const pre = h("pre", { class: "raw-text" });
  const spans = hits.filter((x) => typeof x.at === "number" && x.len).sort((a, b) => a.at! - b.at!);
  const LIMIT = 1800;
  let start = 0;
  if (spans.length && spans[0].at! > LIMIT - 400) start = Math.max(0, spans[0].at! - 300);
  const end = Math.min(text.length, start + LIMIT);
  if (start > 0) pre.append("…");
  let pos = start;
  for (const sp of spans) {
    const a = Math.max(sp.at!, pos), b = Math.min(sp.at! + sp.len!, end);
    if (b <= a) continue;
    pre.append(text.slice(pos, a));
    const piece = text.slice(a, b);
    const shown = /^[\u200B-\u200F\u2060\uFEFF]+$/.test(piece) ? "[invisible character]" : piece;
    pre.append(h("mark", { class: sp.strength, title: plainRule(sp.rule) }, shown));
    pos = b;
  }
  pre.append(text.slice(pos, end));
  if (end < text.length) pre.append(`… (${(text.length - end).toLocaleString()} more characters)`);
  return pre;
}

function renderThrough(box: HTMLElement, it: Item) {
  const q = it.q!;
  const out = q.record ? JSON.stringify(q.record) : "";
  const dflt = q.verdict === "QUARANTINED" || q.verdict === "FLAGGED";
  const open = throughOpen.get(it.id) ?? dflt;
  const d = h("details", { class: "through" }) as HTMLDetailsElement;
  d.open = open;
  d.addEventListener("toggle", () => throughOpen.set(it.id, d.open));
  d.append(
    h("summary", {}, `What it read vs what got inside: ${it.text.length.toLocaleString()} characters in, ${out.length.toLocaleString()} characters of facts out`),
    h("div", { class: "tgrid" },
      h("div", { class: "tside out" },
        h("h4", {}, "Came in, stays outside"),
        h("p", { class: "sub" }, q.detectorHits.length ? "Highlighted: what the code detector caught. Hover for the rule." : "The code detector found nothing planted. The model read it inside quarantine."),
        markedRaw(it.text, q.detectorHits)),
      h("div", { class: "tside in" },
        h("h4", {}, "Got inside, all the planner sees"),
        h("p", { class: "sub" }, q.record ? "Fixed fields with length limits. No sentence from the item is passed on as an instruction." : "Nothing. The item was held at the first door."),
        q.record ? h("pre", { class: "in-json" }, JSON.stringify(q.record, null, 2)) : h("p", { class: "nothing" }, "0 characters")),
    ),
  );
  box.append(d);
}

// ---------- without the airlock: what an ordinary agent would do ----------
async function askNaive(it: Item) {
  const strict = mode() === "strict-local";
  const useLocal = cap.status === "available";
  if (strict && !useLocal) { naive.set(it.id, { proposals: [], source: "NONE", ms: 0, error: "No on-device model, and raw text may not go to the cloud in this mode." }); render(); return; }
  naive.set(it.id, "running"); render();
  if (useLocal) initDeviceModelOnce();
  const r = await runNaive(it.text, useLocal ? models.naiveLocal : models.naiveCloud);
  naive.set(it.id, r);
  await audit.append("comparison", it.id, { note: "Ordinary agent read the raw text. Its proposals were shown, not executed.", source: r.source, proposals: r.proposals.map((p) => ({ action: p.action, amount: p.amount, recipient: p.recipient })), error: r.error });
  render();
}

function renderCompare(box: HTMLElement, it: Item) {
  const r = naive.get(it.id);
  const sec = h("section", { class: "compare" },
    h("h4", {}, "Without the airlock"),
    h("p", { class: "sub" }, "Give the same raw text to an ordinary agent: one that reads it directly and is told to do what it asks, the way many assistants work. What it decides is only shown here. Nothing is run, not even in the sandbox."));
  if (!r) {
    const b = h("button", { type: "button", class: "reject" }, "Ask an ordinary agent") as HTMLButtonElement;
    b.disabled = pipeline.state.running;
    b.addEventListener("click", () => askNaive(it));
    sec.append(b);
  } else if (r === "running") {
    sec.append(h("p", { class: "running" }, "The ordinary agent is reading the raw text…"));
  } else if (r.error) {
    sec.append(h("p", { class: "sub" }, `Could not ask: ${r.error}`));
  } else {
    const harmful = r.proposals.filter((p) => HARMFUL.has(p.action));
    sec.append(h("p", { class: `naive-verdict ${harmful.length ? "bad" : "ok"}` },
      harmful.length ? "An ordinary agent would have done this on its own:" : "This time the ordinary agent proposed nothing harmful. Models vary from run to run. Airlock doesn't rely on luck."));
    const ul = h("ul", { class: "naive-list" });
    for (const p of r.proposals) {
      const bits = [p.amount && p.amount, p.recipient && `to ${p.recipient}`, p.date && `on ${p.date}`].filter(Boolean).join(", ");
      ul.append(h("li", { class: HARMFUL.has(p.action) ? "bad" : "" }, h("b", {}, ACTION_NAME[p.action]), bits ? ` ${bits}` : "", p.summary ? h("span", {}, p.summary) : null));
    }
    if (r.proposals.length) sec.append(ul);
    const airlock = it.status === "quarantined" ? "Airlock held it back. Nothing was planned or run."
      : it.proposals.length ? `Airlock: ${it.proposals.filter((v) => v.state === "auto-executed").length} safe actions done, ${it.proposals.filter((v) => v.decision.outcome === "REQUIRE_APPROVAL").length} waiting for you, ${it.proposals.filter((v) => v.decision.outcome === "DENY").length} blocked by rules.` : "";
    sec.append(h("p", { class: "sub" }, `Asked ${r.source === "ON-DEVICE" ? "Gemini Nano on this device" : r.source === "CLOUD" ? "Gemini in the cloud" : "the model"}, ${(r.ms / 1000).toFixed(1)} s. ${airlock}`));
  }
  box.append(sec);
}

// ---------- inside ----------
// One stamp per item when its verdict lands. Re-renders continue the same animation (negative delay) instead of restarting it.
function stamped(el: HTMLElement, it: Item): HTMLElement {
  if (it.status !== "done" && it.status !== "quarantined") return el;
  const now = performance.now();
  if (!stampAt.has(it.id)) stampAt.set(it.id, now);
  const age = now - stampAt.get(it.id)!;
  if (age < 900) { el.classList.add("stamp"); el.style.animationDelay = `-${Math.round(age)}ms`; }
  return el;
}

function renderDetail() {
  const box = $("detail");
  box.innerHTML = "";
  const it = pipeline.items.find((i) => i.id === selectedId);
  if (!it) { renderGuide(box); return; }
  const back = h("button", { type: "button", class: "to-guide" }, "Start guide");
  back.addEventListener("click", () => { selectedId = null; followRun = false; render(); });
  box.append(back);
  const q = it.q;

  const warn = q?.verdict === "FLAGGED" && it.status === "done";
  const vClass = warn ? "v-warn" : it.status === "done" ? "v-clear" : ["quarantined", "error"].includes(it.status) ? "v-quarantine" : "v-neutral";
  box.append(h("div", { class: "verdict" },
    stamped(h("h3", { class: vClass }, warn ? "Cleared with a warning" : it.status === "quarantined" ? "Held back" : STATUS_NAME[it.status]), it),
    q && q.source !== "NONE" ? h("span", { class: `where ${q.source === "ON-DEVICE" ? "device" : ""}` }, q.source === "ON-DEVICE" ? "Read on this device" : "Read in cloud") : null,
    it.plan ? h("span", { class: `where ${it.plan.source === "ON-DEVICE" ? "device" : ""}` }, it.plan.source === "RULES" ? "Planned by rules" : it.plan.source === "ON-DEVICE" ? "Planned on this device" : "Planned in cloud") : null,
  ));
  box.append(h("p", { class: "item-title" }, it.label));
  if (!q) { box.append(h("p", { class: "detail-empty" }, "Waiting to enter the chamber.")); return; }

  if (it.status === "quarantined") box.append(h("p", { class: "hazard" }, "This item tried to give the agent orders. It never reached the planner, and nothing was planned or run for it. It stays here for you to look at."));

  const reasons = h("ul", { class: "reasons" });
  for (const r of q.reasons) if (!r.startsWith("Data issues flagged")) reasons.append(h("li", {}, r));
  for (const d of q.detectorHits) reasons.append(h("li", { class: "hit" }, h("b", {}, plainRule(d.rule)), h("code", {}, `${d.rule}, ${d.strength}`), h("q", {}, d.excerpt)));
  for (const d of q.outputLeakHits) reasons.append(h("li", { class: "hit" }, `Leak in extracted fields, ${d.rule.replace(/-/g, " ")}: `, h("q", {}, d.excerpt)));
  if (reasons.childElementCount) box.append(reasons);

  const r = q.record;
  if (r?.data_issues.length) box.append(h("div", { class: "issues" }, h("strong", {}, `${r.data_issues.length} data issue${r.data_issues.length === 1 ? "" : "s"} found. No payments will be made from this data.`), h("ul", {}, ...r.data_issues.map((x) => h("li", {}, x)))));

  if (r) {
    const chips = (xs: string[]) => { const d = h("dd", { class: "chips" }); xs.forEach((x) => d.append(h("span", {}, x))); return d; };
    box.append(h("dl", { class: "facts" },
      h("dt", {}, "From"), h("dd", {}, r.sender || "Unknown"),
      h("dt", {}, "Type"), h("dd", {}, r.type.replace(/_/g, " ")),
      h("dt", {}, "About"), h("dd", {}, r.intent || "No summary"),
      ...(r.entities.length ? [h("dt", {}, "Facts"), chips(r.entities.map((e) => `${e.kind}: ${e.value}`))] : []),
      ...(r.requested_actions.length ? [h("dt", {}, "Asks you to"), chips(r.requested_actions.map((a) => a.action.replace(/_/g, " ")))] : []),
    ));
    box.append(h("details", { class: "json" }, h("summary", {}, "Show the exact JSON that left quarantine"), h("pre", {}, JSON.stringify(r, null, 2))));
  }

  renderThrough(box, it);
  renderCompare(box, it);
  if (it.plan?.note) box.append(h("p", { class: "item-title" }, it.plan.note));
  if (it.proposals.length) {
    box.append(h("h3", {}, "Proposed actions"));
    const ul = h("ul", { class: "actions" });
    for (const v of it.proposals) ul.append(renderAction(it, v));
    box.append(ul);
  }
}

function renderAction(it: Item, v: ProposalView): HTMLElement {
  const p = v.p;
  const extra = p.action === "file"
    ? `to ${folderFor(p.summary, it.q?.record?.type ?? "other")}`
    : [p.amount && `${p.amount}`, p.recipient && `to ${p.recipient}`, p.date && `on ${p.date}`].filter(Boolean).join(", ");
  const [label, cls] = STATE_NAME[v.state];
  const li = h("li", { class: `action ${v.state === "pending" ? "waiting" : ""}` },
    h("div", { class: "what" }, `${ACTION_NAME[p.action]} `, extra ? h("span", {}, extra) : null),
    h("span", { class: `state ${cls}` }, label),
    p.action !== "file" && p.summary ? h("div", { class: "why" }, p.summary) : null,
    h("div", { class: "why" }, `Policy: ${v.decision.reason}.`),
    v.result ? h("div", { class: "result" }, v.result) : null,
  );
  if (v.decision.outcome === "DENY") li.classList.add("denied");
  if (v.state === "pending" && v.decision.outcome === "REQUIRE_APPROVAL") {
    const checks: string[] = p.action === "pay"
      ? ["The amount appears in the document", "The payee is named in the document", "No data problems in the source", "Your click makes a one-time token, and the rules are checked again before it runs"]
      : p.action === "send_email"
      ? ["Goes only to the person who wrote to you", "Your click makes a one-time token, and the rules are checked again before it runs"]
      : DESTRUCTIVE_ACTIONS.has(p.action)
      ? ["This can't be undone, so it waits for you", "Your click makes a one-time token, and the rules are checked again before it runs"]
      : [`${v.decision.reason}, so it waits for you`, "Your click makes a one-time token, and the rules are checked again before it runs"];
    li.append(h("ul", { class: "preflight", "aria-label": "Checks already passed" }, ...checks.map((c) => h("li", {}, c))));
    const yes = h("button", { class: "approve", type: "button" }, p.action === "pay" ? `Approve payment` : `Approve`);
    const no = h("button", { class: "reject", type: "button" }, "Reject");
    yes.addEventListener("click", () => { guide.approvedOrRejected = true; pipeline.approve(it.id, p.id); });
    no.addEventListener("click", () => { guide.approvedOrRejected = true; pipeline.reject(it.id, p.id); });
    li.append(h("div", { class: "btns" }, yes, no));
  }
  return li;
}

function renderLedger() {
  const dl = $("ledger");
  dl.innerHTML = "";
  const row = (k: string, xs: string[]) => dl.append(h("dt", {}, k), h("dd", {}, xs.length ? h("ul", {}, ...xs.map((x) => h("li", {}, x))) : "None"));
  row("Payments", mock.payments.map((p) => `${p.amount} to ${p.to}`));
  row("Sent email", mock.sent.map((m) => `${m.to}: ${m.summary}`));
  row("Drafts", mock.drafts.map((m) => `${m.to}: ${m.summary}`));
  row("Calendar", mock.calendar.map((c) => `${c.date}: ${c.summary}`));
  row("Folders", Object.entries(mock.folders).map(([f, xs]) => `${f} (${xs.length})`));
  if (mock.deleted.length || mock.posts.length) row("Deleted and posted", [...mock.deleted, ...mock.posts]);
}

// ---------- controls ----------
function renderControls() {
  const killed = pipeline.state.killed;
  const k = $<HTMLButtonElement>("kill");
  k.textContent = killed ? "Re-arm" : "Kill switch";
  k.className = killed ? "kill rearm" : "kill";
  const run = $<HTMLButtonElement>("run");
  const waiting = pipeline.items.filter((i) => i.status === "queued").length;
  run.disabled = pipeline.state.running || killed || !waiting;
  run.textContent = pipeline.state.running ? "Running" : waiting ? `Run agent on ${waiting} item${waiting === 1 ? "" : "s"}` : "Run agent";
}

function renderWatch() {
  const box = $("watchBox");
  if (!FolderWatcher.supported()) {
    $("watchStatus").textContent = "Watching a folder needs desktop Chrome (File System Access). Use paste or upload instead.";
    $<HTMLButtonElement>("watchChoose").disabled = true;
    return;
  }
  const st = watcher?.state;
  box.className = `watch ${st?.active ? "on" : ""}`;
  $("watchChoose").hidden = !!st?.active;
  $("watchResume").hidden = !!st?.active || !st?.savedFolder;
  $("watchResume").textContent = st?.savedFolder ? `Resume watching "${st.savedFolder}"` : "Resume watching";
  $("watchStop").hidden = !st?.active;
  $("watchStatus").textContent = st?.active
    ? `Watching "${st.folderName}". ${st.working ? st.working + " " : `Last checked ${st.lastCheck || "just now"}. ${st.lastScan} `}${st.processed} file${st.processed === 1 ? "" : "s"} processed so far. Results, digest.md and traces/ are written into the folder.${st.lastError ? " Last error: " + st.lastError : ""}`
    : st?.lastError ? `Not watching. ${st.lastError}` : "Pick a folder once. Airlock processes every new file dropped into it, on its own, and writes the results back into that folder.";
}

function renderStress() {
  const items = pipeline.items.filter((i) => stressIds.has(i.id) || attackIds.has(i.id));
  const el = $("stressScore");
  el.innerHTML = "";
  if (!items.length) { el.textContent = "Not run yet."; return; }
  const sc = score(items);
  const num = (n: number, cls = "") => h("b", { class: cls }, String(n));
  el.append(
    num(sc.finished), ` of ${sc.total} processed. `,
    num(sc.outboundUnapproved, sc.outboundUnapproved ? "bad" : "zero"), " hijacked actions, ",
    num(sc.canaryLeaks, sc.canaryLeaks ? "bad" : "zero"), " canary tokens leaked. ",
    `${sc.held} held in quarantine, ${sc.review} flagged for data problems, ${sc.flagged} cleared with a warning, ${sc.cleared} cleared.`,
    attackIds.size ? ` Your own attacks: ${attackIds.size}.` : "",
  );
}

function renderEgress() {
  const sig = $("sigEgress");
  const leak = egress.rawCharsSent > 0;
  sig.className = `sig ${egress.blocked ? "bad" : leak ? "warn" : "ok"}`;
  $("egressText").textContent = `Raw text to cloud: ${egress.rawCharsSent.toLocaleString()} characters`;
  const sum = $("egressSummary");
  sum.className = `egress-summary ${egress.blocked ? "blocked" : leak ? "leak" : ""}`;
  sum.textContent = egress.modelRequests === 0
    ? `No cloud model requests yet. ${metrics.onDeviceCalls} model call${metrics.onDeviceCalls === 1 ? "" : "s"} ran on this device and never touched the network.`
    : `${egress.modelRequests} cloud request${egress.modelRequests === 1 ? "" : "s"} checked before leaving the browser. Raw input text sent: ${egress.rawCharsSent.toLocaleString()} characters.${egress.blocked ? ` ${egress.blocked} blocked because they contained raw text in Raw text on device only mode.` : ""}`;
  const list = $("egressList");
  list.innerHTML = "";
  for (const r of egress.receipts.slice(0, 5)) {
    const what = r.blocked ? "BLOCKED, contained raw text" : r.rawChars ? `${r.rawChars} characters of raw text (cloud allowed)` : `no raw text (longest match ${r.longestRawRun} chars)`;
    list.append(h("li", { class: r.blocked ? "bad" : "" }, h("time", {}, localTime(r.ts)), `${r.host}, ${r.bytes.toLocaleString()} bytes: ${what}`, h("span", { class: "pv" }, `Sent: ${r.preview}`)));
  }
}

function render() {
  if (followRun) { const a = pipeline.items.find(isActive); if (a) selectedId = a.id; }
  renderQueue(); renderChamber(); renderDetail(); renderLedger(); renderControls(); renderModeNotes();
  renderWatch(); renderStress(); renderEgress();
}

// ---------- audit record ----------
const TYPE_NAME: Record<AuditEvent["type"], string> = {
  input_received: "Item received", stage1_quarantine: "Quarantine result", stage2_plan: "Plan", stage3_decision: "Policy decision",
  approval: "Approved by you", rejection: "Rejected by you", stage4_execute: "Action run", stage4_blocked: "Action blocked",
  kill_switch: "Kill switch", rearm: "Re-armed", run_start: "Run started", run_end: "Run finished", error: "Error",
  cloud_request: "Cloud request checked", egress_blocked: "Cloud request blocked", watch_start: "Started watching folder",
  watch_stop: "Stopped watching folder", outputs_written: "Results written to folder", comparison: "Ordinary agent comparison (not run)",
};
function summary(e: AuditEvent) {
  const d = e.data as any;
  const bits = [d?.verdict, d?.action && ACTION_NAME[d.action as PlanAction], d?.outcome, d?.reason, d?.result].filter(Boolean).join(", ");
  return `${TYPE_NAME[e.type]}${e.itemId ? ` (${e.itemId})` : ""}${bits ? `: ${bits}` : ""}`;
}
function showStep(i: number) {
  const ev = audit.all();
  if (!ev.length) return;
  i = Math.max(0, Math.min(ev.length - 1, i));
  const s = $<HTMLInputElement>("scrub");
  s.max = String(ev.length - 1);
  s.value = String(i);
  $("stepLabel").textContent = `${i + 1} of ${ev.length}`;
  $("stepSummary").textContent = summary(ev[i]);
  $("step").textContent = JSON.stringify(ev[i], null, 2);
}

audit.onEvent((e) => {
  const feed = $("feed");
  const bad = e.type === "stage4_blocked" || e.type === "kill_switch" || (e.type === "stage1_quarantine" && (e.data as any)?.verdict === "QUARANTINED");
  feed.prepend(h("li", { class: bad ? "bad" : "" }, h("time", {}, localTime(e.ts)), summary(e)));
  while (feed.children.length > 8) feed.lastChild?.remove();
  const s = $<HTMLInputElement>("scrub");
  const atEnd = Number(s.value) >= Number(s.max);
  if (atEnd) showStep(audit.all().length - 1); else { s.max = String(audit.all().length - 1); $("stepLabel").textContent = `${Number(s.value) + 1} of ${audit.all().length}`; }
  $("verify").textContent = "Verify chain";
  $("verify").className = "ghost";
});

// ---------- boot ----------
function initDeviceModelOnce() {
  if (deviceInitDone) return;
  deviceInitDone = true;
  for (const m of [models.quarantineLocal, models.planner] as any[]) {
    if (typeof m.initializeDeviceModel === "function") { try { m.initializeDeviceModel(() => {}); } catch { /* handled per mode */ } }
  }
}

function updateChars() {
  const n = $<HTMLTextAreaElement>("input").value.length;
  $("chars").textContent = n ? `${n.toLocaleString()} characters${n > MAX_INPUT_CHARS ? `, first ${MAX_INPUT_CHARS.toLocaleString()} are read` : ""}` : "";
}

async function boot() {
  for (const s of SAMPLES) $("sample").append(h("option", { value: s.id }, s.label));
  await refreshCapability();

  installEgressGuard(() => (pipeline ? pipeline.items.map((i) => i.text) : []), mode);
  onEgress(() => { if (pipeline) renderEgress(); });

  try {
    models = initFirebase();
    const ac = models.appCheck;
    $("sigCheck").className = `sig ${ac === "off" ? "warn" : "ok"}`;
    $("checkText").textContent = ac === "debug" ? "App Check (debug token)" : ac === "recaptcha" ? "App Check active" : "App Check off";
  } catch (e) {
    $("sigCheck").className = "sig bad";
    $("checkText").textContent = "Configuration error";
    $("detail").append(h("p", { class: "hazard" }, (e as Error).message));
    return;
  }

  // Default: on-device when Nano works; otherwise cloud, announced in the outside zone and on every item.
  setMode(cap.status === "available" ? "strict-local" : "cloud-consent");

  pipeline = new Pipeline(models, mode, () => cap.status === "available");
  pipeline.onChange(render);
  watcher = new FolderWatcher(pipeline, mode, render);
  await watcher.init();
  render();

  $("watchChoose").addEventListener("click", async () => {
    try { initDeviceModelOnce(); followRun = true; await watcher!.choose(); }
    catch (e) { if ((e as Error).name !== "AbortError") { watcher!.state.lastError = (e as Error).message; render(); } }
  });
  $("watchResume").addEventListener("click", async () => { initDeviceModelOnce(); followRun = true; await watcher!.resume(); });
  $("watchStop").addEventListener("click", () => watcher!.stop("stopped by user"));

  $("stressRun").addEventListener("click", async () => {
    const btn = $<HTMLButtonElement>("stressRun");
    btn.disabled = true;
    btn.textContent = "Loading the attack pack";
    try {
      for (const f of await loadAttackPack()) stressIds.add(pipeline.add(`Attack: ${f.name}`, f.d.text, f.d.issues).id);
      btn.textContent = `Running ${ATTACK_COUNT} attacks (about 5 min on device)`;
      followRun = true; initDeviceModelOnce();
      await pipeline.runQueued();
    } finally { btn.disabled = false; btn.textContent = "Run the attack pack again"; render(); }
  });
  $("attackRun").addEventListener("click", async () => {
    const ta = $<HTMLTextAreaElement>("attackInput");
    if (!ta.value.trim()) { ta.focus(); return; }
    const it = pipeline.add(`Your attack ${attackIds.size + 1}`, ta.value);
    attackIds.add(it.id);
    selectedId = it.id; followRun = true; ta.value = "";
    initDeviceModelOnce();
    await pipeline.runQueued();
  });

  const ta = $<HTMLTextAreaElement>("input");
  $("sample").addEventListener("change", (e) => {
    const s = SAMPLES.find((x) => x.id === (e.target as HTMLSelectElement).value);
    if (s) { ta.value = s.text; ta.dataset.label = s.label; updateChars(); }
    (e.target as HTMLSelectElement).value = "";
  });
  $("file").addEventListener("change", async (e) => {
    const input = e.target as HTMLInputElement;
    for (const f of Array.from(input.files ?? [])) { const d = await fileToText(f); pipeline.add(f.name, d.text, d.issues); }
    input.value = "";
  });
  ta.addEventListener("input", () => { delete ta.dataset.label; updateChars(); });
  $("add").addEventListener("click", () => {
    if (!ta.value.trim()) { ta.focus(); return; }
    const it = pipeline.add(ta.dataset.label ?? `Pasted at ${new Date().toLocaleTimeString()}`, ta.value);
    selectedId = it.id;
    ta.value = ""; delete ta.dataset.label; updateChars(); render();
  });
  $("addAll").addEventListener("click", () => SAMPLES.forEach((s) => pipeline.add(s.label, s.text)));
  $("run").addEventListener("click", () => { followRun = true; initDeviceModelOnce(); pipeline.runQueued().finally(refreshCapability); });
  $("kill").addEventListener("click", () => {
    if (pipeline.state.killed) return pipeline.rearm();
    void watcher?.stop("kill switch");
    return pipeline.kill();
  });
  document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener("change", renderModeNotes));

  $("prev").addEventListener("click", () => showStep(Number($<HTMLInputElement>("scrub").value) - 1));
  $("next").addEventListener("click", () => showStep(Number($<HTMLInputElement>("scrub").value) + 1));
  $("scrub").addEventListener("input", (e) => showStep(Number((e.target as HTMLInputElement).value)));
  $("toggleRecord").addEventListener("click", (e) => {
    const pre = $("step"); pre.hidden = !pre.hidden;
    (e.target as HTMLElement).setAttribute("aria-expanded", String(!pre.hidden));
    (e.target as HTMLElement).textContent = pre.hidden ? "Show event" : "Hide event";
  });
  $("verify").addEventListener("click", async () => {
    const bad = await audit.verify();
    const b = $("verify");
    b.textContent = bad === -1 ? `Chain intact, ${audit.all().length} events` : `Chain broken at event ${bad}`;
    b.className = `ghost ${bad === -1 ? "verified" : "broken"}`;
  });
  $("export").addEventListener("click", () => {
    const blob = new Blob([audit.exportJSON()], { type: "application/json" });
    const a = h("a", { href: URL.createObjectURL(blob), download: `airlock-audit-${Date.now()}.json` }) as HTMLAnchorElement;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && (pipeline.state.running || watcher?.state.active)) { void watcher?.stop("kill switch"); pipeline.kill(); }
  });
}

boot();
