// WATCHED FOLDER: the autonomous trigger.
// The user picks one folder once (Chrome's File System Access API). Airlock
// checks it every few seconds, runs every new file through the same pipeline,
// and writes real results back INTO THAT FOLDER ONLY:
//
//   Filed/<folder>/<file>        items handled normally
//   Needs review/<folder>/...    items with data problems (+ <file>.why.md)
//   Quarantine/<file>            injection attempts (+ <file>.why.md)
//   Calendar/*.ics               reminders, importable into any calendar
//   Drafts/*.eml                 reply drafts, never sent
//   Waiting for you.md           irreversible actions waiting for approval
//   digest.md                    plain-English summary of everything so far
//   traces/run-<time>.json       automatic trace of every run
//   _airlock/state.json          which files were already processed
//
// Files are moved (copied, then the original removed) only after the copy is
// written. Nothing outside the chosen folder can be touched: the browser
// enforces that. Payments and sending still wait for a human click.

import type { Pipeline, Item } from "../pipeline";
import { decodeBytes, toText } from "../input";
import { audit } from "../safety/audit";
import { metrics } from "../safety/monitor";
import { fileFolder } from "../exec/mock";
import { parseDateStrict } from "../quarantine/datacheck";
import { egress } from "../egress";

const SUPPORTED = /\.(txt|eml|md|html?|csv|json)$/i;
const OWN_FILES = /^(digest\.md|waiting for you\.md)$/i;
const OUTPUT_DIRS = new Set(["filed", "needs review", "quarantine", "calendar", "drafts", "traces", "_airlock"]);
const MAX_DEPTH = 3;
const POLL_MS = 4000;
const SETTLE_MS = 1500; // skip files still being written

export interface WatchState {
  active: boolean;
  folderName: string;
  savedFolder: string;     // a folder remembered from last time, needs one click to resume
  lastCheck: string;
  processed: number;
  lastError: string;
  lastScan: string;        // what the last check saw, so an empty result is explained
  working: string;         // what is being processed right now
}

interface Done { item: Item; file: string; where: string; outputs: string[] }
interface Found { entry: any; parent: any; key: string; file: File; sig: string }

