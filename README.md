# GUARDTECK DISPATCH CONSOLE

Automated Shift-Coverage Dispatch Console & Outbound AI Calling Workflow for **Guardteck Security** (BC, Canada).

---

## Architecture (Clean Two-Part Separation)

1. **Dispatcher Web Console (`src/console/` & `src/views/console.html`)**:
   - Microsoft SSO token authentication + `admin`/`admin` (Admin) and `dispatcher`/`dispatcher` (Dispatcher) test credentials.
   - Role-based site access check (`/site`) and past-shift backdate authorization (`ADMIN` only).
   - **Weekly Site Schedule (`/schedule`)**: 7-day × 24-hour grid split into **Morning** (`0700-1500`), **Evening** (`1500-2300`), and **Night** (`2300-0700`) bands with uncovered slots highlighted in red.
   - **Alerts View (`/alerts`)**: Clickable alerts for uncovered shifts with a green **Start AI Calling** button, a live growing **collapsible outreach tree** (Contacted vs. Not Yet Contacted guards), and anytime **Manual Call / Manual Override**.
   - **Approval Queue (`/queue`)**: Human-in-the-loop review queue + dry-run **Teams & Outlook** confirmation notification audit log.

2. **Outbound AI Calling Workflow (`src/calling/`)**:
   - Provider-abstracted **Dry-Run / Mock Mode** (`CALLING_MODE=mock`, `NOTIFY_MODE=mock`) so the entire flow runs free with zero external API charges.
   - 5-line MySQL `ActiveLineLease` semaphore, 1,200ms CPS carrier pacer, mid-burst slot cancellation, HMAC-SHA256 webhook verification, and DB-backed idempotency.
   - Configured for **1 MVP Site (`AAA`)** and **30 trained guards** (including test handset `+17789561186`).

---

## Quick Start (Docker Compose)

```powershell
docker compose up -d --build
```

Open **`http://localhost:3000`** in your browser:
- **Admin test login:** `admin` / `admin` (full site access + historical backdate override)
- **Dispatcher test login:** `dispatcher` / `dispatcher` (active/future shifts only; past shifts locked)
- **n8n orchestrator:** `http://localhost:5678`
