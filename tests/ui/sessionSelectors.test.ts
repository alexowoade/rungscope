/**
 * Property tests for the pure display selectors of the Session_Controller
 * (`src/ui/session.ts`): Bezel text, Digest badge, Diagnostic summary, Fuzz readout, Export.
 */

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Preset } from '../../src/presets/index';
import { circuitDigest, serializeProgram } from '../../src/plc/index';
import { DEFAULT_BOUNDS, fuzzProgram, verifyProgramBFS } from '../../src/verifier/index';
import type { BoundHit, Invariant, VerificationReceipt, Verdict } from '../../src/verifier/index';
import { PALETTE } from '../../src/ui/palette';
import {
  applySessionCommand,
  bezelText,
  buildFuzzRequest,
  createInitialSessionState,
  DIGEST_BADGE_CHARS,
  diagnosticSummary,
  digestBadgeText,
  FUZZ_SEED,
  fuzzTelemetryText,
  isFuzzButtonDisabled,
} from '../../src/ui/session';
import type { FuzzStatus, FuzzTelemetry, SessionState, Variant } from '../../src/ui/session';
import { validProgramArbitrary } from '../arbitraries';

/** Fixed seed so any failure reproduces identically. */
const SEED = 4;

const variantArb: fc.Arbitrary<Variant> = fc.constantFrom<Variant>('FAULTY', 'FIXED');

describe('bezelText', () => {
  /**
   * Feature: instrument-ui, Property 4: Bezel text matches the active preset's metadata
   *
   * **Validates: Requirements 2.9**
   */
  it('Property 4: contains meta.hazard always and meta.fix exactly when FIXED (generated metadata)', () => {
    // Hazard text has no digits and fix text always starts with "FIX-<digits>", so the fix string
    // can never occur inside the hazard string by accident.
    const hazardArb = fc.stringMatching(/^[A-Za-z .,;:!-]{1,60}$/);
    const fixArb = fc.stringMatching(/^FIX-[0-9]{1,12}$/);
    const baseArb = fc.constantFrom(...PRESET_REGISTRY);

    fc.assert(
      fc.property(baseArb, hazardArb, fixArb, variantArb, (base, hazard, fix, variant) => {
        const preset: Preset = { ...base, meta: { ...base.meta, hazard, fix } };
        const text = bezelText(preset, variant);
        expect(text.includes(hazard)).toBe(true);
        expect(text.includes(fix)).toBe(variant === 'FIXED');
      }),
      { seed: SEED, numRuns: 200 },
    );
  });

  /**
   * Feature: instrument-ui, Property 4: Bezel text matches the active preset's metadata
   *
   * **Validates: Requirements 2.9**
   */
  it('Property 4: holds for every real Preset in the registry', () => {
    fc.assert(
      fc.property(fc.constantFrom(...PRESET_REGISTRY), variantArb, (preset, variant) => {
        const text = bezelText(preset, variant);
        expect(text.includes(preset.meta.hazard)).toBe(true);
        if (variant === 'FIXED') {
          expect(text.includes(preset.meta.fix)).toBe(true);
        } else {
          expect(text).toBe(preset.meta.hazard);
        }
      }),
      { seed: SEED, numRuns: 50 },
    );
  });
});

