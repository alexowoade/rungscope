/**
 * decideAudioCue / muteLabel tests (`src/ui/audioCue.ts`).
 *
 * Every property runs with the fixed seed below so a failure is reproducible.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decideAudioCue, muteLabel } from '../../src/ui/audioCue';

const SEED = 5252;
const NUM_RUNS = 300;

const cycleArb = fc.integer({ min: -1000, max: 1000 });

describe('Property 52: decideAudioCue correctness', () => {
  it('returns NONE whenever muted is true', () => {
    // **Validates: Requirements 16.2, 16.7**
    fc.assert(
      fc.property(cycleArb, cycleArb, fc.boolean(), (prev, next, violating) => {
        expect(decideAudioCue(prev, next, violating, true)).toBe('NONE');
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('returns NONE whenever the cycle is unchanged', () => {
    // **Validates: Requirements 16.7**
    fc.assert(
      fc.property(cycleArb, fc.boolean(), fc.boolean(), (cycle, violating, muted) => {
        expect(decideAudioCue(cycle, cycle, violating, muted)).toBe('NONE');
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('returns ALARM on a changed cycle that violates, when not muted', () => {
    // **Validates: Requirements 16.6**
    fc.assert(
      fc.property(
        fc.tuple(cycleArb, cycleArb).filter(([a, b]) => a !== b),
        ([prev, next]) => {
          expect(decideAudioCue(prev, next, true, false)).toBe('ALARM');
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('returns RELAY_CLICK on a changed cycle that does not violate, when not muted', () => {
    // **Validates: Requirements 16.5**
    fc.assert(
      fc.property(
        fc.tuple(cycleArb, cycleArb).filter(([a, b]) => a !== b),
        ([prev, next]) => {
          expect(decideAudioCue(prev, next, false, false)).toBe('RELAY_CLICK');
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('matches the reference decision table for all tuples', () => {
    // **Validates: Requirements 16.5, 16.6, 16.7**
    fc.assert(
      fc.property(cycleArb, cycleArb, fc.boolean(), fc.boolean(), (prev, next, violating, muted) => {
        const expected =
          muted || prev === next ? 'NONE' : violating ? 'ALARM' : 'RELAY_CLICK';
        expect(decideAudioCue(prev, next, violating, muted)).toBe(expected);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('is deterministic: repeated calls with the same arguments agree', () => {
    fc.assert(
      fc.property(cycleArb, cycleArb, fc.boolean(), fc.boolean(), (prev, next, violating, muted) => {
        expect(decideAudioCue(prev, next, violating, muted)).toBe(
          decideAudioCue(prev, next, violating, muted),
        );
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('covers each cue with a concrete example', () => {
    expect(decideAudioCue(0, 1, false, false)).toBe('RELAY_CLICK');
    expect(decideAudioCue(1, 0, false, false)).toBe('RELAY_CLICK');
    expect(decideAudioCue(2, 3, true, false)).toBe('ALARM');
    expect(decideAudioCue(2, 3, true, true)).toBe('NONE');
    expect(decideAudioCue(4, 4, true, false)).toBe('NONE');
  });
});

describe('Property 52: muteLabel', () => {
  it('returns "Sound: OFF" when muted and "Sound: ON" when not', () => {
    // **Validates: Requirements 16.2**
    fc.assert(
      fc.property(fc.boolean(), (muted) => {
        expect(muteLabel(muted)).toBe(muted ? 'Sound: OFF' : 'Sound: ON');
      }),
      { seed: SEED, numRuns: 20 },
    );
  });

  it('uses the exact literal strings', () => {
    expect(muteLabel(true)).toBe('Sound: OFF');
    expect(muteLabel(false)).toBe('Sound: ON');
  });
});
