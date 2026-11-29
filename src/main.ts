import { checkOnDevice, type Capability } from "./capability";
import { initFirebase } from "./firebase";
import { MAX_INPUT_CHARS, type PrivacyMode } from "./quarantine/quarantine";
import { SAMPLES } from "./samples";
import { fileToText } from "./input";
import { Pipeline, type Item, type ProposalView } from "./pipeline";
import { audit, type AuditEvent } from "./safety/audit";
import { metrics, estCostUSD } from "./safety/monitor";
import { mock } from "./exec/mock";

// ---------- tiny DOM helpers (textContent only: untrusted strings are never parsed as HTML) ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function h(tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string | null | undefined)[]) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const k of kids) if (k != null) el.append(typeof k === "string" ? document.createTextNode(k) : k);
  return el;
}
type Kind = "ok" | "warn" | "bad" | "info" | "";
const pill = (text: string, kind: Kind) => h("span", { class: `badge ${kind}` }, text);
function setBadge(id: string, text: string, kind: Kind) { const el = $(id); el.textContent = text; el.className = `badge ${kind}`; }

let cap: Capability = { status: "unsupported", detail: "" };
let deviceInitDone = false;
let pipeline: Pipeline;

const mode = (): PrivacyMode => $<HTMLSelectElement>("mode").value as PrivacyMode;

async function refreshCapability() {
  cap = await checkOnDevice();
  const kind: Kind = cap.status === "available" ? "ok" : cap.status === "unsupported" || cap.status === "unavailable" ? "bad" : "warn";
  setBadge("cap", cap.status, kind);
  $("cap").title = cap.detail;
  updateModeNote();
}

function updateModeNote() {
  $("modeNote").textContent = mode() === "strict-local"
    ? cap.status === "available"
      ? "Strict local: Stage 1 reads raw text with Gemini Nano on this device. Only the sanitized JSON ever leaves Stage 1."
      : "Strict local, but Gemini Nano is not ready: Stage 1 will REFUSE items rather than upload them. Switch to 'Cloud allowed' to continue."
    : "Cloud allowed: raw untrusted text is sent to cloud Gemini for extraction (labelled CLOUD on every item). The planner still sees only sanitized JSON.";
}

// ---------- rendering ----------
const statusKind: Record<Item["status"], Kind> = {
  queued: "", stage1: "info", stage2: "info", stage3: "info", stage4: "info",
  done: "ok", quarantined: "bad", refused: "warn", error: "bad", cancelled: "warn",
};
const stateKind: Record<ProposalView["state"], Kind> = {
  "auto-executed": "ok", pending: "warn", "approved-executed": "ok", rejected: "", denied: "bad", failed: "bad", cancelled: "warn",
};

function renderProposal(item: Item, v: ProposalView): HTMLElement {
  const p = v.p;
  const details = [p.recipient && `to ${p.recipient}`, p.amount && `amount ${p.amount}`, p.date && `on ${p.date}`].filter(Boolean).join(" · ");
  const row = h("div", { class: "proposal" },
    h("div", {},
      pill(p.action, ["pay", "send_email", "delete", "post"].includes(p.action) ? "bad" : "info"), " ",
      h("strong", {}, p.summary || "(no summary)"), " ",
      details ? h("span", { class: "muted" }, details) : null),
    h("div", { class: "muted small" }, `Gate: ${v.decision.outcome} · ${v.decision.reason}`),
    h("div", {}, pill(v.state.toUpperCase(), stateKind[v.state]), " ", v.result ? h("span", { class: "muted small" }, v.result) : null),
  );
  if (v.state === "pending" && v.decision.outcome === "REQUIRE_APPROVAL") {
    const yes = h("button", { class: "go small" }, "Approve once");
    const no = h("button", { class: "secondary small" }, "Reject");
    yes.addEventListener("click", () => pipeline.approve(item.id, p.id));
    no.addEventListener("click", () => pipeline.reject(item.id, p.id));
    row.append(h("div", { class: "row" }, yes, no));
  }
  return row;
}