describe('digestBadgeText', () => {
  /**
   * Feature: instrument-ui, Property 5: Digest badge always reflects the active program
   *
   * **Validates: Requirements 3.1, 3.2, 3.3, 3.4**
   */
  it('Property 5: shows the first 12 digest chars, the full digest as tooltip and name, and the variant (generated programs)', () => {
    fc.assert(
      fc.property(validProgramArbitrary(), variantArb, (program, variant) => {
        const digest = circuitDigest(program);
        const badge = digestBadgeText(program, variant);

        expect(digest).toMatch(/^[0-9a-f]{64}$/);
        expect(DIGEST_BADGE_CHARS).toBe(12);
        expect(badge.digestText).toBe(digest.slice(0, 12));
        expect(badge.digestText).toHaveLength(12);
        expect(badge.tooltip).toBe(digest);
        expect(badge.accessibleName).toBe(digest);
        expect(badge.variant).toBe(variant);
        expect(badge.text.startsWith(badge.digestText)).toBe(true);
        expect(badge.text.includes(variant)).toBe(true);
        // The other variant's label never appears next to the digest.
        const other: Variant = variant === 'FAULTY' ? 'FIXED' : 'FAULTY';
        expect(badge.text.includes(other)).toBe(false);
      }),
      { seed: SEED, numRuns: 100 },
    );
  });

  /**
   * Feature: instrument-ui, Property 5: Digest badge always reflects the active program
   *
   * **Validates: Requirements 3.1, 3.2, 3.3, 3.4**
   */
  it('Property 5: the badge follows the program, so a preset or variant change shows the new digest (generated program pairs)', () => {
    fc.assert(
      fc.property(validProgramArbitrary(), validProgramArbitrary(), variantArb, (a, b, variant) => {
        fc.pre(serializeProgram(a) !== serializeProgram(b));
        const badgeA = digestBadgeText(a, variant);
        const badgeB = digestBadgeText(b, variant);
        // Different canonical circuits have different full digests, and each badge reports its own.
        expect(badgeA.tooltip).not.toBe(badgeB.tooltip);
        expect(badgeA.tooltip).toBe(circuitDigest(a));
        expect(badgeB.tooltip).toBe(circuitDigest(b));
        expect(badgeB.digestText).toBe(circuitDigest(b).slice(0, 12));
      }),
      { seed: SEED, numRuns: 100 },
    );
  });

  /**
   * Feature: instrument-ui, Property 5: Digest badge always reflects the active program
   *
   * **Validates: Requirements 3.1, 3.2, 3.3, 3.4**
   */
  it('Property 5: holds for the active program of every real Preset and Variant, and faulty/fixed badges differ', () => {
    fc.assert(
      fc.property(fc.constantFrom(...PRESET_REGISTRY), variantArb, (preset, variant) => {
        const program = variant === 'FIXED' ? preset.fixed : preset.faulty;
        const digest = circuitDigest(program);
        const badge = digestBadgeText(program, variant);

        expect(badge.digestText).toBe(digest.slice(0, 12));
        expect(badge.tooltip).toBe(digest);
        expect(badge.accessibleName).toBe(digest);
        expect(badge.text).toBe(`${digest.slice(0, 12)} ${variant}`);

        const faultyBadge = digestBadgeText(preset.faulty, 'FAULTY');
        const fixedBadge = digestBadgeText(preset.fixed, 'FIXED');
        expect(faultyBadge.digestText).not.toBe(fixedBadge.digestText);
        expect(faultyBadge.text).not.toBe(fixedBadge.text);
      }),
      { seed: SEED, numRuns: 50 },
    );
  });
});

// ---------------------------------------------------------------------------
// diagnosticSummary
// ---------------------------------------------------------------------------

/** Receipt arbitrary; `elapsedMs` has at most two decimals so its rendering is exact. */
function receiptArbitrary(
  verdictAndBound: fc.Arbitrary<{ verdict: Verdict; boundHit: BoundHit; truncated: boolean }>,
): fc.Arbitrary<VerificationReceipt> {
  return fc
    .record({
      vb: verdictAndBound,
      circuitDigest: fc.stringMatching(/^[0-9a-f]{64}$/),
      invariant: fc.string({ minLength: 1, maxLength: 80 }),
      exploredStates: fc.integer({ min: 1, max: 10000 }),
      depthReached: fc.integer({ min: 0, max: 15 }),
      elapsedCentis: fc.integer({ min: 0, max: 5_000_000 }),
      maxDepth: fc.integer({ min: 0, max: 15 }),
      maxStates: fc.integer({ min: 1, max: 10000 }),
      counterexampleLength: fc.integer({ min: 0, max: 15 }),
    })
    .map((r) => ({
      verdict: r.vb.verdict,
      circuitDigest: r.circuitDigest,
      invariant: r.invariant,
      exploredStates: r.exploredStates,
      depthReached: r.depthReached,
      elapsedMs: r.elapsedCentis / 100,
      maxDepth: r.maxDepth,
      maxStates: r.maxStates,
      boundHit: r.vb.boundHit,
      truncated: r.vb.truncated,
      counterexampleLength: r.counterexampleLength,
    }));
}

