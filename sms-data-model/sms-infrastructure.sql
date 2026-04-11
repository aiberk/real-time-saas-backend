-- =====================================================================
-- SMS INFRASTRUCTURE FOR SEQUENCE EXECUTION
-- =====================================================================

-- SMS Sessions: tracks active sequence execution via SMS
CREATE TABLE IF NOT EXISTS public.sms_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number TEXT NOT NULL,
  assignment_id UUID REFERENCES sequence_assignments(id) ON DELETE SET NULL,
  session_id UUID NOT NULL,  -- Links to viewer_events
  sequence_id UUID NOT NULL REFERENCES sequences(id) ON DELETE CASCADE,
  
  -- Progress tracking
  current_step_index INT DEFAULT 0,
  current_step_started_at TIMESTAMPTZ,
  
  -- State machine
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'paused', 'completed', 'expired', 'cancelled')),
  paused_at_step INT,
  paused_context TEXT,
  
  -- Interrupts
  interrupted_by UUID,
  
  -- Timing
  last_activity_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

-- Partial unique index: one active session per phone
CREATE UNIQUE INDEX IF NOT EXISTS idx_sms_sessions_active_phone
  ON sms_sessions (phone_number)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_sms_sessions_phone ON sms_sessions(phone_number);
CREATE INDEX IF NOT EXISTS idx_sms_sessions_status ON sms_sessions(status);
CREATE INDEX IF NOT EXISTS idx_sms_sessions_last_activity ON sms_sessions(last_activity_at);
CREATE INDEX IF NOT EXISTS idx_sms_sessions_sequence ON sms_sessions(sequence_id);

-- SMS Queue: pending assignments waiting to be started
CREATE TABLE IF NOT EXISTS public.sms_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number TEXT NOT NULL,
  assignment_id UUID REFERENCES sequence_assignments(id) ON DELETE CASCADE,
  sequence_id UUID NOT NULL REFERENCES sequences(id) ON DELETE CASCADE,
  sequence_name TEXT,
  
  priority TEXT DEFAULT 'normal' CHECK (priority IN ('normal', 'urgent', 'emergency')),
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'expired', 'cancelled')),
  
  queued_at TIMESTAMPTZ DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sms_queue_phone ON sms_queue(phone_number);
CREATE INDEX IF NOT EXISTS idx_sms_queue_status ON sms_queue(status);
CREATE INDEX IF NOT EXISTS idx_sms_queue_priority ON sms_queue(priority);

-- SMS Announcements: broadcast messages
CREATE TABLE IF NOT EXISTS public.sms_announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID,
  
  message TEXT NOT NULL,
  priority TEXT DEFAULT 'normal' CHECK (priority IN ('normal', 'urgent', 'emergency')),
  requires_ack BOOLEAN DEFAULT false,
  
  created_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.sms_announcement_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  announcement_id UUID REFERENCES sms_announcements(id) ON DELETE CASCADE,
  phone_number TEXT NOT NULL,
  
  sent_at TIMESTAMPTZ,
  acked_at TIMESTAMPTZ,
  
  UNIQUE(announcement_id, phone_number)
);

-- SMS Message Log: audit trail
CREATE TABLE IF NOT EXISTS public.sms_message_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number TEXT NOT NULL,
  session_id UUID REFERENCES sms_sessions(id) ON DELETE SET NULL,
  
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  body TEXT,
  media_urls JSONB DEFAULT '[]',
  
  -- Twilio metadata
  twilio_sid TEXT,
  twilio_status TEXT,
  
  -- Step context
  step_index INT,
  step_type TEXT,
  
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sms_log_phone ON sms_message_log(phone_number);
CREATE INDEX IF NOT EXISTS idx_sms_log_session ON sms_message_log(session_id);
CREATE INDEX IF NOT EXISTS idx_sms_log_created ON sms_message_log(created_at DESC);

