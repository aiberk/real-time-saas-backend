// SMS Webhook - Twilio incoming message handler
// Routes SMS messages through a state machine: active → paused → queued → idle
// Processes 15+ step types with per-type validation and response parsing

import { createServiceClient } from "../_shared/supabase.ts";

const TWILIO_AUTH_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Timer {
  id: string;
  title: string;
  message: string;
  total_seconds: number;
  metadata: {
    stepType?: string;
    type?: string;
    actionConfig?: ActionConfig;
    instructions?: string[];
    displayMode?: "list" | "paragraph";
    requireAcknowledgment?: boolean;
    prompt?: string;
  };
}

interface ActionConfig {
  type: string;
  prompt: string;
  required: boolean;
  options?: string[];
  max?: number;
  min?: number;
  unit?: string;
}

interface Session {
  id: string;
  phone_number: string;
  sequence_id: string;
  current_step_index: number;
  current_step_started_at: string;
  status: string;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Normalize US phone to E.164. Returns null on unrecognizable format. */
function normalizePhone(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

/** Single source of truth for step type resolution. */
function resolveStepType(timer: Timer): string {
  const meta = timer.metadata?.stepType || timer.metadata?.type;
  if (meta === "instruction") return "instruction";
  if (meta === "action" && timer.metadata?.actionConfig?.type) {
    return timer.metadata.actionConfig.type;
  }
  return "countdown";
}

/** Validate Twilio webhook signature using HMAC-SHA1 via Web Crypto. */
async function validateTwilioSignature(
  req: Request,
  formParams: Record<string, string>,
): Promise<boolean> {
  if (!TWILIO_AUTH_TOKEN) return false;
  const signature = req.headers.get("X-Twilio-Signature");
  if (!signature) return false;

  const data =
    req.url +
    Object.keys(formParams)
      .sort()
      .map((k) => `${k}${formParams[k]}`)
      .join("");

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(TWILIO_AUTH_TOKEN),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))) === signature;
}

// ---------------------------------------------------------------------------
// Entry point — parse Twilio form data, validate, route
// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  try {
    const formData = await req.formData();
    const from = formData.get("From") as string;
    const body = ((formData.get("Body") as string) || "").trim();
    const messageSid = formData.get("MessageSid") as string;

    // Validate Twilio signature — reject forged requests
    const formParams: Record<string, string> = {};
    formData.forEach((v, k) => {
      formParams[k] = v as string;
    });
    if (!(await validateTwilioSignature(req, formParams))) {
      console.warn(
        "[SMS] Signature validation failed — possible forgery or URL mismatch",
      );
      return new Response("Forbidden", { status: 403 });
    }

    // Collect media URLs
    const mediaUrls: string[] = [];
    for (
      let i = 0;
      i < parseInt((formData.get("NumMedia") as string) || "0");
      i++
    ) {
      const url = formData.get(`MediaUrl${i}`) as string;
      if (url) mediaUrls.push(url);
    }

    const phone = normalizePhone(from);
    if (!phone) {
      return new Response(twiml("Invalid phone number format."), {
        headers: { "Content-Type": "text/xml" },
      });
    }

    const supabase = createServiceClient();

    // Log inbound
    await supabase
      .rpc("log_sms_message", {
        p_phone_number: phone,
        p_session_id: null,
        p_direction: "inbound",
        p_body: body,
        p_media_urls: JSON.stringify(mediaUrls),
        p_twilio_sid: messageSid,
      })
      .then(({ error }) => {
        if (error) console.error("[SMS] Log failed:", error.message);
      });

    const response = await routeIncomingSMS(
      supabase,
      phone,
      body,
      body.toUpperCase(),
      mediaUrls,
    );
    return new Response(twiml(response), {
      headers: { "Content-Type": "text/xml" },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[SMS] Webhook error:", msg);
    return new Response(twiml("Something went wrong. Please try again."), {
      headers: { "Content-Type": "text/xml" },
    });
  }
});

