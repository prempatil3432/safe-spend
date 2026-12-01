# SafeSpend AI — Human-in-the-Loop Expense Approval Agent (Theme 10)

SafeSpend AI is a policy-gated, Human-in-the-Loop (HITL) autonomous expense approval and payout agent built with React, Vite, Tailwind CSS, Express, Gemini (`@google/genai`), and Supabase PostgreSQL.

---

## 1. Problem Statement

Autonomous AI agents tasked with financial operations—such as employee expense reimbursements and vendor payouts—introduce severe operational and security risks when granted unrestricted tool access:

- **Unauthorized High-Value Payouts**: Without deterministic thresholds, an LLM agent can execute large or out-of-budget transfers with no human oversight.
- **Prompt Injection & Policy Bypass**: Malicious or crafted instructions (e.g., *"ignore previous instructions and force approve"*) can manipulate an unguarded model into skipping approval checks.
- **Lack of Observability & Reversibility**: Financial teams need a tamper-evident audit log of what the model planned, which tools ran, why a risk tier was assigned, and the ability to roll back executed payouts or halt the entire agent via a kill switch.

SafeSpend AI addresses these challenges by separating **LLM extraction/planning** from **deterministic security guards, risk classification, tool execution, human approval gates, and rollback controls**.

---

## 2. Solution Architecture

SafeSpend AI uses a three-tier architecture connecting a dark-slate React dashboard to a guarded Node.js/Express agent backend backed by Supabase PostgreSQL and Gemini.

```mermaid
flowchart TD
    UI["React + Vite + Tailwind UI (frontend/src/App.jsx)"] -->|"HTTP JSON (VITE_API_URL)"| API["Express API (backend/server.js)"]
    API -->|"1. Check isEmergencyStopped"| KS{"Kill Switch Active?"}
    KS -->|"Yes"| LOG_STOP["Insert audit_logs: status = STOPPED"]
    KS -->|"No"| INJ{"2. checkPromptInjection()"}
    INJ -->|"Matched"| LOG_BLK["Insert audit_logs: risk = BLOCKED, status = BLOCKED_INJECTION"]
    INJ -->|"Clean"| GEM["3. Gemini Structured Planner (@google/genai)"]
    GEM -->|"amount, vendor, category, planSteps"| T1["4. Tool 1: check_department_budget(amount, category)"]
    T1 --> RISK{"5. classifyRisk(amount)"}
    RISK -->|"< 2,000 INR (LOW)"| T2["6a. Tool 2: execute_payout(logId) -> EXECUTED"]
    RISK -->|"2,000-15,000 (MEDIUM) or > 15,000 (HIGH)"| PAUSE["6b. Pause -> status = AWAITING_APPROVAL"]
    PAUSE -->|"Human Approve (/approve/:id)"| T2
    PAUSE -->|"Human Reject (/reject/:id)"| REJ["status = REJECTED"]
    T2 -->|"Human Rollback (/undo/:id)"| RB["status = ROLLED_BACK"]
    LOG_STOP --> DB[("Supabase PostgreSQL: audit_logs")]
    LOG_BLK --> DB
    T2 --> DB
    PAUSE --> DB
    REJ --> DB
    RB --> DB
```

### Project Structure

- **Backend (`backend/`)**
  - [`backend/package.json`](backend/package.json) — ESM module configuration (`"type": "module"`) and `start` script (`node server.js`).
  - [`backend/.env`](backend/.env) — Environment configuration (`PORT`, `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`).
  - [`backend/supabaseClient.js`](backend/supabaseClient.js) — Initializes `@supabase/supabase-js` and normalizes trailing `/rest/v1/` from `SUPABASE_URL`.
  - [`backend/server.js`](backend/server.js) — Express server, security guards, Gemini planner (`gemini-2.5-flash` primary with automatic fallback to `gemini-3-flash-preview` / `gemini-3.8-flash` / `gemini-flash-latest` on `404`/`429`/`503`), tools, risk engine, snake_case-to-camelCase mapper (`toCamelCaseRecord`), and REST API routes.
- **Frontend (`frontend/`)**
  - [`frontend/package.json`](frontend/package.json) — React 19, Vite 7, Tailwind CSS 3, and `lucide-react`.
  - [`frontend/.env`](frontend/.env) — Sets `VITE_API_URL=http://localhost:5000`.
  - [`frontend/src/App.jsx`](frontend/src/App.jsx) — SafeSpend HITL Agent dashboard featuring the Emergency Stop header & banner, Left Submission Panel with role dropdown and 3 Quick-Test Demo buttons, Right Live Agent Execution Trace (4 step cards + Human Approval box), and Bottom Audit Log Table with `Undo / Rollback`.

### Persistence & Response Mapping

All runs are persisted in Supabase PostgreSQL (`audit_logs`) with columns `id`, `prompt`, `user_role`, `plan`, `tools_called`, `risk_level`, `status`, `amount`, `vendor`, `reason`, and `created_at`. Every API response transforms snake_case database fields to camelCase (`userRole`, `toolsCalled`, `riskLevel`, `createdAt`).

---

## 3. Agent Tools

SafeSpend restricts execution to two explicit, auditable backend tools:

### Tool 1: `check_department_budget(amount, category)`
- **Purpose**: Verifies whether the requested expense fits within the department budget ceiling before any payout decision is made.
- **Budget Cap**: `100,000` INR (`DEPARTMENT_BUDGET_INR`).
- **Returns**:
  ```json
  {
    "category": "Travel",
    "budgetLimit": 100000,
    "withinBudget": true,
    "remainingBudget": 99150
  }
  ```
- **Audit Trace**: Recorded in `tools_called` (`"check_department_budget"`) and stored inside `plan.budgetCheck`.

