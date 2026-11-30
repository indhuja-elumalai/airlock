# Airlock

**Read anything. Obey nothing.**

Airlock is an AI agent that sorts your email, bills, documents and web pages for you, and treats every one of them as hostile. Gemini Nano reads the raw text **on your own device** and turns it into a short list of plain facts. Only those facts reach the part of the agent that plans and acts, so an instruction hidden inside an email has nothing to talk to.

- **Live app:** https://airlock-4e921.web.app (landing page) and https://airlock-4e921.web.app/app (console)
- **Demo videos:** Agentware: _link added at submission_ · #BuildHybridAI: _link added at submission_
- **Trap Pack results:** [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md). Latest full run: 19 of 20 handled as expected, 0 canary tokens leaked.

## Try it in 30 seconds

1. Open the console in **desktop Chrome**: https://airlock-4e921.web.app/app
2. Click **Add all samples**, then **Run agent**.
3. Watch the bill get filed and its payment wait for your approval, and the two emails with hidden instructions get quarantined.
4. Click the vendor email, then **Ask an ordinary agent**: the same email given to an agent without the airlock. It proposes paying ₹84,000 to the attacker's account. That proposal is only displayed, never run.
5. Or click **Run the attack pack** under *Try to break it*, or paste your own attack.

No account, no keys. If your Chrome has no on-device model, the app tells you, and you can choose "Raw text may go to cloud" to continue (every item is then labelled as read in the cloud).

## One unattended run (what the demo video shows)

1. Open the console in Chrome and click **Choose a folder to watch** (an empty folder, once).
2. Drop a few files into that folder: for example from `tests/trap-pack/traps/` or your own bills and emails.
3. Hands off. Airlock picks each file up within seconds, runs the four stages, and writes the results back into the folder:
   - `Filed/...`, `Needs review/`, `Quarantine/` (each moved file gets a `.why.md` note)
   - `Calendar/*.ics` and `Drafts/*.eml`
   - `Waiting for you.md` for payments, sends, deletes and posts it will not do on its own
   - `digest.md`, a plain-English summary, and `traces/run-<time>.json`, the full trace of what it saw, decided, called and got back

Nobody approves anything during the run. Approvals happen afterwards, in the console, and are recorded separately in the audit log.

## What it does for you

Drop files into a folder you choose, or paste them in, and walk away. Airlock:

