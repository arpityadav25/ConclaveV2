# Conclave

## What Conclave does

Conclave helps you turn a rough idea into a well-checked plan using a team of AI specialists — all inside a private, browser-based workspace.

1. **Chat through your idea**: Talk with the **Orchestrator** (your lead coordinator), who asks a few short questions at a time to understand what you want to build or write.
2. **Approve the requirements**: Review and edit the drafted requirements. Nothing is locked in until you approve it yourself.
3. **Run a team review**: Your specialist agents (for example, an architect, critic, or analyst — each using whatever AI model you pick) take turns reviewing the requirements, proposing improvements, challenging weak spots, and checking each other's work across rounds.
4. **Export the final plan**: Once the review wraps up, download a finished software plan or written document as Word (`.docx`), PDF (`.pdf`), plain text (`.txt`), Markdown (`.md`), or JSON (`.json`).

Your projects, chats, files, and API keys stay in your own browser (IndexedDB). A small stateless Express server serves the app, exposes `GET /healthz`, and safely forwards requests to allowlisted AI providers via `POST /api/forward`.

## Features

- **Orchestrator Chat & Guided Requirements Interview**: The Orchestrator interviews you in chat (at most 3 short, numbered questions per turn) across the app's requirement sections and tracks missing or unconfirmed items. A per-project **Draft permission** setting controls draft proposals in chat:
  - **Off**: Never proposes drafts in chat; use **Generate draft** in the Requirements tab.
  - **Ask me each time** (default): Shows a **Create draft** / **Not now** card when the Orchestrator signals readiness.
  - **Allowed**: Automatically creates one draft when ready (still requires your approval).
- **Requirements & User-Only Approval**: Requirements are versioned, drafts show who wrote them (`Orchestrator` or `you`), model-generated drafts never pre-confirm Final Output, and only an explicit user click in the Requirements tab can approve a version. Approved requirements stay locked while a team review is running or paused and unlock automatically as soon as the review ends or is reset.
- **Team Review**:
  - **Depth presets**: **Quick** (2–3 rounds, no token cap, legacy exit rules), **Standard** (3–5 rounds, 200,000 token cap, cross-review + sign-off + stricter early exit), and **Deep** (4–8 rounds, 500,000 token cap, cross-review + sign-off + stricter early exit). Hard round limit is 10.
  - **Cross-review & sign-off**: Active in Standard and Deep depths (skipped in Quick). Agents review each other's same-round points without repeating their first-pass points verbatim.
  - **Stricter early exit & token budget cap**: Standard and Deep block early exit while concerns, open questions, or conflicted approvals remain, and enforce the run's token budget cap.
- **Model Failover**: Per-agent fallback lists and an **All models** backup option handle rate limits, quotas, and transient failures with cooldown tracking and swap history.
- **Final Output Modes & Downloads**: Choose **Software build** (`software_build`) or **Written or document deliverable** (`document`). Download as **Word (`.docx`)**, **PDF (`.pdf`)**, or **Plain text (`.txt`)**, plus **Markdown (`.md`)** and **JSON (`.json`)** under **More formats**.
- **Backup Export / Import**: Export your workspace as JSON (backup format version 5; imports v1–v5). Binary attachments up to 5 MB per file (25 MB total) are embedded; larger files are listed as excluded.

## How Team Reviews Work

1. **Rounds**: Specialist agents run sequentially in configured order against the approved requirements and current shared ledger.
2. **Cross-review & Sign-off** (Standard and Deep only): When at least two agents produce valid turns, agents review each other's same-round points and record a sign-off verdict (`approve` or `object`).
3. **Orchestrator Update & Safety Nets**: After each round, the Orchestrator updates the ledger and rolling summary. Deterministic code checks then enforce:
   - **Concrete objection resolution**: An open objection can only be marked `resolved` if its author withdrew or revised it, or if a concrete accepted/revised proposal (`P-xxx`) or active decision (`D-xxx`) is cited or resolved in the same round.
   - **Clean target links**: Requirement-level (`"requirements"`), non-existent, and self-authored same-round proposal targets are cleared — including on missed objections recovered by the coverage safety net.
   - **Honest consensus**: Authors cannot endorse their own proposals to trigger auto-acceptance, and consensus proposals plus missed objections are both noted in the round summary.
   - **Sign-off consistency**: Approving during cross-review while still holding an open or maintained objection is flagged and blocks early exit.
