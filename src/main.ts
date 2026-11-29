import { checkOnDevice } from "./capability";
import { initFirebase, sourceLabel, type Models } from "./firebase";
import type { GenerativeModel } from "firebase/ai";

const $ = (id: string) => document.getElementById(id) as HTMLElement;

function log(msg: string) {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $("log").prepend(li);
  console.log("[airlock]", msg);
}

function badge(id: string, text: string, kind: "ok" | "warn" | "bad" | "info") {
  const el = $(id);
  el.textContent = text;
  el.className = `badge ${kind}`;
}

let models: Models | null = null;
let deviceInitDone = false;

async function refreshCapability() {
  const cap = await checkOnDevice();
  const kind = cap.status === "available" ? "ok" : cap.status === "unsupported" || cap.status === "unavailable" ? "bad" : "warn";
  const text =
    cap.status === "available" ? "available" : `${cap.status} → using cloud`;
  badge("cap", text, kind);
  $("capDetail").textContent = cap.detail;
  log(`Capability check: ${cap.status}`);
}

async function run(model: GenerativeModel, label: string) {
  // Per docs, the on-device model must be initialised after a user gesture.
  if (!deviceInitDone && models) {
    const m = models.hybrid as any;
    if (typeof m.initializeDeviceModel === "function") {
      try {
        m.initializeDeviceModel((v: unknown) => log(`Device model progress: ${JSON.stringify(v)}`));
      } catch (e) {
        log(`initializeDeviceModel failed (cloud will be used): ${(e as Error).message}`);
      }
    }
    deviceInitDone = true;
  }

  badge("source", "running…", "info");
  $("output").textContent = "";
  log(`${label}: request sent`);
  const t0 = performance.now();
  try {
    const result = await model.generateContent(
      "In one short sentence, say hello to a developer testing a hybrid AI app."
    );
    const ms = Math.round(performance.now() - t0);
    const src = sourceLabel((result.response as any).inferenceSource);
    badge("source", src, src === "ON-DEVICE" ? "ok" : src === "CLOUD" ? "info" : "warn");
    $("latency").textContent = `${ms} ms`;
    $("output").textContent = result.response.text();
    log(`${label}: done in ${ms} ms, inferenceSource=${String((result.response as any).inferenceSource)}`);
  } catch (e) {
    badge("source", "error", "bad");
    $("output").textContent = String((e as Error).message ?? e);
    log(`${label}: ERROR ${(e as Error).message}`);
  } finally {
    refreshCapability(); // download state may have changed
  }
}

async function boot() {
  await refreshCapability();
  try {
    models = initFirebase();
    const ac = models.appCheck;
    badge("appcheck", ac === "debug" ? "debug token (dev)" : ac === "recaptcha" ? "reCAPTCHA v3" : "off", ac === "off" ? "warn" : "ok");
    log(`Firebase initialised (App Check: ${ac})`);
  } catch (e) {
    badge("appcheck", "config error", "bad");
    $("output").textContent = (e as Error).message;
    log(`Init error: ${(e as Error).message}`);
    return;
  }
  $("runHybrid").addEventListener("click", () => run(models!.hybrid, "hybrid"));
  $("runCloud").addEventListener("click", () => run(models!.cloud, "cloud-only"));
}

boot();