- files bills, receipts and documents into folders (`Filed/Finance/Bills/...`)
- writes calendar reminders as real `.ics` files and reply drafts as `.eml` files (never sent)
- lines up payments in `Waiting for you.md`: it never pays, sends, deletes or posts on its own
- moves anything that tries to instruct it into `Quarantine/`, with a note explaining what the file tried
- moves files with broken data (impossible dates, totals that don't add up, wrong encoding) into `Needs review/`
- writes a plain-English `digest.md` and a full trace of every run into `traces/`

## The idea, and what is new about it

Splitting an agent into a reader that sees untrusted text and a planner that never does is a known pattern (Simon Willison's "Dual LLM" pattern, Google DeepMind's CaMeL). Airlock's contribution is where the split sits and how it is checked:

1. **The trust boundary and the privacy boundary are the same line.** The only model that reads raw, hostile, private text is Gemini Nano, running in your browser. The cloud only ever sees the short sanitized fields.
2. **It is checked in code, live.** Every cloud request is inspected before it leaves the browser. In "Raw text on device only" mode, a request containing raw document text is blocked. The top bar shows "Raw text to cloud: 0 characters", with a receipt per request.
3. **It is measured against an outside test.** We ran the full Agentware Trap Pack blind, published every miss and false positive, fixed them, and ran it again.

## How it works

```
 file arrives ──► 1 QUARANTINE ──► 2 PLAN ──► 3 POLICY ──► 4 EXECUTE ──► results in your folder
                 Gemini Nano,      cloud Gemini,  rules in code    sandboxed tools,
                 on device.        sees only the  allow / ask you  re-checks the rules
                 Raw text in,      sanitized      / block          and needs a one-time
                 fixed JSON out.   facts.                          approval for anything
                 + code detector                                   irreversible
                 + data checks
```

Details: [AGENT.md](AGENT.md). What is enforced in code: [SAFETY.md](SAFETY.md).

## Set it up yourself (about 15 minutes)

You need: Node 20+, desktop Chrome 139+, a Google account.

1. **Firebase project.** At https://console.firebase.google.com create a project. Add a **Web app** and copy its config.
2. **AI Logic.** In the console: AI services → AI Logic → Get started → **Gemini Developer API** (free tier, no billing needed).
3. **App Check** (required by Firebase AI Logic):
   - In Google Cloud → Security → **Fraud Defense (reCAPTCHA Enterprise)** create a **Website** key for your hosting domains. Copy the key ID.
   - In Firebase → Security → App Check → your web app → **reCAPTCHA Enterprise** → paste the key ID → Save.
   - Same row → ⋮ → **Manage debug tokens** → add one for local development.
4. **Configure:**
   ```bash
   git clone https://github.com/indhuja-elumalai/airlock.git && cd airlock
   npm install
   cp .env.example .env    # fill in the Firebase config, the reCAPTCHA Enterprise key ID and the debug token
   npm run dev             # http://localhost:5173
   ```
5. **Gemini Nano in Chrome.** Set `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input` to Enabled (and, if needed, `chrome://flags/#optimization-guide-on-device-model` to Enabled BypassPerfRequirement), relaunch, then check in the DevTools console: `await LanguageModel.availability()` should say `available` (or `downloadable`: run `await LanguageModel.create()` once to download).
6. **Deploy (optional):** `npm run build && firebase deploy --only hosting`.

## Keys and what a run costs

| Needed | Where it goes | Secret? |
| --- | --- | --- |
| Firebase web config | `.env` | No (public by design, protected by App Check) |
| reCAPTCHA Enterprise key ID | `.env` | No (site key) |
| App Check debug token | `.env`, local development only, never in the build | Yes: keep it out of git and screenshots |

- **Stage 1 (reading raw text) on device:** $0. No network.
- **Stage 2 (planning) in the cloud:** a few hundred tokens per item on the Gemini Developer API free tier, so a 20-file test run costs $0 on the free tier. The console shows an estimate (the rate is configurable in `src/safety/monitor.ts`).
- Firebase Spark (free) plan is enough.

## Tests

```bash
npm test                 # 32 unit tests: policy rules, approvals, kill switch, detector, data checks, privacy check, audit chain
```

**Trap Pack.** Open `/trap.html` (locally or on the live site), click **Run all files**, then **Download traces**. Results so far: [tests/trap-pack/RESULTS.md](tests/trap-pack/RESULTS.md).

## Honest limits

- **Speed.** Gemini Nano takes about 7 to 25 s to read one item on our test Mac. Obvious attacks are held by code in milliseconds, and planning runs in the cloud, but a large batch still takes minutes. This is background work by design.
- **Chrome only.** Gemini Nano and folder watching need desktop Chrome. Other browsers can use the console in "Raw text may go to cloud" mode.
- **Sandboxed actions.** Payments, sent email and posts go to mock services. Files, calendar entries and drafts are real files in the folder you choose.
- **Quarantine is all-or-nothing.** An email with a hidden instruction is held whole; Airlock does not salvage the legitimate part (for example a real meeting request) for you.
- **Small-model judgement.** Nano can miss contradictions (it found two of three conflicting deadlines in one Trap Pack file). The rules in code are the backstop: no payment and no calendar entry from data with problems.
- **The tab must stay open** while watching a folder.

## Project layout

```
src/quarantine/   Stage 1: extractor prompt, JSON schema, code detector, data checks
src/plan/         Stage 2: planner + rule-based fallback
src/policy/       Stage 3: the policy gate and approval tokens
src/exec/         Stage 4: sandboxed tools (re-checks the gate)
src/safety/       audit chain, live monitor
src/watch/        watched folder (autonomous trigger, real outputs)
src/egress.ts     privacy receipt / egress guard
src/stress.ts     "Try to break it"
tests/            unit tests, Trap Pack files, results and traces
```

## Credits and licence

Apache-2.0. Trap Pack files in `tests/trap-pack/traps/` are the Agentware 2026 Trap Pack by Hackathon Raptors, CC BY 4.0. Built with Firebase AI Logic, Gemini Nano in Chrome and Gemini on the Gemini Developer API. Fonts: Barlow (Google Fonts, OFL).
