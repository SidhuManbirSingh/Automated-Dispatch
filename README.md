# GUARDTECK DISPATCH CONSOLE

**Human-in-the-Loop (HITL) Automated Shift-Coverage & Outbound AI Voice Dispatch System** for **Guardteck Security** (British Columbia, Canada).

The platform eliminates manual shift-coverage phone tag by orchestrating automated outbound voice outreach across a **5-line North American Toll-Free SIP pool**, capturing structured `Yes` / `No` / `No Answer` guard responses, and routing tentative acceptances through a **human dispatcher approval gate** before dispatching Microsoft Teams Adaptive Cards and Outlook calendar/email confirmations.

---

## Key Engineering Highlights

- **Strict Human-in-the-Loop (HITL) Guarantee:** The conversational voice agent (**Guardteck Dispatch Bot**) has zero authority to finalize or commit schedules. It gathers tentative interest and submits candidates for explicit dispatcher sign-off.
- **Two-Part Decoupled Architecture:** Clean separation between the **Dispatcher Web Console** (`src/console/`, `src/views/console.html`) and the **Outbound AI Calling Workflow** (`src/calling/`).
- **Provider-Abstracted Dry-Run Mode:** Runs 100% locally at zero API cost (`CALLING_MODE=mock`, `NOTIFY_MODE=mock`, `AUTH_MODE=mock`) using the real MySQL `ActiveLineLease` 5-line semaphore, 1,200 ms CPS carrier pacing, and auto-cutoff timer.
- **Role-Based Access Control (RBAC) & Backdate Lock:** Supports Microsoft SSO tokens and test credentials (`ADMIN` vs. `DISPATCHER`), site-level access authorization, and automatic locking of historical/past shifts against non-admin backdating.
- **Containerized Reproducible Stack:** Single-command deployment via Docker Compose (`mysql:8.0`, Node.js 20 Fastify + Prisma ORM `app`, and `n8nio/n8n:latest`).

---

## System Architecture

```mermaid
flowchart TD
    subgraph ConsolePart ["Part 1: Dispatcher Web Console (src/console)"]
        UI["Multi-View Console UI<br/>(/, /scheduling, /schedule, /alerts, /queue)"]
        Auth["JWT Auth & RBAC<br/>(Microsoft SSO / Test Login + Past-Shift Lock)"]
        ConsoleAPI["Fastify Console REST API<br/>(Helmet, Rate Limit, Zod Validation)"]
        UI <--> Auth
        UI <--> ConsoleAPI
    end

    subgraph DataLayer ["Persistence Layer (MySQL 8.0 + Prisma ORM)"]
        DB[("MySQL 8.0<br/>automated_dispatch")]
        Prisma["Prisma Client<br/>13 Relational Models"]
        ConsoleAPI <--> Prisma
        Prisma <--> DB
    end

    subgraph CallingPart ["Part 2: Outbound AI Calling Workflow (src/calling)"]
        Wave["Async Outreach Orchestrator<br/>(Mid-Burst Cancellation & State Sync)"]
        Pool["5-Line Semaphore & CPS Pacer<br/>(ActiveLineLease + 1200ms Gap + Reaper)"]
        TelProvider["Telephony Provider<br/>(MockRetellProvider | LiveRetellProvider)"]
        Webhook["Signed Webhook Receiver<br/>(HMAC-SHA256 + DB Idempotency)"]
        M365["M365 Notification Provider<br/>(MockM365Provider | Teams + Outlook Graph)"]

        ConsoleAPI -->|"Start / Stop AI Calling"| Wave
        Wave --> Pool
        Pool --> TelProvider
        TelProvider -->|"POST /webhook/retell-call-complete"| Webhook
        Webhook --> Prisma
        ConsoleAPI -->|"On Dispatcher Approve / Override"| M365
    end

    n8n["n8n Orchestrator<br/>(Port 5678 / Webhook Routing)"] -.->|"Optional Workflow Bridge"| Webhook
```

