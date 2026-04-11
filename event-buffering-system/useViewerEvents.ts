/**
 * Hook to track viewer events during a public sequence viewing session.
 *
 * Key design decisions:
 * - normalizeTimer() absorbs inconsistent API naming (totalSeconds vs total_seconds)
 *   so the rest of the hook works with a clean, predictable shape.
 * - trackTimerComplete accepts an optional elapsedSeconds from the timer's internal
 *   state so "actual duration" reflects active work time, not wall-clock time that
 *   includes pauses or background idle.
 * - Every tracking function is wrapped in useCallback with strict deps so child
 *   components receiving these callbacks can stay memoized.
 * - The useEffect cleanup nullifies refs and calls destroy() to prevent events
 *   from Sequence A leaking into the buffer for Sequence B on fast navigation.
 * - visibilitychange tracking records exactly how long the app was backgrounded,
 *   letting analysts distinguish "slow worker" from "phone in pocket."
 */

import { useEffect, useRef, useCallback } from "react";
import {
  viewerEvents,
  type AdjustmentType,
  type AdjustmentSource,
} from "./viewerEvents";

// ============================================
// Types
// ============================================

interface ViewerEventsOptions {
  enabled?: boolean;
  accessMethod?: "public" | "pin" | "invite";
}

interface TrackedTimer {
  id: string;
  title?: string;
  timer_name?: string;
  totalSeconds?: number;
  total_seconds?: number;
  remainingSeconds: number;
}

interface TrackedStep {
  id?: string;
  stepId?: string;
  stepType?: string;
  type?: string;
  label?: string;
  stepLabel?: string;
  prompt?: string;
}

interface TrackedAlert {
  id: string;
  type?: string;
  alertStyle?: string;
  message: string;
}

interface UseViewerEventsReturn {
  trackSessionStart: (metadata?: Record<string, unknown>) => void;
  trackSessionComplete: (stats?: Record<string, unknown>) => void;
  trackTimerStart: (timer: TrackedTimer, timerIndex: number) => void;
  trackTimerComplete: (timer: TrackedTimer, elapsedSeconds?: number) => void;
  trackTimerSkip: (
    timer: TrackedTimer,
    timerIndex: number,
    reason?: string,
  ) => void;
  trackStepStart: (
    timerId: string,
    step: TrackedStep,
    stepIndex: number,
  ) => void;
  trackStepAnswer: (timerId: string, step: TrackedStep, value: unknown) => void;
  trackStepSkip: (timerId: string, step: TrackedStep, reason?: string) => void;
  trackPause: (timer: TrackedTimer) => void;
  trackResume: (timer: TrackedTimer) => void;
  trackTimeAdjustment: (
    timerId: string,
    adjustmentType: AdjustmentType,
    seconds: number,
    source?: AdjustmentSource,
  ) => void;
  trackAlertShown: (timerId: string, alert: TrackedAlert) => void;
  trackAlertDismissed: (
    alertId: string,
    dismissMethod: string,
    timeVisible: number,
  ) => void;
  trackPlaybackStart: (timer: TrackedTimer, timerIndex: number) => void;
}

// ============================================
// Helpers
// ============================================

/**
 * Normalize the messy TrackedTimer shape into a clean object.
 * The API returns both camelCase and snake_case variants — this
 * absorbs that inconsistency so the rest of the hook doesn't care.
 */
const normalizeTimer = (timer: TrackedTimer) => ({
  id: timer.id,
  name: timer.title || timer.timer_name || "Unknown Timer",
  total: timer.totalSeconds || timer.total_seconds || 0,
});

// ============================================
// Hook
// ============================================

