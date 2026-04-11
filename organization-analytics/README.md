# Organization Analytics Engine  -  Cross-Sequence Aggregation in PL/pgSQL

> **Origin:** Selected code from shipped production software

## Problem

An organization has dozens of runbooks (safety inspections, equipment checks, maintenance procedures). They need a single dashboard view that aggregates performance across all runbooks, identifies patterns by day of week, categorizes issues from free-text responses, analyzes pause reasons, and tracks best/worst performers  -  all computed server-side in one RPC call.

## Solution

A PL/pgSQL function (`get_organization_analytics`) that loops through every sequence, calls the existing per-sequence analytics RPC, and aggregates the results with additional cross-sequence analysis.

### Architecture: Composable RPCs

Instead of duplicating analytics logic, the org-level function calls `get_sequence_analytics()` for each sequence:

```sql
FOR v_sequence IN SELECT id FROM sequences WHERE owner_id = v_owner_id
LOOP
  v_seq_analytics := public.get_sequence_analytics(v_sequence.id);
  -- Aggregate into totals...
END LOOP;
```

This means per-sequence analytics stay in one place and org-level gets them for free.

### Cross-Sequence Analysis

After aggregating per-sequence data, the function runs additional CTEs:

1. **Day-of-week breakdown**  -  Sessions, completions, and pauses grouped by DOW across all sequences
2. **Issue categorization**  -  Regex-based keyword matching on free-text responses to categorize into Equipment, Waiting, Materials, Staffing, Safety, HVAC, Electrical, Plumbing
3. **Pause analysis**  -  Aggregates pause reasons and durations across all sequences
4. **Best/worst performers**  -  Finds runbooks with highest/lowest completion rates (minimum 5 sessions)
5. **Previous AI insights**  -  Gathers all per-sequence AI insights for context

### Issue Categorization (Regex in SQL)

```sql
CASE
  WHEN LOWER(value) ~ '(equipment|machine|tool|broken|malfunction)' THEN 'Equipment'
  WHEN LOWER(value) ~ '(wait|waiting|delay|late|slow)' THEN 'Waiting'
  WHEN LOWER(value) ~ '(material|supply|stock|missing)' THEN 'Materials'
  WHEN LOWER(value) ~ '(safety|hazard|danger|risk|injury)' THEN 'Safety'
  ...
END
```

### Output Structure

Returns a single JSONB object with:

- `summary`  -  Total sessions, completion rate, active runbook count
- `runbooks`  -  Per-sequence stats array
- `best_performing` / `worst_performing`  -  Top/bottom runbooks
- `issue_categories`  -  Categorized issues with percentages
- `pause_analysis`  -  Pause reasons with durations
- `day_breakdown`  -  Day-of-week patterns
- `previous_insights`  -  Historical AI insights for context
- `latest_business_insight`  -  Most recent org-level AI insight

## Key Design Decisions

- **Composable RPCs**  -  Org analytics reuses per-sequence analytics, no logic duplication
- **Regex categorization in SQL**  -  Avoids round-trip to application layer for text classification
- **Minimum session threshold**  -  Best/worst performers require 5+ sessions to avoid noise
- **Period-based filtering**  -  All queries scoped to `p_period_days` parameter
- **SECURITY DEFINER**  -  Elevated privileges with `auth.uid()` ownership check

## Concepts Demonstrated

- Composable RPC architecture (functions calling functions)
- PL/pgSQL loops with JSONB aggregation
- Cross-table CTEs with window functions
- Regex-based text categorization in SQL
- Day-of-week pattern analysis
- JSONB array manipulation (`jsonb_array_elements`, `jsonb_build_object`)