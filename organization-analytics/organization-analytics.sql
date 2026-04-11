-- =====================================================================
-- ORGANIZATION-LEVEL ANALYTICS
-- Cross-sequence aggregation for business insights
-- Reuses get_sequence_analytics() for per-sequence data
-- =====================================================================

-- Organization insights history table
CREATE TABLE IF NOT EXISTS organization_insights (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  insight TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'gpt-4-turbo-preview',
  metrics JSONB NOT NULL,
  period_start TIMESTAMPTZ,
  period_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_org_insights_owner_id ON organization_insights(owner_id);
CREATE INDEX IF NOT EXISTS idx_org_insights_created_at ON organization_insights(created_at DESC);

ALTER TABLE organization_insights ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own org insights" ON organization_insights;
CREATE POLICY "Users can view own org insights"
  ON organization_insights FOR SELECT
  USING (owner_id = (SELECT id FROM users WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS "Service role can insert org insights" ON organization_insights;
CREATE POLICY "Service role can insert org insights"
  ON organization_insights FOR INSERT
  WITH CHECK (true);

-- Main cross-sequence analytics RPC
-- Uses set-based CTEs instead of looping get_sequence_analytics() per sequence.
-- This gives the frontend an entire "Management Dashboard" in one network request.
--
-- PRODUCTION NOTE: The regex-based keyword categorization (issue_keywords CTE)
-- works well at moderate scale. For tables with millions of rows, consider
-- migrating to Postgres Full Text Search (tsvector/tsquery) or a GIN-indexed
-- trigram column for significantly faster lookups.

CREATE OR REPLACE FUNCTION public.get_organization_analytics(
  p_period_days INT DEFAULT 30
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_owner_id UUID;
  v_result JSONB;
  v_period_start TIMESTAMPTZ;
  v_sequences JSONB;
  v_total_sessions BIGINT;
  v_completed_sessions BIGINT;
  v_total_pauses BIGINT;
  v_issue_categories JSONB;
  v_day_breakdown JSONB;
  v_best_runbook JSONB;
  v_worst_runbook JSONB;
  v_pause_analysis JSONB;
  v_all_insights JSONB;
  v_latest_org_insight RECORD;
BEGIN
  -- Get owner
  SELECT id INTO v_owner_id FROM users WHERE auth_user_id = auth.uid();
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('error', 'User not found');
  END IF;

  v_period_start := now() - (p_period_days || ' days')::INTERVAL;

  -- ============================================================
  -- Replace the N+1 loop with a single set-based aggregation.
  -- One pass over viewer_events joined to sequences, grouped per sequence.
  --
  -- SCALING NOTE: COUNT(DISTINCT session_id) is fine for this demo, but at
  -- 500M+ rows in viewer_events it becomes expensive. At that scale, consider:
  --   1. HyperLogLog (hll extension) for approximate distinct counts, or
  --   2. A dedicated pre-aggregated sessions table maintained by triggers/cron.
  -- ============================================================
  WITH seq_events AS (
    SELECT
      s.id,
      s.sequence_name,
      s.industry,
      s.about,
      ve.event_type,
      ve.session_id,
      ve.event_data
    FROM sequences s
    LEFT JOIN viewer_events ve
      ON ve.sequence_id = s.id
      AND ve.event_timestamp >= v_period_start
    WHERE s.owner_id = v_owner_id
  ),
  seq_stats AS (
    SELECT
      id,
      sequence_name,
      industry,
      about,
      COUNT(DISTINCT session_id) FILTER (
        WHERE event_type IN ('session_start', 'action_step_start')
      ) AS total_sessions,
      COUNT(DISTINCT session_id) FILTER (
        WHERE event_type IN ('session_complete', 'sequence_complete')
      ) AS completed_sessions,
      COUNT(*) FILTER (
        WHERE event_type IN ('step_paused', 'timer_paused', 'pause')
      ) AS total_pauses,
      COUNT(*) FILTER (
        WHERE event_type IN ('skip', 'step_skipped')
      ) AS total_skips,
      COUNT(DISTINCT CASE WHEN event_type = 'action_step_start' THEN event_data->>'stepId' END) AS step_count,
      COUNT(DISTINCT CASE WHEN event_type = 'input_submitted' THEN event_data->>'stepId' END) AS input_count
    FROM seq_events
    GROUP BY id, sequence_name, industry, about
  )
  SELECT
    COALESCE(jsonb_agg(jsonb_build_object(
      'id', id,
      'name', sequence_name,
      'industry', industry,
      'about', about,
      'total_sessions', total_sessions,
      'completed_sessions', completed_sessions,
      'completion_rate', CASE WHEN total_sessions > 0
        THEN ROUND((completed_sessions::NUMERIC / total_sessions) * 100, 1)
        ELSE 0 END,
      'total_pauses', total_pauses,
      'total_skips', total_skips,
      'step_count', step_count,
      'input_count', input_count
    )), '[]'::JSONB),
    COALESCE(SUM(total_sessions), 0),
    COALESCE(SUM(completed_sessions), 0),
    COALESCE(SUM(total_pauses), 0)
  INTO v_sequences, v_total_sessions, v_completed_sessions, v_total_pauses
  FROM seq_stats;

  -- Gather all previous AI insights from sequence_insights table
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', si.id,
    'sequence_id', si.sequence_id,
    'runbook_name', si.runbook_name,
    'insight', si.insight,
    'model', si.model,
    'data_summary', si.data_summary,
    'generated_at', si.created_at
  ) ORDER BY si.created_at DESC), '[]'::JSONB)
  INTO v_all_insights
  FROM sequence_insights si
  WHERE si.owner_id = v_owner_id
    AND si.created_at >= v_period_start;

  -- Find best and worst performing runbooks (min 5 sessions)
  SELECT jsonb_build_object(
    'name', seq->>'name',
    'completion_rate', (seq->>'completion_rate')::NUMERIC,
    'sessions', (seq->>'total_sessions')::INT
  ) INTO v_best_runbook
  FROM jsonb_array_elements(v_sequences) seq
  WHERE (seq->>'total_sessions')::INT >= 5
  ORDER BY (seq->>'completion_rate')::NUMERIC DESC
  LIMIT 1;

  SELECT jsonb_build_object(
    'name', seq->>'name',
    'completion_rate', (seq->>'completion_rate')::NUMERIC,
    'sessions', (seq->>'total_sessions')::INT
  ) INTO v_worst_runbook
  FROM jsonb_array_elements(v_sequences) seq
  WHERE (seq->>'total_sessions')::INT >= 5
  ORDER BY (seq->>'completion_rate')::NUMERIC ASC
  LIMIT 1;

  -- Analyze pause reasons from event_data (cross-sequence)
  WITH pause_reasons AS (
    SELECT
      COALESCE(ve.event_data->>'reason', 'unspecified') AS reason,
      COALESCE(ve.event_data->>'category', 'other') AS category,
      COUNT(*) AS count,
      COALESCE(SUM((ve.event_data->>'duration')::NUMERIC), 0) AS total_duration
    FROM viewer_events ve
    JOIN sequences s ON s.id = ve.sequence_id
    WHERE s.owner_id = v_owner_id
      AND ve.event_type IN ('step_paused', 'timer_paused', 'pause')
      AND ve.event_timestamp >= v_period_start
    GROUP BY 1, 2
    ORDER BY count DESC
    LIMIT 10
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'reason', reason,
    'category', category,
    'count', count,
    'total_duration_seconds', ROUND(total_duration, 1)
  )), '[]'::JSONB)
  INTO v_pause_analysis
  FROM pause_reasons;

  -- Day of week breakdown (cross-sequence)
  WITH daily_stats AS (
    SELECT
      EXTRACT(DOW FROM ve.event_timestamp) AS day_num,
      TRIM(TO_CHAR(ve.event_timestamp, 'Day')) AS day_name,
      COUNT(DISTINCT ve.session_id) FILTER (
        WHERE ve.event_type IN ('session_start', 'action_step_start')
      ) AS sessions,
      COUNT(DISTINCT ve.session_id) FILTER (
        WHERE ve.event_type IN ('session_complete', 'sequence_complete')
      ) AS completions,
      COUNT(*) FILTER (
        WHERE ve.event_type IN ('step_paused', 'timer_paused', 'pause')
      ) AS pauses
    FROM viewer_events ve
    JOIN sequences s ON s.id = ve.sequence_id
    WHERE s.owner_id = v_owner_id
      AND ve.event_timestamp >= v_period_start
    GROUP BY 1, 2
    ORDER BY day_num
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'day', day_name,
    'sessions', sessions,
    'completions', completions,
    'completion_rate', CASE WHEN sessions > 0
      THEN ROUND((completions::NUMERIC / sessions) * 100, 1)
      ELSE 0 END,
    'pauses', pauses
  )), '[]'::JSONB)
  INTO v_day_breakdown
  FROM daily_stats;

  -- Issue categories from responses (keyword regex classification)
  -- NOTE: For millions of rows, replace this regex with tsvector/tsquery or a
  -- pre-computed category column populated by a trigger.
  WITH issue_keywords AS (
    SELECT
      CASE
        WHEN LOWER(ve.event_data->>'value') ~ '(equipment|machine|tool|device|broken|malfunction)' THEN 'Equipment'
        WHEN LOWER(ve.event_data->>'value') ~ '(wait|waiting|delay|late|slow)' THEN 'Waiting'
        WHEN LOWER(ve.event_data->>'value') ~ '(material|supply|stock|inventory|missing)' THEN 'Materials'
        WHEN LOWER(ve.event_data->>'value') ~ '(staff|person|people|help|assistance)' THEN 'Staffing'
        WHEN LOWER(ve.event_data->>'value') ~ '(safety|hazard|danger|risk|injury)' THEN 'Safety'
        WHEN LOWER(ve.event_data->>'value') ~ '(hvac|heating|cooling|temperature|air)' THEN 'HVAC'
        WHEN LOWER(ve.event_data->>'value') ~ '(electric|power|outlet|circuit|wiring)' THEN 'Electrical'
        WHEN LOWER(ve.event_data->>'value') ~ '(plumb|water|pipe|leak|drain)' THEN 'Plumbing'
        ELSE 'Other'
      END AS category,
      COUNT(*) AS count
    FROM viewer_events ve
    JOIN sequences s ON s.id = ve.sequence_id
    WHERE s.owner_id = v_owner_id
      AND ve.event_type IN ('action_step_answer', 'input_submitted')
      AND ve.event_data->>'value' IS NOT NULL
      AND ve.event_data->>'value' != ''
      AND ve.event_timestamp >= v_period_start
    GROUP BY 1
    ORDER BY count DESC
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'category', category,
    'count', count,
    'percentage', ROUND((count::NUMERIC / NULLIF(SUM(count) OVER (), 0)) * 100, 1)
  )), '[]'::JSONB)
  INTO v_issue_categories
  FROM issue_keywords
  WHERE category != 'Other';

  -- Get latest org-level insight if exists
  SELECT * INTO v_latest_org_insight
  FROM organization_insights
  WHERE owner_id = v_owner_id
  ORDER BY created_at DESC
  LIMIT 1;

  -- Build result
  v_result := jsonb_build_object(
    'period', jsonb_build_object(
      'days', p_period_days,
      'start', v_period_start,
      'end', now()
    ),
    'summary', jsonb_build_object(
      'total_runbooks', jsonb_array_length(v_sequences),
      'active_runbooks', (
        SELECT COUNT(*) FROM jsonb_array_elements(v_sequences) seq
        WHERE (seq->>'total_sessions')::INT > 0
      ),
      'total_sessions', v_total_sessions,
      'completed_sessions', v_completed_sessions,
      'total_pauses', v_total_pauses,
      'avg_completion_rate', CASE WHEN v_total_sessions > 0
        THEN ROUND((v_completed_sessions::NUMERIC / v_total_sessions) * 100, 1)
        ELSE 0 END
    ),
    'runbooks', v_sequences,
    'best_performing', v_best_runbook,
    'worst_performing', v_worst_runbook,
    'issue_categories', v_issue_categories,
    'pause_analysis', v_pause_analysis,
    'day_breakdown', v_day_breakdown,
    'previous_insights', v_all_insights,
    'latest_business_insight', CASE
      WHEN v_latest_org_insight.id IS NOT NULL THEN
        jsonb_build_object(
          'id', v_latest_org_insight.id,
          'insight', v_latest_org_insight.insight,
          'model', v_latest_org_insight.model,
          'metrics', v_latest_org_insight.metrics,
          'generated_at', v_latest_org_insight.created_at
        )
      ELSE NULL
    END
  );

  RETURN v_result;