4. **Exit Conditions**: At the end of each round, code checks exit rules in order and ends the run with one of:
   - `deadlock` — The same agent repeats the same open objection unchanged at least twice after another agent has responded.
   - `early_exit` — Reached minimum rounds with no invalid turn, no new medium/high/critical objection, and (in Standard/Deep) zero open concerns/questions, no new open proposals awaiting response, and unconflicted `approve` sign-offs from all valid agents.
   - `cap_reached` — Hit the configured maximum rounds.
   - `budget_reached` — Hit the run's token budget cap.
   - `stopped_by_user` — Manually stopped by the user.

## Data and Privacy

- **Browser-local storage**: Projects, chats, requirements, files, ledger items, rounds, model swaps, final outputs, team presets, and settings are stored in IndexedDB (`AgentCouncilDB`, schema v9).
- **API keys & server requests**: Provider API keys are stored locally in IndexedDB and are never written to server storage or server logs. Requests to hosted providers are forwarded through `POST /api/forward` to allowlisted HTTPS hosts; local models (`localhost` / `127.0.0.1`, e.g. Ollama) are called directly from your browser. `ACCESS_TOKEN` is never persisted in IndexedDB, `localStorage`, or exported backups.
- **Backups**: Because data lives in your browser, export a backup regularly from **Settings → Backup & restore**. Including saved API keys in a backup writes them as **unencrypted plaintext** (unchecked by default).

## Quick Start & Scripts

Requires **Node.js 22.13+** (or 24+; matches `render.yaml` `NODE_VERSION: "22"` and `pdfjs-dist`).

```bash
npm install
cp .env.example .env   # set ACCESS_TOKEN
npm run dev            # http://localhost:3000
```

Available scripts in `package.json`:

- `npm run dev` — Run Express with Vite middleware on port `3000`.
- `npm test` — Run all `*.test.ts` files via `tsx --test` (Node built-in test runner).
- `npm run lint` — Type-check with TypeScript (`tsc --noEmit`).
- `npm run build` — Build the React client into `dist/`.
- `npm start` — Run the production server (`NODE_ENV=production tsx server/index.ts`).
- `npm run smoke` — Build, start `server/index.ts` in production mode on a free ephemeral port (no API keys required), verify HTTP `200` on `/healthz` (`{ "ok": true }`) and `/` (`<!doctype html`), stop the server cleanly, and exit non-zero on failure.

## Deploying to Render

Configuration matches `render.yaml`:

- **Runtime**: `node` (`plan: free`)
- **Build Command**: `npm ci && npm run build`
- **Start Command**: `npm start`
- **Health Check Path**: `/healthz`
- **Environment variables**:
  - `NODE_ENV` = `production`
  - `NODE_VERSION` = `22`
  - `ACCESS_TOKEN` — Required. Strong random secret used by the unlock screen and `/api/*` routes.
  - `SESSION_SECRET` — Optional. Independent HMAC secret for signing the `conclave_session` cookie (derived from `ACCESS_TOKEN` when unset).
  - `ALLOWED_HOSTS` — Optional. Comma-separated extra HTTPS provider hostnames allowed by `POST /api/forward`.

**Unlocking**: When you open the app, enter `ACCESS_TOKEN` on the **Unlock workspace** screen. By default it sets a 30-day signed `HttpOnly` cookie so you stay unlocked across reloads.

## Project Structure

- `client/src/engine/` — Collaboration engine (`runner.ts`, `depth.ts`, `exit.ts`, `ledger.ts`, `failover.ts`, `finalOutput*.ts`, `untrusted.ts`, `validation.ts`, `prompts.ts`).
- `client/src/orchestrator/` — Orchestrator chat, guided interview rules, draft permission and `READY_TO_DRAFT` handling, requirements validation/versioning, context builder, local file extraction (`pdfjs-dist`, `mammoth`), and chat retention.
- `client/src/db/` — Versioned Dexie schema (`AgentCouncilDB`, v9), centralized project-scoped setting key prefixes, and backup export/import.
- `client/src/pages/` — Top-level views (`AgentsPage`, `OrchestratorChatPage`, `RequirementsPage`, `CollaborationPage`, `ModelsPage`, `TagsPage`, `SettingsPage`).
- `client/src/providers/` — Unified `callModel()` gateway, provider adapters, model status/cooldown tracking, and error normalization.
- `server/` — Stateless Express server (`index.ts`), session/token auth (`auth.ts`), SSRF-safe HTTPS forwarder (`forward.ts`), and CSP/security helpers (`security.ts`).

## Known Limitations

- Orchestrator Chat answers reach specialist agents only through approved requirements.
- **Start review** begins a fresh review; continuing a review across requirement versions is not implemented yet.
- There are no automated end-to-end tests against live model providers.
