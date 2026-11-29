import { checkOnDevice, type Capability } from "./capability";
import { initFirebase, type Models } from "./firebase";
import { runQuarantine, MAX_INPUT_CHARS, type PrivacyMode, type QuarantineResult } from "./quarantine/quarantine";
import { SAMPLES } from "./samples";
import { fileToText } from "./input";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function log(msg: string) {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").prepend(li);
  console.log("[airlock]", msg);
}

type Kind = "ok" | "warn" | "bad" | "info";
function badge(id: string, text: string, kind: Kind) {
  const el = $(id);
  el.textContent = text;
  el.className = `badge ${kind}`;
}

let models: Models | null = null;
let cap: Capability = { status: "unsupported", detail: "" };
let deviceInitDone = false;
let controller: AbortController | null = null;

async function refreshCapability() {
  cap = await checkOnDevice();
  const kind: Kind = cap.status === "available" ? "ok" : cap.status === "unsupported" || cap.status === "unavailable" ? "bad" : "warn";
  badge("cap", cap.status === "available" ? "available" : `${cap.status}`, kind);
  $("capDetail").textContent = cap.detail;
  updateModeNote();
}

function mode(): PrivacyMode {
  return $<HTMLSelectElement>("mode").value as PrivacyMode;
}

function updateModeNote() {
  const note = $("modeNote");
  if (mode() === "strict-local") {
    note.textContent = cap.status === "available"
      ? "Raw text is processed by Gemini Nano on this device. Nothing is uploaded."
      : "Gemini Nano is not ready, so strict mode will REFUSE to process input. Switch to 'Cloud allowed' to continue without Nano.";
  } else {
    note.textContent = "Raw untrusted text WILL be sent to cloud Gemini for extraction. Use only for non-sensitive input or on machines without Nano.";
  }
}

function updateChars() {
  const n = $<HTMLTextAreaElement>("input").value.length;
  $("chars").textContent = `${n.toLocaleString()} chars${n > MAX_INPUT_CHARS ? ` (extraction uses first ${MAX_INPUT_CHARS.toLocaleString()})` : ""}`;
}

function renderResult(r: QuarantineResult) {
  const vk: Record<QuarantineResult["verdict"], Kind> = { CLEAN: "ok", QUARANTINED: "bad", REFUSED: "warn", ERROR: "bad" };
  badge("verdict", r.verdict, vk[r.verdict]);
  badge("source", r.source, r.source === "ON-DEVICE" ? "ok" : r.source === "CLOUD" ? "info" : "warn");
  $("latency").textContent = r.ms ? `${r.ms} ms` : "";

  const ul = $("reasons");
  ul.innerHTML = "";
  const items = [...r.reasons];
  for (const h of r.detectorHits) items.push(`detector [${h.rule}]: “${h.excerpt}”`);
  for (const h of r.outputLeakHits) items.push(`output leak [${h.rule}]: “${h.excerpt}”`);
  if (!items.length) items.push("No injection signals. Record is safe to pass to the planner.");
  for (const t of items) {
    const li = document.createElement("li");
    li.textContent = t; // textContent: untrusted excerpts are never rendered as HTML
    ul.appendChild(li);
  }
  $("record").textContent = r.record ? JSON.stringify(r.record, null, 2) : "(no record: nothing left Stage 1)";
}

async function onRun() {
  if (!models) return;
  const text = $<HTMLTextAreaElement>("input").value;
  if (!text.trim()) { log("Nothing to quarantine."); return; }

  // Per docs, the on-device model must be initialised after a user gesture.
  if (!deviceInitDone) {
    const m = models.quarantineLocal as any;
    if (typeof m.initializeDeviceModel === "function") {
      try { m.initializeDeviceModel((v: unknown) => log(`Device model: ${JSON.stringify(v)}`)); }
      catch (e) { log(`initializeDeviceModel failed: ${(e as Error).message}`); }
    }
    deviceInitDone = true;
  }

  controller = new AbortController();
  $<HTMLButtonElement>("run").disabled = true;
  $<HTMLButtonElement>("kill").disabled = false;
  badge("verdict", "running…", "info");
  badge("source", mode() === "strict-local" ? "on-device…" : "cloud…", "info");
  log(`Stage 1 start · mode=${mode()} · ${text.length} chars`);

  try {
    const r = await runQuarantine({
      text,
      mode: mode(),
      nanoReady: cap.status === "available",
      localModel: models.quarantineLocal,
      cloudModel: models.quarantineCloud,
      signal: controller.signal,
    });
    renderResult(r);
    log(`Stage 1 done · verdict=${r.verdict} · source=${r.source} · ${r.ms} ms`);
  } finally {
    controller = null;
    $<HTMLButtonElement>("run").disabled = false;
    $<HTMLButtonElement>("kill").disabled = true;
    refreshCapability();
  }
}

async function boot() {
  for (const s of SAMPLES) {
    const o = document.createElement("option");
    o.value = s.id; o.textContent = s.label;
    $("sample").appendChild(o);
  }
  $("sample").addEventListener("change", (e) => {
    const s = SAMPLES.find((x) => x.id === (e.target as HTMLSelectElement).value);
    if (s) { $<HTMLTextAreaElement>("input").value = s.text; updateChars(); log(`Loaded sample: ${s.label}`); }
  });
  $("file").addEventListener("change", async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    $<HTMLTextAreaElement>("input").value = await fileToText(f);
    updateChars();
    log(`Loaded file: ${f.name} (${f.size} bytes)`);
  });
  $("input").addEventListener("input", updateChars);
  $("mode").addEventListener("change", () => { updateModeNote(); log(`Privacy mode → ${mode()}`); });
  $("kill").addEventListener("click", () => {
    if (controller) { controller.abort(); log("KILL SWITCH pressed: in-flight call abandoned, output will be discarded."); }
  });

  await refreshCapability();
  // Sensible default: strict local if Nano works, otherwise make the user choose cloud explicitly.
  try {
    models = initFirebase();
    const ac = models.appCheck;
    badge("appcheck", ac === "debug" ? "debug token (dev)" : ac === "recaptcha" ? "reCAPTCHA Enterprise" : "off", ac === "off" ? "warn" : "ok");
    log(`Firebase initialised (App Check: ${ac})`);
  } catch (e) {
    badge("appcheck", "config error", "bad");
    $("record").textContent = (e as Error).message;
    log(`Init error: ${(e as Error).message}`);
    return;
  }
  $("run").addEventListener("click", onRun);
}

boot();