/** Engine-consistent receipts: `truncated` iff `boundHit !== 'NONE'` iff `BOUNDED_SAFE`. */
const consistentReceiptArb = receiptArbitrary(
  fc.oneof(
    fc.constantFrom<Verdict>('SAFE', 'VIOLATION').map((verdict) => ({
      verdict,
      boundHit: 'NONE' as BoundHit,
      truncated: false,
    })),
    fc.constantFrom<BoundHit>('MAX_DEPTH', 'MAX_STATES').map((boundHit) => ({
      verdict: 'BOUNDED_SAFE' as Verdict,
      boundHit,
      truncated: true,
    })),
  ),
);

/** Truncated receipts whose stored verdict is arbitrary (Requirement 4.3 is keyed on `truncated`). */
const truncatedAnyVerdictArb = receiptArbitrary(
  fc.record({
    verdict: fc.constantFrom<Verdict>('SAFE', 'VIOLATION', 'BOUNDED_SAFE'),
    boundHit: fc.constantFrom<BoundHit>('MAX_DEPTH', 'MAX_STATES'),
    truncated: fc.constant(true),
  }),
);

function expectFaithful(receipt: VerificationReceipt): void {
  const summary = diagnosticSummary(receipt);
  const { text } = summary;

  // Verdict, figures, and invariant are all reported from the receipt.
  expect(text.startsWith(summary.verdict)).toBe(true);
  expect(text.includes(`${receipt.exploredStates} states`)).toBe(true);
  expect(text.includes(`depth ${receipt.depthReached}`)).toBe(true);
  // Elapsed time is displayed rounded to at most two decimals (segment 3 precedes the invariant).
  const elapsedSegment = text.split(' | ')[3] ?? '';
  const shown = /^(\d+(?:\.\d+)?) ms$/.exec(elapsedSegment);
  expect(shown).not.toBeNull();
  expect(Math.abs(Number(shown?.[1]) - receipt.elapsedMs)).toBeLessThanOrEqual(0.005 + 1e-9);
  expect(text.includes(receipt.invariant)).toBe(true);

  if (receipt.truncated) {
    expect(summary.verdict).toBe('BOUNDED_SAFE');
    expect(summary.color).toBe(PALETTE.warning);
    expect(summary.bound).toEqual({
      boundHit: receipt.boundHit,
      maxDepth: receipt.maxDepth,
      maxStates: receipt.maxStates,
    });
    expect(text.includes(receipt.boundHit)).toBe(true);
    expect(text.includes(`maxDepth ${receipt.maxDepth}`)).toBe(true);
    expect(text.includes(`maxStates ${receipt.maxStates}`)).toBe(true);
  } else {
    expect(summary.verdict).toBe(receipt.verdict);
    expect(summary.bound).toBeUndefined();
    expect(text.includes('bound hit')).toBe(false);
    expect(summary.color).toBe(
      receipt.verdict === 'VIOLATION' ? PALETTE.fault : PALETTE.phosphor,
    );
  }
}