END;
$func$;

COMMENT ON FUNCTION public.get_organization_analytics IS
  'Returns cross-sequence analytics using set-based CTEs (no per-sequence loop). '
  'Provides an entire management dashboard — hard metrics (completion rates, pauses, '
  'day-of-week breakdown) — in a single network request. Pair with the Deno/OpenAI '
  'response-clustering function for soft metrics (what people are actually saying).';

-- Get latest organization insight
CREATE OR REPLACE FUNCTION public.get_latest_organization_insight()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_owner_id UUID;
  v_insight RECORD;
BEGIN
  SELECT id INTO v_owner_id FROM public.users WHERE auth_user_id = auth.uid();
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('error', 'User not found');
  END IF;

  SELECT * INTO v_insight
  FROM public.organization_insights
  WHERE owner_id = v_owner_id
  ORDER BY created_at DESC
  LIMIT 1;

  IF v_insight.id IS NULL THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'id', v_insight.id,
    'insight', v_insight.insight,
    'model', v_insight.model,
    'metrics', v_insight.metrics,
    'period_start', v_insight.period_start,
    'period_end', v_insight.period_end,
    'generated_at', v_insight.created_at
  );
END;
$func$;

-- Get organization insight history
CREATE OR REPLACE FUNCTION public.get_organization_insight_history(
  p_limit INT DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $func$
DECLARE
  v_owner_id UUID;
  v_insights JSONB;
BEGIN
  SELECT id INTO v_owner_id FROM public.users WHERE auth_user_id = auth.uid();
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('error', 'User not found');
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id,
    'insight', insight,
    'model', model,
    'metrics', metrics,
    'period_start', period_start,
    'period_end', period_end,
    'generated_at', created_at
  ) ORDER BY created_at DESC), '[]'::JSONB)
  INTO v_insights
  FROM (
    SELECT * FROM public.organization_insights
    WHERE owner_id = v_owner_id
    ORDER BY created_at DESC
    LIMIT p_limit
  ) sub;

  RETURN v_insights;
END;
$func$;

COMMENT ON FUNCTION public.get_latest_organization_insight IS 'Returns the most recent organization-level insight';
COMMENT ON FUNCTION public.get_organization_insight_history IS 'Returns history of organization insights';