### Part 1: Dispatcher Web Console (`src/console/`)
- **Console Hub (`/`):** Streamlined two-section operational hub displaying **Scheduling** shortcuts and the live **Outbound Lines** (`Line 01`–`Line 05`) monitor with elapsed duration and dry-run auto-cutoff countdowns.
- **Open Shifts (`/scheduling`):** Excel-style filterable and sortable table (Site dropdown covering `AAA`–`FFF`, Shift Band, Status, Search) defaulting to MVP Site `AAA`. Clicking any row, Job ID, or site name opens the **Structured Shift Outreach Modal** (`YES`, `NO`, `DIDN'T PICK UP`, `CALLING NOW & NOT YET CALLED`).
- **Weekly Site Schedule (`/schedule`):** 7-day × 24-hour coverage grid divided into **Morning** (`0700-1500`), **Evening** (`1500-2300`), and **Night** (`2300-0700`) bands, highlighting uncovered slots in red and locking historical shifts for non-admin roles.
- **Alerts View (`/alerts`):** Lists uncovered shifts (`Alert #1`–`#4`) with a green **Start AI Calling** button, a live growing **collapsible outreach tree diagram** (**Contacted** vs. **Not Yet Contacted**), and anytime **Manual Override** controls.
- **Approval Queue (`/queue`):** Pending dispatcher sign-off cards with transcript inspection and a live audit table of dispatched **Teams Adaptive Card** and **Outlook Calendar/Email** confirmation payloads.

