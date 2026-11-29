/**
 * Timeline_Controller tests (`src/ui/timeline.ts`).
 *
 * Layout of this file (tasks 13.2-13.7 and 13.9 append to it):
 *   1. Shared constants and arbitraries (extend the import list and this section as needed).
 *   2. One `describe` block per property, each titled with its design property number.
 *   3. The `TimelineController` wiring unit test goes in a final `describe` block.
 *
 * Every property runs with the fixed seed below so a failure is reproducible.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PLAYBACK_PERIOD_MS,
  TimelineController,
  applyTimelineCommand,
  createTimelineState,
  scrubColumnFromX,
} from '../../src/ui/timeline';
import type { TimelineCommand, TimelineState } from '../../src/ui/timeline';

// ---------------------------------------------------------------------------
// 1. Shared constants and arbitraries
// ---------------------------------------------------------------------------

const SEED = 4646;
const NUM_RUNS = 200;
const MAX_LENGTH = 20;

/** Numbers a caller might plausibly pass, including fractional, negative, and non-finite values. */
const hostileNumberArb: fc.Arbitrary<number> = fc.oneof(
  fc.double({ noNaN: false, noDefaultInfinity: false }),
  fc.integer({ min: -50, max: 50 }),
  fc.constantFrom(NaN, Infinity, -Infinity, 0, -0, 0.5, -0.5),
);

/** A well-formed timeline length N (integer, 0..MAX_LENGTH). */
const lengthArb: fc.Arbitrary<number> = fc.integer({ min: 0, max: MAX_LENGTH });

/**
 * Any well-formed `TimelineState`: integer length, selectedCycle in 0..length, any playing flag,
 * and carried tick time in [0, 250) (the only values the reducer itself ever stores).
 */
const timelineStateArb: fc.Arbitrary<TimelineState> = lengthArb.chain((length) =>
  fc.record({
    selectedCycle: fc.integer({ min: 0, max: length }),
    playing: fc.boolean(),
    length: fc.constant(length),
    accumulatedMs: fc.integer({ min: 0, max: 249 }),
  }),
);

/**
 * Any `TimelineCommand`. REPLACE lengths are finite (possibly fractional or negative) or NaN;
 * SCRUB cycles and TICK deltas may be any number, including NaN and +/-Infinity.
 */
const commandArb: fc.Arbitrary<TimelineCommand> = fc.oneof(
  fc.record({
    type: fc.constant('REPLACE' as const),
    length: fc.oneof(
      fc.integer({ min: -5, max: MAX_LENGTH + 5 }),
      fc.double({ min: -5, max: MAX_LENGTH + 5, noNaN: true }),
      fc.constant(NaN),
    ),
  }),
  fc.constant<TimelineCommand>({ type: 'STEP_FORWARD' }),
  fc.constant<TimelineCommand>({ type: 'STEP_BACK' }),
  fc.constant<TimelineCommand>({ type: 'PLAY' }),
  fc.constant<TimelineCommand>({ type: 'PAUSE' }),
  fc.record({ type: fc.constant('SCRUB' as const), cycle: hostileNumberArb }),
  fc.record({ type: fc.constant('TICK' as const), deltaMs: hostileNumberArb }),
);

// ---------------------------------------------------------------------------
// 2. Properties
// ---------------------------------------------------------------------------

