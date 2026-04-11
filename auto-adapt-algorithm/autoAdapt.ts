/**
 * Auto-Adapt Timer System
 *
 * When a timer's duration is changed, this system automatically adjusts
 * other timers to preserve the total sequence duration within constraints.
 *
 * Features:
 * - Standard mode: Distribute time changes equally across other timers
 * - Weighted mode: Distribute based on timer weights
 * - Proportional mode: Distribute based on each timer's share of total duration
 * - Constraints: Min/max duration limits per timer (effective min is always
 *   max(MIN_TIMER_SECONDS, config.minSeconds))
 * - Locked timers: Prevent specific timers from being adjusted
 * - Iterative redistribution: When constraints clip a timer, the leftover
 *   is redistributed across remaining eligible timers so the total delta
 *   is fully absorbed whenever possible.
 *
 * Locking semantics:
 * - timer.isLocked: The timer is globally immutable — no system may change it.
 * - autoAdapt.locked: The timer is excluded only from auto-adapt redistribution
 *   but may still be changed by other subsystems.
 *
 * Percentage-based timers:
 * - A timer with a non-null `percentage` field represents a duration derived
 *   from a percentage of some external value. These timers are excluded from
 *   playback redistribution because their duration is controlled externally.
 */

export interface AutoAdaptConfig {
  enabled: boolean;
  /** Excluded from auto-adapt redistribution only (see timer.isLocked for global lock) */
  locked: boolean;
  weight: number;
  minSeconds: number;
  maxSeconds: number | null;
}

export interface Timer {
  id: string;
  totalSeconds: number;
  remainingSeconds: number;
  /** Globally immutable — no system may change this timer */
  isLocked?: boolean;
  /**
   * When non-null, the timer's duration is derived from a percentage of an
   * external value and is excluded from playback redistribution.
   */
  percentage?: number | null;
  autoAdapt?: Partial<AutoAdaptConfig>;
}

export interface TimerAdjustment {
  totalSeconds: number;
  remainingSeconds: number;
  change: number;
}

export type DistributionMode = "equal" | "weighted" | "proportional";

/** Absolute floor for any timer duration, regardless of config.minSeconds */
const MIN_TIMER_SECONDS = 5;

/**
 * Finite cap used in the headroom-based correction pass for timers with no
 * maxSeconds constraint. Prevents uncapped timers from producing Infinity
 * headroom values that would dominate the sort. Well above any realistic
 * single-timer duration.
 */
const MAX_HEADROOM_CAP = 1_000_000;

/**
 * Default auto-adapt configuration for a timer
 */
export const DEFAULT_AUTO_ADAPT_CONFIG: AutoAdaptConfig = {
  enabled: true,
  locked: false,
  weight: 1,
  minSeconds: 0,
  maxSeconds: null,
};

/**
 * Get auto-adapt config for a timer, with defaults
 */
export function getAutoAdaptConfig(timer: Timer): AutoAdaptConfig {
  return {
    ...DEFAULT_AUTO_ADAPT_CONFIG,
    ...(timer.autoAdapt || {}),
  };
}

/**
 * Effective minimum for a timer: always at least MIN_TIMER_SECONDS.
 */
function effectiveMin(config: AutoAdaptConfig): number {
  return Math.max(MIN_TIMER_SECONDS, config.minSeconds);
}

/**
 * Apply min/max constraints to a duration.
 * The effective minimum is max(MIN_TIMER_SECONDS, config.minSeconds).
 * Returns an integer (floored) — callers handle leftover via redistribution.
 *
 * Assumes config has been validated (i.e. maxSeconds >= effectiveMin).
 * If config is invalid, the effective minimum takes precedence over maxSeconds
 * to avoid producing durations below the system floor.
 */
function applyConstraints(seconds: number, config: AutoAdaptConfig): number {
  const min = effectiveMin(config);
  let result = Math.max(seconds, min);

  if (config.maxSeconds !== null) {
    result = Math.min(result, config.maxSeconds);
  }

  // Defensive: never go below the effective minimum even if maxSeconds is
  // misconfigured to be lower.
  result = Math.max(result, min);

  // Floor instead of round so we never overshoot; leftover is redistributed.
  return Math.floor(result);
}

/**
 * Validate auto-adapt configuration.
 * Returns an array of human-readable error strings (empty = valid).
 */
export function validateAutoAdaptConfig(config: AutoAdaptConfig): string[] {
  const errors: string[] = [];

  if (config.weight < 0) {
    errors.push("Weight must be non-negative");
  }

  if (config.minSeconds < 0) {
    errors.push("Minimum seconds must be non-negative");
  }

  if (config.maxSeconds !== null) {
    const minFloor = Math.max(MIN_TIMER_SECONDS, config.minSeconds);
    if (config.maxSeconds < minFloor) {
      errors.push(
        `Maximum seconds (${config.maxSeconds}) must be at least the effective minimum (${minFloor})`,
      );
    }
  }

  return errors;
}

