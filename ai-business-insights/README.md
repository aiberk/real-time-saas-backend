# AI Business Insights  -  GPT-4 Operational Analysis with Caching

## Problem

Operations managers need strategic insights from their runbook data  -  not just charts. They want to know: "What's the biggest systemic issue across all my runbooks? Which day of the week has the worst completion rate? What should I change first?" This requires aggregating data, formatting it for an LLM, and generating actionable recommendations.

## Solution

A Deno edge function that:

1. **Fetches org-wide analytics** via the `get_organization_analytics` RPC
2. **Formats a structured prompt** with runbook stats, issue categories, day-of-week patterns, pause reasons, and previous insights
3. **Calls GPT-4 Turbo** with a domain-specific system prompt (operations consulting)
4. **Caches results** for 24 hours to avoid redundant API calls
5. **Stores insight history** for trend tracking

### Prompt Engineering

The prompt is structured with labeled sections:

```
OVERVIEW (Last 30 days):
- 12 active runbooks out of 18 total
- 847 total sessions, 692 completed (81.7% avg)
- Best performer: "Daily Safety Check" (94%)
- Worst performer: "HVAC Quarterly" (52%)

RUNBOOK BREAKDOWN:
- "Daily Safety Check": 94% completion (312 sessions), 8 pauses
- "Equipment Inspection": 78% completion (156 sessions), 45 pauses
...

ISSUE CATEGORIES (from user responses):
- Equipment: 34% of issues (89 mentions)
- Waiting: 22% of issues (57 mentions)
...

DAY OF WEEK PATTERNS:
- Monday: 156 sessions, 89% completion, 12 pauses
- Friday: 98 sessions, 67% completion, 34 pauses
...

PAUSE REASONS:
- equipment/malfunction: 23 times (4500s total)
...

PREVIOUS RUNBOOK-LEVEL INSIGHTS (for context):
- "Daily Safety Check" (Mar 15): Workers consistently skip PPE photo step...
```

### Caching Strategy

- Check for cached insight within 24 hours before generating
- `force` parameter bypasses cache
- Each insight stored with metrics snapshot for historical comparison

### Minimum Data Threshold

Won't generate insights with fewer than 10 sessions  -  returns a friendly "keep collecting data" message instead of hallucinated analysis.

## Key Design Decisions

- **24-hour cache**  -  Insights don't change minute-to-minute; avoids unnecessary GPT-4 costs (~$0.03 per generation)
- **Previous insights as context**  -  Feeds prior per-sequence insights into the prompt so GPT-4 can identify trends and avoid repeating itself
- **Domain-specific system prompt**  -  "Senior operations consultant specializing in facilities, manufacturing, and field services" produces more actionable output than generic prompts
- **Metrics snapshot**  -  Stored alongside each insight so you can see what data the AI was looking at
- **Minimum threshold**  -  10 sessions required to avoid generating insights from noise

## Concepts Demonstrated

- Structured prompt engineering with real data
- LLM output caching strategy
- Composable architecture (edge function → RPC → GPT-4)
- Domain-specific AI system prompts
- Insight history for trend tracking
- Graceful handling of insufficient data