describe('Property 46: Timeline bounds invariant', () => {
  /**
   * **Validates: Requirements 10.2**
   */
  it('keeps selectedCycle an integer in 0..length after every command of any sequence', () => {
    fc.assert(
      fc.property(timelineStateArb, fc.array(commandArb, { maxLength: 40 }), (initial, commands) => {
        let state = initial;
        for (const command of commands) {
          state = applyTimelineCommand(state, command);
          if (!Number.isInteger(state.selectedCycle)) return false;
          if (state.selectedCycle < 0 || state.selectedCycle > state.length) return false;
          if (!Number.isInteger(state.length) || state.length < 0) return false;
        }
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.2**
   */
  it('holds for sequences starting from a fresh createTimelineState(length)', () => {
    fc.assert(
      fc.property(lengthArb, fc.array(commandArb, { maxLength: 40 }), (length, commands) => {
        let state = createTimelineState(length);
        expect(state.selectedCycle).toBe(0);
        for (const command of commands) {
          state = applyTimelineCommand(state, command);
          if (!Number.isInteger(state.selectedCycle)) return false;
          if (state.selectedCycle < 0 || state.selectedCycle > state.length) return false;
        }
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.2**
   */
  it('clamps SCRUB to 0..length for any numeric target, including NaN and infinities', () => {
    fc.assert(
      fc.property(timelineStateArb, hostileNumberArb, (state, cycle) => {
        const next = applyTimelineCommand(state, { type: 'SCRUB', cycle });
        return (
          Number.isInteger(next.selectedCycle) &&
          next.selectedCycle >= 0 &&
          next.selectedCycle <= state.length
        );
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

describe('Property 47: Step round-trip', () => {
  /**
   * **Validates: Requirements 10.17**
   */
  it('STEP_FORWARD then STEP_BACK restores selectedCycle whenever selectedCycle < length', () => {
    fc.assert(
      fc.property(
        timelineStateArb.filter((s) => s.selectedCycle < s.length),
        (state) => {
          const forward = applyTimelineCommand(state, { type: 'STEP_FORWARD' });
          const back = applyTimelineCommand(forward, { type: 'STEP_BACK' });
          return forward.selectedCycle === state.selectedCycle + 1 && back.selectedCycle === state.selectedCycle;
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.17**
   */
  it('round-trips from any cycle reached by SCRUB on a fresh timeline, keeping length and pausing', () => {
    fc.assert(
      fc.property(lengthArb, hostileNumberArb, (length, target) => {
        const scrubbed = applyTimelineCommand(createTimelineState(length), {
          type: 'SCRUB',
          cycle: target,
        });
        fc.pre(scrubbed.selectedCycle < scrubbed.length);
        const back = applyTimelineCommand(
          applyTimelineCommand(scrubbed, { type: 'STEP_FORWARD' }),
          { type: 'STEP_BACK' },
        );
        return (
          back.selectedCycle === scrubbed.selectedCycle &&
          back.length === scrubbed.length &&
          back.playing === false
        );
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

describe('Property 48: Discrete command semantics', () => {
  /**
   * **Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**
   */
  it('STEP_FORWARD below length increments selectedCycle by 1 and clears playing', () => {
    fc.assert(
      fc.property(
        timelineStateArb.filter((s) => s.selectedCycle < s.length),
        (state) => {
          const next = applyTimelineCommand(state, { type: 'STEP_FORWARD' });
          return (
            next.selectedCycle === state.selectedCycle + 1 &&
            next.playing === false &&
            next.length === state.length
          );
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**
   */
  it('STEP_BACK above 0 decrements selectedCycle by 1 and clears playing', () => {
    fc.assert(
      fc.property(
        timelineStateArb.filter((s) => s.selectedCycle > 0),
        (state) => {
          const next = applyTimelineCommand(state, { type: 'STEP_BACK' });
          return (
            next.selectedCycle === state.selectedCycle - 1 &&
            next.playing === false &&
            next.length === state.length
          );
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**
   */
  it('STEP_FORWARD at length and STEP_BACK at 0 are no-ops', () => {
    fc.assert(
      fc.property(timelineStateArb, (state) => {
        if (state.selectedCycle === state.length) {
          expect(applyTimelineCommand(state, { type: 'STEP_FORWARD' })).toEqual(state);
        }
        if (state.selectedCycle === 0) {
          expect(applyTimelineCommand(state, { type: 'STEP_BACK' })).toEqual(state);
        }
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
    // Make sure the boundary cases are always exercised, not only when generated by chance.
    fc.assert(
      fc.property(lengthArb, fc.boolean(), (length, playing) => {
        const atEnd: TimelineState = { selectedCycle: length, playing, length, accumulatedMs: 0 };
        const atStart: TimelineState = { selectedCycle: 0, playing, length, accumulatedMs: 0 };
        expect(applyTimelineCommand(atEnd, { type: 'STEP_FORWARD' })).toEqual(atEnd);
        expect(applyTimelineCommand(atStart, { type: 'STEP_BACK' })).toEqual(atStart);
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**
   */
  it('PLAY below length sets playing and keeps selectedCycle', () => {
    fc.assert(
      fc.property(
        timelineStateArb.filter((s) => s.selectedCycle < s.length),
        (state) => {
          const next = applyTimelineCommand(state, { type: 'PLAY' });
          return next.playing === true && next.selectedCycle === state.selectedCycle;
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**
   */
  it('PLAY at length (length > 0) restarts at selectedCycle 0 and sets playing', () => {
    fc.assert(
      fc.property(
        lengthArb.filter((n) => n > 0),
        fc.boolean(),
        fc.integer({ min: 0, max: 249 }),
        (length, playing, accumulatedMs) => {
          const state: TimelineState = { selectedCycle: length, playing, length, accumulatedMs };
          const next = applyTimelineCommand(state, { type: 'PLAY' });
          return next.selectedCycle === 0 && next.playing === true && next.length === length;
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**
   */
  it('PAUSE clears playing and keeps selectedCycle and length', () => {
    fc.assert(
      fc.property(timelineStateArb, (state) => {
        const next = applyTimelineCommand(state, { type: 'PAUSE' });
        return (
          next.playing === false &&
          next.selectedCycle === state.selectedCycle &&
          next.length === state.length
        );
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**
   */
  it('with length 0, STEP_FORWARD, STEP_BACK, PLAY, and SCRUB to any value leave selectedCycle at 0', () => {
    fc.assert(
      fc.property(hostileNumberArb, (target) => {
        const empty = createTimelineState(0);
        const commands: TimelineCommand[] = [
          { type: 'STEP_FORWARD' },
          { type: 'STEP_BACK' },
          { type: 'PLAY' },
          { type: 'SCRUB', cycle: target },
        ];
        for (const command of commands) {
          if (applyTimelineCommand(empty, command).selectedCycle !== 0) return false;
        }
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

describe('Property 49: Tick advances deterministically and stops at the end', () => {
  /** Integer tick deltas (ms) keep the remainder arithmetic exact; spans several periods. */
  const deltaArb = fc.integer({ min: 0, max: 3 * PLAYBACK_PERIOD_MS });

  /** A playing state with room left to advance (the only state in which TICK does anything). */
  const playingStateArb: fc.Arbitrary<TimelineState> = timelineStateArb
    .filter((s) => s.selectedCycle < s.length)
    .map((s) => ({ ...s, playing: true }));

  /** Independent reference model of Requirements 10.8 and 10.9. */
  function referenceTick(state: TimelineState, deltaMs: number): TimelineState {
    if (!state.playing) return state;
    const total = state.accumulatedMs + deltaMs;
    const steps = Math.floor(total / PLAYBACK_PERIOD_MS);
    if (state.selectedCycle + steps >= state.length) {
      return { ...state, selectedCycle: state.length, playing: false, accumulatedMs: 0 };
    }
    return {
      ...state,
      selectedCycle: state.selectedCycle + steps,
      accumulatedMs: total - steps * PLAYBACK_PERIOD_MS,
    };
  }

  /**
   * **Validates: Requirements 10.8, 10.9**
   */
  it('matches the floor((accumulatedMs + deltaMs) / 250) model over any sequence of ticks', () => {
    fc.assert(
      fc.property(playingStateArb, fc.array(deltaArb, { maxLength: 30 }), (initial, deltas) => {
        let actual = initial;
        let expected = initial;
        for (const deltaMs of deltas) {
          actual = applyTimelineCommand(actual, { type: 'TICK', deltaMs });
          expected = referenceTick(expected, deltaMs);
          expect(actual).toEqual(expected);
          // While still playing, the carried time stays below one period.
          if (actual.playing) {
            expect(actual.accumulatedMs).toBeGreaterThanOrEqual(0);
            expect(actual.accumulatedMs).toBeLessThan(PLAYBACK_PERIOD_MS);
          }
        }
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.8, 10.9**
   */
  it('carries the remainder: total advance equals floor((start + sum of deltas) / 250) until the end is reached', () => {
    fc.assert(
      fc.property(playingStateArb, fc.array(deltaArb, { maxLength: 30 }), (initial, deltas) => {
        let state = initial;
        let elapsed = initial.accumulatedMs;
        for (const deltaMs of deltas) {
          state = applyTimelineCommand(state, { type: 'TICK', deltaMs });
          elapsed += deltaMs;
          if (!state.playing) break;
          if (state.selectedCycle !== initial.selectedCycle + Math.floor(elapsed / PLAYBACK_PERIOD_MS)) {
            return false;
          }
          if (state.accumulatedMs !== elapsed % PLAYBACK_PERIOD_MS) return false;
        }
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.8, 10.9**
   */
  it('stops at length, clears playing and accumulated time, and ignores later ticks', () => {
    fc.assert(
      fc.property(
        playingStateArb,
        fc.array(deltaArb, { maxLength: 10 }),
        (initial, laterDeltas) => {
          // A single tick large enough to cross the end from any playing state.
          const huge = (initial.length - initial.selectedCycle + 1) * PLAYBACK_PERIOD_MS;
          const ended = applyTimelineCommand(initial, { type: 'TICK', deltaMs: huge });
          expect(ended.selectedCycle).toBe(initial.length);
          expect(ended.playing).toBe(false);
          expect(ended.accumulatedMs).toBe(0);
          let state = ended;
          for (const deltaMs of laterDeltas) {
            state = applyTimelineCommand(state, { type: 'TICK', deltaMs });
          }
          expect(state).toEqual(ended);
          return true;
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.8, 10.9**
   */
  it('reaching length exactly (not only overshooting) stops playback', () => {
    fc.assert(
      fc.property(playingStateArb, (initial) => {
        const exact = (initial.length - initial.selectedCycle) * PLAYBACK_PERIOD_MS - initial.accumulatedMs;
        const ended = applyTimelineCommand(initial, { type: 'TICK', deltaMs: exact });
        return ended.selectedCycle === initial.length && !ended.playing && ended.accumulatedMs === 0;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.8, 10.9**
   */
  it('TICK is a no-op while paused, and NaN or negative deltas add no time while playing', () => {
    fc.assert(
      fc.property(
        timelineStateArb,
        hostileNumberArb,
        (state, deltaMs) => {
          const paused: TimelineState = { ...state, playing: false, accumulatedMs: 0 };
          expect(applyTimelineCommand(paused, { type: 'TICK', deltaMs })).toEqual(paused);
          return true;
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
    fc.assert(
      fc.property(
        playingStateArb,
        fc.oneof(fc.constant(NaN), fc.constant(-Infinity), fc.integer({ min: -1000, max: -1 })),
        (state, deltaMs) => {
          expect(applyTimelineCommand(state, { type: 'TICK', deltaMs })).toEqual(state);
          return true;
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

describe('Property 50: Click-to-scrub coordinate formula', () => {
  /** Finite pointer coordinates and plot origins (CSS pixels, including negatives). */
  const coordArb = fc.double({ min: -1e6, max: 1e6, noNaN: true });

  /** Strictly positive column widths spanning sub-pixel to very wide columns. */
  const columnWidthArb = fc.double({ min: 1e-3, max: 1e3, noNaN: true });

  /** Independent reference model of Requirement 10.11. */
  function referenceScrub(x: number, plotLeft: number, columnWidth: number, length: number): number {
    const column = Math.floor((x - plotLeft) / columnWidth);
    return Math.max(0, Math.min(length, column));
  }

  /**
   * **Validates: Requirements 10.11**
   */
  it('equals floor((x - plotLeft) / columnWidth) clamped to 0..length', () => {
    fc.assert(
      fc.property(coordArb, coordArb, columnWidthArb, lengthArb, (x, plotLeft, columnWidth, length) => {
        return scrubColumnFromX(x, plotLeft, columnWidth, length) === referenceScrub(x, plotLeft, columnWidth, length);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.11**
   */
  it('always returns an integer in 0..length, even for far-off-plot and infinite x', () => {
    fc.assert(
      fc.property(
        fc.oneof(coordArb, fc.constantFrom(Infinity, -Infinity)),
        coordArb,
        columnWidthArb,
        lengthArb,
        (x, plotLeft, columnWidth, length) => {
          const column = scrubColumnFromX(x, plotLeft, columnWidth, length);
          return Number.isInteger(column) && column >= 0 && column <= length;
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.11**
   */
  it('maps every x inside column k (exact integer arithmetic) to clamp(k, 0, length)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1000, max: 1000 }),
        fc.integer({ min: 1, max: 100 }),
        lengthArb,
        fc.integer({ min: -5, max: MAX_LENGTH + 5 }),
        fc.nat({ max: 99 }),
        (plotLeft, columnWidth, length, k, rawOffset) => {
          const offset = rawOffset % columnWidth; // 0..columnWidth-1: stays inside column k
          const x = plotLeft + k * columnWidth + offset;
          return scrubColumnFromX(x, plotLeft, columnWidth, length) === Math.max(0, Math.min(length, k));
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.11**
   */
  it('is monotonic non-decreasing in x', () => {
    fc.assert(
      fc.property(coordArb, coordArb, coordArb, columnWidthArb, lengthArb, (a, b, plotLeft, columnWidth, length) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        return (
          scrubColumnFromX(lo, plotLeft, columnWidth, length) <=
          scrubColumnFromX(hi, plotLeft, columnWidth, length)
        );
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('matches hand-computed examples at column boundaries', () => {
    expect(scrubColumnFromX(100, 100, 40, 5)).toBe(0); // left edge of column 0
    expect(scrubColumnFromX(139.9, 100, 40, 5)).toBe(0); // just inside column 0
    expect(scrubColumnFromX(140, 100, 40, 5)).toBe(1); // left edge of column 1
    expect(scrubColumnFromX(299, 100, 40, 5)).toBe(4);
    expect(scrubColumnFromX(300, 100, 40, 5)).toBe(5); // column N is selectable
    expect(scrubColumnFromX(10_000, 100, 40, 5)).toBe(5); // clamped to length
    expect(scrubColumnFromX(10, 100, 40, 5)).toBe(0); // left of the plot clamps to 0
    expect(scrubColumnFromX(250, 100, 40, 0)).toBe(0); // empty timeline
  });
});

describe('Property 51: Timeline replacement resets cycle and playing', () => {
  /** REPLACE lengths: well-formed, equal-to-current is covered separately below. */
  const replaceLengthArb: fc.Arbitrary<number> = fc.oneof(
    lengthArb,
    fc.integer({ min: -5, max: MAX_LENGTH + 5 }),
    fc.double({ min: -5, max: MAX_LENGTH + 5, noNaN: true }),
    fc.constant(NaN),
  );

  /**
   * **Validates: Requirements 10.16**
   */
  it('sets selectedCycle to 0 and playing to false for any state and any length', () => {
    fc.assert(
      fc.property(timelineStateArb, replaceLengthArb, (state, length) => {
        const next = applyTimelineCommand(state, { type: 'REPLACE', length });
        return next.selectedCycle === 0 && next.playing === false;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.16**
   */
  it('resets even when the new length equals the current length', () => {
    fc.assert(
      fc.property(timelineStateArb, (state) => {
        const next = applyTimelineCommand(state, { type: 'REPLACE', length: state.length });
        return (
          next.selectedCycle === 0 &&
          next.playing === false &&
          next.accumulatedMs === 0 &&
          next.length === state.length
        );
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.16**
   */
  it('ignores the previous state entirely: the result equals createTimelineState(length)', () => {
    fc.assert(
      fc.property(timelineStateArb, replaceLengthArb, (state, length) => {
        const next = applyTimelineCommand(state, { type: 'REPLACE', length });
        expect(next).toEqual(createTimelineState(length));
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 10.16**
   */
  it('resets a playing, mid-timeline state to T=0 and not playing', () => {
    const playing: TimelineState = { selectedCycle: 3, playing: true, length: 5, accumulatedMs: 120 };
    expect(applyTimelineCommand(playing, { type: 'REPLACE', length: 5 })).toEqual({
      selectedCycle: 0,
      playing: false,
      length: 5,
      accumulatedMs: 0,
    });
  });

  /**
   * **Validates: Requirements 10.16**
   *
   * Observation: the implementation sanitizes a non-finite length (NaN, +Infinity, -Infinity)
   * to 0, so REPLACE { length: Infinity } yields length === 0. The reset guarantees still hold
   * and the length is never NaN or negative; this test pins those properties.
   */
  it('REPLACE with Infinity still resets cycle and playing and keeps a non-NaN, non-negative length', () => {
    const playing: TimelineState = { selectedCycle: 3, playing: true, length: 5, accumulatedMs: 120 };
    const next = applyTimelineCommand(playing, { type: 'REPLACE', length: Infinity });
    expect(next.selectedCycle).toBe(0);
    expect(next.playing).toBe(false);
    expect(next.accumulatedMs).toBe(0);
    expect(Number.isNaN(next.length)).toBe(false);
    expect(next.length).toBeGreaterThanOrEqual(0);
    expect(next.selectedCycle).toBeLessThanOrEqual(next.length);

    const negative = applyTimelineCommand(playing, { type: 'REPLACE', length: -Infinity });
    expect(negative).toEqual({ selectedCycle: 0, playing: false, length: 0, accumulatedMs: 0 });
  });
});

// ---------------------------------------------------------------------------
// 3. TimelineController wiring (task 13.9)
// ---------------------------------------------------------------------------

describe('TimelineController wiring', () => {
  /**
   * **Validates: Requirements 19.2**
   */
  it('starts from createTimelineState(initialLength), defaulting to length 0', () => {
    expect(new TimelineController().getState()).toEqual(createTimelineState(0));
    expect(new TimelineController(7).getState()).toEqual(createTimelineState(7));
  });

  /**
   * **Validates: Requirements 19.2**
   */
  it('notifies a subscriber after dispatch with the new state, which equals getState()', () => {
    const controller = new TimelineController(3);
    const seen: TimelineState[] = [];
    controller.subscribe((state) => seen.push(state));

    controller.dispatch({ type: 'STEP_FORWARD' });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(controller.getState());
    expect(seen[0]?.selectedCycle).toBe(1);
  });

  /**
   * **Validates: Requirements 19.2**
   */
  it('notifies subscribers in subscription order, including after a no-op command', () => {
    const controller = new TimelineController(0);
    const calls: string[] = [];
    controller.subscribe(() => calls.push('a'));
    controller.subscribe(() => calls.push('b'));

    controller.dispatch({ type: 'STEP_BACK' }); // no-op at T=0

    expect(calls).toEqual(['a', 'b']);
    expect(controller.getState()).toEqual(createTimelineState(0));
  });

  /**
   * **Validates: Requirements 19.2**
   */
  it('stops notifying a subscriber after its unsubscribe function is called', () => {
    const controller = new TimelineController(3);
    let kept = 0;
    let removed = 0;
    controller.subscribe(() => (kept += 1));
    const unsubscribe = controller.subscribe(() => (removed += 1));

    controller.dispatch({ type: 'STEP_FORWARD' });
    unsubscribe();
    controller.dispatch({ type: 'STEP_FORWARD' });

    expect(kept).toBe(2);
    expect(removed).toBe(1);
  });

  /**
   * **Validates: Requirements 19.2**
   */
  it('treats two subscriptions of the same function independently', () => {
    const controller = new TimelineController(3);
    let count = 0;
    const listener = (): void => {
      count += 1;
    };
    const first = controller.subscribe(listener);
    controller.subscribe(listener);

    controller.dispatch({ type: 'PAUSE' });
    expect(count).toBe(2);

    first();
    controller.dispatch({ type: 'PAUSE' });
    expect(count).toBe(3);
  });

  /**
   * **Validates: Requirements 19.2**
   */
  it('dispatch results equal applyTimelineCommand folded over the same commands', () => {
    fc.assert(
      fc.property(lengthArb, fc.array(commandArb, { maxLength: 30 }), (length, commands) => {
        const controller = new TimelineController(length);
        let expected = createTimelineState(length);
        for (const command of commands) {
          controller.dispatch(command);
          expected = applyTimelineCommand(expected, command);
          expect(controller.getState()).toEqual(expected);
        }
        return true;
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 19.2, 10.8**
   */
  it('tick(deltaMs) is the same as dispatching TICK, advancing one cycle per 250 ms', () => {
    const controller = new TimelineController(4);
    controller.dispatch({ type: 'PLAY' });
    controller.tick(PLAYBACK_PERIOD_MS - 1);
    expect(controller.getState().selectedCycle).toBe(0);
    controller.tick(1);
    expect(controller.getState().selectedCycle).toBe(1);

    const direct = applyTimelineCommand(controller.getState(), { type: 'TICK', deltaMs: 600 });
    controller.tick(600);
    expect(controller.getState()).toEqual(direct);
  });

  /**
   * **Validates: Requirements 19.2, 10.16**
   */
  it('replace(length) resets to T=0 and paused, notifies, and resets even for an equal length', () => {
    const controller = new TimelineController(5);
    controller.dispatch({ type: 'SCRUB', cycle: 3 });
    controller.dispatch({ type: 'PLAY' });
    const seen: TimelineState[] = [];
    controller.subscribe((state) => seen.push(state));

    controller.replace(5);

    expect(controller.getState()).toEqual({
      selectedCycle: 0,
      playing: false,
      length: 5,
      accumulatedMs: 0,
    });
    expect(seen).toEqual([controller.getState()]);

    controller.replace(2);
    expect(controller.getState().length).toBe(2);
  });

  /**
   * **Validates: Requirements 19.2**
   */
  it('lets a listener unsubscribe itself during notification without skipping the others', () => {
    const controller = new TimelineController(3);
    const calls: string[] = [];
    const unsubscribeSelf = controller.subscribe(() => {
      calls.push('self');
      unsubscribeSelf();
    });
    controller.subscribe(() => calls.push('other'));

    controller.dispatch({ type: 'PAUSE' });
    controller.dispatch({ type: 'PAUSE' });

    expect(calls).toEqual(['self', 'other', 'other']);
  });

  /**
   * **Validates: Requirements 10.2, 10.16**
   */
  it('REPLACE with Infinity maps to length 0 (non-finite lengths are never unbounded)', () => {
    const playing: TimelineState = { selectedCycle: 3, playing: true, length: 5, accumulatedMs: 120 };
    expect(applyTimelineCommand(playing, { type: 'REPLACE', length: Infinity })).toEqual({
      selectedCycle: 0,
      playing: false,
      length: 0,
      accumulatedMs: 0,
    });

    const controller = new TimelineController(Infinity);
    expect(controller.getState().length).toBe(0);
    controller.replace(Infinity);
    expect(controller.getState()).toEqual(createTimelineState(0));
  });
});