/**
 * Calculate total sequence duration
 */
export function getTotalSequenceDuration(timers: Timer[]): number {
  return timers.reduce((sum, timer) => sum + timer.totalSeconds, 0);
}

/**
 * Check if auto-adapt is possible for a sequence.
 * Only checks FUTURE timers (after the changed timer).
 */
export function canAutoAdapt(timers: Timer[], changedTimerId: string): boolean {
  const changedIndex = timers.findIndex((t) => t.id === changedTimerId);
  if (changedIndex === -1) return false;

  return timers.some((timer, index) => {
    if (index <= changedIndex) return false;
    if (timer.remainingSeconds === 0) return false;
    if (timer.isLocked) return false;
    const config = getAutoAdaptConfig(timer);
    return config.enabled && !config.locked;
  });
}

// ---------------------------------------------------------------------------
// Core redistribution with iterative constraint satisfaction
// ---------------------------------------------------------------------------

/**
 * Compute each timer's raw (unconstrained) share of `totalToDistribute`.
 */
function computeRawShares(
  timers: Timer[],
  totalToDistribute: number,
  mode: DistributionMode,
): Map<string, number> {
  const shares = new Map<string, number>();

  if (mode === "equal") {
    const perTimer = totalToDistribute / timers.length;
    for (const t of timers) shares.set(t.id, perTimer);
  } else if (mode === "weighted") {
    const totalWeight = timers.reduce(
      (s, t) => s + getAutoAdaptConfig(t).weight,
      0,
    );
    if (totalWeight <= 0) {
      // Fallback to equal when total weight is zero to avoid division by zero
      const perTimer = totalToDistribute / timers.length;
      for (const t of timers) shares.set(t.id, perTimer);
    } else {
      for (const t of timers) {
        const w = getAutoAdaptConfig(t).weight;
        shares.set(t.id, totalToDistribute * (w / totalWeight));
      }
    }
  } else {
    // proportional
    const totalDuration = timers.reduce((s, t) => s + t.totalSeconds, 0);
    if (totalDuration <= 0) {
      const perTimer = totalToDistribute / timers.length;
      for (const t of timers) shares.set(t.id, perTimer);
    } else {
      for (const t of timers) {
        shares.set(t.id, totalToDistribute * (t.totalSeconds / totalDuration));
      }
    }
  }

  return shares;
}

/**
 * Iteratively distribute `totalToDistribute` seconds across `adjustableTimers`,
 * respecting per-timer constraints. Returns a map of timer id → constrained
 * new totalSeconds.
 *
 * Uses a headroom-based correction pass to keep the integer sum as close
 * to the target as possible.
 *
 * Note: exact preservation is best-effort. If all eligible timers are at
 * their constraint boundaries, some delta may remain unabsorbed.
 */
export interface RedistributeResult {
  /** Map of timer id → new totalSeconds */
  totals: Map<string, number>;
  /** Seconds that could not be absorbed due to all timers hitting constraints */
  unabsorbedDelta: number;
}