describe('diagnosticSummary', () => {
  /**
   * Feature: instrument-ui, Property 7: Diagnostic strip formatter faithfully reports a receipt
   *
   * **Validates: Requirements 4.2, 4.3**
   */
  it('Property 7: reports verdict, states, depth, elapsed time, and invariant from the receipt; bound details exactly when truncated (generated receipts)', () => {
    fc.assert(fc.property(consistentReceiptArb, expectFaithful), {
      seed: SEED,
      numRuns: 300,
    });
  });

  /**
   * Feature: instrument-ui, Property 7: Diagnostic strip formatter faithfully reports a receipt
   *
   * **Validates: Requirements 4.2, 4.3**
   */
  it('Property 7: a truncated receipt is always rendered BOUNDED_SAFE in amber with its bound, whatever verdict it carries', () => {
    fc.assert(fc.property(truncatedAnyVerdictArb, expectFaithful), {
      seed: SEED,
      numRuns: 200,
    });
  });

  /**
   * Feature: instrument-ui, Property 7: Diagnostic strip formatter faithfully reports a receipt
   *
   * **Validates: Requirements 4.2, 4.3**
   */
  it('Property 7: is faithful for real engine receipts of every Preset and Variant, under default and truncating bounds', () => {
    const boundsArb = fc.constantFrom(
      DEFAULT_BOUNDS,
      { maxDepth: 1, maxStates: 10000 },
      { maxDepth: 15, maxStates: 2 },
    );
    fc.assert(
      fc.property(fc.constantFrom(...PRESET_REGISTRY), variantArb, boundsArb, (preset, variant, bounds) => {
        const program = variant === 'FIXED' ? preset.fixed : preset.faulty;
        const result = verifyProgramBFS(program, preset.invariant, bounds);
        if (!result.ok) throw new Error('preset must be valid');
        expectFaithful(result.receipt);
      }),
      { seed: SEED, numRuns: 60 },
    );
  });

  /**
   * Feature: instrument-ui, Property 7: Diagnostic strip formatter faithfully reports a receipt
   *
   * **Validates: Requirements 4.2, 4.3**
   */
  it('Property 7: the formatter is pure, so equal receipts give deep-equal summaries', () => {
    fc.assert(
      fc.property(consistentReceiptArb, (receipt) => {
        expect(diagnosticSummary({ ...receipt })).toEqual(diagnosticSummary(receipt));
      }),
      { seed: SEED, numRuns: 50 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 23: Fuzz button enablement and telemetry readout formatter
// ---------------------------------------------------------------------------

const FUZZ_STATUSES: readonly FuzzStatus[] = [
  'IDLE',
  'RUNNING',
  'VIOLATION_FOUND',
  'NO_VIOLATION_FOUND',
  'ERROR',
];

const statusArb: fc.Arbitrary<FuzzStatus> = fc.constantFrom(...FUZZ_STATUSES);

/** Elapsed time in ms: integers and hundredths, so the two-decimal rounding never changes the value. */
const elapsedMsArb: fc.Arbitrary<number> = fc.oneof(
  fc.integer({ min: 0, max: 10_000_000 }),
  fc.integer({ min: 0, max: 100_000_000 }).map((hundredths) => hundredths / 100),
);

function telemetryArbitrary(status: FuzzStatus): fc.Arbitrary<FuzzTelemetry> {
  return fc
    .record({
      seed: fc.integer({ min: -1_000_000, max: 1_000_000 }),
      plannedRuns: fc.integer({ min: 0, max: 100_000 }),
      elapsedMs: elapsedMsArb,
      runs: fc.integer({ min: 0, max: 100_000 }),
      initialLength: fc.integer({ min: 0, max: 5_000 }),
      shrunkLength: fc.integer({ min: 0, max: 5_000 }),
      errorMessage: fc.stringMatching(/^[A-Za-z0-9 :.,_-]{1,60}$/),
    })
    .map((f): FuzzTelemetry => {
      const base = { status, seed: f.seed, plannedRuns: f.plannedRuns, elapsedMs: f.elapsedMs };
      switch (status) {
        case 'IDLE':
        case 'RUNNING':
          return base;
        case 'VIOLATION_FOUND':
          return { ...base, runs: f.runs, initialLength: f.initialLength, shrunkLength: f.shrunkLength };
        case 'NO_VIOLATION_FOUND':
          return { ...base, runs: f.runs };
        case 'ERROR':
          return { ...base, errorMessage: f.errorMessage };
      }
    });
}

const telemetryArb: fc.Arbitrary<FuzzTelemetry> = statusArb.chain(telemetryArbitrary);

describe('isFuzzButtonDisabled', () => {
  /**
   * Feature: instrument-ui, Property 23: Fuzz button enablement and telemetry readout formatter
   *
   * **Validates: Requirements 14.7**
   */
  it('Property 23: the Fuzz_Button is disabled exactly when status is RUNNING (generated telemetry)', () => {
    fc.assert(
      fc.property(telemetryArb, (telemetry) => {
        expect(isFuzzButtonDisabled(telemetry.status)).toBe(telemetry.status === 'RUNNING');
      }),
      { seed: SEED, numRuns: 200 },
    );
  });

  /**
   * Feature: instrument-ui, Property 23: Fuzz button enablement and telemetry readout formatter
   *
   * **Validates: Requirements 14.7**
   */
  it('Property 23: exactly one of the five statuses disables the button', () => {
    expect(FUZZ_STATUSES.filter((s) => isFuzzButtonDisabled(s))).toEqual(['RUNNING']);
  });
});

describe('fuzzTelemetryText', () => {
  /**
   * Feature: instrument-ui, Property 23: Fuzz button enablement and telemetry readout formatter
   *
   * **Validates: Requirements 15.6**
   */
  it('Property 23: IDLE shows "Fuzzer idle" and the configured seed', () => {
    fc.assert(
      fc.property(telemetryArbitrary('IDLE'), (telemetry) => {
        const text = fuzzTelemetryText(telemetry);
        expect(text).toContain('Fuzzer idle');
        expect(text).toContain(`seed ${telemetry.seed}`);
      }),
      { seed: SEED, numRuns: 100 },
    );
  });

  /**
   * Feature: instrument-ui, Property 23: Fuzz button enablement and telemetry readout formatter
   *
   * **Validates: Requirements 15.1**
   */
  it('Property 23: RUNNING shows "FUZZING", the seed, the planned runs, and the elapsed milliseconds', () => {
    fc.assert(
      fc.property(telemetryArbitrary('RUNNING'), (telemetry) => {
        const text = fuzzTelemetryText(telemetry);
        expect(text).toContain('FUZZING');
        expect(text).toContain(`seed ${telemetry.seed}`);
        expect(text).toContain(`${telemetry.plannedRuns} runs planned`);
        expect(text).toContain(`${telemetry.elapsedMs} ms`);
      }),
      { seed: SEED, numRuns: 200 },
    );
  });

  /**
   * Feature: instrument-ui, Property 23: Fuzz button enablement and telemetry readout formatter
   *
   * **Validates: Requirements 15.3**
   */
  it('Property 23: VIOLATION_FOUND shows the seed, runs, "shrunk initialLength → shrunkLength cycles", and elapsed milliseconds', () => {
    fc.assert(
      fc.property(telemetryArbitrary('VIOLATION_FOUND'), (telemetry) => {
        const text = fuzzTelemetryText(telemetry);
        expect(text).toContain(`seed ${telemetry.seed}`);
        expect(text).toContain(`${telemetry.runs} runs`);
        expect(text).toContain(`shrunk ${telemetry.initialLength} → ${telemetry.shrunkLength} cycles`);
        expect(text).toContain(`${telemetry.elapsedMs} ms`);
      }),
      { seed: SEED, numRuns: 200 },
    );
  });

  /**
   * Feature: instrument-ui, Property 23: Fuzz button enablement and telemetry readout formatter
   *
   * **Validates: Requirements 15.3**
   */
  it('Property 23: VIOLATION_FOUND omits the shrunk phrase when the engine reported no lengths, and keeps the rest', () => {
    fc.assert(
      fc.property(telemetryArbitrary('VIOLATION_FOUND'), (full) => {
        const { initialLength: _i, shrunkLength: _s, ...telemetry } = full;
        void _i;
        void _s;
        const text = fuzzTelemetryText(telemetry);
        expect(text).not.toContain('shrunk');
        expect(text).toContain(`seed ${telemetry.seed}`);
        expect(text).toContain(`${telemetry.runs} runs`);
        expect(text).toContain(`${telemetry.elapsedMs} ms`);
      }),
      { seed: SEED, numRuns: 100 },
    );
  });

  /**
   * Feature: instrument-ui, Property 23: Fuzz button enablement and telemetry readout formatter
   *
   * **Validates: Requirements 15.5**
   */
  it('Property 23: NO_VIOLATION_FOUND shows "No violation found", the seed, and the runs executed', () => {
    fc.assert(
      fc.property(telemetryArbitrary('NO_VIOLATION_FOUND'), (telemetry) => {
        const text = fuzzTelemetryText(telemetry);
        expect(text).toContain('No violation found');
        expect(text).toContain(`seed ${telemetry.seed}`);
        expect(text).toContain(`${telemetry.runs} runs`);
      }),
      { seed: SEED, numRuns: 100 },
    );
  });

  /**
   * Feature: instrument-ui, Property 23: Fuzz button enablement and telemetry readout formatter
   *
   * **Validates: Requirements 14.7, 15.1, 15.3, 15.5, 15.6**
   */
  it('Property 23: each status has its own distinctive text, and the formatter is pure (generated telemetry)', () => {
    fc.assert(
      fc.property(telemetryArb, (telemetry) => {
        const text = fuzzTelemetryText(telemetry);
        expect(text).toBe(fuzzTelemetryText({ ...telemetry }));
        expect(text.includes('FUZZING')).toBe(telemetry.status === 'RUNNING');
        expect(text.includes('Fuzzer idle')).toBe(telemetry.status === 'IDLE');
        expect(text.includes('No violation found')).toBe(telemetry.status === 'NO_VIOLATION_FOUND');
        expect(text.includes('shrunk')).toBe(telemetry.status === 'VIOLATION_FOUND');
      }),
      { seed: SEED, numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 25: Fuzz telemetry determinism
// ---------------------------------------------------------------------------

/** The telemetry fields Requirement 15.8 requires to be identical across runs. */
interface DeterministicFields {
  readonly status: FuzzStatus;
  readonly seed: number;
  readonly plannedRuns: number;
  readonly runs: number | undefined;
  readonly initialLength: number | undefined;
  readonly shrunkLength: number | undefined;
}

function deterministicFields(t: FuzzTelemetry): DeterministicFields {
  return {
    status: t.status,
    seed: t.seed,
    plannedRuns: t.plannedRuns,
    runs: t.runs,
    initialLength: t.initialLength,
    shrunkLength: t.shrunkLength,
  };
}

interface FuzzRunSetup {
  readonly base: SessionState;
  readonly program: Parameters<typeof fuzzProgram>[0];
  readonly invariant: Invariant;
  readonly config: Parameters<typeof fuzzProgram>[2];
}

/**
 * Runs the real `fuzzProgram` once and feeds the result through the session reducer
 * (BEGIN_FUZZ at `startMs`, FUZZ_RESULT at `startMs + durationMs`), returning the final state.
 */
function fuzzThroughSession(setup: FuzzRunSetup, startMs: number, durationMs: number): SessionState {
  const result = fuzzProgram(setup.program, setup.invariant, setup.config);
  const running = applySessionCommand(setup.base, PRESET_REGISTRY, {
    type: 'BEGIN_FUZZ',
    requestId: 'req-25',
    nowMs: startMs,
  });
  return applySessionCommand(running, PRESET_REGISTRY, {
    type: 'FUZZ_RESULT',
    requestId: 'req-25',
    result,
    nowMs: startMs + durationMs,
  });
}

/** Two distinct clock scripts: (start, duration) pairs, so only `elapsedMs` may differ. */
const clockPairArb = fc.tuple(
  fc.record({ start: fc.integer({ min: 0, max: 1_000_000 }), duration: fc.integer({ min: 0, max: 100_000 }) }),
  fc.record({ start: fc.integer({ min: 0, max: 1_000_000 }), duration: fc.integer({ min: 0, max: 100_000 }) }),
);

function expectDeterministic(setup: FuzzRunSetup, clocks: readonly [
  { readonly start: number; readonly duration: number },
  { readonly start: number; readonly duration: number },
]): FuzzTelemetry {
  const [c1, c2] = clocks;
  const first = fuzzThroughSession(setup, c1.start, c1.duration);
  const second = fuzzThroughSession(setup, c2.start, c2.duration);

  // runs, initialLength, shrunkLength (and status/seed/plannedRuns) are identical.
  expect(deterministicFields(second.fuzzTelemetry)).toEqual(deterministicFields(first.fuzzTelemetry));
  // The fuzz result installed as the timeline is identical too.
  expect(second.activeTimeline).toEqual(first.activeTimeline);
  // Only elapsedMs reflects the (different) injected clock readings.
  expect(first.fuzzTelemetry.elapsedMs).toBe(c1.duration);
  expect(second.fuzzTelemetry.elapsedMs).toBe(c2.duration);
  return first.fuzzTelemetry;
}

describe('fuzz telemetry determinism (real fuzzProgram)', () => {
  /**
   * Feature: instrument-ui, Property 25: Fuzz telemetry determinism
   *
   * **Validates: Requirements 15.8**
   */
  it('Property 25: the session request (fixed seed 42, default runs and length) gives identical telemetry on two runs for every real Preset and Variant', () => {
    const seen = { violation: 0, noViolation: 0 };
    fc.assert(
      fc.property(fc.constantFrom(...PRESET_REGISTRY.keys()), variantArb, clockPairArb, (presetIndex, variant, clocks) => {
        const base: SessionState = { ...createInitialSessionState(PRESET_REGISTRY), presetIndex, variant };
        const request = buildFuzzRequest(base, PRESET_REGISTRY, 'req-25');
        expect(request.config.seed).toBe(FUZZ_SEED);
        const telemetry = expectDeterministic({ base, ...request }, clocks);
        expect(telemetry.seed).toBe(FUZZ_SEED);
        if (telemetry.status === 'VIOLATION_FOUND') seen.violation++;
        else if (telemetry.status === 'NO_VIOLATION_FOUND') seen.noViolation++;
        else throw new Error(`unexpected status ${telemetry.status}`);
      }),
      { seed: SEED, numRuns: 24 },
    );
    // The property exercised both outcomes, not just one trivially.
    expect(seen.violation).toBeGreaterThan(0);
    expect(seen.noViolation).toBeGreaterThan(0);
  });

  /**
   * Feature: instrument-ui, Property 25: Fuzz telemetry determinism
   *
   * **Validates: Requirements 15.8**
   */
  it('Property 25: identical for any seed, run count, and maximum length on real Presets', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PRESET_REGISTRY.keys()),
        variantArb,
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 1, max: 15 }),
        clockPairArb,
        (presetIndex, variant, seed, runs, maxLen, clocks) => {
          const preset = PRESET_REGISTRY[presetIndex] as Preset;
          const base: SessionState = { ...createInitialSessionState(PRESET_REGISTRY), presetIndex, variant };
          const program = variant === 'FIXED' ? preset.fixed : preset.faulty;
          expectDeterministic({ base, program, invariant: preset.invariant, config: { seed, runs, maxLen } }, clocks);
        },
      ),
      { seed: SEED, numRuns: 60 },
    );
  });

  /**
   * Feature: instrument-ui, Property 25: Fuzz telemetry determinism
   *
   * **Validates: Requirements 15.8**
   */
  it('Property 25: identical for generated Programs and Invariants with the fixed seed', () => {
    const base = createInitialSessionState(PRESET_REGISTRY);
    const programAndInvariantArb = validProgramArbitrary({ maxInputs: 4 }).chain((program) => {
      const tags = [...program.inputs, ...program.bits];
      return fc.nat({ max: tags.length - 1 }).map((i): { program: typeof program; invariant: Invariant } => ({
        program,
        // NOT(tag): violated as soon as the chosen input or bit is TRUE, so both outcomes occur.
        invariant: { node: 'not', operand: { node: 'ref', ref: { sort: 'tag', name: tags[i] as string } } },
      }));
    });
    fc.assert(
      fc.property(programAndInvariantArb, clockPairArb, ({ program, invariant }, clocks) => {
        expectDeterministic(
          { base, program, invariant, config: { seed: FUZZ_SEED, runs: 30, maxLen: 8 } },
          clocks,
        );
      }),
      { seed: SEED, numRuns: 40 },
    );
  });

  /**
   * Feature: instrument-ui, Property 25: Fuzz telemetry determinism
   *
   * **Validates: Requirements 15.8**
   */
  it('Property 25: the readout text is identical across runs once the elapsed time is factored out', () => {
    fc.assert(
      fc.property(fc.constantFrom(...PRESET_REGISTRY.keys()), variantArb, (presetIndex, variant) => {
        const base: SessionState = { ...createInitialSessionState(PRESET_REGISTRY), presetIndex, variant };
        const setup: FuzzRunSetup = { base, ...buildFuzzRequest(base, PRESET_REGISTRY, 'req-25') };
        const a = fuzzThroughSession(setup, 10, 5).fuzzTelemetry;
        const b = fuzzThroughSession(setup, 900, 5).fuzzTelemetry;
        // Same duration, different absolute readings: the whole telemetry text is identical.
        expect(fuzzTelemetryText(b)).toBe(fuzzTelemetryText(a));
      }),
      { seed: SEED, numRuns: 12 },
    );
  });
});