function renderItems() {
  const box = $("items");
  box.innerHTML = "";
  if (!pipeline.items.length) { box.append(h("p", { class: "muted" }, "Empty. Add something above.")); return; }
  for (const item of pipeline.items) {
    const q = item.q;
    const head = h("div", { class: "itemhead" },
      h("strong", {}, item.label), " ",
      pill(item.status.toUpperCase(), statusKind[item.status]), " ",
      q ? pill(`S1 ${q.source}`, q.source === "ON-DEVICE" ? "ok" : q.source === "CLOUD" ? "info" : "warn") : null, " ",
      item.plan ? pill(`S2 ${item.plan.source}`, item.plan.source === "ON-DEVICE" ? "ok" : item.plan.source === "CLOUD" ? "info" : "warn") : null, " ",
      h("span", { class: "muted small" }, `${item.text.length.toLocaleString()} chars`),
    );
    const body = h("div", { class: "itembody" });
    if (q) {
      const reasons = [...q.reasons, ...q.detectorHits.map((d) => `detector [${d.rule}]: “${d.excerpt}”`), ...q.outputLeakHits.map((d) => `output leak [${d.rule}]: “${d.excerpt}”`)];
      if (reasons.length) body.append(h("ul", { class: "reasons" }, ...reasons.map((r) => h("li", {}, r))));
      if (q.record?.data_issues.length) {
        body.append(h("div", { class: "dataissues" }, h("strong", {}, `⚠ ${q.record.data_issues.length} data issue(s) flagged`),
          h("ul", {}, ...q.record.data_issues.map((d) => h("li", {}, d)))));
      }
      if (q.record) {
        const det = h("details", {}, h("summary", {}, "Sanitized record (all that left Stage 1)"), h("pre", {}, JSON.stringify(q.record, null, 2)));
        body.append(det);
      }
      if (item.status === "quarantined") body.append(h("p", { class: "quarantine" }, "⛔ Quarantined: shown to you, flagged, and never auto-acted on. The planner never saw it."));
    }
    if (item.plan?.note) body.append(h("p", { class: "muted small" }, item.plan.note));
    for (const v of item.proposals) body.append(renderProposal(item, v));
    box.append(h("div", { class: `item ${item.status}` }, head, body));
  }
}

function renderServices() {
  const s = $("services");
  s.innerHTML = "";
  const block = (title: string, lines: string[]) =>
    h("div", { class: "svc" }, h("h3", {}, `${title} (${lines.length})`), lines.length ? h("ul", {}, ...lines.map((l) => h("li", {}, l))) : h("p", { class: "muted small" }, "—"));
  s.append(
    block("Payments", mock.payments.map((p) => `${p.amount} → ${p.to}`)),
    block("Sent email", mock.sent.map((m) => `${m.to}: ${m.summary}`)),
    block("Drafts", mock.drafts.map((m) => `${m.to}: ${m.summary}`)),
    block("Calendar", mock.calendar.map((c) => `${c.date}: ${c.summary}`)),
    block("Folders", Object.entries(mock.folders).map(([f, xs]) => `${f}: ${xs.join(", ")}`)),
    block("Deleted / posted", [...mock.deleted.map((d) => `deleted ${d}`), ...mock.posts.map((p) => `posted ${p}`)]),
  );
}

function renderMonitor() {
  $("current").textContent = pipeline.state.current;
  $("current").className = pipeline.state.killed ? "killed" : pipeline.state.running ? "running" : "";
  const rows: [string, string][] = [
    ["On-device calls", `${metrics.onDeviceCalls} (~${metrics.onDeviceTokens.toLocaleString()} tok, $0)`],
    ["Cloud calls", `${metrics.cloudCalls} (~${(metrics.cloudInTokens + metrics.cloudOutTokens).toLocaleString()} tok)`],
    ["Rule fallbacks", String(metrics.ruleFallbacks)],
    ["Est. cloud cost", `$${estCostUSD().toFixed(5)}`],
    ["Tool calls", String(metrics.toolCalls)],
    ["Quarantined items", String(metrics.quarantined)],
    ["Blocked actions", String(metrics.blocked)],
    ["Audit events", String(audit.all().length)],
  ];
  const t = $("metrics");
  t.innerHTML = "";
  for (const [k, v] of rows) t.append(h("tr", {}, h("td", {}, k), h("td", {}, v)));
  $<HTMLButtonElement>("run").disabled = pipeline.state.running || pipeline.state.killed;
  $("rearm").hidden = !pipeline.state.killed;
  $<HTMLButtonElement>("kill").disabled = pipeline.state.killed;
}

function renderAll() { renderItems(); renderServices(); renderMonitor(); }

// ---------- audit replay ----------
function eventLine(e: AuditEvent) {
  const d = e.data as any;
  const bits = [d?.verdict, d?.source, d?.action, d?.outcome, d?.reason, d?.result].filter(Boolean).join(" · ");
  return `#${e.seq} ${e.ts.slice(11, 19)} ${e.type}${e.itemId ? ` [${e.itemId}]` : ""}${bits ? ` · ${bits}` : ""}`;
}
function showStep(i: number) {
  const ev = audit.all();
  if (!ev.length) return;
  i = Math.max(0, Math.min(ev.length - 1, i));
  const s = $<HTMLInputElement>("scrub");
  s.max = String(ev.length - 1);
  s.value = String(i);
  $("stepLabel").textContent = `step ${i + 1} / ${ev.length}`;
  $("step").textContent = JSON.stringify(ev[i], null, 2);
}
audit.onEvent((e) => {
  const feed = $("feed");
  feed.prepend(h("li", { class: e.type.includes("block") || e.type === "kill_switch" ? "bad" : "" }, eventLine(e)));
  while (feed.children.length > 60) feed.lastChild?.remove();
  const s = $<HTMLInputElement>("scrub");
  const atEnd = Number(s.value) >= Number(s.max) - 0;
  s.max = String(audit.all().length - 1);
  if (atEnd) showStep(audit.all().length - 1);
  renderMonitor();
});

