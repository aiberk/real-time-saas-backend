# SMS Infrastructure Data Model  -  Session Lock + Queue + Audit Trail

> **Origin:** Selected code from shipped production software

## Problem

Design a database schema that supports: one active SMS session per phone number, a priority queue for pending assignments, broadcast announcements with acknowledgment tracking, a complete message audit trail, and per-step response storage with timing variance analysis  -  all with proper constraints, indexes, and RLS policies.

## Solution

Six interconnected tables with carefully designed constraints and indexes:

### sms_sessions  -  Core Session State

```sql
-- Partial unique index: one active session per phone
CREATE UNIQUE INDEX idx_sms_sessions_active_phone
  ON sms_sessions (phone_number)
  WHERE status = 'active';
```

This is the key constraint. A partial unique index means the database itself enforces "one active session per phone"  -  no application-level race conditions possible. Multiple paused/completed sessions per phone are fine.

Status machine: `pending → active → paused → active → completed`

### sms_queue  -  Priority Task Queue

- Priority levels: `normal`, `urgent`, `emergency`
- Status tracking: `pending → sent → expired → cancelled`
- Ordered by priority then queue time for fair scheduling

### sms_announcements + sms_announcement_receipts  -  Broadcast System

- Organization-wide broadcasts with optional acknowledgment requirement
- Receipt tracking per phone number (sent_at, acked_at)
- Unique constraint on (announcement_id, phone_number) prevents duplicate receipts

### sms_message_log  -  Complete Audit Trail

Every SMS in and out is logged with:

- Direction (inbound/outbound)
- Twilio SID for cross-referencing
- Step context (index + type) for debugging
- Media URLs for MMS messages

### sms_step_responses  -  Per-Step Response Storage

Stores parsed responses with timing analysis:

- `raw_response`  -  What the worker actually texted
- `parsed_response`  -  Validated/transformed value (JSONB)
- `expected_duration_seconds` vs `actual_duration_seconds` → `variance_seconds`
- Unique index on (session_id, step_index) prevents duplicate responses

### RPC Functions

- `get_or_create_sms_session`  -  Atomic session creation with conflict handling
- `log_sms_message`  -  Centralized message logging
- `record_sms_step_response`  -  Response storage with duration calculation
- `update_sms_session_progress`  -  State transitions with timestamp management
- `get_active_sms_session`  -  Returns session + sequence timers + sequence metadata in one call
- `get_paused_sms_session`  -  For RESUME command handling
- `get_next_queued_sms`  -  Priority-ordered queue peek

## Key Design Decisions

- **Partial unique index**  -  Database-level enforcement of one active session per phone, not application-level
- **CHECK constraints on status**  -  Invalid states are impossible at the schema level
- **Separate response table**  -  `sms_step_responses` is separate from `sms_sessions` for clean per-step querying and analytics
- **Variance tracking**  -  `expected - actual` duration stored for anomaly detection (worker finished 5-minute task in 30 seconds?)
- **Cascading deletes**  -  Responses cascade from sessions, sessions SET NULL from assignments (preserve audit trail)
- **Index strategy**  -  Phone number, status, and last_activity indexed for the hot query paths (routing, timeout cleanup)

## Concepts Demonstrated

- Partial unique indexes for state-dependent constraints
- CHECK constraints for state machine enforcement
- Denormalized timing fields for analytics (variance pre-computed)
- Cascading delete strategies (CASCADE vs SET NULL)
- Index design for specific query patterns
- RPC functions for atomic multi-table operations