function iterativeRedistribute(
  adjustableTimers: Timer[],
  totalToDistribute: number,
  mode: DistributionMode,
): RedistributeResult {
  const result = new Map<string, number>();
  let remaining = totalToDistribute;
  let pool = [...adjustableTimers];

  // Iterative passes: each pass may clip some timers at their constraint
  // boundary, producing leftover that must be redistributed.
  const MAX_ITERATIONS = 10;
  for (let iter = 0; iter < MAX_ITERATIONS && pool.length > 0; iter++) {
    const shares = computeRawShares(pool, remaining, mode);
    let distributed = 0;
    const nextPool: Timer[] = [];

    for (const timer of pool) {
      const share = shares.get(timer.id) ?? 0;
      const rawNew = timer.totalSeconds + share;
      const config = getAutoAdaptConfig(timer);
      const constrained = applyConstraints(rawNew, config);
      const actualChange = constrained - timer.totalSeconds;

      if (constrained !== Math.floor(rawNew)) {
        // This timer was clipped by a constraint — lock it in and don't
        // include it in the next pass.
        result.set(timer.id, constrained);
        distributed += actualChange;
      } else {
        // Not clipped — eligible for further adjustment if there's leftover.
        nextPool.push(timer);
        result.set(timer.id, constrained);
        distributed += actualChange;
      }
    }

    const leftover = remaining - distributed;
    if (Math.abs(leftover) < 1) {
      // Close enough — apply headroom-based correction below.
      break;
    }
    remaining = leftover;
    pool = nextPool;
  }

  // --- Headroom-based correction pass ---
  // Because we floor each timer, the integer sum may undershoot the target.
  // Distribute the remaining whole seconds one-at-a-time to timers with the
  // most remaining headroom (distance to their constraint boundary).
  const actualTotal = Array.from(result.values()).reduce((s, v) => s + v, 0);
  const originalTotal = adjustableTimers.reduce(
    (s, t) => s + t.totalSeconds,
    0,
  );
  let gap = Math.round(totalToDistribute - (actualTotal - originalTotal));

  if (gap !== 0) {
    // Sort eligible timers by headroom (most capacity first)
    const eligible = adjustableTimers
      .map((t) => {
        const config = getAutoAdaptConfig(t);
        const current = result.get(t.id) ?? t.totalSeconds;
        // Use a large finite cap instead of Infinity so that uncapped timers
        // don't dominate the sort in a misleading way. The value is arbitrary
        // but well above any realistic timer duration.
        const headroom =
          gap > 0
            ? (config.maxSeconds ?? MAX_HEADROOM_CAP) - current
            : current - effectiveMin(config);
        return { id: t.id, headroom, current, config };
      })
      .filter((e) => e.headroom > 0)
      .sort((a, b) => b.headroom - a.headroom);

    const step = gap > 0 ? 1 : -1;
    let idx = 0;
    while (gap !== 0 && eligible.length > 0) {
      const e = eligible[idx % eligible.length];
      const cur = result.get(e.id) ?? e.current;
      const next = cur + step;
      const constrained = applyConstraints(next, e.config);
      if (constrained !== cur) {
        result.set(e.id, constrained);
        gap -= step;
      } else {
        // This timer can't absorb more — remove it.
        eligible.splice(idx % eligible.length, 1);
        if (eligible.length === 0) break;
      }
      idx = (idx + 1) % Math.max(eligible.length, 1);
    }
  }

  return { totals: result, unabsorbedDelta: gap };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface AutoAdaptResult {
  adjustments: Record<string, TimerAdjustment>;
  /** Seconds that could not be absorbed due to all eligible timers hitting constraints */
  unabsorbedDelta: number;
}

/**
 * Calculate how to distribute a time change across other timers.
 * Only adjusts FUTURE timers (after the changed timer in the sequence).
 *
 * Uses iterative redistribution so that constraints are respected while
 * preserving the total sequence duration as closely as possible.
 *
 * Returns empty adjustments if changedTimerId is not found or no timers
 * are eligible for adjustment.
 */
export function calculateAutoAdapt(
  timers: Timer[],
  changedTimerId: string,
  deltaSeconds: number,
  mode: DistributionMode = "equal",
): AutoAdaptResult {
  const changedIndex = timers.findIndex((t) => t.id === changedTimerId);
  if (changedIndex === -1) return { adjustments: {}, unabsorbedDelta: 0 };

  const adjustableTimers = timers.filter((timer, index) => {
    if (index <= changedIndex) return false;
    if (timer.remainingSeconds === 0) return false;
    if (timer.isLocked) return false;
    const config = getAutoAdaptConfig(timer);
    return config.enabled && !config.locked;
  });

  if (adjustableTimers.length === 0)
    return { adjustments: {}, unabsorbedDelta: -deltaSeconds };

  const totalToDistribute = -deltaSeconds;
  const { totals: newTotals, unabsorbedDelta } = iterativeRedistribute(
    adjustableTimers,
    totalToDistribute,
    mode,
  );

  const adjustments: Record<string, TimerAdjustment> = {};
  for (const timer of adjustableTimers) {
    const newTotal = newTotals.get(timer.id) ?? timer.totalSeconds;
    const actualChange = newTotal - timer.totalSeconds;
    adjustments[timer.id] = {
      totalSeconds: newTotal,
      remainingSeconds: Math.max(
        0,
        Math.min(newTotal, timer.remainingSeconds + actualChange),
      ),
      change: actualChange,
    };
  }

  return { adjustments, unabsorbedDelta };
}

/**
 * Redistribute time during playback — only affects FUTURE timers.
 * When the user adds time to the active timer, reduce from future timers
 * proportionally.
 *
 * Locking semantics:
 * - timer.isLocked (global) and autoAdapt.locked both exclude a timer.
 * - Percentage-based timers are excluded because their duration is
 *   controlled externally.
 *
 * @param maxTotalSeconds - If provided, caps the post-redistribution total
 *   sequence duration. Any excess is trimmed proportionally from future timers.
 */
export function redistributeTimeDuringPlayback(
  timers: Timer[],
  activeTimerId: string,
  deltaSeconds: number,
  maxTotalSeconds: number | null = null,
  minTimerSeconds: number = MIN_TIMER_SECONDS,
): Timer[] {
  const activeIndex = timers.findIndex((t) => t.id === activeTimerId);
  if (activeIndex === -1) return timers;

  const futureTimers = timers.filter((timer, index) => {
    if (index <= activeIndex) return false;
    if (timer.remainingSeconds === 0) return false;
    if (timer.isLocked) return false;
    if (timer.percentage !== null && timer.percentage !== undefined)
      return false;
    const config = getAutoAdaptConfig(timer);
    return config.enabled && !config.locked;
  });

  if (futureTimers.length === 0) return timers;

  const totalFutureTime = futureTimers.reduce(
    (sum, t) => sum + t.totalSeconds,
    0,
  );
  if (totalFutureTime <= 0) return timers;

  // Use iterative redistribution (proportional mode) for consistency
  const totalToDistribute = -deltaSeconds;
  const { totals: newTotals } = iterativeRedistribute(
    futureTimers,
    totalToDistribute,
    "proportional",
  );

  const adjustments: Record<
    string,
    { totalSeconds: number; remainingSeconds: number }
  > = {};

  // After iterative redistribution (which uses effectiveMin internally),
  // also enforce the caller-supplied minTimerSeconds floor. This means the
  // actual floor is: max(MIN_TIMER_SECONDS, config.minSeconds, minTimerSeconds).
  for (const timer of futureTimers) {
    const newTotal = newTotals.get(timer.id) ?? timer.totalSeconds;
    const clamped = Math.max(minTimerSeconds, newTotal);
    const actualChange = clamped - timer.totalSeconds;
    adjustments[timer.id] = {
      totalSeconds: clamped,
      remainingSeconds: Math.max(
        0,
        Math.min(clamped, timer.remainingSeconds + actualChange),
      ),
    };
  }

  let result = timers.map((timer) =>
    adjustments[timer.id] ? { ...timer, ...adjustments[timer.id] } : timer,
  );

  // --- maxTotalSeconds enforcement ---
  if (maxTotalSeconds !== null) {
    const currentTotal = getTotalSequenceDuration(result);
    if (currentTotal > maxTotalSeconds) {
      const excess = currentTotal - maxTotalSeconds;
      // Trim proportionally from future timers that still have room.
      // The effective floor for each timer is the maximum of the system
      // minimum, the timer's config minimum, and the caller-supplied floor.
      const trimmable = futureTimers.filter((t) => {
        const cur = adjustments[t.id]?.totalSeconds ?? t.totalSeconds;
        const config = getAutoAdaptConfig(t);
        const floor = Math.max(minTimerSeconds, effectiveMin(config));
        return cur > floor;
      });
      const trimmableTotal = trimmable.reduce(
        (s, t) => s + (adjustments[t.id]?.totalSeconds ?? t.totalSeconds),
        0,
      );
      if (trimmableTotal > 0) {
        let trimLeft = excess;
        for (const t of trimmable) {
          const cur = adjustments[t.id]?.totalSeconds ?? t.totalSeconds;
          const config = getAutoAdaptConfig(t);
          const floor = Math.max(minTimerSeconds, effectiveMin(config));
          const share = Math.floor(excess * (cur / trimmableTotal));
          const trimmed = Math.max(floor, cur - share);
          const actualTrim = cur - trimmed;
          trimLeft -= actualTrim;
          const newRemaining = Math.max(
            0,
            (adjustments[t.id]?.remainingSeconds ?? t.remainingSeconds) -
              actualTrim,
          );
          adjustments[t.id] = {
            totalSeconds: trimmed,
            remainingSeconds: Math.min(trimmed, newRemaining),
          };
        }
        // Assign any remaining trim to the last trimmable timer
        if (trimLeft > 0 && trimmable.length > 0) {
          const last = trimmable[trimmable.length - 1];
          const lastConfig = getAutoAdaptConfig(last);
          const lastFloor = Math.max(minTimerSeconds, effectiveMin(lastConfig));
          const cur = adjustments[last.id].totalSeconds;
          const trimmed = Math.max(lastFloor, cur - trimLeft);
          adjustments[last.id].totalSeconds = trimmed;
          adjustments[last.id].remainingSeconds = Math.min(
            trimmed,
            Math.max(
              0,
              adjustments[last.id].remainingSeconds - (cur - trimmed),
            ),
          );
        }
        result = timers.map((timer) =>
          adjustments[timer.id]
            ? { ...timer, ...adjustments[timer.id] }
            : timer,
        );
      }
    }
  }

  return result;
}
