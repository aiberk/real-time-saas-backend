/**
 * Viewer Events Service
 *
 * Tracks viewer interactions with public sequences and sends them
 * to the viewer_events table in chunks (after each step/timer completes).
 *
 * Events are buffered locally and flushed:
 * - After each timer completes
 * - After each action step is answered
 * - On session end
 * - Periodically (every 30s as fallback)
 */

import { supabase } from "../lib/supabase";

// ============================================
// Types
// ============================================

export type EventType =
  | "session_start"
  | "session_complete"
  | "timer_start"
  | "timer_complete"
  | "timer_skip"
  | "action_step_start"
  | "action_step_answer"
  | "action_step_skip"
  | "pause"
  | "resume"
  | "time_adjustments"
  | "alert_shown"
  | "alert_dismissed"
  | "visibility_change"
  | "playback_start"
  | "ai_question_asked"
  | "manager_email_sent";

export type AdjustmentType = "add" | "subtract";
export type AdjustmentSource = "manual" | "interactive_alert" | "auto_adapt";

interface BufferedEvent {
  event_type: EventType;
  event_timestamp: string;
  event_data: Record<string, unknown>;
}

interface TimeAdjustmentAggregate {
  total: number;
  count: number;
  sources: AdjustmentSource[];
}

interface ValueMetadata {
  hasValue?: boolean;
  valueLength?: number;
  isBase64?: boolean;
  truncated?: boolean;
  originalLength?: number;
}

// ============================================
// Service
// ============================================

class ViewerEventsService {
  private sessionId: string | null = null;
  private sequenceId: string | null = null;
  private eventBuffer: BufferedEvent[] = [];
  private isFlushing: boolean = false;
  private isDestroyed: boolean = false;
  private flushInterval: ReturnType<typeof setInterval> | null = null;
  private isInitialized: boolean = false;
  private timeAdjustments: Record<string, TimeAdjustmentAggregate> = {};
  private readonly MAX_BUFFER_SIZE = 50;
  private visibilityHandler: (() => void) | null = null;

  /**
   * Initialize a new viewing session
   */
  init(sequenceId: string): string | null {
    if (this.isInitialized && this.sequenceId === sequenceId) {
      return this.sessionId;
    }

    const storageKey = `viewer_events_session_${sequenceId}`;
    let sessionId = sessionStorage.getItem(storageKey);

    if (!sessionId) {
      sessionId = crypto.randomUUID();
      sessionStorage.setItem(storageKey, sessionId);
    }

    this.sessionId = sessionId;
    this.sequenceId = sequenceId;
    this.eventBuffer = [];
    this.isInitialized = true;
    this.isDestroyed = false;

    // Set up periodic flush as fallback (every 30s)
    this.flushInterval = setInterval(() => this.flush(), 30000);

    // Use visibilitychange + sendBeacon for reliable exit tracking.
    // beforeunload is unreliable on mobile — visibilitychange("hidden")
    // fires consistently across all platforms.
    this.visibilityHandler = () => {
      if (document.visibilityState === "hidden") {
        this.flush(true);
      }
    };
    document.addEventListener("visibilitychange", this.visibilityHandler);

    return sessionId;
  }

  /**
   * Add an event to the buffer
   */
  track(eventType: EventType, eventData: Record<string, unknown> = {}): void {
    if (!this.isInitialized) {
      console.warn("ViewerEventsService not initialized");
      return;
    }

    this.eventBuffer.push({
      event_type: eventType,
      event_timestamp: new Date().toISOString(),
      event_data: eventData,
    });

    // Auto-flush when buffer hits cap to prevent memory bloat
    if (this.eventBuffer.length >= this.MAX_BUFFER_SIZE) {
      this.flush();
    }
  }