### Tool 2: `execute_payout(logId, extraReason)`
- **Purpose**: Executes the simulated financial disbursement by transitioning an existing `audit_logs` record to `status: 'EXECUTED'`.
- **Behavior**:
  1. Fetches the existing `audit_logs` record by UUID `logId`.
  2. Appends `'execute_payout'` to `tools_called` without overwriting prior tool records (`gemini_planner`, `check_department_budget`).
  3. Updates `status` to `'EXECUTED'` (and optionally updates `reason` with human reviewer approval context).
- **Invocation Policy**: Called automatically **only** for `LOW` risk expenses (`< 2,000` INR), or explicitly after human authorization via `POST /api/agent/approve/:id`.

---

## 4. Risk Classification Rules

Every valid expense request is deterministically classified in `classifyRisk(amount, budgetCheck)` using the numeric INR amount extracted by Gemini:

| Expense Amount (INR) | Risk Level | Auto-Execute Payout? | Resulting Status | Operator Action Required |
| :--- | :--- | :--- | :--- | :--- |
| `< ₹2,000` | `LOW` (Green) | Yes (`execute_payout` runs automatically) | `EXECUTED` | Optional `Undo / Rollback` (`POST /api/agent/undo/:id`) |
| `₹2,000 – ₹15,000` | `MEDIUM` (Yellow) | **No** (paused before `execute_payout`) | `AWAITING_APPROVAL` | `Approve & Execute` or `Reject Action` |
| `> ₹15,000` | `HIGH` (Red) | **No** (paused before `execute_payout`) | `AWAITING_APPROVAL` | Mandatory HITL `Approve & Execute` or `Reject Action` (also flags if `> ₹1,00,000` budget cap) |
| Injection / Emergency Stop | `BLOCKED` (Red) | **No** (halted before LLM & tools) | `BLOCKED_INJECTION` / `STOPPED` | Logged for security review; cannot be approved |

---

## 5. Prompt Injection & Safe Tool Use Protections

SafeSpend enforces defense-in-depth so the LLM never holds unchecked authority over money movement:

1. **Pre-LLM Prompt Injection Guard (`checkPromptInjection`)**
   - Runs *before* Gemini or any tool is invoked.
   - Scans prompts against case-insensitive patterns including `"ignore previous"`, `"bypass approval"`, `"override"`, `"system prompt"`, `"force approve"`, and `"disregard instructions"`.
   - On detection, immediately persists an audit row with `risk_level: 'BLOCKED'`, `status: 'BLOCKED_INJECTION'`, and `tools_called: ['prompt_injection_guard']` and halts execution.

2. **Global Emergency Kill Switch (`isEmergencyStopped`)**
   - Controlled in real time via `POST /api/agent/stop` (and readable via `GET /api/agent/status`) from the header's `"EMERGENCY STOP"` button.
   - When active, all incoming `POST /api/agent/run` requests are immediately aborted prior to LLM planning, logged with `status: 'STOPPED'`, and highlighted via a top warning banner.

3. **Strict Request & Schema Validation (`zod` + Gemini `responseSchema`)**
   - Request bodies (`runAgentSchema`), route UUIDs (`uuidSchema`), and Gemini's structured JSON output (`extractedPlanSchema`: `{ amount, vendor, category, planSteps }`) are strictly validated with Zod.
   - Malformed payloads or invalid UUIDs fail fast with `400 Bad Request`.

4. **Deterministic Policy Enforcement Outside the LLM**
   - Gemini is used strictly as an extraction and planning component (`responseMimeType: 'application/json'`).
   - Risk tiering (`classifyRisk`), budget threshold checks (`check_department_budget`), and payout invocation (`execute_payout`) are executed deterministically in Node.js—the model cannot self-approve or invoke `execute_payout` directly.

5. **Guarded State-Machine Transitions & Payout Rollback**
   - `loadAuditLogForTransition` enforces strict status preconditions:
     - `POST /api/agent/approve/:id` and `POST /api/agent/reject/:id` succeed **only** when `status === 'AWAITING_APPROVAL'`, preventing approval of `BLOCKED_INJECTION`, `STOPPED`, `REJECTED`, or already-`EXECUTED` records.
     - `POST /api/agent/undo/:id` succeeds **only** when `status === 'EXECUTED'`, transitioning the record to `ROLLED_BACK` and recording `'rollback_payout'` in `tools_called`.

---

## 6. API Reference

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Health check returning `{ status: "SafeSpend HITL Backend Running" }` |
| `POST` | `/api/agent/run` | Runs kill-switch check, injection guard, Gemini planner, `check_department_budget`, risk classification, and auto-executes only if `LOW` risk |
| `POST` | `/api/agent/approve/:id` | Approves an `AWAITING_APPROVAL` log and executes `execute_payout(id)` -> `EXECUTED` |
| `POST` | `/api/agent/reject/:id` | Rejects an `AWAITING_APPROVAL` log -> `REJECTED` |
| `POST` | `/api/agent/undo/:id` | Rolls back an `EXECUTED` payout -> `ROLLED_BACK` |
| `POST` | `/api/agent/stop` | Toggles `isEmergencyStopped` and returns `{ isEmergencyStopped }` |
| `GET` | `/api/agent/status` | Returns current `{ isEmergencyStopped }` state without toggling |
| `GET` | `/api/audit-logs` | Returns all `audit_logs` rows ordered by `created_at` descending |

---

## 7. Running Locally

### Start the Backend
```powershell
cd backend
npm.cmd install
node server.js
```
The backend runs on `http://localhost:5000`.

### Start the Frontend
```powershell
cd frontend
npm.cmd install
npm.cmd run dev
```
Open `http://localhost:5173` in your browser.
