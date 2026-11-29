/**
 * Timeline_Controller: pure reducer over the Selected_Cycle and the playing flag (no DOM, no
 * wall-clock source). Every time input arrives as an argument (`TICK.deltaMs`).
 *
 * Requirements: 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.10, 10.11, 10.15, 10.16,
 * 10.17, 10.18
 */

/** Playback advances the Selected_Cycle by one for every 250 ms of accumulated tick time (10.8). */
export const PLAYBACK_PERIOD_MS = 250;

export interface TimelineState {
  /** Integer in 0..length (Requirement 10.2). */
  readonly selectedCycle: number;
  readonly playing: boolean;
  /** N, the Active_Timeline length. */
  readonly length: number;
  /** Tick time carried toward the next cycle advance; always 0 while not playing. */
  readonly accumulatedMs: number;
}

export type TimelineCommand =
  | { readonly type: 'REPLACE'; readonly length: number }
  | { readonly type: 'STEP_FORWARD' }
  | { readonly type: 'STEP_BACK' }
  | { readonly type: 'PLAY' }
  | { readonly type: 'PAUSE' }
  | { readonly type: 'SCRUB'; readonly cycle: number }
  | { readonly type: 'TICK'; readonly deltaMs: number };

/**
 * Coerces any number to a non-negative finite integer length. NaN, negatives, and non-finite
 * values (+/-Infinity) all become 0, so `length` is never unbounded.
 */
function sanitizeLength(length: number): number {
  if (!Number.isFinite(length)) return 0;
  return Math.max(0, Math.floor(length));
}

/** Clamps a (possibly fractional or non-finite) value into the integer range 0..length. */
function clampCycle(value: number, length: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.max(0, Math.min(length, Math.floor(value)));
}

/** A fresh state at T=0, not playing, for an Active_Timeline of the given length. */
export function createTimelineState(length: number): TimelineState {
  return { selectedCycle: 0, playing: false, length: sanitizeLength(length), accumulatedMs: 0 };
}

export function applyTimelineCommand(
  state: TimelineState,
  command: TimelineCommand,
): TimelineState {
  switch (command.type) {
    case 'REPLACE':
      // Always resets, even when the new length equals the old one (Requirement 10.16).
      return createTimelineState(command.length);

    case 'STEP_FORWARD':
      if (state.selectedCycle >= state.length) return state;
      return {
        ...state,
        selectedCycle: state.selectedCycle + 1,
        playing: false,
        accumulatedMs: 0,
      };

    case 'STEP_BACK':
      if (state.selectedCycle <= 0) return state;
      return {
        ...state,
        selectedCycle: state.selectedCycle - 1,
        playing: false,
        accumulatedMs: 0,
      };

    case 'PLAY': {
      if (state.length <= 0) return state;
      if (state.selectedCycle >= state.length) {
        return { ...state, selectedCycle: 0, playing: true, accumulatedMs: 0 };
      }
      return {
        ...state,
        playing: true,
        accumulatedMs: state.playing ? state.accumulatedMs : 0,
      };
    }

    case 'PAUSE':
      return { ...state, playing: false, accumulatedMs: 0 };

    case 'SCRUB':
      return {
        ...state,
        selectedCycle: clampCycle(command.cycle, state.length),
        playing: false,
        accumulatedMs: 0,
      };

    case 'TICK': {
      if (!state.playing) return state;
      // NaN and negative deltas contribute no time; the clock is never read here (10.18).
      const delta = Number.isNaN(command.deltaMs) ? 0 : Math.max(0, command.deltaMs);
      const total = state.accumulatedMs + delta;
      const steps = Math.floor(total / PLAYBACK_PERIOD_MS);
      const next = Math.min(state.length, state.selectedCycle + steps);
      if (next >= state.length) {
        // Reached the end: stop and discard leftover time (Requirement 10.9).
        return { ...state, selectedCycle: state.length, playing: false, accumulatedMs: 0 };
      }
      return {
        ...state,
        selectedCycle: next,
        accumulatedMs: total - steps * PLAYBACK_PERIOD_MS,
      };
    }
  }
}

/**
 * Thin stateful wrapper around `applyTimelineCommand`. Holds the current `TimelineState` and
 * notifies subscribers after every dispatch. Holds no DOM reference, reads no clock, and uses no
 * randomness: time enters only as `TICK.deltaMs` (Requirement 19.2).
 */
export class TimelineController {
  private state: TimelineState;
  private readonly listeners = new Set<(state: TimelineState) => void>();

  constructor(initialLength = 0) {
    this.state = createTimelineState(initialLength);
  }

  getState(): TimelineState {
    return this.state;
  }

  /** Registers `listener` (called after every `dispatch`); the returned function removes it. */
  subscribe(listener: (state: TimelineState) => void): () => void {
    // Wrap so that subscribing the same function twice yields two independent subscriptions.
    const entry = (state: TimelineState): void => listener(state);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /**
   * Applies `command` and then notifies every subscriber, in subscription order, with the new
   * state (also when the command was a no-op).
   */
  dispatch(command: TimelineCommand): void {
    this.state = applyTimelineCommand(this.state, command);
    // Iterate a snapshot so a listener (un)subscribing during notification cannot disturb it.
    for (const listener of [...this.listeners]) listener(this.state);
  }

  /** Replaces the Active_Timeline: resets to T=0, paused (Requirement 10.16). */
  replace(length: number): void {
    this.dispatch({ type: 'REPLACE', length });
  }

  /** Advances playback by `deltaMs` of caller-supplied time (Requirement 10.8). */
  tick(deltaMs: number): void {
    this.dispatch({ type: 'TICK', deltaMs });
  }
}

/**
 * Click-to-scrub (Requirement 10.11): `floor((x - plotLeft) / columnWidth)` clamped to 0..length.
 * A non-positive or NaN `columnWidth` yields 0 rather than a meaningless column.
 */
export function scrubColumnFromX(
  x: number,
  plotLeft: number,
  columnWidth: number,
  length: number,
): number {
  const n = sanitizeLength(length);
  if (!(columnWidth > 0)) return 0;
  return clampCycle((x - plotLeft) / columnWidth, n);
}