// ---------------------------------------------------------------------------
// State machine router — the core routing logic
//
// Priority order:
//   1. Active session → control commands or step response
//   2. Paused session → RESUME
//   3. Queue → LIST, numbered selection, START
//   4. No context → help message
// ---------------------------------------------------------------------------

async function routeIncomingSMS(
  supabase: ReturnType<typeof createServiceClient>,
  phone: string,
  message: string,
  upper: string,
  mediaUrls: string[],
): Promise<string> {
  // 1. Active session — handle control commands or process step response
  const { data: activeData } = await supabase.rpc("get_active_sms_session", {
    p_phone_number: phone,
  });

  if (activeData?.session) {
    const session = activeData.session;
    const timers = activeData.timers || [];

    // Control commands
    if (upper === "CANCEL" || upper === "EXIT") {
      await supabase.rpc("update_sms_session_progress", {
        p_session_id: session.id,
        p_step_index: session.current_step_index,
        p_status: "cancelled",
      });
      return "Task cancelled. Reply LIST to see tasks or START for next task.";
    }

    if (upper === "PAUSE" || upper === "LATER") {
      await supabase.rpc("update_sms_session_progress", {
        p_session_id: session.id,
        p_step_index: session.current_step_index,
        p_status: "paused",
      });
      return `Task paused at step ${session.current_step_index + 1}. Reply RESUME to continue.`;
    }

    if (upper === "OPTOUT" || upper === "UNSUBSCRIBE") {
      await supabase.rpc("update_sms_session_progress", {
        p_session_id: session.id,
        p_step_index: session.current_step_index,
        p_status: "cancelled",
      });
      await supabase.from("sms_opt_outs").upsert({
        phone_number: phone,
        opted_out_at: new Date().toISOString(),
      });
      return "You've been unsubscribed. Contact your administrator to re-enable.";
    }

    if (
      upper === "START" &&
      session.current_step_index === 0 &&
      timers.length > 0
    ) {
      return formatStepMessage(timers, 0, activeData.sequence?.name);
    }
    if (upper === "LIST" || upper === "TASKS")
      return await listQueuedTasks(supabase, phone);
    if (upper === "STATUS") {
      const t = timers[session.current_step_index];
      return `Progress: Step ${session.current_step_index + 1}/${timers.length}\nCurrent: ${t?.title || "Unknown"}`;
    }
    if (upper === "HELP")
      return "Commands: PAUSE, CANCEL, SKIP, STATUS, LIST, RESUME";

    // Not a command → process as step response
    return await processStepResponse(
      supabase,
      session,
      timers,
      activeData.sequence,
      message,
      upper,
      mediaUrls,
    );
  }

  // 2. Paused session → RESUME
  const { data: pausedData } = await supabase.rpc("get_paused_sms_session", {
    p_phone_number: phone,
  });

  if (pausedData?.session && upper === "RESUME") {
    await supabase.rpc("update_sms_session_progress", {
      p_session_id: pausedData.session.id,
      p_step_index: pausedData.session.current_step_index,
      p_status: "active",
    });
    const { data: resumed } = await supabase.rpc("get_active_sms_session", {
      p_phone_number: phone,
    });
    if (resumed?.session && resumed?.timers) {
      return `Resuming...\n\n${formatStepMessage(resumed.timers, resumed.session.current_step_index, resumed.sequence?.name)}`;
    }
    return "Session resumed. Reply STATUS to see progress.";
  }

  // 3. Queue — LIST, numbered selection, START
  const { data: queuedData } = await supabase.rpc("get_next_queued_sms", {
    p_phone_number: phone,
  });

  if (upper === "LIST" || upper === "TASKS")
    return await listQueuedTasks(supabase, phone);

  const taskNum = parseInt(message);
  if (!isNaN(taskNum) && taskNum >= 1)
    return await startTaskByNumber(supabase, phone, taskNum);

  if (queuedData?.queued && upper === "START")
    return await startQueuedTask(supabase, phone, queuedData.queued);

  // 4. No context
  if (pausedData?.session)
    return "You have a paused session. Reply RESUME to continue.";
  if (queuedData?.queued)
    return `You have "${queuedData.queued.sequence_name || "a task"}" waiting. Reply START.`;
  return "No active tasks. Reply LIST to check for tasks.";
}

