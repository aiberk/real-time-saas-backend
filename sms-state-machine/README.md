# SMS State Machine  -  Conversational Task Routing via Twilio

> **Origin:** Selected code from shipped production software

## Problem

Field workers (construction, HVAC, facilities) need to complete multi-step runbooks entirely via SMS. The system must handle: active sessions, paused sessions, queued tasks, control commands, input validation across 15+ step types, task switching, opt-out compliance, and graceful error recovery  -  all through a single Twilio webhook endpoint.

## Solution

A full conversational state machine (`sms-webhook`) that routes every incoming SMS through a priority-based decision tree:

1. **Active session** → Process step response or handle control command
2. **Paused session** → Resume on `RESUME` command
3. **Queued tasks** → Start on `START` or numbered selection
4. **No context** → Help message

### Message Router (`sms-webhook/index.ts`)

- Parses Twilio form data (including MMS media URLs)
- Logs every inbound message for audit trail
- Routes through active → paused → queued → help fallback
- Returns TwiML XML responses

### Control Commands

Workers can text these at any time during an active session:

- `PAUSE` / `LATER`  -  Pause current task
- `CANCEL` / `EXIT`  -  Cancel current task
- `SKIP`  -  Skip current step (if not required)
- `STATUS`  -  Show progress (step X/Y)
- `HELP`  -  Show all available commands
- `OPTIONS` / `?`  -  Show valid responses for current step
- `LIST` / `TASKS`  -  Show all queued/paused/active tasks
- `RESUME`  -  Continue a paused task
- `OPTOUT` / `UNSUBSCRIBE`  -  Opt out of SMS notifications

### Input Validation

Each step type has its own validation logic:

| Step Type    | Valid Input              | Parsed Value      |
| ------------ | ------------------------ | ----------------- |
| yes-no-na    | Y, N, NA, 1, 2, 3        | "yes", "no", "na" |
| rating       | 1-5 (configurable max)   | number            |
| number       | digits (with min/max)    | float             |
| text-input   | any text or NONE         | string or null    |
| checkbox     | CONFIRM, SKIP, YES, NO   | boolean           |
| dropdown     | number selection         | option string     |
| multi-select | comma-separated numbers  | string[]          |
| photo        | MMS image or CAN'T       | URL or status     |
| instruction  | OK, DONE, NEXT, GOT IT   | "acknowledged"    |
| countdown    | NEXT, DONE               | true              |
| signature    | SKIP (web-only fallback) | "skipped_sms"     |

### Task Queue Management

- Workers can have multiple tasks queued with priority levels (normal, urgent, emergency)
- `LIST` shows all tasks with status icons (▶️ active, ⏸️ paused, 🔴 urgent, 🚨 emergency)
- Numbered selection to start specific tasks (reply "2" to start task #2)
- Auto-pause active session when starting a new task
- Completion message includes next queued task prompt

### Outbound SMS Orchestrator (`sms-send/index.ts`)

Not just "send a text"  -  handles multiple trigger actions:

- `start_sequence`  -  Queue a sequence and notify worker
- `queue_sequence`  -  Add to queue with priority
- `send_reminder`  -  Nudge on current step
- `send_notification`  -  Custom message

Plus: opt-out checking, phone normalization, message logging, smart queue notifications (single task vs. numbered list).

## Key Design Decisions

- **Queue-first architecture**  -  All assignments go to queue first, session created only when worker replies START
- **Partial unique index**  -  `WHERE status = 'active'` ensures one active session per phone at the database level
- **TwiML responses**  -  Returns XML directly to Twilio instead of making separate API calls (faster, cheaper)
- **Graceful degradation**  -  Web-only step types (signature, video, drawing) show fallback message with SKIP option
- **Audit trail**  -  Every inbound and outbound message logged with Twilio SID, step context, and timestamps

## Concepts Demonstrated

- Conversational state machine over SMS
- Priority-based message routing
- Input validation across 15+ field types
- Task queue management with numbered selection
- MMS media handling (photos)
- Twilio webhook integration with TwiML responses
- Opt-out compliance tracking