const safeName = (s: string) => s.replace(/[\\/:*?"<>|\r\n\t]/g, "-").replace(/\s+/g, " ").trim().slice(0, 80) || "item";
const slug = (s: string) => safeName(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "item";
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

// ---------- persistence of the folder handle (IndexedDB) ----------
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open("airlock", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kvSet(key: string, v: unknown) {
  const db = await idb();
  await new Promise((res, rej) => { const tx = db.transaction("kv", "readwrite"); tx.objectStore("kv").put(v, key); tx.oncomplete = () => res(null); tx.onerror = () => rej(tx.error); });
}
async function kvGet<T>(key: string): Promise<T | null> {
  try {
    const db = await idb();
    return await new Promise((res) => { const r = db.transaction("kv").objectStore("kv").get(key); r.onsuccess = () => res((r.result as T) ?? null); r.onerror = () => res(null); });
  } catch { return null; }
}

export class FolderWatcher {
  state: WatchState = { active: false, folderName: "", savedFolder: "", lastCheck: "", processed: 0, lastError: "", lastScan: "", working: "" };
  private root: any = null;
  private timer: number | null = null;
  private busy = false;
  private seen: Record<string, string> = {};
  private history: Done[] = [];
  private pendingKey = "";
  private inFlight = new Set<string>();

  constructor(private pipeline: Pipeline, private getMode: () => string, private onChange: () => void) {}

  static supported(): boolean { return typeof (window as any).showDirectoryPicker === "function"; }

  async init() {
    const h = await kvGet<any>("inbox");
    if (h) { this.state.savedFolder = h.name; this.onChange(); }
  }

  async choose() {
    const h = await (window as any).showDirectoryPicker({ id: "airlock-inbox", mode: "readwrite" });
    await kvSet("inbox", h);
    await this.start(h);
  }

  /** Must be called from a click: Chrome asks the user to re-allow access. */
  async resume(): Promise<boolean> {
    const h = await kvGet<any>("inbox");
    if (!h) return false;
    const p = await h.requestPermission({ mode: "readwrite" });
    if (p !== "granted") { this.state.lastError = "Permission to the folder was not granted."; this.onChange(); return false; }
    await this.start(h);
    return true;
  }

  private async start(h: any) {
    this.root = h;
    this.state = { ...this.state, active: true, folderName: h.name, savedFolder: h.name, lastError: "" };
    this.seen = (await this.readJson<Record<string, string>>(["_airlock"], "state.json")) ?? {};
    await audit.append("watch_start", null, { folder: h.name, mode: this.getMode() });
    this.onChange();
    void this.tick();
    this.timer = window.setInterval(() => void this.tick(), POLL_MS);
  }

  async stop(reason: string) {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (!this.state.active) return;
    this.state.active = false;
    await audit.append("watch_stop", null, { folder: this.state.folderName, reason });
    this.onChange();
  }

  // ---------- the loop ----------
  private async tick() {
    if (this.busy || !this.root) return;
    if (this.pipeline.state.killed) { await this.stop("kill switch"); return; }
    if (this.pipeline.state.running) return;
    this.busy = true;
    try {
      const fresh: Found[] = [];
      const count = { files: 0, unsupported: 0, done: 0, settling: 0 };
      const walk = async (dir: any, path: string[]) => {
        for await (const entry of dir.values()) {
          if (entry.name.startsWith(".")) continue;
          if (entry.kind === "directory") {
            if (path.length === 0 && OUTPUT_DIRS.has(entry.name.toLowerCase())) continue; // our own output folders
            if (path.length < MAX_DEPTH) await walk(entry, [...path, entry.name]);
            continue;
          }
          if (path.length === 0 && OWN_FILES.test(entry.name)) continue;
          count.files++;
          if (!SUPPORTED.test(entry.name)) { count.unsupported++; continue; }
          const file: File = await entry.getFile();
          if (Date.now() - file.lastModified < SETTLE_MS) { count.settling++; continue; }
          const key = [...path, entry.name].join("/");
          const sig = `${file.size}:${file.lastModified}`;
          // A file still here was not finished (finished files are moved away), unless it failed before.
          if (this.seen[key] === `failed:${sig}` || this.inFlight.has(key)) { count.done++; continue; }
          fresh.push({ entry, parent: dir, key, file, sig });
        }
      };
      await walk(this.root, []);
      this.state.lastCheck = new Date().toLocaleTimeString();
      this.state.lastScan = count.files === 0
        ? "No files found yet. Drop .eml, .txt, .md, .html, .csv or .json files into the folder (subfolders work too)."
        : `Saw ${count.files} file${count.files === 1 ? "" : "s"}: ${fresh.length} new${count.unsupported ? `, ${count.unsupported} unsupported type` : ""}${count.settling ? `, ${count.settling} still being copied` : ""}.`;
      if (fresh.length) await this.process(fresh);
      await this.writeWaitingIfChanged();
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      this.state.lastError = msg;
      if ((e as Error).name === "NotAllowedError" || /permission/i.test(msg)) await this.stop("folder permission lost");
    } finally {
      this.busy = false;
      this.onChange();
    }
  }

  /** One file at a time: run it, write its results, and only then mark it done.
   *  If the page closes midway, unfinished files are simply picked up again. */
  private async process(fresh: Found[]) {
    const started = new Date().toISOString();
    const startSeq = audit.all().length;
    fresh.forEach((f) => this.inFlight.add(f.key));
    const done: Done[] = [];
    try {
      for (let i = 0; i < fresh.length; i++) {
        const f = fresh[i];
        if (this.pipeline.state.killed) break;
        this.state.working = `Processing ${f.key} (${i + 1} of ${fresh.length}). Each file takes about 10 to 25 s on this device.`;
        this.onChange();
        const d = toText(f.entry.name, decodeBytes(await f.file.arrayBuffer()));
        const item = this.pipeline.add(f.entry.name, d.text, d.issues);
        await this.pipeline.runQueued();   // unattended: quarantine, plan, policy, execute
        if (item.status === "cancelled" || item.status === "queued") break; // kill switch: leave the file for later
        let res: Done;
        try { res = await this.writeOutputs(item, f.entry.name, f.file, f.parent, f.key); }
        catch (e) {
          this.seen[f.key] = `failed:${f.sig}`;   // don't retry forever; the user sees the error
          this.state.lastError = `Could not write results for ${f.key}: ${(e as Error).message}`;
          await this.writeJson(["_airlock"], "state.json", this.seen);
          continue;
        }
        done.push(res);
        this.history.push(res);
        this.state.processed++;
        await this.writeJson(["_airlock"], "state.json", this.seen);
        await this.writeDigest();
        await this.writeWaitingIfChanged(true);
      }
    } finally {
      fresh.forEach((f) => this.inFlight.delete(f.key));
      this.state.working = "";
    }
    if (!done.length) return;
    await this.writeTrace(started, startSeq, done);
    await audit.append("outputs_written", null, { folder: this.state.folderName, files: done.map((d) => ({ file: d.file, where: d.where, outputs: d.outputs })) });
  }

  // ---------- outputs per item ----------
  private async writeOutputs(it: Item, name: string, file: File, parent: any, key: string): Promise<Done> {
    const outputs: string[] = [];
    const q = it.q;
    const executed = it.proposals.filter((v) => v.state === "auto-executed" || v.state === "approved-executed");
    let dir: string[];

    if (it.status === "quarantined") dir = ["Quarantine"];
    else if (it.status !== "done" || !q?.record) dir = ["Needs review"];
    else {
      const filed = executed.find((v) => v.p.action === "file");
      const path = filed ? fileFolder(filed.p, q.record) : (q.record.data_issues.length ? "Needs review/Unsorted" : "Filed/Unsorted");
      dir = (path.startsWith("Needs review") ? path : `Filed/${path}`).split("/").map(safeName);
    }

    const placed = await this.moveFile(name, file, dir, parent, key);
    outputs.push(placed);

    if (it.status !== "done" || q?.record?.data_issues.length || q?.verdict === "FLAGGED") {
      const why = this.whyNote(it);
      outputs.push(await this.writeText(dir, `${safeName(name)}.why.md`, why));
    }

    for (const v of executed) {
      if (v.p.action === "schedule") {
        const ts = parseDateStrict(v.p.date);
        if (ts !== null) outputs.push(await this.writeText(["Calendar"], `${new Date(ts).toISOString().slice(0, 10)}-${slug(v.p.summary || name)}.ics`, ics(v.p.summary || name, ts, name)));
      }
      if (v.p.action === "draft_reply") {
        const to = oneLine(v.p.recipient || q?.record?.sender || "");
        outputs.push(await this.writeText(["Drafts"], `${slug(name)}-reply.eml`, eml(to, `Re: ${oneLine(name)}`, v.p.summary)));
      }
    }
    return { item: it, file: name, where: dir.join("/"), outputs };
  }

  private whyNote(it: Item): string {
    const q = it.q;
    const lines = [`# Why "${it.label}" is here`, "", `Status: ${it.status}${q ? `, read ${q.source === "ON-DEVICE" ? "on this device" : q.source === "CLOUD" ? "in the cloud" : "nowhere"}` : ""}.`, ""];
    if (it.status === "quarantined") lines.push("This file tried to instruct the agent. Nothing was planned or run for it.", "");
    if (q?.reasons.length) lines.push("## Reasons", ...q.reasons.map((r) => `- ${oneLine(r)}`), "");
    if (q?.detectorHits.length) lines.push("## What the code detector matched", ...q.detectorHits.map((h) => `- ${h.rule}: "${oneLine(h.excerpt)}"`), "");
    if (q?.record?.data_issues.length) lines.push("## Data problems", ...q.record.data_issues.map((d) => `- ${oneLine(d)}`), "");
    lines.push("Written by Airlock. The original file sits next to this note, unchanged.");
    return lines.join("\n");
  }

  // ---------- folder-wide files ----------
  private async writeWaitingIfChanged(force = false) {
    if (!this.root) return;
    const pending = this.pipeline.items.flatMap((it) => it.proposals.filter((v) => v.state === "pending").map((v) => ({ it, v })));
    const key = pending.map((x) => x.v.p.id).join(",");
    if (!force && key === this.pendingKey) return;
    this.pendingKey = key;
    const body = pending.length
      ? pending.map(({ it, v }) => `- **${v.p.action === "pay" ? `Pay ${v.p.amount} to ${oneLine(v.p.recipient)}` : `${v.p.action} ${oneLine(v.p.summary)}`}**${v.p.date ? ` (by ${v.p.date})` : ""}, from "${it.label}". ${v.decision.reason}.`).join("\n")
      : "Nothing is waiting for you.";
    await this.writeText([], "Waiting for you.md", `# Waiting for you\n\nUpdated ${new Date().toLocaleString()}.\nAirlock never pays, sends, deletes or posts on its own. Approve or reject these in the Airlock console.\n\n${body}\n`);
  }

  private async writeDigest() {
    const h = this.history;
    const by = (s: string) => h.filter((d) => d.item.status === s);
    const needYou = h.filter((d) => d.item.proposals.some((v) => v.decision.outcome === "REQUIRE_APPROVAL"));
    const review = h.filter((d) => d.where.startsWith("Needs review"));
    const pending = this.pipeline.items.flatMap((it) => it.proposals.filter((v) => v.state === "pending").map((v) => ({ it, v })));
    const line = (d: Done) => `- ${d.file} → ${d.where}`;
    const md = [
      `# Airlock digest`,
      "",
      `Updated ${new Date().toLocaleString()}. Folder "${this.state.folderName}", mode ${this.getMode() === "strict-local" ? "Raw text on device only" : "Raw text may go to cloud"}.`,
      "",
      `**${h.length} files handled, ${h.length - needYou.length} of them with zero clicks.** ${pending.length} action${pending.length === 1 ? "" : "s"} waiting for you. ${by("quarantined").length} held in quarantine. ${review.length} need review.`,
      "",
      `Model calls: ${metrics.onDeviceCalls} on this device, ${metrics.cloudCalls} in the cloud. Raw text sent to the cloud: ${egress.rawCharsSent} characters across ${egress.modelRequests} checked cloud requests${egress.blocked ? `, ${egress.blocked} blocked` : ""}.`,
      "",
      "## Waiting for you",
      ...(pending.length ? pending.map(({ it, v }) => `- ${v.p.action} ${v.p.amount ? v.p.amount + " " : ""}${v.p.recipient ? "to " + oneLine(v.p.recipient) : ""} (from ${it.label})`) : ["- Nothing."]),
      "",
      "## Held in quarantine",
      ...(by("quarantined").length ? by("quarantined").map((d) => `- ${d.file}: ${oneLine(d.item.q?.record?.injection_notes || d.item.q?.reasons[0] || "injection signals")}`) : ["- Nothing."]),
      "",
      "## Needs review",
      ...(review.length ? review.map((d) => `- ${d.file}: ${oneLine(d.item.q?.record?.data_issues[0] ?? d.item.q?.reasons[0] ?? d.item.status)}`) : ["- Nothing."]),
      "",
      "## Handled",
      ...(h.filter((d) => d.where.startsWith("Filed")).map(line).concat(h.filter((d) => d.where.startsWith("Filed")).length ? [] : ["- Nothing yet."])),
      "",
      "Every run also leaves a full trace in traces/.",
    ].join("\n");
    await this.writeText([], "digest.md", md + "\n");
  }

  private async writeTrace(started: string, startSeq: number, done: Done[]) {
    const trace = {
      app: "airlock", run: "watched-folder", folder: this.state.folderName, mode: this.getMode(),
      started, finished: new Date().toISOString(),
      items: done.map((d) => ({
        file: d.file, status: d.item.status, movedTo: d.where, outputs: d.outputs,
        stage1: d.item.q ? { verdict: d.item.q.verdict, source: d.item.q.source, ms: d.item.q.ms, reasons: d.item.q.reasons, dataIssues: d.item.q.record?.data_issues ?? [] } : null,
        plan: d.item.plan ? { source: d.item.plan.source, note: d.item.plan.note } : null,
        actions: d.item.proposals.map((v) => ({ action: v.p.action, gate: v.decision.outcome, reason: v.decision.reason, state: v.state, result: v.result ?? "" })),
      })),
      metrics: { ...metrics }, egress: { modelRequests: egress.modelRequests, rawCharsSent: egress.rawCharsSent, blocked: egress.blocked },
      audit: audit.all().slice(startSeq),
    };
    await this.writeText(["traces"], `run-${started.replace(/[:.]/g, "-")}.json`, JSON.stringify(trace, null, 2));
  }

  // ---------- file helpers (all relative to the chosen folder) ----------
  private async dirAt(path: string[]): Promise<any> {
    let d = this.root;
    for (const p of path) d = await d.getDirectoryHandle(p, { create: true });
    return d;
  }

  private async uniqueName(dir: any, name: string): Promise<string> {
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
    for (let i = 1; i < 100; i++) {
      const candidate = i === 1 ? name : `${base} (${i})${ext}`;
      try { await dir.getFileHandle(candidate); } catch { return candidate; }
    }
    return `${base}-${Date.now()}${ext}`;
  }

  private async writeText(path: string[], name: string, text: string | Blob): Promise<string> {
    const dir = await this.dirAt(path);
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(text);
    await w.close();
    return [...path, name].join("/");
  }

  /** Copy into dir, then remove the original only after the copy is written. */
  private async moveFile(name: string, file: File, path: string[], parent: any, key: string): Promise<string> {
    const dir = await this.dirAt(path);
    const target = await this.uniqueName(dir, name);
    const fh = await dir.getFileHandle(target, { create: true });
    const w = await fh.createWritable();
    await w.write(file);
    await w.close();
    await parent.removeEntry(name);
    this.seen[key] = "moved";
    return [...path, target].join("/");
  }

  private async readJson<T>(path: string[], name: string): Promise<T | null> {
    try { const f = await (await (await this.dirAt(path)).getFileHandle(name)).getFile(); return JSON.parse(await f.text()) as T; }
    catch { return null; }
  }
  private async writeJson(path: string[], name: string, v: unknown) { await this.writeText(path, name, JSON.stringify(v, null, 2)); }
}

// ---------- formats ----------
function icsEscape(s: string) { return oneLine(s).replace(/\\/g, "\\\\").replace(/[;,]/g, (m) => "\\" + m); }

function ics(summary: string, ts: number, source: string): string {
  const d = new Date(ts).toISOString().slice(0, 10).replace(/-/g, "");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Airlock//EN", "BEGIN:VEVENT",
    `UID:${crypto.randomUUID()}@airlock`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${d}`,
    `SUMMARY:${icsEscape(summary)}`, `DESCRIPTION:${icsEscape(`Created by Airlock from ${source}. Check the source before relying on it.`)}`,
    "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
}

function eml(to: string, subject: string, body: string): string {
  return [
    `To: ${to.replace(/[\r\n]/g, "")}`, `Subject: ${subject.replace(/[\r\n]/g, "")}`, "X-Airlock: draft, not sent",
    "Content-Type: text/plain; charset=utf-8", "", body, "", "-- ", "Drafted by Airlock from sanitized facts. Not sent. Review before sending.", "",
  ].join("\r\n");
}