  /**
   * Flush buffered events to the database.
   * @param isExiting - If true, uses navigator.sendBeacon() as a "last gasp"
   *                    safety net for tab close / background transitions.
   */
  async flush(isExiting = false): Promise<void> {
    this._flushTimeAdjustments();

    if (
      !this.isInitialized ||
      this.eventBuffer.length === 0 ||
      this.isFlushing
    ) {
      return;
    }

    const eventsToSend = [...this.eventBuffer];
    this.eventBuffer = [];
    this.isFlushing = true;

    const payload = eventsToSend.map((event) => ({
      sequence_id: this.sequenceId,
      session_id: this.sessionId,
      event_type: event.event_type,
      event_timestamp: event.event_timestamp,
      event_data: event.event_data,
      chunk_id: crypto.randomUUID(),
    }));

    // If the user is leaving, use the Beacon API (fire-and-forget).
    // sendBeacon is the only reliable way to deliver data after the page
    // is hidden/closed — fetch and XHR are cancelled by the browser.
    if (isExiting && typeof navigator !== "undefined" && navigator.sendBeacon) {
      const blob = new Blob([JSON.stringify(payload)], {
        type: "application/json",
      });
      navigator.sendBeacon(
        `${import.meta.env.VITE_SUPABASE_URL}/rest/v1/viewer_events?apikey=${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
        blob,
      );
      this.isFlushing = false;
      return;
    }

    try {
      const { error } = await supabase.from("viewer_events").insert(payload);

      if (error) {
        // Don't re-queue on 4xx — the data itself is bad and will never succeed.
        // Only re-queue on transient (5xx / network) failures.
        const isClientError =
          error.code &&
          parseInt(error.code, 10) >= 400 &&
          parseInt(error.code, 10) < 500;
        if (!isClientError) {
          this.eventBuffer = [...eventsToSend, ...this.eventBuffer];
        }
        console.debug("Failed to flush viewer events:", error.message);
      }
    } catch (err) {
      // Network error — re-queue for next attempt
      this.eventBuffer = [...eventsToSend, ...this.eventBuffer];
      console.debug("Failed to flush viewer events:", err);
    } finally {
      this.isFlushing = false;
    }
  }

  /**
   * Convert aggregated time adjustments to events before flushing
   */
  private _flushTimeAdjustments(): void {
    for (const [timerId, data] of Object.entries(this.timeAdjustments)) {
      if (data.total !== 0 || data.count > 0) {
        this.track("time_adjustments", {
          timerId,
          netAdjustmentSeconds: data.total,
          adjustmentCount: data.count,
          sources: [...new Set(data.sources)],
        });
      }
    }
    this.timeAdjustments = {};
  }

  /**
   * Clean up and end the session.
   * Removes the visibility listener first to prevent a concurrent
   * "hidden" event from racing the final flush.
   */
  destroy(): void {
    if (this.isDestroyed) return;
    this.isDestroyed = true;

    // Detach the visibility listener before flushing so it can't fire
    // a second beacon while we're already draining the buffer.
    if (this.visibilityHandler) {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }

    if (this.flushInterval) {
      clearInterval(this.flushInterval);
      this.flushInterval = null;
    }

    // Final drain — page is still open (component unmount), so use
    // the normal async path, not beacon.
    this.flush();

    this.isInitialized = false;
    this.sessionId = null;
    this.sequenceId = null;
    this.eventBuffer = [];
  }

  // ============================================
  // Convenience methods for common events
  // ============================================

  sessionStart(metadata: Record<string, unknown> = {}): void {
    this.track("session_start", {
      viewRoute: window.location.pathname,
      ...metadata,
    });
  }

  sessionComplete(stats: Record<string, unknown> = {}): void {
    this.track("session_complete", stats);
    this.flush();
  }

  timerStart(
    timerId: string,
    timerName: string,
    timerIndex: number,
    plannedDuration: number,
  ): void {
    this.track("timer_start", {
      timerId,
      timerName,
      timerIndex,
      plannedDuration,
    });
  }

  timerComplete(
    timerId: string,
    timerName: string,
    plannedDuration: number,
    actualDuration: number,
  ): void {
    this.track("timer_complete", {
      timerId,
      timerName,
      plannedDuration,
      actualDuration,
      variance: actualDuration - plannedDuration,
    });
    this.flush();
  }

  timerSkip(
    timerId: string,
    timerName: string,
    timerIndex: number,
    reason: string = "user_initiated",
  ): void {
    this.track("timer_skip", { timerId, timerName, timerIndex, reason });
    this.flush();
  }

  actionStepStart(
    timerId: string,
    stepId: string,
    stepIndex: number,
    stepType: string,
    stepLabel: string,
  ): void {
    this.track("action_step_start", {
      timerId,
      stepId,
      stepIndex,
      stepType,
      stepLabel,
    });
  }

  actionStepAnswer(
    timerId: string,
    stepId: string,
    stepType: string,
    stepLabel: string,
    value: unknown,
    timeToComplete: number | null,
  ): void {
    const mediaTypes = ["photo", "signature", "drawing", "video"];

    let finalValue = value;
    let valueMetadata: ValueMetadata = {};

    if (mediaTypes.includes(stepType)) {
      finalValue = value;
      valueMetadata = {
        hasValue: !!value,
        valueLength: typeof value === "string" ? value.length : 0,
        isBase64: typeof value === "string" && value.startsWith("data:"),
      };
    } else if (typeof value === "string" && value.length > 1000) {
      finalValue = value.substring(0, 1000) + "...[truncated]";
      valueMetadata = { truncated: true, originalLength: value.length };
    }

    this.track("action_step_answer", {
      timerId,
      stepId,
      stepType,
      stepLabel,
      value: finalValue,
      valueMetadata,
      timeToCompleteSeconds: timeToComplete,
    });
    this.flush();
  }

  actionStepSkip(
    timerId: string,
    stepId: string,
    stepType: string,
    reason: string = "user_initiated",
  ): void {
    this.track("action_step_skip", { timerId, stepId, stepType, reason });
    this.flush();
  }

  pause(
    timerId: string,
    elapsedSeconds: number,
    remainingSeconds: number,
  ): void {
    this.track("pause", { timerId, elapsedSeconds, remainingSeconds });
  }

  resume(timerId: string, pauseDurationSeconds: number): void {
    this.track("resume", { timerId, pauseDurationSeconds });
  }

  timeAdjustment(
    timerId: string,
    adjustmentType: AdjustmentType,
    adjustmentSeconds: number,
    source: AdjustmentSource = "manual",
  ): void {
    if (!this.timeAdjustments[timerId]) {
      this.timeAdjustments[timerId] = { total: 0, count: 0, sources: [] };
    }

    const seconds =
      adjustmentType === "subtract" ? -adjustmentSeconds : adjustmentSeconds;
    this.timeAdjustments[timerId].total += seconds;
    this.timeAdjustments[timerId].count += 1;
    this.timeAdjustments[timerId].sources.push(source);
  }

  alertShown(
    timerId: string,
    alertId: string,
    alertType: string,
    alertMessage: string,
  ): void {
    this.track("alert_shown", { timerId, alertId, alertType, alertMessage });
  }

  alertDismissed(
    alertId: string,
    dismissMethod: string,
    timeVisibleSeconds: number,
  ): void {
    this.track("alert_dismissed", {
      alertId,
      dismissMethod,
      timeVisibleSeconds,
    });
  }

  visibilityChange(
    visible: boolean,
    hiddenDurationSeconds: number | null = null,
  ): void {
    this.track("visibility_change", {
      visible,
      ...(hiddenDurationSeconds !== null && { hiddenDurationSeconds }),
    });
  }

  playbackStart(timerId: string, timerIndex: number): void {
    this.track("playback_start", { timerId, timerIndex });
  }

  aiQuestionAsked(
    timerId: string,
    timerName: string,
    question: string,
    answer: string | null,
  ): void {
    this.track("ai_question_asked", {
      timerId,
      timerName,
      question:
        question.length > 500 ? question.substring(0, 500) + "..." : question,
      answerLength: answer?.length || 0,
      hasAnswer: !!answer,
    });
    this.flush();
  }

  managerEmailSent(
    timerId: string,
    timerName: string,
    question: string,
    managerEmail: string,
  ): void {
    this.track("manager_email_sent", {
      timerId,
      timerName,
      question:
        question.length > 500 ? question.substring(0, 500) + "..." : question,
      managerEmail,
    });
    this.flush();
  }
}

// Export singleton instance
export const viewerEvents = new ViewerEventsService();