export function useViewerEvents(
  sequenceId: string,
  options: ViewerEventsOptions = {},
): UseViewerEventsReturn {
  const { enabled = true, accessMethod = "public" } = options;

  const sessionStartedRef = useRef(false);
  const timerStartTimeRef = useRef<number | null>(null);
  const stepStartTimeRef = useRef<number | null>(null);
  const pauseStartTimeRef = useRef<number | null>(null);
  const hiddenAtRef = useRef<number | null>(null);

  // ==========================================
  // Session initialization & cleanup
  // ==========================================

  useEffect(() => {
    if (!enabled || !sequenceId) return;

    viewerEvents.init(sequenceId);

    const handleVisibility = (): void => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
        viewerEvents.visibilityChange(false);
      } else if (hiddenAtRef.current) {
        const duration = (Date.now() - hiddenAtRef.current) / 1000;
        viewerEvents.visibilityChange(true, duration);
        hiddenAtRef.current = null;
      }
    };

    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);

      // Nullify refs so no post-unmount tracking can fire stale data
      // into the next sequence's buffer.
      timerStartTimeRef.current = null;
      stepStartTimeRef.current = null;
      pauseStartTimeRef.current = null;
      hiddenAtRef.current = null;

      viewerEvents.destroy();
    };
  }, [sequenceId, enabled]);

  // ==========================================
  // Session actions
  // ==========================================

  const trackSessionStart = useCallback(
    (metadata: Record<string, unknown> = {}): void => {
      if (!enabled || sessionStartedRef.current) return;
      sessionStartedRef.current = true;
      viewerEvents.sessionStart({ accessMethod, ...metadata });
    },
    [enabled, accessMethod],
  );

  const trackSessionComplete = useCallback(
    (stats: Record<string, unknown> = {}): void => {
      if (enabled) viewerEvents.sessionComplete(stats);
    },
    [enabled],
  );

  // ==========================================
  // Timer actions
  // ==========================================

  const trackTimerStart = useCallback(
    (timer: TrackedTimer, timerIndex: number): void => {
      if (!enabled || !timer) return;
      const { id, name, total } = normalizeTimer(timer);
      timerStartTimeRef.current = Date.now();
      viewerEvents.timerStart(id, name, timerIndex, total);
    },
    [enabled],
  );

  const trackTimerComplete = useCallback(
    (timer: TrackedTimer, elapsedSeconds?: number): void => {
      if (!enabled || !timer) return;
      const { id, name, total } = normalizeTimer(timer);

      // Prefer caller-provided elapsed time (active time from timer state).
      // Wall-clock delta includes paused/background time and would ruin
      // efficiency analytics ("Menu Drift" etc.).
      const actualDuration =
        elapsedSeconds ??
        (timerStartTimeRef.current
          ? (Date.now() - timerStartTimeRef.current) / 1000
          : total);

      viewerEvents.timerComplete(id, name, total, actualDuration);
      timerStartTimeRef.current = null;
    },
    [enabled],
  );

  const trackTimerSkip = useCallback(
    (
      timer: TrackedTimer,
      timerIndex: number,
      reason: string = "user_initiated",
    ): void => {
      if (!enabled || !timer) return;
      const { id, name } = normalizeTimer(timer);
      viewerEvents.timerSkip(id, name, timerIndex, reason);
    },
    [enabled],
  );

  // ==========================================
  // Step actions
  // ==========================================

  const trackStepStart = useCallback(
    (timerId: string, step: TrackedStep, stepIndex: number): void => {
      if (!enabled || !step) return;
      stepStartTimeRef.current = Date.now();
      viewerEvents.actionStepStart(
        timerId,
        step.id || step.stepId || "",
        stepIndex,
        step.stepType || step.type || "",
        step.label || step.stepLabel || "",
      );
    },
    [enabled],
  );

  const trackStepAnswer = useCallback(
    (timerId: string, step: TrackedStep, value: unknown): void => {
      if (!enabled || !step) return;
      const duration = stepStartTimeRef.current
        ? (Date.now() - stepStartTimeRef.current) / 1000
        : null;
      viewerEvents.actionStepAnswer(
        timerId,
        step.id || step.stepId || "",
        step.stepType || step.type || "",
        step.label || step.stepLabel || step.prompt || "",
        value,
        duration,
      );
      stepStartTimeRef.current = null;
    },
    [enabled],
  );

  const trackStepSkip = useCallback(
    (
      timerId: string,
      step: TrackedStep,
      reason: string = "user_initiated",
    ): void => {
      if (!enabled || !step) return;
      viewerEvents.actionStepSkip(
        timerId,
        step.id || step.stepId || "",
        step.stepType || step.type || "",
        reason,
      );
      stepStartTimeRef.current = null;
    },
    [enabled],
  );

  // ==========================================
  // State change actions
  // ==========================================

  const trackPause = useCallback(
    (timer: TrackedTimer): void => {
      if (!enabled || !timer) return;
      pauseStartTimeRef.current = Date.now();
      const { id, total } = normalizeTimer(timer);
      viewerEvents.pause(
        id,
        total - timer.remainingSeconds,
        timer.remainingSeconds,
      );
    },
    [enabled],
  );

  const trackResume = useCallback(
    (timer: TrackedTimer): void => {
      if (!enabled || !timer) return;
      const duration = pauseStartTimeRef.current
        ? (Date.now() - pauseStartTimeRef.current) / 1000
        : 0;
      viewerEvents.resume(timer.id, duration);
      pauseStartTimeRef.current = null;
    },
    [enabled],
  );

  const trackTimeAdjustment = useCallback(
    (
      timerId: string,
      adjustmentType: AdjustmentType,
      seconds: number,
      source: AdjustmentSource = "manual",
    ): void => {
      if (enabled)
        viewerEvents.timeAdjustment(timerId, adjustmentType, seconds, source);
    },
    [enabled],
  );

  // ==========================================
  // Alert & playback actions
  // ==========================================

  const trackAlertShown = useCallback(
    (timerId: string, alert: TrackedAlert): void => {
      if (!enabled || !alert) return;
      viewerEvents.alertShown(
        timerId,
        alert.id,
        alert.type || alert.alertStyle || "",
        alert.message,
      );
    },
    [enabled],
  );

  const trackAlertDismissed = useCallback(
    (alertId: string, dismissMethod: string, timeVisible: number): void => {
      if (enabled)
        viewerEvents.alertDismissed(alertId, dismissMethod, timeVisible);
    },
    [enabled],
  );

  const trackPlaybackStart = useCallback(
    (timer: TrackedTimer, timerIndex: number): void => {
      if (!enabled || !timer) return;
      viewerEvents.playbackStart(timer.id, timerIndex);
    },
    [enabled],
  );

  return {
    trackSessionStart,
    trackSessionComplete,
    trackTimerStart,
    trackTimerComplete,
    trackTimerSkip,
    trackStepStart,
    trackStepAnswer,
    trackStepSkip,
    trackPause,
    trackResume,
    trackTimeAdjustment,
    trackAlertShown,
    trackAlertDismissed,
    trackPlaybackStart,
  };
}