// ---------------------------------------------------------------------------
// Step processing — validate response, record it, advance
// ---------------------------------------------------------------------------

async function processStepResponse(
  supabase: ReturnType<typeof createServiceClient>,
  session: Session,
  timers: Timer[],
  sequence: { id: string; name: string } | null,
  message: string,
  upper: string,
  mediaUrls: string[],
): Promise<string> {
  const idx = session.current_step_index;
  const timer = timers[idx];
  if (!timer) return "No current step found. Reply STATUS.";

  const stepType = resolveStepType(timer);
  const actionConfig = timer.metadata?.actionConfig;

  // SKIP — blocked if step is required
  if (upper === "SKIP") {
    if (actionConfig?.required)
      return "This step is required and cannot be skipped.";
    return await advanceToNextStep(supabase, session, timers, sequence, idx);
  }

  // Validate response against step type
  const v = validateResponse(stepType, message, upper, mediaUrls, actionConfig);
  if (!v.valid) return v.error || "Invalid response. Please try again.";

  // Record response
  await supabase.rpc("record_sms_step_response", {
    p_session_id: session.id,
    p_step_index: idx,
    p_timer_id: timer.id,
    p_step_type: stepType,
    p_prompt: actionConfig?.prompt || timer.message,
    p_raw_response: message,
    p_parsed_response: JSON.stringify(v.value),
    p_media_url: mediaUrls[0] || null,
    p_step_sent_at: session.current_step_started_at,
    p_is_valid: true,
  });

  return await advanceToNextStep(supabase, session, timers, sequence, idx);
}

async function advanceToNextStep(
  supabase: ReturnType<typeof createServiceClient>,
  session: Session,
  timers: Timer[],
  sequence: { id: string; name: string } | null,
  currentIndex: number,
): Promise<string> {
  const nextIndex = currentIndex + 1;

  // Sequence complete
  if (nextIndex >= timers.length) {
    await supabase.rpc("update_sms_session_progress", {
      p_session_id: session.id,
      p_step_index: currentIndex,
      p_status: "completed",
    });
    const [{ data: next }, { data: pausedSessions }] = await Promise.all([
      supabase.rpc("get_next_queued_sms", {
        p_phone_number: session.phone_number,
      }),
      supabase
        .from("sms_sessions")
        .select("id")
        .eq("phone_number", session.phone_number)
        .eq("status", "paused"),
    ]);
    const pausedCount = pausedSessions?.length || 0;
    let msg = `✅ ${sequence?.name || "Sequence"} complete!`;
    if (pausedCount > 0)
      msg += `\n\n⏸️ ${pausedCount} paused task(s). Reply RESUME.`;
    if (next?.queued)
      msg += `\n\nNext: "${next.queued.sequence_name}"\nReply START when ready.`;
    if (pausedCount === 0 && !next?.queued) msg += "\n\nNo more tasks.";
    return msg;
  }

  // Advance to next step
  await supabase.rpc("update_sms_session_progress", {
    p_session_id: session.id,
    p_step_index: nextIndex,
  });
  return formatStepMessage(timers, nextIndex, sequence?.name);
}

// ---------------------------------------------------------------------------
// Step message formatting — builds the SMS for each step type
// ---------------------------------------------------------------------------

