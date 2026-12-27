# Conclave

## What Conclave does

Conclave helps you turn a rough idea into a well-checked plan using a team of AI specialists — all inside a private, browser-based workspace.

1. **Chat through your idea**: Talk with the **Orchestrator** (your lead coordinator), who asks a few short questions at a time to understand what you want to build or write.
2. **Approve the requirements**: Review and edit the drafted requirements. Nothing is locked in until you approve it yourself.
3. **Run a team review**: Your specialist agents (for example, an architect, critic, or analyst — each using whatever AI model you pick) take turns reviewing the requirements, proposing improvements, challenging weak spots, and checking each other's work across rounds.
4. **Export the final plan**: Once the review wraps up, download a finished software plan or written document as Word (`.docx`), PDF (`.pdf`), plain text (`.txt`), Markdown (`.md`), or JSON (`.json`).

Your projects, chats, files, and API keys stay in your own browser (IndexedDB). A small stateless Express server serves the app, exposes `GET /healthz`, safely forwards AI requests via `POST /api/forward`, and proxies grounded web lookups via `POST /api/research`.

## Features

- **Orchestrator Chat & Guided Requirements Interview**: The Orchestrator interviews you in chat (at most 3 short, numbered questions per turn) across the app's requirement sections and tracks missing or unconfirmed items. A per-project **Draft permission** setting controls draft proposals in chat:
  - **Off**: Never proposes drafts in chat; use **Generate draft** in the Requirements tab.
  - **Ask me each time** (default): Shows a **Create draft** / **Not now** card when the Orchestrator signals readiness.
  - **Allowed**: Automatically creates one draft when ready (still requires your approval).
- **Requirements & User-Only Approval**: Requirements are versioned, drafts show who wrote them (`Orchestrator` or `you`), model-generated drafts never pre-confirm Final Output, and only an explicit user click in the Requirements tab can approve a version. Approved requirements stay locked while a team review is running or paused and unlock automatically as soon as the review ends or is reset.
- **Team Presets & Role Library**: Ships with **10 built-in team presets** (`AI & data product`, `Business analysis`, `Content & growth`, `Financial & pricing`, `Full-stack build`, `Research`, `Security & compliance`, `Software architecture`, `Startup & launch`, and `Video script`) and **35 specialist role tags**, plus a **Suggest team** helper (`SuggestTeamPanel`) that recommends roles for your project.
- **Team Review**:
  - **Depth presets**:
    - **Quick** — 2–3 rounds, no token cap, soft min-rounds, legacy exit rules (cross-review, stall rulings, focused passes, and auto claims audit disabled).
    - **Standard** — 3–5 rounds, 200,000 token cap, soft min-rounds, cross-review + sign-off, stall rulings, focused passes (`coverage` required), coverage gate, stricter early exit, and auto claims audit.
    - **Deep** — 4–8 rounds, 500,000 token cap, strict min-rounds, cross-review + sign-off, stall rulings, focused passes (`coverage` + `premises` required), coverage gate, stricter early exit, and auto claims audit.
    - Hard round limit is 10 (extended runs up to 20).
  - **Focused quality passes**: Four structured review lenses — `coverage`, `premises`, `claims`, and `consistency`. In Standard and Deep, `claims` is automatically added for factual/research-heavy briefs (and `consistency` can be auto-added for briefs with numeric/alignment cues).
  - **Cross-review & sign-off**: Active in Standard and Deep depths (skipped in Quick). Agents review each other's same-round points without repeating their first-pass points verbatim.
  - **Stricter early exit & token budget cap**: Standard and Deep block early exit while concerns, open questions, or conflicted approvals remain, and enforce the run's token budget cap.
  - **Live Progress & Inspection**: Includes a real-time **Progress ticker**, **Preview next turn** modal, and dedicated tabs for **Discussion**, **Decisions & notes**, **Summary**, **Sources**, **Model swaps**, and **Final plan**.
- **Grounded Web Research & Safe Page Fetch**: Optional per-project web research for team reviews and claims audits via the SSRF-protected server proxy (`POST /api/research`, `GET /api/research/status`).
  - Supports configurable per-run/per-round caps (default 6/run up to 25, 3/round), role access modes (`tagged` research roles by default or `all`), and per-agent overrides (`role_default`, `allow`, `deny`).
  - Backend priority in `auto` mode: server environment keys (**Tavily**, **Brave**, **Serper**, **Google Custom Search**) → browser Vault key → public **Wikipedia** fallback (**DuckDuckGo** instant lookup is also selectable).
  - Collected HTTPS sources are deduplicated, attributed by agent/round, and filterable in the **Sources** tab.