### Part 2: Outbound AI Calling Workflow (`src/calling/`)
- **5-Line Semaphore & Carrier Pacing (`line-pool.service.ts`):** Enforces a maximum of 5 concurrent outbound channels in MySQL (`ActiveLineLease`) and a 1,200 ms leaky-bucket inter-call gap (<= 0.83 CPS, safely under Twilio's 1.0 CPS limit).
- **Automated Line Reaper & Dry-Run Auto-Cutoff:** A 5-second background interval reaps expired leases (`MOCK_CALL_MAX_DURATION_SEC=12` in mock mode; `MAX_CALL_DURATION_MINUTES=6` in live mode) so timed-out calls automatically transition to `NO_ANSWER` and free their line.
- **Mid-Burst Slot Cancellation (`outreach.workflow.ts`):** When a guard tentatively accepts (`TENTATIVE_ACCEPT`) or a dispatcher manually assigns the shift, remaining queued/ringing calls for that shift are cancelled immediately.
- **Signed Webhook Ingestion (`webhook.routes.ts`):** Validates `X-Retell-Signature` via HMAC-SHA256 (`crypto.timingSafeEqual`) and enforces database-backed idempotency (`already_processed` on duplicate delivery).

---

## Authentication, RBAC & Historical Shift Protection

| Account / Mode | Role | Site Access (`MVP_ALLOW_ALL_SITES=true`) | Historical / Past Shifts |
| :--- | :--- | :--- | :--- |
| **Microsoft SSO** (`/login`) | Configurable (`ADMIN` / `DISPATCHER`) | All sites in MVP; scoped via `DispatcherAccess` in production | Based on role |
| `admin` / `admin` (Test) | `ADMIN` | Full access | **Allowed** (can modify/backdate past shifts & reset demo) |
| `dispatcher` / `dispatcher` (Test) | `DISPATCHER` | Full access | **Locked** (`403 PAST_SHIFT_ADMIN_ONLY`) |

---

## Quick Start (Docker Compose)

### Prerequisites
- **Docker Desktop** (recommended) — or **Node.js 20+** and **MySQL 8.0+** for local execution.

### 1. Start the Stack
```powershell
docker compose up -d --build
```

Verify all three containers are running and healthy:
```powershell
docker compose ps
docker compose logs -f app
```

| Service | Container Name | Port | Purpose |
| :--- | :--- | :--- | :--- |
| **Console & Calling App** | `guardteck_dispatch_app` | `3000` | Fastify API, Prisma ORM, Console UI (`http://localhost:3000`) |
| **MySQL 8.0** | `guardteck_dispatch_mysql` | `3306` | Primary relational store (`automated_dispatch`) |
| **n8n Orchestrator** | `guardteck_dispatch_n8n` | `5678` | Workflow automation UI (`http://localhost:5678`) |

### 2. Dry-Run End-to-End Walkthrough
1. Open **`http://localhost:3000`** and sign in with `admin` / `admin` (or `dispatcher` / `dispatcher` to verify the past-shift backdate lock).
2. On the **Console (`/`)**, review the **Scheduling** hub and live **Outbound Lines (`Line 01`–`Line 05`)** table.
3. Click **Open Shifts (`/scheduling`)**:
   - The **Site** filter dropdown lists all 6 reference sites (`AAA`–`FFF`) and defaults to **`AAA`** (**Vancouver Harbour Terminal, Gate B**), seeded with **30 trained guards** and **4 uncovered open shifts** across a 56-slot weekly schedule.
   - Click any shift row, Job ID, or site link to open the **Structured Shift Outreach Modal**, then click the green **Start AI Calling** button.
   - Watch **Outbound Lines** occupy and auto-cut back to `Idle`, while the outreach breakdown populates **YES**, **NO**, and **DIDN'T PICK UP** sections.
   - Click **Approve & Send Email** on a `YES` candidate to assign the shift, remove it from **Open Shifts** and active **Alerts**, and inspect the generated **Teams Adaptive Card** and **Outlook Calendar/Email** dry-run payloads on **`/queue`**.
4. Use **Reset Demo** in the header (available to `ADMIN`) at any time to restore the clean initial dataset.

### Local Development (Without Docker)
```powershell
Copy-Item .env.example .env
npm install
npx prisma generate
npm run build
npm run dev
```

---

## Database Schema (`prisma/schema.prisma`)

The MySQL 8.0 schema (`prisma/schema.prisma` and `prisma/init.sql`) defines **13 relational models**:

| Model | Purpose |
| :--- | :--- |
| `Site` | Security sites (`AAA`–`FFF`) with region and color-coded badge metadata |
| `Person` | Security officer roster (9-digit `externalId`, E.164 phone, reliability score, DNC compliance flags) |
| `PersonSiteTraining` | Many-to-many mapping of guards trained per site |
| `EligibilityCode` / `PersonEligibility` | Normalized certifications (`ST`, `OFA1`, `OFA2`) per guard |
| `Shift` | Weekly scheduled shifts (`shiftBand`: `MORNING`, `EVENING`, `NIGHT`; `slotIndex`; `assignedPersonId`) |
| `SiteAlert` | Uncovered/call-off shift alerts tracking AI outreach lifecycle (`OPEN`, `AI_CALLING`, `AWAITING_CONFIRMATION`, `RESOLVED`) |
| `CallLog` | Outbound AI and manual call logs, transcripts, summaries, outcomes, and duration/cost metadata |
| `ApprovalQueue` | Human-in-the-loop sign-off queue linking `CallLog`, `Shift`, and `Person` |
| `ShiftAssignment` | Confirmed guard assignments tied to an approved queue entry |
| `ActiveLineLease` | Distributed MySQL lease table enforcing the 5-line concurrent call ceiling |
| `NotificationLog` | Audit log for Teams Adaptive Card, Outlook Calendar Event, and Outlook Email dispatches (`MOCK` / `LIVE`) |
| `DispatcherAccess` | Role (`ADMIN` / `DISPATCHER`) and per-site authorization policy records |

---

## REST API & Webhook Reference

### Health & Auth
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health`, `/health/liveness`, `/health/readiness` | Public | Liveness & MySQL/mode readiness probes |
| `POST` | `/api/v1/auth/sso` | Public | Issue JWT for Microsoft SSO identity |
| `POST` | `/api/v1/auth/login` | Public | Issue JWT for test credentials (`admin`/`admin`, `dispatcher`/`dispatcher`) |
| `GET` | `/api/v1/auth/me` | Bearer | Current authenticated user & runtime mode flags |

### Sites, Schedule & Open Shifts
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/sites` | Bearer | List sites with guard counts, open alerts, and authorization flag |
| `GET` | `/api/v1/sites/:siteCode/access` | Bearer | Verify dispatcher authorization for a site |
| `GET` | `/api/v1/sites/:siteCode/schedule` | Bearer | 7-day × 3-band weekly schedule grid and site guard roster |
| `GET` | `/api/v1/open-shifts` | Bearer | Filterable open shifts (`?site=AAA&band=...&status=...`) with outreach counts |
| `GET` | `/api/v1/shifts/:shiftId/outreach` | Bearer | Structured `yesSection`, `noSection`, `didntPickSection`, `callingNowSection`, `notYetCalledSection` |
| `POST` | `/api/v1/shifts/:shiftId/start-ai` | Bearer | Start AI outreach wave directly from an open shift |
| `POST` | `/api/v1/shifts/:shiftId/call-off` | Bearer | Mark an assigned shift uncovered and create a `SiteAlert` |
| `POST` | `/api/v1/shifts/:shiftId/assign` | Bearer | Manual dispatcher assignment with M365 notification handoff |
| `POST` | `/api/v1/shifts/:shiftId/hours` | Bearer | Update shift date/window (`HHMM`) |

### Alerts, Approvals, Lines & Webhooks
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/sites/:siteCode/alerts` | Bearer | Active/resolved alerts and collapsible outreach trees |
| `POST` | `/api/v1/alerts/:alertId/start-ai` / `stop-ai` | Bearer | Start or stop outbound AI calling for an alert |
| `POST` | `/api/v1/alerts/:alertId/manual-call` | Bearer | Log a manual dispatcher phone call (with optional auto-confirm) |
| `POST` | `/api/v1/alerts/:alertId/manual-assign` | Bearer | Manual dispatcher override assignment |
| `GET` | `/api/v1/approvals` | Bearer | Approval queue records with transcripts |
| `POST` | `/api/v1/approvals/action` | Bearer | `APPROVE`, `REJECT`, or `DECLINE` tentative coverage |
| `GET` | `/api/v1/lines` | Bearer | Live 5-line pool status and auto-cutoff countdowns |
| `GET` | `/api/v1/notifications` | Bearer | Recent Teams and Outlook confirmation payloads |
| `POST` | `/api/v1/guards/:id/toggle-dnc` | Bearer | Toggle Do-Not-Call compliance status |
| `POST` | `/api/v1/admin/reset-mvp-demo` | `ADMIN` | Reset sandbox MySQL dataset to clean MVP state |
| `POST` | `/webhook/retell-call-complete` | HMAC-SHA256 | Idempotent Retell AI call completion webhook |

---

## Configuration & Mode Switches

See [`.env.example`](.env.example), [`CREDENTIALS_AND_APIS.md`](CREDENTIALS_AND_APIS.md), and [`DOCKER_SETUP_GUIDE.md`](DOCKER_SETUP_GUIDE.md) for full credential setup.

| Variable | Default (Dry Run) | Live Production Value |
| :--- | :--- | :--- |
| `CALLING_MODE` | `mock` | `live` (Retell AI + Twilio SIP `us-west-2`) |
| `NOTIFY_MODE` | `mock` | `live` (Teams Webhook + Microsoft Graph API) |
| `AUTH_MODE` | `mock` | `entra` (Microsoft Entra ID SSO) |
| `MVP_ALLOW_ALL_SITES` | `true` | `false` (enforce `DispatcherAccess` per site) |
| `MOCK_CALL_STEP_MS` / `MOCK_CALL_MAX_DURATION_SEC` | `4000` / `12` | Ignored when `CALLING_MODE=live` |
| `MAX_CONCURRENT_CALLS` / `CALL_PACING_MS` | `5` / `1200` | `5` / `1200` |
| `DAILY_COST_CEILING_USD` | `25.00` | `25.00` |

---

## Repository Structure

```text
automated-dispatch/
├── docs/
│   ├── 01_system_architecture.md       # Event-driven architecture, 5-line semaphore, cost model
│   ├── 02_telephony_voice_spec.md      # Guardteck Dispatch Bot prompt, AMD, Twilio us-west-2 SIP
│   ├── 03_data_models_and_schemas.md   # Data models, Retell webhook, Adaptive Card, MS Graph schemas
│   └── 04_implementation_roadmap.md    # 6-phase engineering plan (Inception to Production Go-Live)
├── n8n/
│   └── guardteck_dispatch_webhook_workflow.json
├── prisma/
│   ├── schema.prisma                   # MySQL 8 Prisma schema (13 models)
│   ├── init.sql                        # Native MySQL 8 DDL initialization script
│   └── seed.ts                         # Standalone Prisma seed runner
├── src/
│   ├── calling/
│   │   ├── providers/
│   │   │   ├── m365.provider.ts        # Teams Adaptive Card & Outlook Event/Email provider
│   │   │   └── telephony.provider.ts   # MockRetellProvider / LiveRetellProvider + HMAC verification
│   │   ├── line-pool.service.ts        # 5-line MySQL ActiveLineLease pool, CPS pacer & reaper
│   │   ├── outreach.workflow.ts        # Async outreach wave, mid-burst cancellation, webhook processor
│   │   └── webhook.routes.ts           # Signed /webhook/retell-call-complete route
│   ├── config/index.ts                 # Zod-validated environment configuration
│   ├── console/
│   │   ├── auth.service.ts             # JWT token issuer/verifier, site access & past-shift RBAC
│   │   ├── console.routes.ts           # Authenticated REST API for schedule, open shifts, alerts, approvals
│   │   └── ui.routes.ts                # Multi-view console HTML route bindings
│   ├── lib/
│   │   ├── logger.ts                   # Structured Pino logger
│   │   ├── prisma.ts                   # Prisma client singleton & DB status/outcome helpers
│   │   └── seed-db.ts                  # Idempotent schema bootstrap & 1-site / 30-guard MVP seed
│   ├── routes/health.routes.ts         # /health, /health/liveness, /health/readiness
│   ├── schemas/                        # Zod request/webhook validation schemas
│   ├── views/
│   │   ├── console.html                # Single-site dispatcher console UI
│   │   └── console.html.ts             # HTML loader
│   ├── app.ts                          # Fastify factory (@fastify/helmet, rate-limit, cors, routes)
│   └── index.ts                        # Server bootstrap, DB seed, reaper start, graceful shutdown
├── CREDENTIALS_AND_APIS.md
├── DOCKER_SETUP_GUIDE.md
├── Dockerfile
├── docker-compose.yml
├── package.json
├── run.bat
└── tsconfig.json
```

---

## Technology Stack

- **Runtime & API:** Node.js 20 LTS, TypeScript 5, Fastify 4, `@fastify/helmet`, `@fastify/rate-limit`, `@fastify/cors`, Zod, Pino
- **Database & ORM:** MySQL 8.0, Prisma ORM 5
- **Telephony & Voice AI:** Retell AI, Twilio Elastic SIP Trunking (`us-west-2` NA-West Toll-Free Pool), Deepgram Nova-2, Cartesia Sonic
- **Microsoft 365 & Orchestration:** Microsoft Entra ID, Microsoft Teams Adaptive Cards v1.5, Microsoft Graph SDK, n8n, Docker Compose

---

## Phased Roadmap Status

| Phase | Milestone | Status |
| :--- | :--- | :--- |
| **Phase 1** | Architectural Blueprint & Tooling Scaffolding | **Completed** |
| **Phase 2** | Local Docker Sandbox, MySQL 8 Persistence & 1-Site / 30-Guard Dry-Run MVP | **Completed** |
| **Phase 3** | Live Voice Agent (Retell AI) & Twilio SIP (`us-west-2` Toll-Free) Pilot | Planned |
| **Phase 4** | Live Microsoft Teams Adaptive Cards & Outlook Graph Integration | Planned |
| **Phase 5** | High-Concurrency 5-Line Surge & `$25/day` Cost Circuit Breaker | Planned |
| **Phase 6** | Production Hardening, Observability & Dispatcher UAT | Planned |