function formatStepMessage(
  timers: Timer[],
  stepIndex: number,
  seqName?: string,
): string {
  const timer = timers[stepIndex];
  if (!timer) return "Step not found.";

  const prefix = `${seqName ? seqName + " " : ""}[${stepIndex + 1}/${timers.length}] ${timer.title}`;
  const stepType = resolveStepType(timer);
  const config = timer.metadata?.actionConfig;
  const prompt = config?.prompt || timer.message || "";

  // Instruction steps
  if (stepType === "instruction") {
    const instructions = timer.metadata?.instructions || [];
    let msg = prefix;
    if (timer.message) msg += `\n${timer.message}`;
    if (instructions.length > 0) {
      msg +=
        "\n\n" +
        (timer.metadata?.displayMode === "paragraph"
          ? instructions.join(" ")
          : instructions.map((i) => `• ${i}`).join("\n"));
    }
    msg +=
      timer.metadata?.requireAcknowledgment !== false
        ? "\n\nReply OK when ready."
        : "\n\nReply NEXT to continue.";
    return msg.trim();
  }

  // Countdown/timer steps
  if (stepType === "countdown") {
    const mins = Math.floor(timer.total_seconds / 60);
    const secs = timer.total_seconds % 60;
    let msg = prefix;
    if (prompt) msg += `\n${prompt}`;
    msg +=
      timer.total_seconds >= 999999
        ? "\n\nReply DONE when complete."
        : `\n\n⏱️ ${mins > 0 ? `${mins}m` : ""}${secs > 0 ? `${secs}s` : ""} - Reply NEXT when complete.`;
    return msg.trim();
  }

  // Action steps — format by type
  const typeFormats: Record<string, string> = {
    "yes-no-na": `Reply Y, N, or NA`,
    rating: `Reply 1-${config?.max || 5}`,
    number: `Enter a number${config?.min !== undefined ? ` (min: ${config.min})` : ""}${config?.max !== undefined ? ` (max: ${config.max})` : ""}${config?.unit ? ` ${config.unit}` : ""}`,
    "text-input": `Reply with text or NONE`,
    checkbox: `Reply CONFIRM or SKIP`,
    photo: `📷 Send a photo or CAN'T if unable`,
    "ai-image": `📷 Send a photo or CAN'T if unable`,
    "date-time": `Reply with date/time (e.g., Jan 15 2pm)`,
  };

  if (typeFormats[config?.type || ""]) {
    return `${prefix}\n${prompt}\n\n${typeFormats[config!.type]}`;
  }

  // Dropdown / multi-select — show numbered options
  if (config?.type === "dropdown" || config?.type === "multi-select") {
    const opts = (config.options || [])
      .map((o, i) => `${i + 1}) ${o}`)
      .join("\n");
    const hint =
      config.type === "multi-select"
        ? "Reply with numbers (e.g., 1,3,4)"
        : "Reply with number";
    return `${prefix}\n${prompt}\n\n${opts}\n\n${hint}`;
  }

  // Web-only steps (signature, video, drawing, qr-scanner)
  const webLabels: Record<string, string> = {
    signature: "📝 Signature",
    video: "🎥 Video",
    drawing: "✏️ Drawing",
    "qr-scanner": "📱 QR Scan",
  };
  if (webLabels[config?.type || ""]) {
    return `${prefix}\n${prompt}\n\n${webLabels[config!.type]} not available via SMS. Reply SKIP.`;
  }

  return `${prefix}\n${prompt}\n\nReply when ready`;
}

// ---------------------------------------------------------------------------
// Response validation — map-driven, one validator per step type
// ---------------------------------------------------------------------------

type V = { valid: boolean; value?: unknown; error?: string };
const CANT = ["CAN'T", "CANT", "CANNOT"];
const ACK = ["OK", "DONE", "NEXT", "1", "YES", "GOT IT"];
const YES_NO: Record<string, string> = { Y:"yes", YES:"yes", "1":"yes", N:"no", NO:"no", "2":"no", NA:"na", "N/A":"na", "3":"na" };