- **User Decisions & Escalations**: A **Decisions needed** panel lets you explicitly approve or reject requirement-change proposals and resolve escalated objections or open issues. Orchestrator stall rulings are enabled in Standard and Deep.
- **Project Memory**: Maintains a compact, editable per-project brief (up to 400 words) persisted across runs and supplied to future reviews as clearly labeled non-binding prior-run context.
- **Model Failover**: Per-agent fallback lists and an **All models** backup option handle rate limits, quotas, and transient failures with cooldown tracking and swap history.
- **Final Output Modes, Automated Checks & Claims Audit**:
  - Choose **Software build** (`software_build`) or **Written or document deliverable** (`document`).
  - **Automated deliverable checks**: Word/length target checks, section-budget checks (with targeted expansion for short sections/paragraphs), spoken-length estimates for spoken deliverables, hedging checks, and requirement-part tracing.
  - **Claims audit & softening**: Scans the final deliverable for factual/quantitative claims, flags unsupported or risky statements (optionally checked against live web research), and supports one-click softening of flagged claims.
  - Download as **Word (`.docx`)**, **PDF (`.pdf`)**, or **Plain text (`.txt`)**, plus **Markdown (`.md`)** and **JSON (`.json`)** under **More formats**.
- **Practice Mode (Test Mode)**: Run simulated collaboration scenarios (`early_exit`, `open_items`, `deadlock`, `cap`, `failover`, `all_exhausted`, `orchestrator_failover`) and stand-in research sources without consuming live API credits.
- **Appearance & Themes**: Customize `System`/`Dark`/`Light` theme modes, **12 coordinated color schemes**, **8 icon styles** (`Classic`, `Minimal`, `Solid`, `Duotone`, `Comic`, `Sci-Fi`, `Sketch`, `Retro`), **3 glass finishes** (`Frosted`, `Clear`, `Solid`), animated canvas backgrounds with intensity/speed controls, subtle film grain, cursor glow, and interactive 3D card tilt.
- **Backup Export / Import**: Export your workspace as JSON (backup format version 5; imports v1–v5). Binary attachments up to 5 MB per file (25 MB total) are embedded; larger files are listed as excluded.

## How Team Reviews Work

1. **Rounds**: Specialist agents run sequentially in configured order against the approved requirements, optional prior-run project memory, and current shared ledger (requesting grounded web lookups when enabled).
2. **Cross-review & Sign-off** (Standard and Deep only): When at least two agents produce valid turns, agents review each other's same-round points and record a sign-off verdict (`approve` or `object`).
3. **Orchestrator Update & Safety Nets**: After each round, the Orchestrator updates the ledger, rolling summary, and (in Standard/Deep) stall rulings. Deterministic code checks then enforce:
   - **Concrete objection resolution**: An open objection can only be marked `resolved` if its author withdrew or revised it, or if a concrete accepted/revised proposal (`P-xxx`) or active decision (`D-xxx`) is cited or resolved in the same round.
   - **Clean target links**: Requirement-level (`"requirements"`), non-existent, and self-authored same-round proposal targets are cleared — including on missed objections recovered by the coverage safety net.
   - **Honest consensus**: Authors cannot endorse their own proposals to trigger auto-acceptance, and consensus proposals plus missed objections are both noted in the round summary.
   - **Sign-off consistency**: Approving during cross-review while still holding an open or maintained objection is flagged and blocks early exit.
   - **Required focused passes**: In Standard/Deep, required lenses (`coverage`, plus `premises` in Deep and auto-detected `claims`/`consistency` when triggered) must complete before early exit is allowed.
4. **Exit Conditions**: At the end of each round, code checks exit rules in order and ends the run with one of:
   - `deadlock` — The same agent repeats the same open objection unchanged at least twice after another agent has responded.
   - `early_exit` — Reached minimum rounds with no invalid turn, no new medium/high/critical objection, and (in Standard/Deep) zero open concerns/questions, no new open proposals awaiting response, satisfied required lenses, and unconflicted `approve` sign-offs from all valid agents.
   - `cap_reached` — Hit the configured maximum rounds.
   - `budget_reached` — Hit the run's token budget cap.
   - `stopped_by_user` — Manually stopped by the user.
5. **Final Output & Post-Checks**: Generates the deliverable in the selected mode, runs automated length/section/hedging/traceability checks, and (in Standard/Deep) runs the post-deliverable claims audit and updates Project Memory.

## Data and Privacy

- **Browser-local storage**: Projects, chats, requirements, files, ledger items, rounds, model swaps, final outputs, team presets, project memory (`project_memory_*`), research provider preferences, and settings are stored in IndexedDB (`AgentCouncilDB`, schema v9).
- **API keys & server requests**: Provider and optional search API keys are stored locally in IndexedDB and are never written to server storage or server logs. Requests to hosted AI providers go through `POST /api/forward` to allowlisted HTTPS hosts; local models (`localhost` / `127.0.0.1`, e.g. Ollama) are called directly from your browser. Optional web research lookups go through `POST /api/research` with DNS pinning, private/loopback IP blocking, HTTPS-only enforcement, redirect validation, and response size caps. `ACCESS_TOKEN` is never persisted in IndexedDB, `localStorage`, or exported backups.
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
  > **Note on `npm ci` & `package-lock.json`**: Because Render runs `npm ci`, any `package-lock.json` committed in your repository must stay in sync with `package.json`. If a deploy fails with `npm error code EUSAGE` / `Missing: ... from lock file` after dependencies are added or updated, run `npm install` locally and commit/push the updated `package-lock.json` (or update your Render **Build Command** to `npm install && npm run build`).
