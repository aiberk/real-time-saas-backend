// SMS Send - Outbound SMS helper via Twilio
// Used by other functions to send SMS messages

import { corsHeaders, handleCors } from "../_shared/cors.ts";
import { createServiceClient } from "../_shared/supabase.ts";

const TWILIO_ACCOUNT_SID = Deno.env.get("TWILIO_ACCOUNT_SID");
const TWILIO_AUTH_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN");
const TWILIO_PHONE_NUMBER = Deno.env.get("TWILIO_PHONE_NUMBER");

interface SendRequest {
  to: string;
  body: string;
  mediaUrl?: string;
  sessionId?: string;
  stepIndex?: number;
  stepType?: string;
}

interface TriggerRequest {
  action:
    | "start_sequence"
    | "send_reminder"
    | "send_notification"
    | "queue_sequence";
  phoneNumber: string;
  sequenceId?: string;
  assignmentId?: string;
  message?: string;
  dueDate?: string;
  priority?: "normal" | "urgent" | "emergency";
}

Deno.serve(async (req) => {
  const corsResponse = handleCors(req);
  if (corsResponse) return corsResponse;

  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  // Verify internal API key — no debug logging of key presence or match result
  const apiKey = req.headers.get("X-API-Key");
  const expectedKey = Deno.env.get("INTERNAL_API_KEY");

  if (!apiKey || apiKey !== expectedKey) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const body = await req.json();

    // Check if this is a trigger action or direct send
    if (body.action) {
      return await handleTriggerAction(body as TriggerRequest);
    } else {
      return await handleDirectSend(body as SendRequest);
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[SMS-Send] Error:", msg);
    return new Response(JSON.stringify({ error: msg }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

async function handleDirectSend(request: SendRequest): Promise<Response> {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_PHONE_NUMBER) {
    return new Response(JSON.stringify({ error: "Twilio not configured" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const phone = normalizePhone(request.to);
  if (!phone) return errorResponse(`Invalid phone number: ${request.to}`);

  // Check opt-out for direct sends too — don't bypass compliance
  const supabase = createServiceClient();
  if (await isOptedOut(supabase, phone)) {
    return optOutResponse();
  }

  const result = await sendSMS(phone, request.body, request.mediaUrl);

  if (!result.success) {
    return new Response(JSON.stringify(result), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // Log outbound message only after successful send
  await supabase
    .rpc("log_sms_message", {
      p_phone_number: phone,
      p_session_id: request.sessionId || null,
      p_direction: "outbound",
      p_body: request.body,
      p_media_urls: request.mediaUrl
        ? JSON.stringify([request.mediaUrl])
        : "[]",
      p_twilio_sid: result.sid || null,
      p_step_index: request.stepIndex ?? null,
      p_step_type: request.stepType || null,
    })
    .then(({ error: logErr }) => {
      if (logErr) console.error("[SMS] Failed to log message:", logErr.message);
    });

  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function handleTriggerAction(request: TriggerRequest): Promise<Response> {
  const supabase = createServiceClient();
  const phone = normalizePhone(request.phoneNumber);
  if (!phone)
    return errorResponse(`Invalid phone number: ${request.phoneNumber}`);

  // Check if user has opted out
  if (await isOptedOut(supabase, phone)) {
    return optOutResponse();
  }

  switch (request.action) {
    case "start_sequence":
    case "queue_sequence": {
      // Both actions queue the sequence — session is created when user replies START
      if (!request.sequenceId) {
        return errorResponse("sequenceId required");
      }
      return await queueSequence(
        supabase,
        phone,
        request.sequenceId,
        request.assignmentId,
        request.priority ?? "normal",
        request.message,
        request.dueDate,
      );
    }

    case "send_reminder": {
      const { data: activeData } = await supabase.rpc(
        "get_active_sms_session",
        { p_phone_number: phone },
      );

      if (!activeData?.session) {
        return errorResponse("No active session");
      }

      const currentTimer =
        activeData.timers?.[activeData.session.current_step_index];
      const reminderMsg =
        request.message ||
        `⏰ Reminder: ${currentTimer?.title || "Current step"}\nReply when ready to continue.`;

      const sendResult = await sendSMS(phone, reminderMsg);
      if (!sendResult.success) {
        return errorResponse(`SMS send failed: ${sendResult.error}`);
      }

      await supabase
        .rpc("log_sms_message", {
          p_phone_number: phone,
          p_session_id: activeData.session.id,
          p_direction: "outbound",
          p_body: reminderMsg,
          p_twilio_sid: sendResult.sid || null,
        })
        .then(({ error: logErr }) => {
          if (logErr)
            console.error("[SMS] Failed to log message:", logErr.message);
        });

      return new Response(
        JSON.stringify({ success: true, messageSid: sendResult.sid }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    case "send_notification": {
      if (!request.message) {
        return errorResponse("message required");
      }

      const sendResult = await sendSMS(phone, request.message);
      if (!sendResult.success) {
        return errorResponse(`SMS send failed: ${sendResult.error}`);
      }

      await supabase
        .rpc("log_sms_message", {
          p_phone_number: phone,
          p_session_id: null,
          p_direction: "outbound",
          p_body: request.message,
          p_twilio_sid: sendResult.sid || null,
        })
        .then(({ error: logErr }) => {
          if (logErr)
            console.error("[SMS] Failed to log message:", logErr.message);
        });

      return new Response(
        JSON.stringify({ success: true, messageSid: sendResult.sid }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    default:
      return errorResponse(`Unknown action: ${request.action}`);
  }
}

async function queueSequence(
  supabase: ReturnType<typeof createServiceClient>,
  phone: string,
  sequenceId: string,
  assignmentId?: string,
  priority: "normal" | "urgent" | "emergency" = "normal",
  message?: string,
  dueDate?: string,
): Promise<Response> {
  // Get sequence name — falls back to "Task" if not found
  const { data: sequence } = await supabase
    .from("sequences")
    .select("sequence_name")
    .eq("id", sequenceId)
    .single();

  const sequenceName = sequence?.sequence_name || "Task";

  // Send the notification SMS BEFORE inserting the queue record.
  // If the SMS fails, we don't create an orphaned "pending" record
  // that the user never received.

  // Get all pending tasks for this phone to build the message
  // NOTE: There is a TOCTOU race here — two concurrent callers for the same phone
  // will read the same count, both tell the user they have N tasks, then both insert.
  // The user ends up with N+1 tasks but was told N. For a notification this is
  // cosmetically wrong rather than dangerous. Fix by inserting first and reading
  // the count post-insert if exact counts matter.
  const { data: existingQueued } = await supabase
    .from("sms_queue")
    .select("id, sequence_name, priority, message, due_date")
    .eq("phone_number", phone)
    .eq("status", "pending")
    .order("priority", { ascending: true })
    .order("queued_at", { ascending: true });

  // Build the notification message based on how many tasks will exist after this one
  const totalAfterInsert = (existingQueued?.length ?? 0) + 1;
  let queueMsg: string;

  if (totalAfterInsert === 1) {
    queueMsg = `📋 New task: "${sequenceName}"`;
    if (message) queueMsg += `\n💬 ${message}`;
    if (dueDate) {
      const due = new Date(dueDate);
      const formatted = due.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
      queueMsg += `\n📅 Due: ${formatted}`;
    }
    queueMsg += `\n\nReply START to begin.`;
  } else {
    queueMsg = `📋 You have ${totalAfterInsert} tasks:\n\n`;
    existingQueued?.forEach((task, i) => {
      const priorityIcon =
        task.priority === "urgent"
          ? "🔴 "
          : task.priority === "emergency"
            ? "🚨 "
            : "";
      queueMsg += `${i + 1}) ${priorityIcon}${task.sequence_name || "Task"}\n`;
    });
    // Add the new task being queued
    const newIcon =
      priority === "urgent" ? "🔴 " : priority === "emergency" ? "🚨 " : "";
    queueMsg += `${totalAfterInsert}) ${newIcon}${sequenceName}\n`;
    queueMsg += `\nReply with number to start (e.g., 1)`;
  }

  // Send SMS first — if this fails, no orphaned queue record
  const sendResult = await sendSMS(phone, queueMsg);
  if (!sendResult.success) {
    return errorResponse(`SMS send failed: ${sendResult.error}`);
  }

  // SMS succeeded — now insert the queue record
  const { data: queued, error } = await supabase
    .from("sms_queue")
    .insert({
      phone_number: phone,
      sequence_id: sequenceId,
      assignment_id: assignmentId || null,
      sequence_name: sequenceName,
      priority,
      status: "pending",
      message: message || null,
      due_date: dueDate || null,
    })
    .select()
    .single();

  if (error) {
    // SMS was sent but DB insert failed — server-side error, not bad request
    console.error(
      "[SMS-Send] Queue insert failed after SMS was sent:",
      error.message,
    );
    return serverErrorResponse(`Failed to queue: ${error.message}`);
  }

  await supabase
    .rpc("log_sms_message", {
      p_phone_number: phone,
      p_session_id: null,
      p_direction: "outbound",
      p_body: queueMsg,
      p_twilio_sid: sendResult.sid || null,
    })
    .then(({ error: logErr }) => {
      if (logErr) console.error("[SMS] Failed to log message:", logErr.message);
    });

  return new Response(
    JSON.stringify({
      success: true,
      queued: true,
      queueId: queued.id,
      messageSid: sendResult.sid,
    }),
    {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
}

async function sendSMS(
  to: string,
  body: string,
  mediaUrl?: string,
): Promise<{ success: boolean; sid?: string; error?: string }> {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_PHONE_NUMBER) {
    console.error("[SMS] Twilio credentials not configured");
    return { success: false, error: "Twilio not configured" };
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;

  const formData = new URLSearchParams();
  formData.append("To", to);
  formData.append("From", TWILIO_PHONE_NUMBER);
  formData.append("Body", body);

  if (mediaUrl) {
    formData.append("MediaUrl", mediaUrl);
  }

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization:
          "Basic " + btoa(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formData.toString(),
    });

    const result = await response.json();

    if (!response.ok) {
      console.error("[SMS] Twilio error:", result);
      return { success: false, error: result.message || "Send failed" };
    }

    console.log(`[SMS] Sent to ${to}: ${result.sid}`);
    return { success: true, sid: result.sid };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[SMS] Send error:", msg);
    return { success: false, error: msg };
  }
}

/** Normalize US phone to E.164. International numbers are not supported.
 *  Returns null on unrecognizable format so callers can return a 400. */
function normalizePhone(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

function errorResponse(message: string): Response {
  return new Response(JSON.stringify({ success: false, error: message }), {
    status: 400,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function serverErrorResponse(message: string): Response {
  return new Response(JSON.stringify({ success: false, error: message }), {
    status: 500,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** Check if a phone number has opted out of SMS. Extracted to avoid duplication. */
async function isOptedOut(
  supabase: ReturnType<typeof createServiceClient>,
  phone: string,
): Promise<boolean> {
  const { data } = await supabase
    .from("sms_opt_outs")
    .select("opted_out_at, opted_back_in_at")
    .eq("phone_number", phone)
    .single();
  return !!(data?.opted_out_at && !data.opted_back_in_at);
}

function optOutResponse(): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: "User has opted out of SMS notifications",
    }),
    {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
}