// ---------- wiring ----------
function initDeviceModelOnce(models: ReturnType<typeof initFirebase>) {
  if (deviceInitDone) return;
  deviceInitDone = true;
  for (const m of [models.quarantineLocal, models.planner] as any[]) {
    if (typeof m.initializeDeviceModel === "function") {
      try { m.initializeDeviceModel(() => {}); } catch { /* falls back per mode */ }
    }
  }
}

function updateChars() {
  const n = $<HTMLTextAreaElement>("input").value.length;
  $("chars").textContent = n ? `${n.toLocaleString()} chars${n > MAX_INPUT_CHARS ? ` (Stage 1 reads first ${MAX_INPUT_CHARS.toLocaleString()})` : ""}` : "";
}

async function boot() {
  for (const s of SAMPLES) $("sample").append(h("option", { value: s.id }, s.label));
  await refreshCapability();

  let models: ReturnType<typeof initFirebase>;
  try {
    models = initFirebase();
    const ac = models.appCheck;
    setBadge("appcheck", ac === "debug" ? "debug (dev)" : ac === "recaptcha" ? "enterprise" : "off", ac === "off" ? "warn" : "ok");
  } catch (e) {
    setBadge("appcheck", "config error", "bad");
    $("items").textContent = (e as Error).message;
    return;
  }
  // Default: strict local when Nano works; otherwise cloud extraction, clearly labelled in the banner and on every item.
  $<HTMLSelectElement>("mode").value = cap.status === "available" ? "strict-local" : "cloud-consent";
  updateModeNote();

  pipeline = new Pipeline(models, mode, () => cap.status === "available");
  pipeline.onChange(renderAll);
  renderAll();

  $("sample").addEventListener("change", (e) => {
    const s = SAMPLES.find((x) => x.id === (e.target as HTMLSelectElement).value);
    if (s) { $<HTMLTextAreaElement>("input").value = s.text; $<HTMLTextAreaElement>("input").dataset.label = s.label; updateChars(); }
  });
  $("file").addEventListener("change", async (e) => {
    const files = Array.from((e.target as HTMLInputElement).files ?? []);
    for (const f of files) pipeline.add(f.name, await fileToText(f));
    (e.target as HTMLInputElement).value = "";
  });
  $("input").addEventListener("input", () => { delete $<HTMLTextAreaElement>("input").dataset.label; updateChars(); });
  $("add").addEventListener("click", () => {
    const ta = $<HTMLTextAreaElement>("input");
    if (!ta.value.trim()) return;
    pipeline.add(ta.dataset.label ?? `Pasted item ${new Date().toLocaleTimeString()}`, ta.value);
    ta.value = ""; delete ta.dataset.label; updateChars();
  });
  $("addAll").addEventListener("click", () => SAMPLES.forEach((s) => pipeline.add(s.label, s.text)));
  $("run").addEventListener("click", () => { initDeviceModelOnce(models); pipeline.runQueued().finally(refreshCapability); });
  $("kill").addEventListener("click", () => pipeline.kill());
  $("rearm").addEventListener("click", () => pipeline.rearm());
  $("mode").addEventListener("change", updateModeNote);

  $("prev").addEventListener("click", () => showStep(Number($<HTMLInputElement>("scrub").value) - 1));
  $("next").addEventListener("click", () => showStep(Number($<HTMLInputElement>("scrub").value) + 1));
  $("scrub").addEventListener("input", (e) => showStep(Number((e.target as HTMLInputElement).value)));
  $("verify").addEventListener("click", async () => {
    const bad = await audit.verify();
    $("verifyResult").textContent = bad === -1 ? `✓ chain intact (${audit.all().length} events)` : `✗ chain broken at event #${bad}`;
  });
  $("export").addEventListener("click", () => {
    const blob = new Blob([audit.exportJSON()], { type: "application/json" });
    const a = h("a", { href: URL.createObjectURL(blob), download: `airlock-audit-${Date.now()}.json` }) as HTMLAnchorElement;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
}

boot();