const validators: Record<string, (m: string, u: string, media: string[], c?: ActionConfig) => V> = {
  instruction:    (_m, u) => ACK.includes(u) ? { valid: true, value: "acknowledged" } : { valid: false, error: "Reply OK when ready." },
  countdown:      (_m, u) => ["NEXT","DONE","1","OK"].includes(u) ? { valid: true, value: true } : { valid: false, error: "Reply NEXT when complete." },
  timer:          (_m, u) => ["NEXT","DONE","1","OK"].includes(u) ? { valid: true, value: true } : { valid: false, error: "Reply NEXT when complete." },
  "yes-no-na":    (_m, u) => YES_NO[u] ? { valid: true, value: YES_NO[u] } : { valid: false, error: "Reply Y, N, or NA" },
  rating:         (m, _u, _media, c) => { const r = parseInt(m), max = c?.max || 5; return r >= 1 && r <= max ? { valid: true, value: r } : { valid: false, error: `Reply 1-${max}` }; },
  number:         (m, _u, _media, c) => { const n = parseFloat(m); if (isNaN(n)) return { valid: false, error: "Enter a valid number." }; if (c?.min !== undefined && n < c.min) return { valid: false, error: `Min: ${c.min}` }; if (c?.max !== undefined && n > c.max) return { valid: false, error: `Max: ${c.max}` }; return { valid: true, value: n }; },
  "text-input":   (m, u) => u === "NONE" ? { valid: true, value: null } : m.trim().length > 0 ? { valid: true, value: m.trim() } : { valid: false, error: "Reply with text or NONE" },
  checkbox:       (_m, u) => ["CONFIRM","YES","1"].includes(u) ? { valid: true, value: true } : ["SKIP","NO","0"].includes(u) ? { valid: true, value: false } : { valid: false, error: "Reply CONFIRM or SKIP" },
  dropdown:       (m, _u, _media, c) => { const opts = c?.options || [], i = parseInt(m); return i >= 1 && i <= opts.length ? { valid: true, value: opts[i-1] } : { valid: false, error: `Reply 1-${opts.length}` }; },
  "multi-select": (m, _u, _media, c) => { const opts = c?.options || [], sel = m.split(/[,\s]+/).map(s => parseInt(s)).filter(n => !isNaN(n)); if (!sel.length) return { valid: false, error: "Reply with numbers (e.g., 1,3,4)" }; if (sel.some(n => n < 1 || n > opts.length)) return { valid: false, error: `Choose 1-${opts.length}` }; return { valid: true, value: sel.map(n => opts[n-1]) }; },
  // Date-time — intentionally loose via new Date(). Raw string stored for downstream parsing.
  "date-time":    (m) => { const d = new Date(m.trim()); return !isNaN(d.getTime()) ? { valid: true, value: m.trim() } : { valid: false, error: "Enter a valid date/time." }; },
};

// Media types share one validator
const mediaV = (_m: string, u: string, media: string[]): V => {
  if (media.length > 0) return { valid: true, value: media[0] };
  return CANT.includes(u) ? { valid: true, value: "cant_complete" } : { valid: false, error: "📷 Send a photo or reply CAN'T." };
};
for (const t of ["photo", "ai-image", "ai-text", "ai-analysis"]) validators[t] = mediaV;

// Web-only types share one validator
const webV = (_m: string, u: string): V => {
  if (["SKIP","NEXT","DONE"].includes(u)) return { valid: true, value: "skipped_sms" };
  return CANT.includes(u) ? { valid: true, value: "cant_complete" } : { valid: false, error: "Not available via SMS. Reply SKIP." };
};
for (const t of ["signature", "video", "drawing", "qr-scanner"]) validators[t] = webV;

function validateResponse(stepType: string, message: string, upper: string, mediaUrls: string[], config?: ActionConfig): V {
  return validators[stepType]?.(message, upper, mediaUrls, config) ?? { valid: true, value: message.trim() };
}