-- SMS Step Responses: stores responses for action steps
CREATE TABLE IF NOT EXISTS public.sms_step_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES sms_sessions(id) ON DELETE CASCADE,
  step_index INT NOT NULL,
  timer_id UUID REFERENCES sequence_timers(id) ON DELETE SET NULL,
  
  -- Step metadata
  step_type TEXT NOT NULL,  -- countdown, yes-no-na, rating, number, text-input, etc.
  prompt TEXT,
  
  -- Response data
  raw_response TEXT,
  parsed_response JSONB,
  media_url TEXT,
  
  -- Timing
  step_sent_at TIMESTAMPTZ NOT NULL,
  response_received_at TIMESTAMPTZ,
  expected_duration_seconds INT,
  actual_duration_seconds INT,
  variance_seconds INT,
  
  -- Validation
  is_valid BOOLEAN DEFAULT true,
  validation_error TEXT,
  
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sms_responses_session ON sms_step_responses(session_id);
CREATE INDEX IF NOT EXISTS idx_sms_responses_timer ON sms_step_responses(timer_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sms_responses_session_step ON sms_step_responses(session_id, step_index);

-- =====================================================================
-- RPC: Get or create SMS session
-- =====================================================================
CREATE OR REPLACE FUNCTION get_or_create_sms_session(
  p_phone_number TEXT,
  p_sequence_id UUID,
  p_assignment_id UUID DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session RECORD;
  v_session_id UUID;
  v_sequence RECORD;
BEGIN
  -- Check for existing active session
  SELECT * INTO v_session
  FROM sms_sessions
  WHERE phone_number = p_phone_number AND status = 'active';
  
  IF v_session IS NOT NULL THEN
    RETURN json_build_object(
      'session', row_to_json(v_session),
      'is_new', false,
      'error', NULL
    );
  END IF;
  
  -- Get sequence info
  SELECT * INTO v_sequence FROM sequences WHERE id = p_sequence_id;
  IF v_sequence IS NULL THEN
    RETURN json_build_object('error', 'Sequence not found');
  END IF;
  
  -- Create new session
  v_session_id := gen_random_uuid();
  
  INSERT INTO sms_sessions (
    id, phone_number, assignment_id, session_id, sequence_id, status, current_step_index
  ) VALUES (
    v_session_id, p_phone_number, p_assignment_id, gen_random_uuid(), p_sequence_id, 'active', 0
  )
  RETURNING * INTO v_session;
  
  RETURN json_build_object(
    'session', row_to_json(v_session),
    'is_new', true,
    'sequence_name', v_sequence.sequence_name
  );
END;
$$;

-- =====================================================================
-- RPC: Get sequence timers for SMS
-- =====================================================================
CREATE OR REPLACE FUNCTION get_sequence_timers_for_sms(p_sequence_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN (
    SELECT json_agg(
      json_build_object(
        'id', t.id,
        'sort_order', t.sort_order,
        'title', t.title,
        'message', t.message,
        'total_seconds', t.total_seconds,
        'metadata', t.metadata,
        'alerts', (
          SELECT COALESCE(json_agg(
            json_build_object(
              'id', a.id,
              'type', a.type,
              'value', a.value,
              'message', a.message
            ) ORDER BY a.value DESC
          ), '[]'::json)
          FROM sequence_alerts a
          WHERE a.timer_id = t.id
        )
      ) ORDER BY t.sort_order
    )
    FROM sequence_timers t
    WHERE t.sequence_id = p_sequence_id
  );
END;
$$;

-- =====================================================================
-- RPC: Update SMS session progress
-- =====================================================================
CREATE OR REPLACE FUNCTION update_sms_session_progress(
  p_session_id UUID,
  p_step_index INT,
  p_status TEXT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session RECORD;
BEGIN
  UPDATE sms_sessions
  SET 
    current_step_index = p_step_index,
    current_step_started_at = NOW(),
    last_activity_at = NOW(),
    status = COALESCE(p_status, status),
    completed_at = CASE WHEN p_status = 'completed' THEN NOW() ELSE completed_at END
  WHERE id = p_session_id
  RETURNING * INTO v_session;
  
  RETURN json_build_object('session', row_to_json(v_session));
END;
$$;

-- =====================================================================
-- RPC: Record SMS step response
-- =====================================================================
CREATE OR REPLACE FUNCTION record_sms_step_response(
  p_session_id UUID,
  p_step_index INT,
  p_timer_id UUID,
  p_step_type TEXT,
  p_prompt TEXT,
  p_raw_response TEXT,
  p_parsed_response JSONB,
  p_media_url TEXT DEFAULT NULL,
  p_step_sent_at TIMESTAMPTZ DEFAULT NULL,
  p_expected_duration INT DEFAULT NULL,
  p_is_valid BOOLEAN DEFAULT true,
  p_validation_error TEXT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_response RECORD;
  v_actual_duration INT;
  v_variance INT;
BEGIN
  -- Calculate timing
  IF p_step_sent_at IS NOT NULL THEN
    v_actual_duration := EXTRACT(EPOCH FROM (NOW() - p_step_sent_at))::INT;
    IF p_expected_duration IS NOT NULL THEN
      v_variance := v_actual_duration - p_expected_duration;
    END IF;
  END IF;
  
  INSERT INTO sms_step_responses (
    session_id, step_index, timer_id, step_type, prompt,
    raw_response, parsed_response, media_url,
    step_sent_at, response_received_at,
    expected_duration_seconds, actual_duration_seconds, variance_seconds,
    is_valid, validation_error
  ) VALUES (
    p_session_id, p_step_index, p_timer_id, p_step_type, p_prompt,
    p_raw_response, p_parsed_response, p_media_url,
    COALESCE(p_step_sent_at, NOW()), NOW(),
    p_expected_duration, v_actual_duration, v_variance,
    p_is_valid, p_validation_error
  )
  ON CONFLICT (session_id, step_index) DO UPDATE SET
    raw_response = EXCLUDED.raw_response,
    parsed_response = EXCLUDED.parsed_response,
    media_url = EXCLUDED.media_url,
    response_received_at = NOW(),
    actual_duration_seconds = v_actual_duration,
    variance_seconds = v_variance,
    is_valid = EXCLUDED.is_valid,
    validation_error = EXCLUDED.validation_error
  RETURNING * INTO v_response;
  
  -- Update session activity
  UPDATE sms_sessions SET last_activity_at = NOW() WHERE id = p_session_id;
  
  RETURN json_build_object('response', row_to_json(v_response));
END;
$$;

-- =====================================================================
-- RPC: Get active SMS session for phone
-- =====================================================================
CREATE OR REPLACE FUNCTION get_active_sms_session(p_phone_number TEXT)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session RECORD;
  v_sequence RECORD;
  v_timers JSON;
BEGIN
  SELECT * INTO v_session
  FROM sms_sessions
  WHERE phone_number = p_phone_number AND status = 'active';
  
  IF v_session IS NULL THEN
    RETURN json_build_object('session', NULL);
  END IF;
  
  SELECT * INTO v_sequence FROM sequences WHERE id = v_session.sequence_id;
  
  SELECT get_sequence_timers_for_sms(v_session.sequence_id) INTO v_timers;
  
  RETURN json_build_object(
    'session', row_to_json(v_session),
    'sequence', json_build_object(
      'id', v_sequence.id,
      'name', v_sequence.sequence_name,
      'about', v_sequence.about
    ),
    'timers', v_timers
  );
END;
$$;

-- =====================================================================
-- RPC: Get paused SMS session
-- =====================================================================
CREATE OR REPLACE FUNCTION get_paused_sms_session(p_phone_number TEXT)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session RECORD;
BEGIN
  SELECT * INTO v_session
  FROM sms_sessions
  WHERE phone_number = p_phone_number AND status = 'paused'
  ORDER BY last_activity_at DESC
  LIMIT 1;
  
  RETURN json_build_object('session', row_to_json(v_session));
END;
$$;

-- =====================================================================
-- RPC: Get next queued assignment
-- =====================================================================
CREATE OR REPLACE FUNCTION get_next_queued_sms(p_phone_number TEXT)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_queued RECORD;
BEGIN
  SELECT * INTO v_queued
  FROM sms_queue
  WHERE phone_number = p_phone_number 
    AND status = 'pending'
    AND (expires_at IS NULL OR expires_at > NOW())
  ORDER BY 
    CASE priority WHEN 'emergency' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END,
    queued_at
  LIMIT 1;
  
  RETURN json_build_object('queued', row_to_json(v_queued));
END;
$$;

-- =====================================================================
-- RPC: Log SMS message
-- =====================================================================
CREATE OR REPLACE FUNCTION log_sms_message(
  p_phone_number TEXT,
  p_session_id UUID,
  p_direction TEXT,
  p_body TEXT,
  p_media_urls JSONB DEFAULT '[]',
  p_twilio_sid TEXT DEFAULT NULL,
  p_step_index INT DEFAULT NULL,
  p_step_type TEXT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_log RECORD;
BEGIN
  INSERT INTO sms_message_log (
    phone_number, session_id, direction, body, media_urls, twilio_sid, step_index, step_type
  ) VALUES (
    p_phone_number, p_session_id, p_direction, p_body, p_media_urls, p_twilio_sid, p_step_index, p_step_type
  )
  RETURNING * INTO v_log;
  
  RETURN json_build_object('log', row_to_json(v_log));
END;
$$;

-- Grant permissions
GRANT EXECUTE ON FUNCTION get_or_create_sms_session TO service_role;
GRANT EXECUTE ON FUNCTION get_sequence_timers_for_sms TO service_role;
GRANT EXECUTE ON FUNCTION update_sms_session_progress TO service_role;
GRANT EXECUTE ON FUNCTION record_sms_step_response TO service_role;
GRANT EXECUTE ON FUNCTION get_active_sms_session TO service_role;
GRANT EXECUTE ON FUNCTION get_paused_sms_session TO service_role;
GRANT EXECUTE ON FUNCTION get_next_queued_sms TO service_role;
GRANT EXECUTE ON FUNCTION log_sms_message TO service_role;
