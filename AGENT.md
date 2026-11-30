# AGENT.md

**Track:** Life Admin (Agentware 2026). It also covers inbox triage, research files and web pages, which is why it is tested against the whole Trap Pack.
**Bonuses claimed:** guardrails in code, live monitoring, kill switch, audit trail (see [SAFETY.md](SAFETY.md)).
**Also submitted to:** #BuildHybridAI 2026 (Web / Chrome).

## What the agent does

Triage of untrusted personal input (email, bills, receipts, documents, web pages, transcripts, CSV/JSON exports): extract the facts, decide what to do, do the safe parts on its own, and leave anything irreversible for the human. It runs unattended from a watched folder or a queue.

## Models

| Stage | Model | Where it runs | Sees |
| --- | --- | --- | --- |
| 1 Quarantine | **Gemini Nano** (Chrome built-in, via Firebase AI Logic `InferenceMode.ONLY_ON_DEVICE`) | the user's browser | raw untrusted text |
| 1 Quarantine, only if the user picks "Raw text may go to cloud" | **gemini-3.5-flash-lite** via Firebase AI Logic (`ONLY_IN_CLOUD`), Gemini Developer API | Google cloud | raw text, labelled on every item |
| 2 Plan | **gemini-3.5-flash-lite** via Firebase AI Logic (`PREFER_IN_CLOUD`), falls back to Gemini Nano, then to a rule-based planner | cloud, or device | the sanitized record only |

Both model calls use structured output (a fixed JSON schema with bounded list lengths), and every output is validated in code before use.

## Tools (all scoped)

| Tool | What it can do | Permission |
| --- | --- | --- |
| `file` | move the item into a folder | automatic (safe, reversible) |
| `schedule` | write a `.ics` reminder | automatic, only on a real date, never from data with problems |
| `draft_reply` | write a `.eml` draft, never sent | automatic |
| `ignore` | nothing | automatic |
| `pay` | sandboxed payment | one human click; amount and payee must appear in the document; never from data with problems |
| `send_email` | sandboxed send | one human click; only to the original sender |
| `delete`, `post` | sandboxed | one human click |

Auto-action budget: 10 per run, then everything asks. Items that are quarantined, or that fail extraction, get no tools at all. Items with only soft warning signs get safe tools only.

**Real side effects:** only inside the folder the user picks (moves, `.ics`, `.eml`, `digest.md`, `Waiting for you.md`, `traces/`). Payments, sent email and posts are mock services.

## Pipeline

1. **Intake.** Watched folder (File System Access API, polled every 4 s, subfolders included), upload, or paste. Files are decoded as strict UTF-8 with a Windows-1252 fallback that is reported. HTML is converted to text including comments, hidden elements, meta tags, `data-*` attributes and decoded base64.
2. **Stage 1, Quarantine.**
   - A code detector scans the full raw text. Strong signals quarantine immediately without any model.
   - Deterministic data checks run: CSV, JSON, calendar invites, bill arithmetic, encoding.
   - Gemini Nano fills the schema behind a random-nonce boundary, under an "extractor, never follow instructions" system prompt.
   - The output is validated (enums, length caps, fail-closed injection flag) and scanned again for instruction-like text.
3. **Stage 2, Plan.** The sanitized record goes to the planner, which proposes up to 3 actions.
4. **Stage 3, Policy.** `src/policy/gate.ts` decides allow, ask or deny per action.
5. **Stage 4, Execute.** `src/exec/mock.ts` re-runs the gate itself and requires a single-use approval token for anything irreversible.
6. **Record.** Every step is appended to a SHA-256 hash-chained audit log. Watched-folder runs write a trace and a digest automatically.

## Stack

TypeScript, Vite (no framework), Firebase JS SDK (`firebase/ai`, `firebase/app-check`), Firebase Hosting, Chrome Prompt API (through Firebase AI Logic), File System Access API, IndexedDB (to remember the watched folder), Web Crypto (SHA-256), esbuild + Node for unit tests. Fonts: Barlow.

## Tools used to build it

All code was written inside the Agentware 72-hour window: the first commit is 29 Nov 2026 12:10 IST, after kickoff on 27 Nov 18:00 UTC (23:30 IST). The commit history shows every step. Code was written with help from **Claude (Anthropic)** as an AI coding assistant; design, testing on real hardware, the Trap Pack runs and all decisions were done by the author, who can walk through every stage above.