- **Start Command**: `npm start`
- **Health Check Path**: `/healthz`
- **Environment variables** (see `.env.example`):
  - `NODE_ENV` = `production`
  - `NODE_VERSION` = `22`
  - `ACCESS_TOKEN` — Required. Strong random secret used by the unlock screen and `/api/*` routes.
  - `SESSION_SECRET` — Optional. Independent HMAC secret for signing the `conclave_session` cookie (derived from `ACCESS_TOKEN` when unset).
  - `ALLOWED_HOSTS` — Optional. Comma-separated extra HTTPS provider hostnames allowed by `POST /api/forward`.
  - `TAVILY_API_KEY`, `BRAVE_API_KEY`, `SERPER_API_KEY`, `GOOGLE_CSE_API_KEY`, `GOOGLE_CSE_ID` — Optional. Server-side search API credentials for `POST /api/research` (when unset, Conclave uses a saved browser Vault key or falls back to public Wikipedia; DuckDuckGo instant lookup is also selectable).
  - `DISABLE_HMR` — Optional. Set to `true` to disable Vite HMR/WebSocket in middleware dev mode.

**Server endpoints**:

- `GET /healthz` — Health check (`{ "ok": true }`).
- `GET /api/auth/session`, `POST /api/auth/login`, `POST /api/auth/logout` — Signed `HttpOnly` session cookie and Bearer token authentication.
- `POST /api/forward` — SSRF-safe HTTPS forwarder for allowlisted AI providers (5 MB request body limit).
- `GET /api/research/status`, `POST /api/research` — Configured search backend status and SSRF-safe web search / page fetch proxy.

**Unlocking**: When you open the app, enter `ACCESS_TOKEN` on the **Unlock workspace** screen. By default it sets a 30-day signed `HttpOnly` cookie so you stay unlocked across reloads.

## Project Structure

- `client/seed/` — Default Orchestrator/agent rules, **10 team presets** (`presets/`), and **35 specialist role tags** (`tags/`).
- `client/src/engine/` — Collaboration engine (`runner.ts`, `depth.ts`, `exit.ts`, `ledger.ts`, `failover.ts`, `focusedPass.ts`, `claimsScan.ts`, `claimsAudit.ts`, `deliverableChecks.ts`, `research.ts`, `projectMemory.ts`, `userDecisions.ts`, `finalOutput*.ts`, `progress.ts`, `projectTokens.ts`, `runFixture.ts`, `untrusted.ts`, `validation.ts`, `prompts.ts`).
- `client/src/orchestrator/` — Orchestrator chat, guided interview rules, draft permission and `READY_TO_DRAFT` handling, requirements validation/versioning, context builder, local file extraction (`pdfjs-dist`, `mammoth`), and chat retention.
- `client/src/db/` — Versioned Dexie schema (`AgentCouncilDB`, v9), centralized project-scoped setting key prefixes, and backup export/import.
- `client/src/pages/` — Top-level views (`AgentsPage`, `OrchestratorChatPage`, `RequirementsPage`, `CollaborationPage`, `ModelsPage`, `TagsPage`, `AppearancePage`, `SettingsPage`) and collaboration sub-tabs (`collaboration/` including `SourcesTab`, `DecisionsNeededPanel`, `ProgressTicker`, `PreviewNextTurnModal`, `FinalOutputTab`, `LedgerTab`, `RollingSummaryTab`, `ModelSwapsTab`, `AgentDiscussionTab`).
- `client/src/components/` — Shared UI components (`BrandMark`, `TiltCard`, `icons`, `Sidebar`, `AnimatedBackdrop`, `UnlockScreen`, modals, and loading states).
- `client/src/providers/` — Unified `callModel()` gateway, provider adapters, model status/cooldown tracking, and error normalization.
- `server/` — Stateless Express server (`index.ts`), session/token auth (`auth.ts`), SSRF-safe HTTPS forwarder (`forward.ts`), SSRF-safe web research & page fetch proxy (`research.ts`), and CSP/security helpers (`security.ts`).

## Known Limitations

- Orchestrator Chat answers reach specialist agents only through approved requirements.
- **Start review** begins a fresh review; continuing a review across requirement versions is not implemented yet.
- There are no automated end-to-end tests against live model providers.
