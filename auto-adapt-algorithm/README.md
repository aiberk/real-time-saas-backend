# Auto-Adapt Algorithm  -  Constrained Time Redistribution

> **Origin:** Selected code from shipped production software

## Problem

In a sequence of timed steps (like a meeting agenda), when a user extends one step's duration, the remaining steps need to shrink to keep the total time fixed. The redistribution must respect per-step constraints (min/max duration, locked steps, weights).

## Solution

A distribution algorithm with 3 modes:

- **Equal**  -  distribute the delta evenly across all adjustable future timers
- **Weighted**  -  distribute proportionally to each timer's configured weight
- **Proportional**  -  distribute proportionally to each timer's current duration (longer timers absorb more)

### Constraints

- **Locked timers**  -  excluded from redistribution entirely
- **Min/max bounds**  -  each timer can define floor/ceiling durations
- **Completed timers**  -  skipped (0 remaining seconds)
- **Future-only**  -  only timers after the changed one are adjusted (past steps are immutable)

### Live Playback Mode

`redistributeTimeDuringPlayback()` handles the same logic during active playback, additionally checking for percentage-locked timers and the `isLocked` flag.

## Key Design Decisions

- **Future-only adjustment**  -  past timers are never modified, matching user mental model
- **5-second minimum**  -  no timer can be reduced below 5 seconds to prevent zero-duration steps
- **Constraint application**  -  min/max are applied after distribution, so the actual delta may differ from the calculated one
- **Immutable input**  -  returns a map of adjustments, doesn't mutate the timer array

## Concepts Demonstrated

- Resource allocation under constraints
- Multiple distribution strategies (equal, weighted, proportional)
- Separation of calculation from application (pure function)
- Real-time state adjustment during playback