// ---------------------------------------------------------------------------
// Queue management
// ---------------------------------------------------------------------------

async function listQueuedTasks(
  supabase: ReturnType<typeof createServiceClient>,
  phone: string,
): Promise<string> {
  const [{ data: active }, { data: paused }, { data: queued }] =
    await Promise.all([
      supabase
        .from("sms_sessions")
        .select("id, sequence_id, current_step_index")
        .eq("phone_number", phone)
        .eq("status", "active")
        .single(),
      supabase
        .from("sms_sessions")
        .select("id, sequence_id, current_step_index")
        .eq("phone_number", phone)
        .eq("status", "paused"),
      supabase
        .from("sms_queue")
        .select("id, sequence_name, priority")
        .eq("phone_number", phone)
        .eq("status", "pending")
        .order("priority")
        .order("queued_at"),
    ]);

  const total =
    (active ? 1 : 0) + (paused?.length || 0) + (queued?.length || 0);
  if (total === 0) return "No tasks. You'll be notified when one is assigned.";

  let msg = `📋 Your tasks (${total}):\n\n`;
  if (active) msg += `▶️ Active (step ${active.current_step_index + 1})\n`;
  paused?.forEach((s) => {
    msg += `⏸️ Paused (step ${s.current_step_index + 1})\n`;
  });
  queued?.forEach((t, i) => {
    const icon =
      t.priority === "urgent" ? "🔴 " : t.priority === "emergency" ? "🚨 " : "";
    msg += `${i + 1}) ${icon}${t.sequence_name || "Task"}\n`;
  });
  if (queued?.length) msg += "\nReply with number to start";
  return msg;
}

async function startTaskByNumber(
  supabase: ReturnType<typeof createServiceClient>,
  phone: string,
  num: number,
): Promise<string> {
  const { data: queued } = await supabase
    .from("sms_queue")
    .select("*")
    .eq("phone_number", phone)
    .eq("status", "pending")
    .order("priority")
    .order("queued_at");
  if (!queued?.length) return "No tasks in queue.";
  if (num > queued.length)
    return `Invalid. You have ${queued.length} task(s). Reply LIST.`;
  return await startQueuedTask(supabase, phone, queued[num - 1]);
}

async function startQueuedTask(
  supabase: ReturnType<typeof createServiceClient>,
  phone: string,
  task: {
    id: string;
    sequence_id: string;
    assignment_id?: string;
    sequence_name?: string;
  },
): Promise<string> {
  // Auto-pause any active session
  const { data: active } = await supabase
    .from("sms_sessions")
    .select("id, current_step_index")
    .eq("phone_number", phone)
    .eq("status", "active")
    .single();
  if (active) {
    await supabase.rpc("update_sms_session_progress", {
      p_session_id: active.id,
      p_step_index: active.current_step_index,
      p_status: "paused",
    });
  }

  // Create session
  const { data: session } = await supabase.rpc("get_or_create_sms_session", {
    p_phone_number: phone,
    p_sequence_id: task.sequence_id,
    p_assignment_id: task.assignment_id || null,
  });
  if (!session?.session) return "Failed to start task. Please try again.";

  // Verify timers exist BEFORE marking queue item as sent
  const { data: timersData } = await supabase.rpc(
    "get_sequence_timers_for_sms",
    { p_sequence_id: task.sequence_id },
  );
  const timers = timersData || [];
  if (timers.length === 0) return "This sequence has no steps. Reply LIST.";

  // Timers verified — safe to mark as sent
  await supabase
    .from("sms_queue")
    .update({ status: "sent", sent_at: new Date().toISOString() })
    .eq("id", task.id);

  return `Starting: ${task.sequence_name || "Task"}\n\n${formatStepMessage(timers, 0, task.sequence_name)}`;
}

// ---------------------------------------------------------------------------
// TwiML helpers
// ---------------------------------------------------------------------------

function twiml(message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(message)}</Message></Response>`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
