# Event Buffering System  -  Chunked Flush with Failure Recovery

> **Origin:** Selected code from shipped production software

## Problem

Track granular viewer interactions (timer starts, pauses, action step answers, time adjustments) in a public-facing app without overwhelming the database with individual writes or losing events on network failure.

## Solution

A singleton `ViewerEventsService` that buffers events in memory and flushes them in batches:

- **Buffered writes**  -  events accumulate locally, flushed after meaningful milestones (timer complete, step answer)
- **Periodic fallback flush**  -  every 30s as a safety net
- **Failure recovery**  -  on flush failure, events are prepended back to the buffer for retry
- **Time adjustment aggregation**  -  noisy +/- second adjustments are aggregated per-timer into a single net event before flushing
- **Session persistence**  -  session ID stored in `sessionStorage` so refreshes don't create duplicate sessions
- **Visibility tracking**  -  flushes on tab hide, tracks hidden duration for engagement analytics

### Hook Layer (`useViewerEvents.js`)

React hook that wires the service into component lifecycle  -  tracks session start/complete, timer transitions, action steps, and page visibility changes.

## Key Design Decisions

- **Chunk IDs**  -  each flush batch gets a UUID, enabling server-side deduplication and batch analysis
- **Aggregation before flush**  -  time adjustments are collapsed to avoid N rows for rapid +/- button presses
- **Media-aware truncation**  -  photo/signature/video values are kept full (evidence), text is truncated at 1000 chars
- **Graceful degradation**  -  all tracking failures are `console.debug`, never thrown to the user

## Concepts Demonstrated

- Write buffering and batched persistence
- Failure recovery with re-queuing
- Event aggregation to reduce noise
- Session management across page refreshes
- Browser lifecycle hooks (visibility, beforeunload)