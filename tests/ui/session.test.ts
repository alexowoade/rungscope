/**
 * Unit tests for the Session_Controller (`src/ui/session.ts`).
 *
 * Fixed startup scenario: the initial state selects the first Preset of the registry, the
 * `FAULTY` Variant, an Active_Timeline of source `NONE`, and the Selected_Cycle T=0 (a timeline
 * of length N = 0 has the single selectable cycle T=0).
 *
 * Requirements: 1.2
 */

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { circuitDigest } from '../../src/plc/index';
import type {
  Bit,
  InputVector,
  Program,
  ValidationError,
  ValidationErrorCode,
} from '../../src/plc/index';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Preset } from '../../src/presets/index';
import {
  DEFAULT_BOUNDS,
  DEFAULT_FUZZ_MAX_LEN,
  DEFAULT_FUZZ_RUNS,
  analyzeBlame,
  evaluateInvariant,
  fuzzProgram,
  renderInvariant,
  replayTrace,
  verifyProgramBFS,
} from '../../src/verifier/index';
import type {
  BfsBounds,
  BlameEntry,
  BlameReport,
  BoundHit,
  Clock,
  FuzzErrorResult,
  FuzzResult,
  Invariant,
  Verdict,
} from '../../src/verifier/index';
import type { ProofDelta, VariantSummary } from '../../src/ui/proofDelta';
import {
  FUZZ_SEED,
  SessionController,
  applySessionCommand,
  buildFuzzRequest,
  createInitialSessionState,
  replayHoldsText,
  resultKey,
  selectBlameReadout,
  selectBlameReport,
} from '../../src/ui/session';
import {
  corruptedProgramArbitrary,
  inputSequenceArbitrary,
  invariantArbitrary,
  validProgramArbitrary,
} from '../arbitraries';
import type {
  FuzzPort,
  FuzzPortHandlers,
  FuzzRequestEnvelope,
  FuzzStatus,
  FuzzTelemetry,
  LastFaultyFinding,
  SessionCommand,
  SessionState,
  StoredVerificationResult,
  TimelineSource,
  Variant,
} from '../../src/ui/session';

describe('createInitialSessionState (fixed startup scenario)', () => {
  const state = createInitialSessionState(PRESET_REGISTRY);

  it('selects the first Preset of the registry', () => {
    expect(PRESET_REGISTRY.length).toBeGreaterThan(0);
    expect(state.presetIndex).toBe(0);
    expect(PRESET_REGISTRY[state.presetIndex]).toBe(PRESET_REGISTRY[0]);
  });

  it('starts on the FAULTY variant', () => {
    expect(state.variant).toBe('FAULTY');
  });

  it('starts with an empty Active_Timeline of source NONE, i.e. only cycle T=0', () => {
    expect(state.activeTimeline.source).toBe('NONE');
    expect(state.activeTimeline.variant).toBe('FAULTY');
    expect(state.activeTimeline.steps).toHaveLength(0);
  });

  it('starts with no stored results, findings, proof delta, or verify error', () => {
    expect(state.results.size).toBe(0);
    expect(state.lastFaultyFindings.size).toBe(0);
    expect(state.proofDelta).toBeUndefined();
    expect(state.lastVerifyError).toBeUndefined();
  });

  it('starts with the fuzzer IDLE using the fixed seed and default planned runs', () => {
    expect(state.fuzzTelemetry).toEqual({
      status: 'IDLE',
      seed: FUZZ_SEED,
      plannedRuns: DEFAULT_FUZZ_RUNS,
      elapsedMs: 0,
    });
  });

  it('is deterministic: two calls return deeply equal states', () => {
    expect(createInitialSessionState(PRESET_REGISTRY)).toEqual(state);
  });

  it('throws a RangeError for an empty registry', () => {
    expect(() => createInitialSessionState([])).toThrow(RangeError);
  });
});

/** Fixed seed so any failure reproduces identically (rerun with the printed path to shrink). */
const SEED_P1 = 1;

const variantArb: fc.Arbitrary<Variant> = fc.constantFrom<Variant>('FAULTY', 'FIXED');
const sourceArb: fc.Arbitrary<TimelineSource> = fc.constantFrom<TimelineSource>(
  'NONE',
  'BFS',
  'FUZZ',
  'FIXED_REPLAY',
);
const statusArb: fc.Arbitrary<FuzzStatus> = fc.constantFrom<FuzzStatus>(
  'IDLE',
  'RUNNING',
  'VIOLATION_FOUND',
  'NO_VIOLATION_FOUND',
  'ERROR',
);

const variantSummaryArb: fc.Arbitrary<VariantSummary> = fc.record({
  verdict: fc.constantFrom<Verdict>('SAFE', 'VIOLATION', 'BOUNDED_SAFE'),
  circuitDigest: fc.stringMatching(/^[0-9a-f]{64}$/),
  exploredStates: fc.nat(10_000),
  depthReached: fc.nat(15),
  maxDepth: fc.nat(15),
  maxStates: fc.nat(10_000),
  boundHit: fc.constantFrom<BoundHit>('NONE', 'MAX_DEPTH', 'MAX_STATES'),
  counterexampleLength: fc.nat(15),
});

const proofDeltaArb: fc.Arbitrary<ProofDelta> = fc.record({
  faulty: variantSummaryArb,
  fixed: variantSummaryArb,
  replay: fc.oneof(
    fc.record({ kind: fc.constant('HOLDS' as const), cycles: fc.nat(15) }),
    fc.record({ kind: fc.constant('VIOLATED' as const), atCycle: fc.integer({ min: 1, max: 15 }) }),
  ),
  fixHolds: fc.boolean(),
});

const fuzzTelemetryArb: fc.Arbitrary<FuzzTelemetry> = fc.record(
  {
    status: statusArb,
    seed: fc.integer(),
    plannedRuns: fc.nat(1000),
    startedAtMs: fc.nat(1_000_000),
    elapsedMs: fc.nat(1_000_000),
    runs: fc.nat(1000),
    initialLength: fc.nat(100),
    shrunkLength: fc.nat(100),
    errorMessage: fc.string(),
    requestId: fc.string({ minLength: 1 }),
  },
  { requiredKeys: ['status', 'seed', 'plannedRuns', 'elapsedMs'] },
);

/** A real timeline: `replayTrace` of the chosen preset's variant over arbitrary input vectors. */
function sessionStateArb(): fc.Arbitrary<SessionState> {
  return fc
    .record({
      presetIndex: fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
      variant: variantArb,
      source: sourceArb,
      fuzzTelemetry: fuzzTelemetryArb,
      proofDelta: fc.option(proofDeltaArb, { nil: undefined }),
      seedBits: fc.array(fc.array(fc.constantFrom<Bit>(0, 1), { minLength: 8, maxLength: 8 }), {
        maxLength: 6,
      }),
      verifyErrorMessage: fc.option(fc.string(), { nil: undefined }),
    })
    .map((g) => {
      const preset = PRESET_REGISTRY[g.presetIndex];
      if (preset === undefined) throw new RangeError('preset index out of range');
      const program = g.variant === 'FAULTY' ? preset.faulty : preset.fixed;
      const inputs: InputVector[] = g.seedBits.map((bits) =>
        Object.fromEntries(program.inputs.map((tag, i): [string, Bit] => [tag, bits[i % 8] ?? 0])),
      );
      const base = createInitialSessionState(PRESET_REGISTRY);
      const results = new Map(base.results);
      const findings = new Map(base.lastFaultyFindings);
      const steps = replayTrace(program, inputs);
      if (g.source !== 'NONE') {
        findings.set(preset.meta.id, {
          trace: steps,
          source: g.source === 'FUZZ' ? 'FUZZ' : 'BFS',
        });
      }
      const state: SessionState = {
        ...base,
        presetIndex: g.presetIndex,
        variant: g.variant,
        activeTimeline: {
          source: g.source,
          variant: g.variant,
          steps: g.source === 'NONE' ? [] : steps,
        },
        results,
        lastFaultyFindings: findings,
        fuzzTelemetry: g.fuzzTelemetry,
        ...(g.proofDelta === undefined ? {} : { proofDelta: g.proofDelta }),
        ...(g.verifyErrorMessage === undefined
          ? {}
          : { lastVerifyError: { kind: 'THROWN' as const, message: g.verifyErrorMessage } }),
      };
      return state;
    });
}

describe('applySessionCommand SELECT_PRESET', () => {
  // Feature: instrument-ui, Property 1: Preset selection resets derived session state
  it('Property 1: resets variant, activeTimeline, fuzzTelemetry and proofDelta for any state and target preset', () => {
    // **Validates: Requirements 2.2, 13.8**
    fc.assert(
      fc.property(
        sessionStateArb(),
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
        (state, targetIndex) => {
          const target = PRESET_REGISTRY[targetIndex];
          if (target === undefined) throw new RangeError('target index out of range');
          const next = applySessionCommand(state, PRESET_REGISTRY, {
            type: 'SELECT_PRESET',
            presetId: target.meta.id,
          });
          expect(next.presetIndex).toBe(targetIndex);
          expect(next.variant).toBe('FAULTY');
          expect(next.activeTimeline.source).toBe('NONE');
          expect(next.activeTimeline.variant).toBe('FAULTY');
          expect(next.activeTimeline.steps).toHaveLength(0);
          expect(next.fuzzTelemetry.status).toBe('IDLE');
          expect(next.fuzzTelemetry.requestId).toBeUndefined();
          expect(next.proofDelta).toBeUndefined();
        },
      ),
      { seed: SEED_P1, numRuns: 100 },
    );
  });
});

/** A state whose fuzz run is RUNNING under a known, non-empty requestId. */
function runningStateArb(): fc.Arbitrary<SessionState> {
  return fc
    .tuple(sessionStateArb(), fc.stringMatching(/^[0-9a-f]{8}$/), fc.nat(1_000_000))
    .map(([state, requestId, startedAtMs]) => ({
      ...state,
      fuzzTelemetry: {
        ...state.fuzzTelemetry,
        status: 'RUNNING' as const,
        requestId,
        startedAtMs,
      },
    }));
}

describe('applySessionCommand fuzz cancellation', () => {
  // Feature: instrument-ui, Property 2: Changing preset or variant cancels an in-progress fuzz run
  it('Property 2: SELECT_PRESET and TOGGLE_FIX leave no RUNNING fuzz run and invalidate its requestId', () => {
    // **Validates: Requirements 2.3, 2.8**
    fc.assert(
      fc.property(
        runningStateArb(),
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
        fc.constantFrom('SELECT_PRESET' as const, 'TOGGLE_FIX' as const),
        (state, targetIndex, kind) => {
          const originalRequestId = state.fuzzTelemetry.requestId;
          expect(state.fuzzTelemetry.status).toBe('RUNNING');
          expect(originalRequestId).toBeDefined();

          const target = PRESET_REGISTRY[targetIndex];
          if (target === undefined) throw new RangeError('target index out of range');
          const next = applySessionCommand(
            state,
            PRESET_REGISTRY,
            kind === 'SELECT_PRESET'
              ? { type: 'SELECT_PRESET', presetId: target.meta.id }
              : { type: 'TOGGLE_FIX' },
          );

          expect(next.fuzzTelemetry.status).not.toBe('RUNNING');
          expect(next.fuzzTelemetry.requestId).not.toBe(originalRequestId);
        },
      ),
      { seed: 2, numRuns: 30 },
    );
  });
});

describe('applySessionCommand TOGGLE_FIX variant flip', () => {
  // Feature: instrument-ui, Property 3: Fix toggle flips the Variant
  it('Property 3: TOGGLE_FIX flips the Variant and applying it twice restores the original Variant', () => {
    // **Validates: Requirements 2.4, 2.5**
    fc.assert(
      fc.property(sessionStateArb(), (state) => {
        const expectedFirst: Variant = state.variant === 'FAULTY' ? 'FIXED' : 'FAULTY';

        const once = applySessionCommand(state, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
        expect(once.variant).toBe(expectedFirst);
        expect(once.activeTimeline.variant).toBe(expectedFirst);
        expect(once.presetIndex).toBe(state.presetIndex);

        const twice = applySessionCommand(once, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
        expect(twice.variant).toBe(state.variant);
        expect(twice.activeTimeline.variant).toBe(state.variant);
        expect(twice.presetIndex).toBe(state.presetIndex);
      }),
      { seed: 3, numRuns: 30 },
    );
  });
});

/** Registry holding one synthetic Preset built from a generated Program/Invariant pair. */
function syntheticRegistry(program: Program, invariant: Invariant): readonly Preset[] {
  return [
    {
      meta: { id: 'gen', title: 'Generated', hazard: 'h', consequence: 'c', fix: 'f' },
      faulty: program,
      fixed: program,
      invariant,
    },
  ];
}

interface VerifyCase {
  readonly registry: readonly Preset[];
  readonly state: SessionState;
  readonly bounds: Partial<BfsBounds> | undefined;
}

/**
 * A generated Program + Invariant in a one-Preset registry, with a session whose prior
 * `activeTimeline` (any source) and `lastVerifyError` are arbitrary, so "left unchanged" and
 * "error cleared" are observable. Bounds are either the defaults or small ones that also
 * produce `BOUNDED_SAFE` verdicts.
 */
function verifyCaseArb(): fc.Arbitrary<VerifyCase> {
  return validProgramArbitrary({
    maxInputs: 4,
    maxBits: 3,
    maxTimers: 1,
    maxPreset: 3,
    maxRungs: 4,
    maxBranchDepth: 1,
  })
    .chain((program) =>
      fc.record({
        program: fc.constant(program),
        invariant: invariantArbitrary(program, { maxDepth: 2 }),
        variant: variantArb,
        priorSource: sourceArb,
        priorInputs: inputSequenceArbitrary(program, 0, 4),
        priorError: fc.boolean(),
        bounds: fc.option(
          fc.record({
            maxDepth: fc.integer({ min: 0, max: 3 }),
            maxStates: fc.integer({ min: 1, max: 12 }),
          }),
          { nil: undefined },
        ),
      }),
    )
    .map(({ program, invariant, variant, priorSource, priorInputs, priorError, bounds }) => {
      const registry = syntheticRegistry(program, invariant);
      const base = createInitialSessionState(registry);
      const state: SessionState = {
        ...base,
        variant,
        activeTimeline: {
          source: priorSource,
          variant,
          steps: priorSource === 'NONE' ? [] : replayTrace(program, priorInputs),
        },
        ...(priorError
          ? { lastVerifyError: { kind: 'THROWN' as const, message: 'stale' } }
          : {}),
      };
      return { registry, state, bounds };
    });
}

describe('applySessionCommand RUN_VERIFY', () => {
  // Feature: instrument-ui, Property 6: Verify applies the BFS result consistently
  it('Property 6: stores the verifyProgramBFS result and installs the BFS timeline only for a FAULTY VIOLATION', () => {
    // **Validates: Requirements 4.1, 4.4, 4.5**
    const seen = { faultyViolation: 0, otherwise: 0, boundedSafe: 0 };

    fc.assert(
      fc.property(verifyCaseArb(), ({ registry, state, bounds }) => {
        const preset = registry[0];
        if (preset === undefined) throw new RangeError('registry is empty');
        const program = state.variant === 'FAULTY' ? preset.faulty : preset.fixed;

        const direct = verifyProgramBFS(program, preset.invariant, bounds ?? DEFAULT_BOUNDS);
        if (!direct.ok) throw new Error('generated Program/Invariant must be valid');

        const next = applySessionCommand(
          state,
          registry,
          { type: 'RUN_VERIFY' },
          bounds === undefined ? {} : { bounds },
        );

        // Stored result is deep-equal to the direct call (elapsedMs is wall-clock, excluded).
        const stored = next.results.get(resultKey('gen', state.variant));
        expect(stored).toBeDefined();
        if (stored === undefined) return;
        const { elapsedMs: _a, ...storedReceipt } = stored.receipt;
        const { elapsedMs: _b, ...directReceipt } = direct.receipt;
        void _a;
        void _b;
        expect(storedReceipt).toEqual(directReceipt);
        expect(stored.trace).toEqual(direct.trace);
        expect(stored.blame).toEqual(direct.blame);
        expect(next.results.size).toBe(1);
        expect(next.lastVerifyError).toBeUndefined();
        expect(next.variant).toBe(state.variant);
        expect(next.presetIndex).toBe(state.presetIndex);

        if (direct.receipt.verdict === 'BOUNDED_SAFE') seen.boundedSafe++;

        if (direct.receipt.verdict === 'VIOLATION' && state.variant === 'FAULTY') {
          seen.faultyViolation++;
          expect(next.activeTimeline.source).toBe('BFS');
          expect(next.activeTimeline.variant).toBe('FAULTY');
          expect(next.activeTimeline.steps).toEqual(direct.trace);
          expect(next.lastFaultyFindings.get('gen')).toEqual({
            trace: direct.trace,
            source: 'BFS',
          });
        } else {
          seen.otherwise++;
          // Left unchanged: same reference, not merely equal.
          expect(next.activeTimeline).toBe(state.activeTimeline);
          expect(next.lastFaultyFindings).toBe(state.lastFaultyFindings);
        }

        // The reported counterexample genuinely violates the invariant when replayed.
        if (direct.receipt.verdict === 'VIOLATION' && direct.trace.length > 0) {
          const replayed = replayTrace(
            program,
            direct.trace.map((step) => step.input),
          );
          expect(replayed).toEqual(direct.trace);
          const last = replayed[replayed.length - 1];
          if (last === undefined) throw new Error('replayed trace is empty');
          expect(evaluateInvariant(preset.invariant, last.state)).toBe(false);
        }
      }),
      { seed: 6, numRuns: 60 },
    );

    // Guard against a vacuous property: all branches of the rule must have been exercised.
    expect(seen.faultyViolation).toBeGreaterThan(0);
    expect(seen.otherwise).toBeGreaterThan(0);
    expect(seen.boundedSafe).toBeGreaterThan(0);
  });
});

/**
 * A small, valid Program/Invariant pair whose BFS run is a `FAULTY` VIOLATION. Its stored result
 * and finding give the "invalid Verify" property non-empty prior state to leave unchanged.
 */
const PRIOR_PROGRAM: Program = {
  inputs: ['PA'],
  bits: ['PB'],
  timers: [],
  rungs: [
    {
      id: 'PR0',
      network: {
        path: {
          elements: [
            { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'PA' } } },
          ],
        },
      },
      outputs: [{ op: 'OTE', target: 'PB' }],
    },
  ],
};
const PRIOR_INVARIANT: Invariant = {
  node: 'not',
  operand: { node: 'ref', ref: { sort: 'tag', name: 'PB' } },
};

/** One invalid-input case: a Program/Invariant pair for which `verifyProgramBFS` returns `ok: false`. */
interface InvalidVerifyCase {
  readonly program: Program;
  readonly invariant: Invariant;
  readonly variant: Variant;
  readonly priorSource: TimelineSource;
  readonly priorError: boolean;
}

/**
 * Two families of invalid input: a structurally corrupted Program (one injected error of each
 * code) with a plain input-tag Invariant, and a valid Program whose Invariant also references an
 * undeclared tag or Timer status bit somewhere inside it.
 */
function invalidVerifyCaseArb(): fc.Arbitrary<InvalidVerifyCase> {
  const options = { maxInputs: 4, maxBits: 3, maxTimers: 1, maxPreset: 3, maxRungs: 3 };
  const corrupted = corruptedProgramArbitrary(options).map(
    ({ program }): { program: Program; invariant: Invariant } => ({
      program,
      invariant: { node: 'ref', ref: { sort: 'tag', name: program.inputs[0] ?? 'I0' } },
    }),
  );
  const badInvariant = validProgramArbitrary(options).chain((program) =>
    fc
      .tuple(
        invariantArbitrary(program, { maxDepth: 2 }),
        fc.constantFrom<Invariant>(
          { node: 'ref', ref: { sort: 'tag', name: 'ZZ_UNDECLARED' } },
          { node: 'ref', ref: { sort: 'timer', name: 'ZZ_TIMER', status: 'DN' } },
        ),
        fc.boolean(),
      )
      .map(([valid, bad, badFirst]): { program: Program; invariant: Invariant } => ({
        program,
        invariant: { node: 'and', operands: badFirst ? [bad, valid] : [valid, bad] },
      })),
  );
  return fc
    .record({
      pair: fc.oneof(corrupted, badInvariant),
      variant: variantArb,
      priorSource: sourceArb,
      priorError: fc.boolean(),
    })
    .map(({ pair, variant, priorSource, priorError }) => ({
      ...pair,
      variant,
      priorSource,
      priorError,
    }));
}

describe('applySessionCommand RUN_VERIFY invalid input', () => {
  // Feature: instrument-ui, Property 8: Invalid Verify input leaves session state unchanged
  it('Property 8: ok:false leaves activeTimeline and every stored result unchanged and records the errors', () => {
    // **Validates: Requirements 4.6**
    const prior = verifyProgramBFS(PRIOR_PROGRAM, PRIOR_INVARIANT, DEFAULT_BOUNDS);
    if (!prior.ok) throw new Error('prior fixture must be valid');
    expect(prior.receipt.verdict).toBe('VIOLATION');
    const priorStored: StoredVerificationResult = {
      receipt: prior.receipt,
      trace: prior.trace,
      ...(prior.blame === undefined ? {} : { blame: prior.blame }),
    };

    fc.assert(
      fc.property(invalidVerifyCaseArb(), (c) => {
        const registry = syntheticRegistry(c.program, c.invariant);
        const base = createInitialSessionState(registry);
        const results = new Map<string, StoredVerificationResult>([
          [resultKey('gen', 'FAULTY'), priorStored],
          [resultKey('gen', 'FIXED'), priorStored],
          [resultKey('other', 'FAULTY'), priorStored],
        ]);
        const state: SessionState = {
          ...base,
          variant: c.variant,
          activeTimeline: {
            source: c.priorSource,
            variant: c.variant,
            steps: c.priorSource === 'NONE' ? [] : prior.trace,
          },
          results,
          lastFaultyFindings: new Map([['gen', { trace: prior.trace, source: 'BFS' as const }]]),
          ...(c.priorError
            ? { lastVerifyError: { kind: 'THROWN' as const, message: 'stale' } }
            : {}),
        };
        const resultsBefore = [...results.entries()];

        // Precondition: the generated input really is rejected by the engine.
        const program = c.program;
        const direct = verifyProgramBFS(program, c.invariant, DEFAULT_BOUNDS);
        expect(direct.ok).toBe(false);
        if (direct.ok) return;
        expect(direct.errors.length).toBeGreaterThan(0);

        const next = applySessionCommand(state, registry, { type: 'RUN_VERIFY' });

        // Unchanged: same references, and the stored entries are untouched.
        expect(next.activeTimeline).toBe(state.activeTimeline);
        expect(next.results).toBe(state.results);
        expect([...next.results.entries()]).toEqual(resultsBefore);
        expect(next.lastFaultyFindings).toBe(state.lastFaultyFindings);
        expect(next.fuzzTelemetry).toBe(state.fuzzTelemetry);
        expect(next.variant).toBe(state.variant);
        expect(next.presetIndex).toBe(state.presetIndex);
        expect(next.proofDelta).toBe(state.proofDelta);

        // The error replaces any stale one and carries exactly the engine's errors.
        expect(next.lastVerifyError).toBeDefined();
        expect(next.lastVerifyError?.kind).toBe('VALIDATION');
        expect(next.lastVerifyError?.errors).toEqual(direct.errors);
        for (const err of direct.errors) {
          expect(next.lastVerifyError?.message).toContain(err.code);
          expect(next.lastVerifyError?.message).toContain(err.message);
        }
      }),
      { seed: 8, numRuns: 60 },
    );
  });
});

/** Commands over the real registry: every preset id, TOGGLE_FIX, and RUN_VERIFY. */
function persistenceCommandArb(): fc.Arbitrary<SessionCommand> {
  return fc.oneof(
    fc
      .integer({ min: 0, max: PRESET_REGISTRY.length - 1 })
      .map((i): SessionCommand => ({
        type: 'SELECT_PRESET',
        presetId: PRESET_REGISTRY[i]?.meta.id ?? '',
      })),
    fc.constant<SessionCommand>({ type: 'TOGGLE_FIX' }),
    fc.constant<SessionCommand>({ type: 'RUN_VERIFY' }),
  );
}

describe('applySessionCommand result persistence', () => {
  // Feature: instrument-ui, Property 9: Verification results persist per preset and variant across switches
  it('Property 9: a stored (presetId, variant) result is unchanged by any later command that does not re-verify that pair', () => {
    // **Validates: Requirements 4.8**
    let verifyTargets = 0;
    let preservedChecks = 0;

    fc.assert(
      fc.property(fc.array(persistenceCommandArb(), { minLength: 1, maxLength: 8 }), (commands) => {
        let state = createInitialSessionState(PRESET_REGISTRY);

        for (const command of commands) {
          const before = state;
          const preset = PRESET_REGISTRY[before.presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          const targetedKey =
            command.type === 'RUN_VERIFY' ? resultKey(preset.meta.id, before.variant) : undefined;

          state = applySessionCommand(before, PRESET_REGISTRY, command);

          for (const [key, stored] of before.results) {
            const after = state.results.get(key);
            expect(after).toBeDefined();
            if (key === targetedKey) {
              // Re-verified: replaced by a fresh result for the same circuit.
              verifyTargets++;
              expect(after?.receipt.circuitDigest).toBe(stored.receipt.circuitDigest);
              expect(after?.receipt.verdict).toBe(stored.receipt.verdict);
              expect(after?.trace).toEqual(stored.trace);
            } else {
              // Untouched: the very same stored object, not merely an equal one.
              preservedChecks++;
              expect(after).toBe(stored);
            }
          }
          // Results are never removed by any command.
          expect(state.results.size).toBeGreaterThanOrEqual(before.results.size);
        }
      }),
      { seed: 9, numRuns: 25 },
    );

    // Guard against a vacuous property: both branches must have been exercised.
    expect(preservedChecks).toBeGreaterThan(0);
    expect(verifyTargets).toBeGreaterThan(0);
  });
});

describe('applySessionCommand RUN_VERIFY thrown-error path', () => {
  // Requirement 4.7: a throw from verifyProgramBFS is recorded, nothing else changes.
  // maxDepth -1 is rejected by the engine with a RangeError (the test-only `bounds` seam).
  const throwingOptions = { bounds: { maxDepth: -1 } } as const;

  it('records lastVerifyError THROWN and leaves activeTimeline and results unchanged on a fresh session', () => {
    // **Validates: Requirements 4.7**
    const state = createInitialSessionState(PRESET_REGISTRY);

    // Precondition: the engine really throws for these bounds.
    const preset = PRESET_REGISTRY[state.presetIndex];
    if (preset === undefined) throw new RangeError('preset index out of range');
    let engineMessage = '';
    try {
      verifyProgramBFS(preset.faulty, preset.invariant, throwingOptions.bounds);
    } catch (e) {
      engineMessage = e instanceof Error ? e.message : String(e);
    }
    expect(engineMessage).not.toBe('');

    const next = applySessionCommand(state, PRESET_REGISTRY, { type: 'RUN_VERIFY' }, throwingOptions);

    expect(next.lastVerifyError).toBeDefined();
    expect(next.lastVerifyError?.kind).toBe('THROWN');
    expect(next.lastVerifyError?.message).toBe(engineMessage);
    expect(next.lastVerifyError?.errors).toBeUndefined();
    expect(next.activeTimeline).toBe(state.activeTimeline);
    expect(next.results).toBe(state.results);
    expect(next.results.size).toBe(0);
    expect(next.lastFaultyFindings).toBe(state.lastFaultyFindings);
  });

  it('keeps a previously stored result, BFS timeline, and finding intact when a later Verify throws', () => {
    // **Validates: Requirements 4.7**
    const verified = applySessionCommand(
      createInitialSessionState(PRESET_REGISTRY),
      PRESET_REGISTRY,
      { type: 'RUN_VERIFY' },
    );
    // Precondition: the first Preset's faulty variant yields a stored BFS violation timeline.
    expect(verified.results.size).toBe(1);
    expect(verified.activeTimeline.source).toBe('BFS');
    expect(verified.lastVerifyError).toBeUndefined();
    const resultsBefore = [...verified.results.entries()];

    const next = applySessionCommand(
      verified,
      PRESET_REGISTRY,
      { type: 'RUN_VERIFY' },
      throwingOptions,
    );

    expect(next.lastVerifyError?.kind).toBe('THROWN');
    expect(next.activeTimeline).toBe(verified.activeTimeline);
    expect(next.results).toBe(verified.results);
    expect([...next.results.entries()]).toEqual(resultsBefore);
    expect(next.lastFaultyFindings).toBe(verified.lastFaultyFindings);
    expect(next.variant).toBe(verified.variant);
    expect(next.presetIndex).toBe(verified.presetIndex);
  });
});

/** A real `fuzzProgram` output (a result or a validation error), as carried by `FUZZ_RESULT`. */
type RealFuzzResult = FuzzResult | FuzzErrorResult;

const realFuzzCache = new Map<string, RealFuzzResult>();

/**
 * What the Fuzz_Worker would return for the program the session currently displays: the request
 * comes from `buildFuzzRequest` (the app's own construction) and the result from the real
 * `fuzzProgram`, with `seed` replacing the fixed seed 42 so the property sees varied runs.
 * Cached per (preset, variant, seed) because `fuzzProgram` is deterministic.
 */
function realFuzzFor(
  state: SessionState,
  seed: number,
): { readonly request: ReturnType<typeof buildFuzzRequest>; readonly result: RealFuzzResult } {
  const request = buildFuzzRequest(state, PRESET_REGISTRY, 'unused');
  const key = `${state.presetIndex}:${state.variant}:${seed}`;
  let result = realFuzzCache.get(key);
  if (result === undefined) {
    result = fuzzProgram(request.program, request.invariant, { ...request.config, seed });
    realFuzzCache.set(key, result);
  }
  return { request, result };
}

/** `BEGIN_FUZZ` followed by `FUZZ_RESULT` for the same `requestId`. */
function completeFuzzRun(
  state: SessionState,
  requestId: string,
  result: RealFuzzResult,
): SessionState {
  const running = applySessionCommand(state, PRESET_REGISTRY, {
    type: 'BEGIN_FUZZ',
    requestId,
    nowMs: 1000,
  });
  expect(running.fuzzTelemetry.status).toBe('RUNNING');
  return applySessionCommand(running, PRESET_REGISTRY, {
    type: 'FUZZ_RESULT',
    requestId,
    result,
    nowMs: 1042,
  });
}

describe('applySessionCommand timeline sourcing for NONE and FUZZ', () => {
  // Feature: instrument-ui, Property 10: Active timeline sourcing for NONE, FUZZ, and FIXED results
  it('Property 10 (NONE): whenever the Active_Timeline source is NONE it has no steps, so only T=0 (the initial PLC_State) is displayed', () => {
    // **Validates: Requirements 11.1**
    let noneStates = 0;
    let sourcedStates = 0;

    fc.assert(
      fc.property(fc.array(persistenceCommandArb(), { minLength: 0, maxLength: 8 }), (commands) => {
        let state = createInitialSessionState(PRESET_REGISTRY);
        const visited: SessionState[] = [state];
        for (const command of commands) {
          state = applySessionCommand(state, PRESET_REGISTRY, command);
          visited.push(state);
        }
        for (const s of visited) {
          expect(s.activeTimeline.variant).toBe(s.variant);
          if (s.activeTimeline.source === 'NONE') {
            noneStates++;
            // N = 0: a single selectable cycle, T=0, whose state is the initial PLC_State.
            expect(s.activeTimeline.steps).toHaveLength(0);
          } else {
            sourcedStates++;
          }
        }
      }),
      { seed: 10, numRuns: 40 },
    );

    // Guard against a vacuous property: both kinds of timeline must have been observed.
    expect(noneStates).toBeGreaterThan(0);
    expect(sourcedStates).toBeGreaterThan(0);
  });

  it('Property 10 (NONE): states restored by SELECT_PRESET, and by TOGGLE_FIX back to FAULTY with no finding, are NONE with N = 0', () => {
    // **Validates: Requirements 11.1**
    fc.assert(
      fc.property(
        sessionStateArb(),
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
        (state, targetIndex) => {
          const target = PRESET_REGISTRY[targetIndex];
          if (target === undefined) throw new RangeError('target index out of range');
          const selected = applySessionCommand(state, PRESET_REGISTRY, {
            type: 'SELECT_PRESET',
            presetId: target.meta.id,
          });
          expect(selected.activeTimeline.source).toBe('NONE');
          expect(selected.activeTimeline.steps).toHaveLength(0);

          // With no remembered finding, flipping FIXED -> FAULTY leaves the timeline at NONE.
          const noFindings: SessionState = {
            ...selected,
            variant: 'FIXED',
            activeTimeline: { source: 'NONE', variant: 'FIXED', steps: [] },
            lastFaultyFindings: new Map(),
          };
          const restored = applySessionCommand(noFindings, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
          expect(restored.variant).toBe('FAULTY');
          expect(restored.activeTimeline.source).toBe('NONE');
          expect(restored.activeTimeline.steps).toHaveLength(0);
        },
      ),
      { seed: 11, numRuns: 30 },
    );
  });

  // Requirements 11.3 and 11.4: a finished fuzz run sets a FUZZ timeline on VIOLATION and leaves
  // the timeline unchanged on NO_VIOLATION_FOUND. The results are real `fuzzProgram` outputs.
  // Feature: instrument-ui, Property 10 (FUZZ half)
  it('Property 10 (FUZZ): FUZZ_RESULT VIOLATION installs the shrunk trace with source FUZZ; NO_VIOLATION_FOUND leaves activeTimeline unchanged', () => {
    // **Validates: Requirements 11.3, 11.4**
    const seen = { violation: 0, noViolation: 0, replacedBfs: 0, keptReplay: 0, keptNone: 0 };

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
        fc.constantFrom('NONE', 'BFS', 'FIXED_REPLAY'),
        fc.integer({ min: 0, max: 5000 }),
        (presetIndex, prior, fuzzSeed) => {
          const preset = PRESET_REGISTRY[presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          let state = applySessionCommand(
            createInitialSessionState(PRESET_REGISTRY),
            PRESET_REGISTRY,
            { type: 'SELECT_PRESET', presetId: preset.meta.id },
          );
          if (prior === 'BFS') {
            state = applySessionCommand(state, PRESET_REGISTRY, { type: 'RUN_VERIFY' });
          } else if (prior === 'FIXED_REPLAY') {
            state = applySessionCommand(state, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
          }
          expect(state.activeTimeline.source).toBe(prior);

          const { result, request } = realFuzzFor(state, fuzzSeed);
          expect(result.ok).toBe(true);
          if (!result.ok) return;

          const after = completeFuzzRun(state, 'r10', result);
          const before = state.activeTimeline;

          if (result.outcome === 'VIOLATION') {
            seen.violation++;
            if (prior === 'BFS') seen.replacedBfs++;
            const trace = result.trace;
            expect(trace).toBeDefined();
            if (trace === undefined) return;
            expect(trace.length).toBeGreaterThan(0);
            expect(after.activeTimeline.source).toBe('FUZZ');
            expect(after.activeTimeline.variant).toBe(state.variant);
            expect(after.activeTimeline.steps).toBe(trace);
            // The stored trace is a genuine violation: replay its stimulus independently.
            const replayed = replayTrace(request.program, inputsOf(trace));
            expect(replayed).toEqual(trace);
            const last = replayed[replayed.length - 1];
            if (last === undefined) throw new Error('replay is empty');
            expect(evaluateInvariant(request.invariant, last.state)).toBe(false);
          } else {
            seen.noViolation++;
            if (prior === 'FIXED_REPLAY') seen.keptReplay++;
            if (prior === 'NONE') seen.keptNone++;
            // The very same object: not replaced, not copied.
            expect(after.activeTimeline).toBe(before);
          }
        },
      ),
      { seed: 14, numRuns: 30 },
    );

    // Guard against a vacuous property: both outcomes and the interesting priors occurred.
    expect(seen.violation).toBeGreaterThan(0);
    expect(seen.noViolation).toBeGreaterThan(0);
    expect(seen.replacedBfs).toBeGreaterThan(0);
    expect(seen.keptReplay).toBeGreaterThan(0);
  });
});

/** The `input` field of every step, in order: the stimulus that `TOGGLE_FIX` replays (Requirement 11.5). */
function inputsOf(trace: readonly { readonly input: InputVector }[]): InputVector[] {
  return trace.map((step) => step.input);
}

/** A sequence of full input vectors (one bit per declared input) for `program`. */
function inputVectorsArb(program: Program, maxLen: number): fc.Arbitrary<InputVector[]> {
  return fc
    .array(fc.array(fc.constantFrom<Bit>(0, 1), { minLength: 8, maxLength: 8 }), { maxLength: maxLen })
    .map((rows) =>
      rows.map((bits) =>
        Object.fromEntries(program.inputs.map((tag, i): [string, Bit] => [tag, bits[i % 8] ?? 0])),
      ),
    );
}

interface RememberedCase {
  readonly presetIndex: number;
  readonly startVariant: Variant;
  /** Findings recorded in order; the last one is the one that must be replayed and restored. */
  readonly findings: readonly {
    readonly inputs: InputVector[];
    readonly source: 'BFS' | 'FUZZ';
  }[];
}

function rememberedCaseArb(): fc.Arbitrary<RememberedCase> {
  return fc
    .integer({ min: 0, max: PRESET_REGISTRY.length - 1 })
    .chain((presetIndex) => {
      const preset = PRESET_REGISTRY[presetIndex];
      if (preset === undefined) throw new RangeError('preset index out of range');
      return fc.record({
        presetIndex: fc.constant(presetIndex),
        startVariant: variantArb,
        findings: fc.array(
          fc.record({
            inputs: inputVectorsArb(preset.faulty, 8),
            source: fc.constantFrom<'BFS' | 'FUZZ'>('BFS', 'FUZZ'),
          }),
          { minLength: 1, maxLength: 3 },
        ),
      });
    });
}

describe('applySessionCommand TOGGLE_FIX timeline sourcing via replay or restoration', () => {
  // Feature: instrument-ui, Property 11: Variant toggle sources the timeline via replay or restoration
  it('Property 11 (remembered finding): toggling to FIXED replays its inputs against Preset.fixed as FIXED_REPLAY; toggling back restores the trace with its original source', () => {
    // **Validates: Requirements 11.5, 11.7**
    const seen = { toFixed: 0, toFaulty: 0, bfs: 0, fuzz: 0, nonEmpty: 0 };

    fc.assert(
      fc.property(rememberedCaseArb(), (c) => {
        const preset = PRESET_REGISTRY[c.presetIndex];
        if (preset === undefined) throw new RangeError('preset index out of range');

        // Record the findings in order (last write wins); injected directly because the FUZZ
        // path (FUZZ_RESULT) is not implemented yet.
        const findings = new Map(createInitialSessionState(PRESET_REGISTRY).lastFaultyFindings);
        for (const f of c.findings) {
          findings.set(preset.meta.id, {
            trace: replayTrace(preset.faulty, f.inputs),
            source: f.source,
          });
        }
        const finding = findings.get(preset.meta.id);
        if (finding === undefined) throw new Error('finding was not recorded');
        const findingsBefore = [...findings.entries()];

        let state: SessionState = {
          ...createInitialSessionState(PRESET_REGISTRY),
          presetIndex: c.presetIndex,
          variant: c.startVariant,
          activeTimeline: { source: 'NONE', variant: c.startVariant, steps: [] },
          lastFaultyFindings: findings,
        };

        // Two flips cover both directions from either starting variant.
        for (let flip = 0; flip < 2; flip++) {
          state = applySessionCommand(state, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });

          expect(state.lastVerifyError).toBeUndefined();
          if (state.variant === 'FIXED') {
            seen.toFixed++;
            const expected = replayTrace(preset.fixed, inputsOf(finding.trace));
            expect(state.activeTimeline.source).toBe('FIXED_REPLAY');
            expect(state.activeTimeline.variant).toBe('FIXED');
            expect(state.activeTimeline.steps).toEqual(expected);
            // Same stimulus, step for step, and one step per remembered input.
            expect(inputsOf(state.activeTimeline.steps)).toEqual(inputsOf(finding.trace));
            if (finding.trace.length > 0) seen.nonEmpty++;
          } else {
            seen.toFaulty++;
            if (finding.source === 'BFS') seen.bfs++;
            else seen.fuzz++;
            expect(state.activeTimeline.source).toBe(finding.source);
            expect(state.activeTimeline.variant).toBe('FAULTY');
            expect(state.activeTimeline.steps).toEqual(finding.trace);
          }
        }

        // Neither direction forgets or rewrites the remembered finding.
        expect([...state.lastFaultyFindings.entries()]).toEqual(findingsBefore);
      }),
      { seed: 111, numRuns: 40 },
    );

    // Guard against a vacuous property.
    expect(seen.toFixed).toBeGreaterThan(0);
    expect(seen.toFaulty).toBeGreaterThan(0);
    expect(seen.bfs).toBeGreaterThan(0);
    expect(seen.fuzz).toBeGreaterThan(0);
    expect(seen.nonEmpty).toBeGreaterThan(0);
  });

  it('Property 11 (no remembered finding): toggling to FIXED first runs BFS on Preset.faulty, records a VIOLATION finding as BFS, then replays it; toggling back restores it', () => {
    // **Validates: Requirements 11.6, 11.5, 11.7**
    const seen = { violation: 0, nonViolation: 0 };
    const options = { maxInputs: 4, maxBits: 3, maxTimers: 1, maxPreset: 3, maxRungs: 4, maxBranchDepth: 1 };

    fc.assert(
      fc.property(
        validProgramArbitrary(options).chain((program) =>
          fc.record({
            program: fc.constant(program),
            invariant: invariantArbitrary(program, { maxDepth: 2 }),
          }),
        ),
        ({ program, invariant }) => {
          const registry = syntheticRegistry(program, invariant);
          const start = createInitialSessionState(registry);
          expect(start.lastFaultyFindings.size).toBe(0);

          const direct = verifyProgramBFS(program, invariant, DEFAULT_BOUNDS);
          if (!direct.ok) throw new Error('generated Program/Invariant must be valid');

          const fixed = applySessionCommand(start, registry, { type: 'TOGGLE_FIX' });
          expect(fixed.variant).toBe('FIXED');
          expect(fixed.lastVerifyError).toBeUndefined();
          // BFS on the faulty Program ran and its result was stored (Requirement 11.6).
          const storedFaulty = fixed.results.get(resultKey('gen', 'FAULTY'));
          expect(storedFaulty?.receipt.verdict).toBe(direct.receipt.verdict);
          expect(storedFaulty?.receipt.circuitDigest).toBe(direct.receipt.circuitDigest);

          if (direct.receipt.verdict === 'VIOLATION') {
            seen.violation++;
            expect(fixed.lastFaultyFindings.get('gen')).toEqual({
              trace: direct.trace,
              source: 'BFS',
            });
            expect(fixed.activeTimeline.source).toBe('FIXED_REPLAY');
            expect(fixed.activeTimeline.variant).toBe('FIXED');
            expect(fixed.activeTimeline.steps).toEqual(
              replayTrace(program, inputsOf(direct.trace)),
            );

            const back = applySessionCommand(fixed, registry, { type: 'TOGGLE_FIX' });
            expect(back.variant).toBe('FAULTY');
            expect(back.activeTimeline.source).toBe('BFS');
            expect(back.activeTimeline.variant).toBe('FAULTY');
            expect(back.activeTimeline.steps).toEqual(direct.trace);
          } else {
            seen.nonViolation++;
            // No faulty counterexample exists, so nothing is replayed or restored.
            expect(fixed.lastFaultyFindings.size).toBe(0);
            expect(fixed.activeTimeline.source).toBe('NONE');
            expect(fixed.activeTimeline.steps).toHaveLength(0);

            const back = applySessionCommand(fixed, registry, { type: 'TOGGLE_FIX' });
            expect(back.variant).toBe('FAULTY');
            expect(back.activeTimeline.source).toBe('NONE');
            expect(back.activeTimeline.steps).toHaveLength(0);
          }
        },
      ),
      { seed: 112, numRuns: 40 },
    );

    expect(seen.violation).toBeGreaterThan(0);
    expect(seen.nonViolation).toBeGreaterThan(0);
  });

  it('Property 11 (real Presets, BFS-sourced): Verify on the faulty variant then toggling replays that same BFS trace; Verify-less toggling reaches the same timeline', () => {
    // **Validates: Requirements 11.5, 11.6, 11.7**
    fc.assert(
      fc.property(fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }), (presetIndex) => {
        const preset = PRESET_REGISTRY[presetIndex];
        if (preset === undefined) throw new RangeError('preset index out of range');
        const selected = applySessionCommand(
          createInitialSessionState(PRESET_REGISTRY),
          PRESET_REGISTRY,
          { type: 'SELECT_PRESET', presetId: preset.meta.id },
        );

        const verified = applySessionCommand(selected, PRESET_REGISTRY, { type: 'RUN_VERIFY' });
        expect(verified.activeTimeline.source).toBe('BFS');
        const viaVerify = applySessionCommand(verified, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
        const direct = applySessionCommand(selected, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });

        for (const s of [viaVerify, direct]) {
          expect(s.activeTimeline.source).toBe('FIXED_REPLAY');
          expect(s.activeTimeline.steps).toEqual(
            replayTrace(preset.fixed, inputsOf(verified.activeTimeline.steps)),
          );
        }
        expect(direct.activeTimeline.steps).toEqual(viaVerify.activeTimeline.steps);
        expect(direct.lastFaultyFindings.get(preset.meta.id)).toEqual(
          verified.lastFaultyFindings.get(preset.meta.id),
        );
      }),
      { seed: 113, numRuns: 10 },
    );
  });

  // Findings recorded by a finished fuzz run (FUZZ_RESULT, source FUZZ), produced through the
  // command with real `fuzzProgram` results.
  it('Property 11 (FUZZ-recorded findings): a finding recorded via FUZZ_RESULT is replayed on toggle to FIXED and restored with source FUZZ on toggle to FAULTY', () => {
    // **Validates: Requirements 11.5, 11.7**
    const seen = { recorded: 0, overwroteBfs: 0 };

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 5000 }),
        (presetIndex, verifyFirst, fuzzSeed) => {
          const preset = PRESET_REGISTRY[presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          const id = preset.meta.id;
          let state = applySessionCommand(
            createInitialSessionState(PRESET_REGISTRY),
            PRESET_REGISTRY,
            { type: 'SELECT_PRESET', presetId: id },
          );
          // A prior BFS finding must be replaced by the fuzz finding, not replayed.
          if (verifyFirst) state = applySessionCommand(state, PRESET_REGISTRY, { type: 'RUN_VERIFY' });

          const { result } = realFuzzFor(state, fuzzSeed);
          if (!result.ok || result.outcome !== 'VIOLATION' || result.trace === undefined) return;
          const trace = result.trace;
          seen.recorded++;
          if (verifyFirst) seen.overwroteBfs++;

          const fuzzed = completeFuzzRun(state, 'r11', result);
          const finding = fuzzed.lastFaultyFindings.get(id);
          expect(finding?.source).toBe('FUZZ');
          expect(finding?.trace).toBe(trace);

          // Toggle to FIXED: the fuzz trace's stimulus is replayed against Preset.fixed.
          const fixed = applySessionCommand(fuzzed, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
          expect(fixed.variant).toBe('FIXED');
          expect(fixed.lastVerifyError).toBeUndefined();
          expect(fixed.activeTimeline.source).toBe('FIXED_REPLAY');
          expect(fixed.activeTimeline.variant).toBe('FIXED');
          expect(fixed.activeTimeline.steps).toEqual(replayTrace(preset.fixed, inputsOf(trace)));
          expect(inputsOf(fixed.activeTimeline.steps)).toEqual(inputsOf(trace));
          // The fuzz finding survives the toggle (a stored BFS result does not displace it).
          expect(fixed.lastFaultyFindings.get(id)).toBe(finding);

          // Toggle back: the fuzz trace returns with its original source.
          const back = applySessionCommand(fixed, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
          expect(back.variant).toBe('FAULTY');
          expect(back.activeTimeline.source).toBe('FUZZ');
          expect(back.activeTimeline.variant).toBe('FAULTY');
          expect(back.activeTimeline.steps).toBe(trace);
        },
      ),
      { seed: 114, numRuns: 30 },
    );

    expect(seen.recorded).toBeGreaterThan(0);
    expect(seen.overwroteBfs).toBeGreaterThan(0);
  });
});

/**
 * One step of a finding-sequence scenario over the real Presets.
 *
 * - `SELECT`, `TOGGLE`, `VERIFY` run through `applySessionCommand` (`VERIFY` is `RUN_VERIFY` with
 *   either the default bounds or `maxDepth: 0`, which cannot reach a violation, so a Verify that
 *   finds nothing is generated too).
 * - `INJECT` stands in for a finished fuzz run: it writes a `FUZZ` finding straight into the
 *   state, because `FUZZ_RESULT` is not handled by `applySessionCommand` until task 8.1. It gives
 *   later BFS findings an earlier, differently sourced finding to overwrite (or to leave alone).
 */
type FindingStep =
  | { readonly kind: 'SELECT'; readonly presetIndex: number }
  | { readonly kind: 'TOGGLE' }
  | { readonly kind: 'VERIFY'; readonly shallow: boolean }
  | { readonly kind: 'INJECT'; readonly presetIndex: number; readonly inputs: InputVector[] };

function findingStepArb(): fc.Arbitrary<FindingStep> {
  const presetIndexArb = fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 });
  return fc.oneof(
    { weight: 2, arbitrary: presetIndexArb.map((presetIndex): FindingStep => ({ kind: 'SELECT', presetIndex })) },
    { weight: 2, arbitrary: fc.constant<FindingStep>({ kind: 'TOGGLE' }) },
    {
      weight: 4,
      arbitrary: fc.boolean().map((shallow): FindingStep => ({ kind: 'VERIFY', shallow })),
    },
    {
      weight: 2,
      arbitrary: presetIndexArb.chain((presetIndex) => {
        const preset = PRESET_REGISTRY[presetIndex];
        if (preset === undefined) throw new RangeError('preset index out of range');
        return inputVectorsArb(preset.faulty, 6).map(
          (inputs): FindingStep => ({ kind: 'INJECT', presetIndex, inputs }),
        );
      }),
    },
  );
}

describe('applySessionCommand last faulty finding', () => {
  // Feature: instrument-ui, Property 12: Last faulty finding per preset follows last-write-wins
  it('Property 12 (BFS findings, with FUZZ findings injected): after any sequence, each Preset holds its most recent violating finding and non-violating Verify runs, other Presets, SELECT_PRESET and TOGGLE_FIX never change it', () => {
    // **Validates: Requirements 11.8**
    const seen = {
      overwroteBfs: 0,
      overwroteFuzz: 0,
      keptOnNonViolation: 0,
      keptOnFixedVerify: 0,
      keptAcrossSwitch: 0,
    };

    fc.assert(
      fc.property(fc.array(findingStepArb(), { minLength: 1, maxLength: 10 }), (steps) => {
        let state = createInitialSessionState(PRESET_REGISTRY);
        // Oracle: preset id -> the finding object that must currently be remembered.
        const expected = new Map<string, LastFaultyFinding>();

        const assertMatchesOracle = (s: SessionState): void => {
          expect(s.lastFaultyFindings.size).toBe(expected.size);
          for (const [id, finding] of expected) {
            // Same object, not merely an equal one: nothing rewrote or cleared it.
            expect(s.lastFaultyFindings.get(id)).toBe(finding);
          }
        };

        for (const step of steps) {
          const before = state;
          const preset = PRESET_REGISTRY[before.presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          const id = preset.meta.id;
          const prior = expected.get(id);

          switch (step.kind) {
            case 'SELECT': {
              const target = PRESET_REGISTRY[step.presetIndex];
              if (target === undefined) throw new RangeError('preset index out of range');
              state = applySessionCommand(before, PRESET_REGISTRY, {
                type: 'SELECT_PRESET',
                presetId: target.meta.id,
              });
              if (expected.size > 0) seen.keptAcrossSwitch++;
              break;
            }
            case 'TOGGLE': {
              state = applySessionCommand(before, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
              // Toggling to FIXED may record a first BFS finding for the active Preset when none
              // is remembered; it never replaces or removes an existing one.
              if (prior === undefined) {
                const recorded = state.lastFaultyFindings.get(id);
                if (recorded !== undefined) {
                  expect(recorded.source).toBe('BFS');
                  expected.set(id, recorded);
                }
              } else {
                seen.keptAcrossSwitch++;
              }
              break;
            }
            case 'VERIFY': {
              const bounds = step.shallow ? { maxDepth: 0 } : undefined;
              const program = before.variant === 'FAULTY' ? preset.faulty : preset.fixed;
              const direct = verifyProgramBFS(program, preset.invariant, bounds ?? DEFAULT_BOUNDS);
              if (!direct.ok) throw new Error('real Presets must verify without validation errors');

              state = applySessionCommand(
                before,
                PRESET_REGISTRY,
                { type: 'RUN_VERIFY' },
                bounds === undefined ? {} : { bounds },
              );

              if (before.variant === 'FAULTY' && direct.receipt.verdict === 'VIOLATION') {
                const recorded = state.lastFaultyFindings.get(id);
                const stored = state.results.get(resultKey(id, 'FAULTY'));
                expect(recorded).toBeDefined();
                if (recorded === undefined || stored === undefined) return;
                // The newest finding replaced whatever was there, even a FUZZ one.
                expect(recorded.source).toBe('BFS');
                expect(recorded.trace).toEqual(direct.trace);
                expect(recorded.trace).toBe(stored.trace);
                if (prior !== undefined) {
                  expect(recorded).not.toBe(prior);
                  if (prior.source === 'FUZZ') seen.overwroteFuzz++;
                  else seen.overwroteBfs++;
                }
                expected.set(id, recorded);
              } else if (before.variant === 'FAULTY') {
                // Verify ran and found no violation: an earlier finding survives it.
                if (prior !== undefined) seen.keptOnNonViolation++;
              } else if (prior !== undefined) {
                seen.keptOnFixedVerify++;
              }
              break;
            }
            case 'INJECT': {
              const target = PRESET_REGISTRY[step.presetIndex];
              if (target === undefined) throw new RangeError('preset index out of range');
              const injected: LastFaultyFinding = {
                trace: replayTrace(target.faulty, step.inputs),
                source: 'FUZZ',
              };
              const lastFaultyFindings = new Map(before.lastFaultyFindings);
              lastFaultyFindings.set(target.meta.id, injected);
              state = { ...before, lastFaultyFindings };
              expected.set(target.meta.id, injected);
              break;
            }
          }

          assertMatchesOracle(state);
        }
      }),
      { seed: 12, numRuns: 60 },
    );

    // Guard against a vacuous property: every branch of the rule must have been exercised.
    expect(seen.overwroteBfs).toBeGreaterThan(0);
    expect(seen.overwroteFuzz).toBeGreaterThan(0);
    expect(seen.keptOnNonViolation).toBeGreaterThan(0);
    expect(seen.keptOnFixedVerify).toBeGreaterThan(0);
    expect(seen.keptAcrossSwitch).toBeGreaterThan(0);
  });

  // The FUZZ write itself: `FUZZ_RESULT` with real `fuzzProgram` results, interleaved with
  // Verify, preset switches and toggles, against an oracle of the finding each Preset must hold.
  it('Property 12 (FUZZ writes): a FUZZ_RESULT VIOLATION overwrites the remembered BFS or FUZZ finding for that Preset only, and NO_VIOLATION_FOUND or a stale requestId leaves it unchanged', () => {
    // **Validates: Requirements 11.8**
    type FuzzFindingStep =
      | { readonly kind: 'SELECT'; readonly presetIndex: number }
      | { readonly kind: 'TOGGLE' }
      | { readonly kind: 'VERIFY' }
      | { readonly kind: 'FUZZ'; readonly seed: number }
      | { readonly kind: 'STALE'; readonly how: 'WRONG_ID' | 'NO_RUN' | 'CANCELLED'; readonly seed: number };

    const stepArb: fc.Arbitrary<FuzzFindingStep> = fc.oneof(
      {
        weight: 1,
        arbitrary: fc
          .integer({ min: 0, max: PRESET_REGISTRY.length - 1 })
          .map((presetIndex): FuzzFindingStep => ({ kind: 'SELECT', presetIndex })),
      },
      { weight: 1, arbitrary: fc.constant<FuzzFindingStep>({ kind: 'TOGGLE' }) },
      { weight: 2, arbitrary: fc.constant<FuzzFindingStep>({ kind: 'VERIFY' }) },
      {
        weight: 5,
        arbitrary: fc.integer({ min: 0, max: 5000 }).map((seed): FuzzFindingStep => ({ kind: 'FUZZ', seed })),
      },
      {
        weight: 2,
        arbitrary: fc
          .tuple(
            fc.constantFrom<'WRONG_ID' | 'NO_RUN' | 'CANCELLED'>('WRONG_ID', 'NO_RUN', 'CANCELLED'),
            fc.integer({ min: 0, max: 5000 }),
          )
          .map(([how, seed]): FuzzFindingStep => ({ kind: 'STALE', how, seed })),
      },
    );

    const seen = { overwroteBfs: 0, overwroteFuzz: 0, firstWrite: 0, keptOnNone: 0, keptOnStale: 0 };

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 10 }), (steps) => {
        let state = createInitialSessionState(PRESET_REGISTRY);
        const expected = new Map<string, LastFaultyFinding>();
        let n = 0;

        const assertMatchesOracle = (s: SessionState): void => {
          expect(s.lastFaultyFindings.size).toBe(expected.size);
          for (const [id, finding] of expected) {
            // Same object: nothing rewrote or cleared the finding behind the oracle's back.
            expect(s.lastFaultyFindings.get(id)).toBe(finding);
          }
        };

        for (const step of steps) {
          const before = state;
          const preset = PRESET_REGISTRY[before.presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          const id = preset.meta.id;
          const prior = expected.get(id);
          n++;

          switch (step.kind) {
            case 'SELECT': {
              const target = PRESET_REGISTRY[step.presetIndex];
              if (target === undefined) throw new RangeError('preset index out of range');
              state = applySessionCommand(before, PRESET_REGISTRY, {
                type: 'SELECT_PRESET',
                presetId: target.meta.id,
              });
              break;
            }
            case 'TOGGLE': {
              state = applySessionCommand(before, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
              // Toggling to FIXED records a BFS finding only when none is remembered.
              if (prior === undefined) {
                const recorded = state.lastFaultyFindings.get(id);
                if (recorded !== undefined) expected.set(id, recorded);
              }
              break;
            }
            case 'VERIFY': {
              state = applySessionCommand(before, PRESET_REGISTRY, { type: 'RUN_VERIFY' });
              if (before.variant === 'FAULTY') {
                const stored = state.results.get(resultKey(id, 'FAULTY'));
                if (stored?.receipt.verdict === 'VIOLATION') {
                  const recorded = state.lastFaultyFindings.get(id);
                  if (recorded === undefined) throw new Error('BFS violation was not recorded');
                  expected.set(id, recorded);
                }
              }
              break;
            }
            case 'FUZZ': {
              const { result } = realFuzzFor(before, step.seed);
              if (!result.ok) throw new Error('real Presets must fuzz without validation errors');
              state = completeFuzzRun(before, `req-${n}`, result);

              if (before.variant === 'FAULTY' && result.outcome === 'VIOLATION') {
                const recorded = state.lastFaultyFindings.get(id);
                expect(recorded?.source).toBe('FUZZ');
                // The remembered trace is the Fuzz_Result's shrunk trace itself.
                expect(recorded?.trace).toBe(result.trace);
                if (recorded === undefined) return;
                if (prior === undefined) seen.firstWrite++;
                else {
                  expect(recorded).not.toBe(prior);
                  if (prior.source === 'BFS') seen.overwroteBfs++;
                  else seen.overwroteFuzz++;
                }
                expected.set(id, recorded);
              } else if (prior !== undefined) {
                seen.keptOnNone++;
              }
              break;
            }
            case 'STALE': {
              const { result } = realFuzzFor(before, step.seed);
              if (!result.ok) throw new Error('real Presets must fuzz without validation errors');
              // Pair with a violating result when there is one, since that is what a stale
              // response would overwrite the finding with.
              const faultyResult = fuzzProgram(preset.faulty, preset.invariant, { seed: step.seed });
              const response = faultyResult.ok && faultyResult.outcome === 'VIOLATION' ? faultyResult : result;

              let running = before;
              if (step.how !== 'NO_RUN') {
                running = applySessionCommand(before, PRESET_REGISTRY, {
                  type: 'BEGIN_FUZZ',
                  requestId: `req-${n}`,
                  nowMs: 5,
                });
              }
              if (step.how === 'CANCELLED') {
                // A preset switch invalidates the run; its late response must be discarded.
                const other = PRESET_REGISTRY[(before.presetIndex + 1) % PRESET_REGISTRY.length];
                if (other === undefined) throw new RangeError('preset index out of range');
                running = applySessionCommand(running, PRESET_REGISTRY, {
                  type: 'SELECT_PRESET',
                  presetId: other.meta.id,
                });
              }
              state = applySessionCommand(running, PRESET_REGISTRY, {
                type: 'FUZZ_RESULT',
                requestId: step.how === 'WRONG_ID' ? `other-${n}` : `req-${n}`,
                result: response,
                nowMs: 9,
              });
              // A stale response is a complete no-op.
              expect(state).toBe(running);
              if (prior !== undefined) seen.keptOnStale++;
              break;
            }
          }

          assertMatchesOracle(state);
        }
      }),
      { seed: 15, numRuns: 60 },
    );

    // Guard against a vacuous property: every branch of the rule was exercised.
    expect(seen.firstWrite).toBeGreaterThan(0);
    expect(seen.overwroteBfs).toBeGreaterThan(0);
    expect(seen.overwroteFuzz).toBeGreaterThan(0);
    expect(seen.keptOnNone).toBeGreaterThan(0);
    expect(seen.keptOnStale).toBeGreaterThan(0);
  });
});

describe('applySessionCommand stimulus-equivalence (real Presets)', () => {
  // Feature: instrument-ui, Property 13: Stimulus-equivalence between faulty and fixed replay
  it('Property 13: for each real Preset and finding source (BFS via Verify, BFS via toggle, FUZZ), the remembered faulty trace ends in a Violating_Cycle on Preset.faulty and replays on Preset.fixed with equal length', () => {
    // **Validates: Requirements 11.10**
    const seen = { verify: 0, toggle: 0, fuzz: 0 };
    const presetsSeen = new Set<string>();

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
        fc.constantFrom('VERIFY', 'TOGGLE', 'FUZZ'),
        fc.integer({ min: 0, max: 5000 }),
        (presetIndex, route, fuzzSeed) => {
          const preset = PRESET_REGISTRY[presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          const id = preset.meta.id;
          presetsSeen.add(id);

          const selected = applySessionCommand(
            createInitialSessionState(PRESET_REGISTRY),
            PRESET_REGISTRY,
            { type: 'SELECT_PRESET', presetId: id },
          );

          let start: SessionState = selected;
          if (route === 'VERIFY') {
            start = applySessionCommand(selected, PRESET_REGISTRY, { type: 'RUN_VERIFY' });
            seen.verify++;
          } else if (route === 'FUZZ') {
            // FUZZ_RESULT is not handled by the reducer yet (task 8.1), so a real, deterministic
            // fuzz finding is written into `lastFaultyFindings` directly.
            const fuzzed = fuzzProgram(preset.faulty, preset.invariant, { seed: fuzzSeed });
            if (!fuzzed.ok) throw new Error('real Presets must fuzz without validation errors');
            if (fuzzed.outcome !== 'VIOLATION' || fuzzed.trace === undefined) return; // nothing remembered
            const lastFaultyFindings = new Map(selected.lastFaultyFindings);
            lastFaultyFindings.set(id, { trace: fuzzed.trace, source: 'FUZZ' });
            start = { ...selected, lastFaultyFindings };
            seen.fuzz++;
          } else {
            seen.toggle++;
          }

          const toggled = applySessionCommand(start, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
          expect(toggled.variant).toBe('FIXED');
          expect(toggled.lastVerifyError).toBeUndefined();

          const finding = toggled.lastFaultyFindings.get(id);
          expect(finding).toBeDefined();
          if (finding === undefined) return;
          expect(finding.trace.length).toBeGreaterThan(0);
          const stimulus = inputsOf(finding.trace);

          // Faulty side: independent replay ends in a Violating_Cycle.
          const faultyReplay = replayTrace(preset.faulty, stimulus);
          expect(faultyReplay).toHaveLength(stimulus.length);
          const last = faultyReplay[faultyReplay.length - 1];
          if (last === undefined) throw new Error('faulty replay is empty');
          expect(evaluateInvariant(preset.invariant, last.state)).toBe(false);

          // Fixed side: same stimulus, equal length, sourced from replayTrace.
          const timeline = toggled.activeTimeline;
          expect(timeline.source).toBe('FIXED_REPLAY');
          expect(timeline.variant).toBe('FIXED');
          expect(timeline.steps).toHaveLength(finding.trace.length);
          expect(inputsOf(timeline.steps)).toEqual(stimulus);
          expect(timeline.steps).toEqual(replayTrace(preset.fixed, stimulus));
        },
      ),
      { seed: 13, numRuns: 30 },
    );

    // Guard against a vacuous property.
    expect(presetsSeen.size).toBe(PRESET_REGISTRY.length);
    expect(PRESET_REGISTRY.length).toBe(3);
    expect(seen.verify).toBeGreaterThan(0);
    expect(seen.toggle).toBeGreaterThan(0);
    expect(seen.fuzz).toBeGreaterThan(0);
  });
});

/** Which Variants already have a stored result, and whether a faulty finding is remembered. */
type PreExisting = 'NONE' | 'FAULTY_ONLY' | 'FIXED_ONLY' | 'BOTH';

function summaryOf(result: StoredVerificationResult): VariantSummary {
  const r = result.receipt;
  return {
    verdict: r.verdict,
    circuitDigest: r.circuitDigest,
    exploredStates: r.exploredStates,
    depthReached: r.depthReached,
    maxDepth: r.maxDepth,
    maxStates: r.maxStates,
    boundHit: r.boundHit,
    counterexampleLength: r.counterexampleLength,
  };
}

describe('applySessionCommand TOGGLE_FIX Proof_Delta (real Presets)', () => {
  // Feature: instrument-ui, Property 17: Toggling to FIXED computes a well-formed Proof_Delta
  it('Property 17: for every Preset and any pre-existing stored results, TOGGLE_FIX to FIXED populates both results and sets a matching proofDelta', () => {
    // **Validates: Requirements 13.1, 13.2**
    const seen = { presets: new Set<string>(), modes: new Set<PreExisting>(), withFinding: 0, withoutFinding: 0 };

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
        fc.constantFrom<PreExisting>('NONE', 'FAULTY_ONLY', 'FIXED_ONLY', 'BOTH'),
        fc.boolean(),
        (presetIndex, mode, rememberFinding) => {
          const preset = PRESET_REGISTRY[presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          const id = preset.meta.id;
          seen.presets.add(id);
          seen.modes.add(mode);

          const selected = applySessionCommand(
            createInitialSessionState(PRESET_REGISTRY),
            PRESET_REGISTRY,
            { type: 'SELECT_PRESET', presetId: id },
          );

          // Pre-populate results straight from the engine (independent of the reducer).
          const results = new Map<string, StoredVerificationResult>();
          const store = (variant: Variant): void => {
            const program = variant === 'FAULTY' ? preset.faulty : preset.fixed;
            const out = verifyProgramBFS(program, preset.invariant, DEFAULT_BOUNDS);
            if (!out.ok) throw new Error('real Presets must verify without validation errors');
            results.set(resultKey(id, variant), {
              receipt: out.receipt,
              trace: out.trace,
              ...(out.blame === undefined ? {} : { blame: out.blame }),
            });
          };
          if (mode === 'FAULTY_ONLY' || mode === 'BOTH') store('FAULTY');
          if (mode === 'FIXED_ONLY' || mode === 'BOTH') store('FIXED');

          const lastFaultyFindings = new Map(selected.lastFaultyFindings);
          const faultyStored = results.get(resultKey(id, 'FAULTY'));
          if (rememberFinding && faultyStored !== undefined && faultyStored.trace.length > 0) {
            lastFaultyFindings.set(id, { trace: faultyStored.trace, source: 'BFS' });
            seen.withFinding++;
          } else {
            seen.withoutFinding++;
          }

          const start: SessionState = { ...selected, results, lastFaultyFindings };
          const toggled = applySessionCommand(start, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });

          expect(toggled.variant).toBe('FIXED');
          expect(toggled.lastVerifyError).toBeUndefined();

          // Both results are populated; any pre-existing one is kept as the same object.
          const faulty = toggled.results.get(resultKey(id, 'FAULTY'));
          const fixed = toggled.results.get(resultKey(id, 'FIXED'));
          expect(faulty).toBeDefined();
          expect(fixed).toBeDefined();
          if (faulty === undefined || fixed === undefined) return;
          for (const [key, stored] of results) expect(toggled.results.get(key)).toBe(stored);
          expect(faulty.receipt.circuitDigest).toBe(circuitDigest(preset.faulty));
          expect(fixed.receipt.circuitDigest).toBe(circuitDigest(preset.fixed));

          // proofDelta is set and its summaries match the two stored results.
          const delta = toggled.proofDelta;
          expect(delta).toBeDefined();
          if (delta === undefined) return;
          expect(delta.faulty).toEqual(summaryOf(faulty));
          expect(delta.fixed).toEqual(summaryOf(fixed));

          // The replay outcome matches an independent evaluation of the displayed timeline.
          const steps = toggled.activeTimeline.steps;
          expect(toggled.activeTimeline.variant).toBe('FIXED');
          let expectedReplay: ProofDelta['replay'] = { kind: 'HOLDS', cycles: steps.length };
          for (let i = 0; i < steps.length; i++) {
            const step = steps[i];
            if (step !== undefined && !evaluateInvariant(preset.invariant, step.state)) {
              expectedReplay = { kind: 'VIOLATED', atCycle: i + 1 };
              break;
            }
          }
          expect(delta.replay).toEqual(expectedReplay);
          expect(delta.fixHolds).toBe(
            delta.faulty.verdict === 'VIOLATION' &&
              delta.fixed.verdict !== 'VIOLATION' &&
              delta.replay.kind === 'HOLDS',
          );
        },
      ),
      { seed: 17, numRuns: 40 },
    );

    // Guard against a vacuous property.
    expect(seen.presets.size).toBe(PRESET_REGISTRY.length);
    expect(seen.modes.size).toBe(4);
    expect(seen.withFinding).toBeGreaterThan(0);
    expect(seen.withoutFinding).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Task 7.2: Blame readout pass-through
// ---------------------------------------------------------------------------

describe('selectBlameReadout pass-through', () => {
  const sentenceArb: fc.Arbitrary<string> = fc.oneof(
    fc.string({ maxLength: 60 }),
    fc.constantFrom('', ' ', '  padded  ', 'two\nlines', 'Trailing.  ', 'ÄÖ ✓ ⚡'),
  );

  const blameEntryArb: fc.Arbitrary<BlameEntry> = fc.record({
    scan: fc.integer({ min: 1, max: 50 }),
    rungIndex: fc.integer({ min: -1, max: 10 }),
    rungId: fc.string({ maxLength: 12 }),
    op: fc.constantFrom<BlameEntry['op']>('OTE', 'OTL', 'OTU', 'TON', 'INPUT'),
    tag: fc.string({ minLength: 1, maxLength: 12 }),
    value: fc.constantFrom<Bit>(0, 1),
    contacts: fc.constant([]),
    sentence: sentenceArb,
  });

  const blameReportArb: fc.Arbitrary<BlameReport> = fc.record({
    entries: fc.array(blameEntryArb, { maxLength: 8 }),
    summary: sentenceArb,
  });

  /** Real BFS-sourced state for a preset's faulty variant (RUN_VERIFY on the engine). */
  const verifiedStates: readonly SessionState[] = PRESET_REGISTRY.map((preset) => {
    const selected = applySessionCommand(createInitialSessionState(PRESET_REGISTRY), PRESET_REGISTRY, {
      type: 'SELECT_PRESET',
      presetId: preset.meta.id,
    });
    return applySessionCommand(selected, PRESET_REGISTRY, { type: 'RUN_VERIFY' });
  });

  /** Same state, but with the stored result's `blame` replaced by `report`. */
  function withStoredBlame(state: SessionState, report: BlameReport): SessionState {
    const preset = PRESET_REGISTRY[state.presetIndex];
    if (preset === undefined) throw new RangeError('preset index out of range');
    const key = resultKey(preset.meta.id, state.activeTimeline.variant);
    const stored = state.results.get(key);
    if (stored === undefined) throw new Error('expected a stored result for the BFS timeline');
    const results = new Map(state.results);
    results.set(key, { ...stored, blame: report });
    return { ...state, results };
  }

  // Feature: instrument-ui, Property 14: Blame readout is a faithful pass-through
  it('Property 14: displays the Blame_Report summary and one unmodified sentence per entry, in order', () => {
    // **Validates: Requirements 12.1, 12.6**
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }),
        blameReportArb,
        (presetIndex, report) => {
          const base = verifiedStates[presetIndex];
          if (base === undefined) throw new RangeError('preset index out of range');
          expect(base.activeTimeline.source).toBe('BFS');
          const state = withStoredBlame(base, report);

          const readout = selectBlameReadout(state, PRESET_REGISTRY);
          expect(readout.kind).toBe('BLAME');
          if (readout.kind !== 'BLAME') return;

          // Same report object, no copying or rewording.
          expect(readout.report).toBe(report);
          expect(readout.summary).toBe(report.summary);
          expect(readout.lines).toHaveLength(report.entries.length);
          report.entries.forEach((entry, i) => {
            expect(readout.lines[i]).toBe(entry.sentence);
          });
          expect(readout.lines).toEqual(report.entries.map((e) => e.sentence));

          // The ladder-highlighting selector exposes the very same report.
          expect(selectBlameReport(state, PRESET_REGISTRY)).toBe(report);
        },
      ),
      { seed: 14, numRuns: 100 },
    );
  });

  it('Property 14 (real engine): FUZZ-sourced readout equals analyzeBlame output verbatim', () => {
    // **Validates: Requirements 12.1, 12.6**
    fc.assert(
      fc.property(sessionStateArb(), (generated) => {
        const preset = PRESET_REGISTRY[generated.presetIndex];
        if (preset === undefined) throw new RangeError('preset index out of range');
        const state: SessionState = {
          ...generated,
          activeTimeline: { ...generated.activeTimeline, source: 'FUZZ' },
        };
        const expected = analyzeBlame(state.activeTimeline.steps, preset.invariant);

        const readout = selectBlameReadout(state, PRESET_REGISTRY);
        expect(readout.kind).toBe('BLAME');
        if (readout.kind !== 'BLAME') return;
        expect(readout.summary).toBe(expected.summary);
        expect(readout.lines).toEqual(expected.entries.map((e) => e.sentence));
        expect(readout.report).toEqual(expected);
      }),
      { seed: 14, numRuns: 100 },
    );
  });

  it('Property 14 (real engine): BFS-sourced readout equals the stored receipt blame for each Preset', () => {
    // **Validates: Requirements 12.1, 12.6**
    for (const base of verifiedStates) {
      const preset = PRESET_REGISTRY[base.presetIndex];
      if (preset === undefined) throw new RangeError('preset index out of range');
      const stored = base.results.get(resultKey(preset.meta.id, 'FAULTY'));
      expect(stored?.blame).toBeDefined();
      if (stored?.blame === undefined) continue;
      // Engine reference: blame recomputed independently from the counterexample trace.
      expect(stored.blame).toEqual(analyzeBlame(stored.trace, preset.invariant));

      const readout = selectBlameReadout(base, PRESET_REGISTRY);
      expect(readout.kind).toBe('BLAME');
      if (readout.kind !== 'BLAME') continue;
      expect(readout.summary).toBe(stored.blame.summary);
      expect(readout.lines).toEqual(stored.blame.entries.map((e) => e.sentence));
    }
  });
});

// ---------------------------------------------------------------------------
// Task 7.3: Blame source selection
// ---------------------------------------------------------------------------

describe('selectBlameReadout source selection', () => {
  /** A real receipt, reused as the template for stored results whose `blame` is a decoy. */
  const templateState = applySessionCommand(
    createInitialSessionState(PRESET_REGISTRY),
    PRESET_REGISTRY,
    { type: 'RUN_VERIFY' },
  );
  const templateResult = [...templateState.results.values()][0];
  if (templateResult === undefined) throw new Error('RUN_VERIFY on the first Preset stored no result');

  const tagArb = fc.stringMatching(/^[a-z0-9]{6}$/);

  /**
   * Stored results for every preset and variant, each carrying a distinct decoy `blame`
   * (`DECOY:<key>:<tag>`) that no `analyzeBlame` output can equal.
   */
  function decoyResults(tag: string): Map<string, StoredVerificationResult> {
    const results = new Map<string, StoredVerificationResult>();
    for (const preset of PRESET_REGISTRY) {
      for (const variant of ['FAULTY', 'FIXED'] as const) {
        const key = resultKey(preset.meta.id, variant);
        const blame: BlameReport = { entries: [], summary: `DECOY:${key}:${tag}` };
        results.set(key, { ...templateResult, blame });
      }
    }
    return results;
  }

  // Feature: instrument-ui, Property 15: Blame source selection matches the Active_Timeline source
  it('Property 15 (BFS): the displayed report is the stored blame of the timeline\'s preset and variant, not recomputed', () => {
    // **Validates: Requirements 12.2**
    fc.assert(
      fc.property(sessionStateArb(), tagArb, (generated, tag) => {
        const preset = PRESET_REGISTRY[generated.presetIndex];
        if (preset === undefined) throw new RangeError('preset index out of range');
        const results = decoyResults(tag);
        const state: SessionState = {
          ...generated,
          results,
          activeTimeline: { ...generated.activeTimeline, source: 'BFS' },
        };

        const key = resultKey(preset.meta.id, state.activeTimeline.variant);
        const storedBlame = results.get(key)?.blame;
        expect(storedBlame).toBeDefined();
        if (storedBlame === undefined) return;

        const readout = selectBlameReadout(state, PRESET_REGISTRY);
        expect(readout.kind).toBe('BLAME');
        if (readout.kind !== 'BLAME') return;
        expect(readout.report).toBe(storedBlame);
        expect(readout.summary).toBe(`DECOY:${key}:${tag}`);
        expect(selectBlameReport(state, PRESET_REGISTRY)).toBe(storedBlame);
      }),
      { seed: 15, numRuns: 100 },
    );
  });

  it('Property 15 (FUZZ): the displayed report is analyzeBlame(steps, invariant), ignoring any stored blame', () => {
    // **Validates: Requirements 12.3**
    fc.assert(
      fc.property(sessionStateArb(), tagArb, (generated, tag) => {
        const preset = PRESET_REGISTRY[generated.presetIndex];
        if (preset === undefined) throw new RangeError('preset index out of range');
        const state: SessionState = {
          ...generated,
          results: decoyResults(tag),
          activeTimeline: { ...generated.activeTimeline, source: 'FUZZ' },
        };
        const expected = analyzeBlame(state.activeTimeline.steps, preset.invariant);

        const readout = selectBlameReadout(state, PRESET_REGISTRY);
        expect(readout.kind).toBe('BLAME');
        if (readout.kind !== 'BLAME') return;
        expect(readout.report).toEqual(expected);
        expect(readout.summary).not.toContain('DECOY');
        expect(selectBlameReport(state, PRESET_REGISTRY)).toEqual(expected);
      }),
      { seed: 15, numRuns: 100 },
    );
  });

  it('Property 15 (real engine): RUN_VERIFY yields a BFS readout equal to the stored blame, and a real fuzz run yields analyzeBlame of the shrunk trace', () => {
    // **Validates: Requirements 12.2, 12.3**
    let fuzzViolations = 0;
    for (const preset of PRESET_REGISTRY) {
      const selected = applySessionCommand(
        createInitialSessionState(PRESET_REGISTRY),
        PRESET_REGISTRY,
        { type: 'SELECT_PRESET', presetId: preset.meta.id },
      );

      // BFS source: the readout's report is the very object the receipt stored.
      const verified = applySessionCommand(selected, PRESET_REGISTRY, { type: 'RUN_VERIFY' });
      expect(verified.activeTimeline.source).toBe('BFS');
      const stored = verified.results.get(resultKey(preset.meta.id, 'FAULTY'));
      expect(stored?.blame).toBeDefined();
      const bfsReadout = selectBlameReadout(verified, PRESET_REGISTRY);
      expect(bfsReadout.kind).toBe('BLAME');
      if (bfsReadout.kind === 'BLAME') expect(bfsReadout.report).toBe(stored?.blame);

      // FUZZ source: computed from the shrunk trace and the Preset's invariant.
      const { result } = realFuzzFor(selected, FUZZ_SEED);
      const fuzzed = completeFuzzRun(selected, 'p15', result);
      if (fuzzed.activeTimeline.source !== 'FUZZ') continue;
      fuzzViolations++;
      const fuzzReadout = selectBlameReadout(fuzzed, PRESET_REGISTRY);
      expect(fuzzReadout.kind).toBe('BLAME');
      if (fuzzReadout.kind === 'BLAME') {
        expect(fuzzReadout.report).toEqual(analyzeBlame(fuzzed.activeTimeline.steps, preset.invariant));
      }
    }
    // Guard against a vacuous check: the fuzz branch ran on at least one real Preset.
    expect(fuzzViolations).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Task 7.4: Non-violating replay text
// ---------------------------------------------------------------------------

describe('selectBlameReadout non-violating replay text', () => {
  /** True when no step of the timeline leaves the invariant false (no Violating_Cycle). */
  function holdsEverywhere(invariant: Invariant, steps: SessionState['activeTimeline']['steps']): boolean {
    return steps.every((step) => evaluateInvariant(invariant, step.state));
  }

  /** `base` with a FIXED_REPLAY timeline of `steps` on the FIXED variant. */
  function withReplay(base: SessionState, steps: SessionState['activeTimeline']['steps']): SessionState {
    return { ...base, variant: 'FIXED', activeTimeline: { source: 'FIXED_REPLAY', variant: 'FIXED', steps } };
  }

  // Feature: instrument-ui, Property 16: Non-violating replay text names the invariant and length
  it('Property 16 (real Presets): a non-violating FIXED_REPLAY readout contains renderInvariant(invariant) and the length N', () => {
    // **Validates: Requirements 12.5**
    let checked = 0;
    const lengths = new Set<number>();
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PRESET_REGISTRY.length - 1 }).chain((presetIndex) => {
          const preset = PRESET_REGISTRY[presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          return inputVectorsArb(preset.fixed, 15).map((inputs) => ({ presetIndex, inputs }));
        }),
        ({ presetIndex, inputs }) => {
          const preset = PRESET_REGISTRY[presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          const steps = replayTrace(preset.fixed, inputs);
          fc.pre(holdsEverywhere(preset.invariant, steps));
          const base = applySessionCommand(createInitialSessionState(PRESET_REGISTRY), PRESET_REGISTRY, {
            type: 'SELECT_PRESET',
            presetId: preset.meta.id,
          });
          const state = withReplay(base, steps);

          const readout = selectBlameReadout(state, PRESET_REGISTRY);
          expect(readout.kind).toBe('INFO');
          if (readout.kind !== 'INFO') return;
          expect(readout.text).toContain(renderInvariant(preset.invariant));
          expect(readout.text).toContain(String(steps.length));
          expect(readout.text).toContain(`all ${steps.length} cycles`);
          expect(readout.text).toBe(replayHoldsText(steps.length, renderInvariant(preset.invariant)));
          // Informational readouts carry no Blame_Report for ladder highlighting.
          expect(selectBlameReport(state, PRESET_REGISTRY)).toBeUndefined();
          checked++;
          lengths.add(steps.length);
        },
      ),
      { seed: 16, numRuns: 100 },
    );
    // Guard against a vacuous property: many non-violating timelines of varied length were checked.
    expect(checked).toBeGreaterThan(0);
    expect(lengths.size).toBeGreaterThan(1);
  });

  it('Property 16 (real Presets, end to end): Verify on the faulty variant then Apply Fix yields the holds text for the replay length', () => {
    // **Validates: Requirements 12.5**
    for (const preset of PRESET_REGISTRY) {
      const selected = applySessionCommand(createInitialSessionState(PRESET_REGISTRY), PRESET_REGISTRY, {
        type: 'SELECT_PRESET',
        presetId: preset.meta.id,
      });
      const verified = applySessionCommand(selected, PRESET_REGISTRY, { type: 'RUN_VERIFY' });
      const fixed = applySessionCommand(verified, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
      expect(fixed.activeTimeline.source).toBe('FIXED_REPLAY');
      const n = fixed.activeTimeline.steps.length;
      expect(n).toBeGreaterThan(0);
      // Engine reference: the replay really is non-violating, so the holds branch is the expected one.
      expect(holdsEverywhere(preset.invariant, fixed.activeTimeline.steps)).toBe(true);

      const readout = selectBlameReadout(fixed, PRESET_REGISTRY);
      expect(readout.kind).toBe('INFO');
      if (readout.kind !== 'INFO') continue;
      expect(readout.text).toContain(renderInvariant(preset.invariant));
      expect(readout.text).toContain(String(n));
      expect(readout.text).toBe(replayHoldsText(n, renderInvariant(preset.invariant)));
    }
  });

  it('Property 16 (generated Programs and Invariants): any non-violating replay names its invariant and length', () => {
    // **Validates: Requirements 12.5**
    let checked = 0;
    fc.assert(
      fc.property(
        validProgramArbitrary({
          maxInputs: 4,
          maxBits: 3,
          maxTimers: 1,
          maxPreset: 3,
          maxRungs: 4,
          maxBranchDepth: 1,
        }).chain((program) =>
          fc.record({
            program: fc.constant(program),
            invariant: invariantArbitrary(program, { maxDepth: 2 }),
            inputs: inputSequenceArbitrary(program, 0, 15),
          }),
        ),
        ({ program, invariant, inputs }) => {
          const registry = syntheticRegistry(program, invariant);
          const steps = replayTrace(program, inputs);
          fc.pre(holdsEverywhere(invariant, steps));
          const state = withReplay(createInitialSessionState(registry), steps);

          const readout = selectBlameReadout(state, registry);
          expect(readout.kind).toBe('INFO');
          if (readout.kind !== 'INFO') return;
          expect(readout.text).toContain(renderInvariant(invariant));
          expect(readout.text).toContain(String(steps.length));
          expect(readout.text).toBe(replayHoldsText(steps.length, renderInvariant(invariant)));
          checked++;
        },
      ),
      { seed: 16, numRuns: 100 },
    );
    expect(checked).toBeGreaterThan(0);
  });

  it('Property 16 (contrast): a FIXED_REPLAY that does violate never shows the holds text', () => {
    // **Validates: Requirements 12.5**
    const preset = PRESET_REGISTRY[0];
    if (preset === undefined) throw new RangeError('empty registry');
    const verified = applySessionCommand(createInitialSessionState(PRESET_REGISTRY), PRESET_REGISTRY, {
      type: 'RUN_VERIFY',
    });
    // The faulty counterexample replayed against the faulty program is, by definition, violating.
    const violating = withReplay(verified, verified.activeTimeline.steps);
    expect(holdsEverywhere(preset.invariant, violating.activeTimeline.steps)).toBe(false);
    const readout = selectBlameReadout(violating, PRESET_REGISTRY);
    expect(readout.kind).toBe('BLAME');
  });
});

describe('buildFuzzRequest and BEGIN_FUZZ', () => {
  // Feature: instrument-ui, Property 20: Fuzz request construction and RUNNING transition
  it('Property 20: the request carries the Active_Program, the preset invariant and the fixed config; BEGIN_FUZZ sets RUNNING with the request id', () => {
    // **Validates: Requirements 14.4**
    fc.assert(
      fc.property(
        sessionStateArb(),
        fc.stringMatching(/^[0-9a-f]{8}$/),
        fc.nat(1_000_000),
        (state, requestId, nowMs) => {
          const preset = PRESET_REGISTRY[state.presetIndex];
          if (preset === undefined) throw new RangeError('preset index out of range');
          const activeProgram = state.variant === 'FAULTY' ? preset.faulty : preset.fixed;

          const request = buildFuzzRequest(state, PRESET_REGISTRY, requestId);
          expect(request.program).toBe(activeProgram);
          expect(request.invariant).toBe(preset.invariant);
          expect(request.config).toEqual({
            seed: 42,
            runs: DEFAULT_FUZZ_RUNS,
            maxLen: DEFAULT_FUZZ_MAX_LEN,
          });
          expect(request.config.seed).toBe(FUZZ_SEED);

          // The request id travels in the protocol message, not in the payload.
          expect(buildFuzzRequest(state, PRESET_REGISTRY, `${requestId}-other`)).toEqual(request);

          const next = applySessionCommand(state, PRESET_REGISTRY, {
            type: 'BEGIN_FUZZ',
            requestId,
            nowMs,
          });
          expect(next.fuzzTelemetry.status).toBe('RUNNING');
          expect(next.fuzzTelemetry.requestId).toBe(requestId);
          expect(next.fuzzTelemetry.startedAtMs).toBe(nowMs);
          expect(next.fuzzTelemetry.elapsedMs).toBe(0);
          expect(next.fuzzTelemetry.seed).toBe(FUZZ_SEED);
          expect(next.fuzzTelemetry.plannedRuns).toBe(DEFAULT_FUZZ_RUNS);

          // BEGIN_FUZZ touches only the fuzz telemetry.
          expect(next.presetIndex).toBe(state.presetIndex);
          expect(next.variant).toBe(state.variant);
          expect(next.activeTimeline).toBe(state.activeTimeline);
          expect(next.results).toBe(state.results);
          expect(next.lastFaultyFindings).toBe(state.lastFaultyFindings);
          // The request built after BEGIN_FUZZ is unchanged.
          expect(buildFuzzRequest(next, PRESET_REGISTRY, requestId)).toEqual(request);
        },
      ),
      { seed: 20, numRuns: 100 },
    );
  });

  it('Property 20 (all real Presets and Variants, exhaustive)', () => {
    // **Validates: Requirements 14.4**
    for (const [presetIndex, preset] of PRESET_REGISTRY.entries()) {
      for (const variant of ['FAULTY', 'FIXED'] as const) {
        const state: SessionState = { ...createInitialSessionState(PRESET_REGISTRY), presetIndex, variant };
        const request = buildFuzzRequest(state, PRESET_REGISTRY, 'req-1');
        expect(request.program).toBe(variant === 'FAULTY' ? preset.faulty : preset.fixed);
        expect(request.invariant).toBe(preset.invariant);
        expect(request.config).toEqual({
          seed: 42,
          runs: DEFAULT_FUZZ_RUNS,
          maxLen: DEFAULT_FUZZ_MAX_LEN,
        });
        const next = applySessionCommand(state, PRESET_REGISTRY, {
          type: 'BEGIN_FUZZ',
          requestId: 'req-1',
          nowMs: 7,
        });
        expect(next.fuzzTelemetry.status).toBe('RUNNING');
        expect(next.fuzzTelemetry.requestId).toBe('req-1');
      }
    }
  });
});

/** What a stale response can carry: a real fuzz result, a validation-error result, or a failure. */
type StaleKind = 'REAL_RESULT' | 'ERROR_RESULT' | 'FAILURE';

/** A real `FuzzErrorResult`: the engine rejecting an Invariant that names an undeclared tag. */
function realFuzzErrorResult(): FuzzErrorResult {
  const preset = PRESET_REGISTRY[0];
  if (preset === undefined) throw new RangeError('empty registry');
  const result = fuzzProgram(
    preset.faulty,
    { node: 'ref', ref: { sort: 'tag', name: 'ZZ_UNDECLARED' } },
    { seed: FUZZ_SEED, runs: 5, maxLen: 3 },
  );
  if (result.ok) throw new Error('an undeclared tag in the invariant must be rejected');
  return result;
}

describe('applySessionCommand stale fuzz responses', () => {
  // Feature: instrument-ui, Property 21: Stale fuzz responses are discarded
  it('Property 21: after BEGIN_FUZZ commands, a FUZZ_RESULT or FUZZ_FAILURE whose requestId is not the latest leaves fuzzTelemetry unchanged', () => {
    // **Validates: Requirements 14.5**
    const errorResult = realFuzzErrorResult();
    const seen = { earlierId: 0, foreignId: 0, staleKinds: new Set<StaleKind>(), liveApplied: 0 };

    fc.assert(
      fc.property(
        sessionStateArb(),
        // At least two distinct ids: all but the last are begun, the last is never begun (foreign).
        fc.uniqueArray(fc.stringMatching(/^[0-9a-f]{8}$/), { minLength: 2, maxLength: 6 }),
        fc.array(fc.nat(1_000_000), { minLength: 6, maxLength: 6 }),
        fc.nat(),
        fc.constantFrom<StaleKind>('REAL_RESULT', 'ERROR_RESULT', 'FAILURE'),
        fc.constantFrom(FUZZ_SEED, 1),
        fc.boolean(),
        fc.nat(5_000),
        (base, ids, startTimes, staleSelector, kind, resultSeed, tickBefore, tickDelta) => {
          const foreignId = ids[ids.length - 1];
          const begun = ids.slice(0, -1);
          const latestId = begun[begun.length - 1];
          if (foreignId === undefined || latestId === undefined) throw new Error('ids too short');

          // Every BEGIN_FUZZ assigns a new requestId; only the last one stays current.
          let state = base;
          begun.forEach((requestId, i) => {
            state = applySessionCommand(state, PRESET_REGISTRY, {
              type: 'BEGIN_FUZZ',
              requestId,
              nowMs: startTimes[i] ?? 0,
            });
          });
          expect(state.fuzzTelemetry.status).toBe('RUNNING');
          expect(state.fuzzTelemetry.requestId).toBe(latestId);
          if (tickBefore) {
            state = applySessionCommand(state, PRESET_REGISTRY, {
              type: 'FUZZ_TICK',
              nowMs: (state.fuzzTelemetry.startedAtMs ?? 0) + tickDelta,
            });
          }

          // Stale = an earlier, superseded id, or an id that was never begun.
          const stalePool = [...begun.slice(0, -1), foreignId];
          const staleId = stalePool[staleSelector % stalePool.length];
          if (staleId === undefined || staleId === latestId) throw new Error('stale id is not stale');
          if (staleId === foreignId) seen.foreignId++;
          else seen.earlierId++;
          seen.staleKinds.add(kind);

          const command: SessionCommand =
            kind === 'FAILURE'
              ? { type: 'FUZZ_FAILURE', requestId: staleId, message: 'stale failure' }
              : {
                  type: 'FUZZ_RESULT',
                  requestId: staleId,
                  result:
                    kind === 'ERROR_RESULT' ? errorResult : realFuzzFor(state, resultSeed).result,
                  nowMs: (state.fuzzTelemetry.startedAtMs ?? 0) + 9_999,
                };

          const next = applySessionCommand(state, PRESET_REGISTRY, command);

          // Telemetry is unchanged (the same object, so also status/requestId/elapsedMs/errors),
          // and so is everything a fuzz result could have touched.
          expect(next.fuzzTelemetry).toBe(state.fuzzTelemetry);
          expect(next.fuzzTelemetry).toEqual(state.fuzzTelemetry);
          expect(next.fuzzTelemetry.status).toBe('RUNNING');
          expect(next.fuzzTelemetry.requestId).toBe(latestId);
          expect(next.activeTimeline).toBe(state.activeTimeline);
          expect(next.lastFaultyFindings).toBe(state.lastFaultyFindings);
          expect(next.results).toBe(state.results);
          expect(next.variant).toBe(state.variant);
          expect(next.presetIndex).toBe(state.presetIndex);

          // Contrast: the same command under the latest id is not discarded.
          const live = applySessionCommand(
            state,
            PRESET_REGISTRY,
            command.type === 'FUZZ_FAILURE' || command.type === 'FUZZ_RESULT'
              ? { ...command, requestId: latestId }
              : command,
          );
          expect(live.fuzzTelemetry.status).not.toBe('RUNNING');
          expect(live.fuzzTelemetry.requestId).toBe(latestId);
          seen.liveApplied++;
        },
      ),
      { seed: 21, numRuns: 60 },
    );

    // Guard against a vacuous property: both stale-id families and all response kinds occurred.
    expect(seen.earlierId).toBeGreaterThan(0);
    expect(seen.foreignId).toBeGreaterThan(0);
    expect(seen.staleKinds.size).toBe(3);
    expect(seen.liveApplied).toBeGreaterThan(0);
  });

  it('Property 21 (not RUNNING): any response is discarded once the run was cancelled or never started', () => {
    // **Validates: Requirements 14.5**
    const running = applySessionCommand(createInitialSessionState(PRESET_REGISTRY), PRESET_REGISTRY, {
      type: 'BEGIN_FUZZ',
      requestId: 'aaaaaaaa',
      nowMs: 10,
    });
    const cancelled = applySessionCommand(running, PRESET_REGISTRY, { type: 'TOGGLE_FIX' });
    expect(cancelled.fuzzTelemetry.status).toBe('IDLE');

    const lateFailure = applySessionCommand(cancelled, PRESET_REGISTRY, {
      type: 'FUZZ_FAILURE',
      requestId: 'aaaaaaaa',
      message: 'late',
    });
    const lateResult = applySessionCommand(cancelled, PRESET_REGISTRY, {
      type: 'FUZZ_RESULT',
      requestId: 'aaaaaaaa',
      result: realFuzzErrorResult(),
      nowMs: 20,
    });
    expect(lateFailure.fuzzTelemetry).toBe(cancelled.fuzzTelemetry);
    expect(lateResult.fuzzTelemetry).toBe(cancelled.fuzzTelemetry);
  });
});

const VALIDATION_CODES: readonly ValidationErrorCode[] = [
  'UNKNOWN_TAG',
  'WRITE_TO_READONLY',
  'DUPLICATE_RUNG_ID',
  'DUPLICATE_TAG',
  'INVALID_TIMER_PRESET',
  'EMPTY_OUTPUT',
  'TOO_MANY_INPUTS',
];

/** Arbitrary (possibly multi-line, empty, or unicode) text, as a Worker error message may be. */
const messageArb: fc.Arbitrary<string> = fc.oneof(fc.string(), fc.string({ unit: 'binary' }));

/** A synthetic `FuzzErrorResult` with 1..4 arbitrary validation errors. */
const syntheticFuzzErrorArb: fc.Arbitrary<FuzzErrorResult> = fc
  .array(
    fc.record({
      code: fc.constantFrom<ValidationErrorCode>(...VALIDATION_CODES),
      message: messageArb,
    }),
    { minLength: 1, maxLength: 4 },
  )
  .map((errors): FuzzErrorResult => ({ ok: false, errors: errors as readonly ValidationError[] }));

/**
 * A real `FuzzErrorResult` from the engine: `fuzzProgram` on a structurally corrupted Program
 * (one injected error of each code).
 */
const realCorruptedFuzzErrorArb: fc.Arbitrary<FuzzErrorResult> = corruptedProgramArbitrary({
  maxInputs: 4,
  maxBits: 3,
  maxTimers: 1,
  maxPreset: 3,
  maxRungs: 3,
}).map(({ program }): FuzzErrorResult => {
  const result = fuzzProgram(
    program,
    { node: 'ref', ref: { sort: 'tag', name: program.inputs[0] ?? 'I0' } },
    { seed: FUZZ_SEED, runs: 3, maxLen: 2 },
  );
  if (result.ok) throw new Error('a corrupted Program must be rejected by fuzzProgram');
  return result;
});

describe('applySessionCommand fuzz error surfacing', () => {
  // Feature: instrument-ui, Property 22: Fuzz error surfaces set ERROR and show the error content
  it('Property 22 (FUZZ_FAILURE): the latest requestId sets status ERROR and errorMessage to the message', () => {
    // **Validates: Requirements 14.8**
    fc.assert(
      fc.property(
        sessionStateArb(),
        fc.stringMatching(/^[0-9a-f]{8}$/),
        fc.nat(1_000_000),
        fc.boolean(),
        fc.nat(5_000),
        messageArb,
        (base, requestId, startMs, tick, tickDelta, message) => {
          let state = applySessionCommand(base, PRESET_REGISTRY, {
            type: 'BEGIN_FUZZ',
            requestId,
            nowMs: startMs,
          });
          if (tick) {
            state = applySessionCommand(state, PRESET_REGISTRY, {
              type: 'FUZZ_TICK',
              nowMs: startMs + tickDelta,
            });
          }
          expect(state.fuzzTelemetry.status).toBe('RUNNING');

          const next = applySessionCommand(state, PRESET_REGISTRY, {
            type: 'FUZZ_FAILURE',
            requestId,
            message,
          });

          expect(next.fuzzTelemetry.status).toBe('ERROR');
          expect(next.fuzzTelemetry.errorMessage).toBe(message);
          expect(next.fuzzTelemetry.requestId).toBe(requestId);
          expect(next.fuzzTelemetry.validationErrors).toBeUndefined();
          expect(next.fuzzTelemetry.seed).toBe(state.fuzzTelemetry.seed);
          expect(next.fuzzTelemetry.plannedRuns).toBe(state.fuzzTelemetry.plannedRuns);
          expect(next.fuzzTelemetry.elapsedMs).toBe(state.fuzzTelemetry.elapsedMs);
          // A failure never touches the timeline, findings, results, or selection.
          expect(next.activeTimeline).toBe(state.activeTimeline);
          expect(next.lastFaultyFindings).toBe(state.lastFaultyFindings);
          expect(next.results).toBe(state.results);
          expect(next.variant).toBe(state.variant);
          expect(next.presetIndex).toBe(state.presetIndex);
        },
      ),
      { seed: 22, numRuns: 100 },
    );
  });

  it('Property 22 (FuzzErrorResult): every ValidationError code and message is recorded and shown, and the timeline is untouched', () => {
    // **Validates: Requirements 14.10**
    const seen = { real: 0, synthetic: 0, codes: new Set<ValidationErrorCode>() };

    fc.assert(
      fc.property(
        sessionStateArb(),
        fc.stringMatching(/^[0-9a-f]{8}$/),
        fc.nat(1_000_000),
        fc.nat(5_000),
        fc.oneof(
          realCorruptedFuzzErrorArb.map((result) => ({ result, real: true })),
          syntheticFuzzErrorArb.map((result) => ({ result, real: false })),
        ),
        (base, requestId, startMs, elapsed, { result, real }) => {
          if (real) seen.real++;
          else seen.synthetic++;
          expect(result.ok).toBe(false);
          expect(result.errors.length).toBeGreaterThan(0);
          for (const err of result.errors) seen.codes.add(err.code);

          const running = applySessionCommand(base, PRESET_REGISTRY, {
            type: 'BEGIN_FUZZ',
            requestId,
            nowMs: startMs,
          });
          const next = applySessionCommand(running, PRESET_REGISTRY, {
            type: 'FUZZ_RESULT',
            requestId,
            result,
            nowMs: startMs + elapsed,
          });

          const t = next.fuzzTelemetry;
          expect(t.status).toBe('ERROR');
          expect(t.requestId).toBe(requestId);
          expect(t.elapsedMs).toBe(elapsed);
          // No success fields leak into an error outcome.
          expect(t.runs).toBeUndefined();
          expect(t.initialLength).toBeUndefined();
          expect(t.shrunkLength).toBeUndefined();

          // Every error is recorded, in order, with its exact code and message...
          expect(t.validationErrors).toEqual(result.errors);
          // ...and shown: the displayed text carries each code and each message.
          expect(t.errorMessage).toBeDefined();
          for (const err of result.errors) {
            expect(t.errorMessage).toContain(err.code);
            expect(t.errorMessage).toContain(err.message);
          }

          // An error result leaves the displayed timeline and remembered findings alone.
          expect(next.activeTimeline).toBe(running.activeTimeline);
          expect(next.lastFaultyFindings).toBe(running.lastFaultyFindings);
          expect(next.results).toBe(running.results);
          expect(next.variant).toBe(running.variant);
          expect(next.presetIndex).toBe(running.presetIndex);
        },
      ),
      { seed: 22, numRuns: 80 },
    );

    // Guard against a vacuous property: both error sources and several codes were exercised.
    expect(seen.real).toBeGreaterThan(0);
    expect(seen.synthetic).toBeGreaterThan(0);
    expect(seen.codes.size).toBeGreaterThan(2);
  });

  it('Property 22 (real engine rejection): an undeclared invariant tag from fuzzProgram surfaces UNKNOWN_TAG', () => {
    // **Validates: Requirements 14.10**
    const result = realFuzzErrorResult();
    const running = applySessionCommand(createInitialSessionState(PRESET_REGISTRY), PRESET_REGISTRY, {
      type: 'BEGIN_FUZZ',
      requestId: 'abcd1234',
      nowMs: 5,
    });
    const next = applySessionCommand(running, PRESET_REGISTRY, {
      type: 'FUZZ_RESULT',
      requestId: 'abcd1234',
      result,
      nowMs: 9,
    });
    expect(next.fuzzTelemetry.status).toBe('ERROR');
    expect(next.fuzzTelemetry.validationErrors).toEqual(result.errors);
    expect(next.fuzzTelemetry.errorMessage).toContain('ZZ_UNDECLARED');
    expect(next.fuzzTelemetry.errorMessage).toContain('UNKNOWN_TAG');
  });
});

describe('applySessionCommand FUZZ_RESULT telemetry fields', () => {
  /** A RUNNING session for `requestId` started at `startMs`, built through the real BEGIN_FUZZ. */
  function runningFrom(base: SessionState, requestId: string, startMs: number): SessionState {
    return applySessionCommand(base, PRESET_REGISTRY, { type: 'BEGIN_FUZZ', requestId, nowMs: startMs });
  }

  function activeProgramOf(state: SessionState): Program {
    const preset = PRESET_REGISTRY[state.presetIndex];
    if (preset === undefined) throw new RangeError('preset index out of range');
    return state.variant === 'FAULTY' ? preset.faulty : preset.fixed;
  }

  // Feature: instrument-ui, Property 24: Fuzz result stores the correct telemetry fields per outcome
  it('Property 24: VIOLATION stores seed, runs, initialLength, shrunkLength, elapsedMs; NO_VIOLATION_FOUND stores seed, runs, elapsedMs', () => {
    // **Validates: Requirements 15.2, 15.4**
    const seen = { violation: 0, noViolation: 0 };

    fc.assert(
      fc.property(
        sessionStateArb().chain((base) =>
          fc.record({
            base: fc.constant(base),
            requestId: fc.stringMatching(/^[0-9a-f]{8}$/),
            startMs: fc.nat(1_000_000),
            deltaMs: fc.nat(60_000),
            outcome: fc.constantFrom<'VIOLATION' | 'NO_VIOLATION_FOUND'>('VIOLATION', 'NO_VIOLATION_FOUND'),
            seed: fc.integer({ min: -2_147_483_648, max: 2_147_483_647 }),
            runs: fc.integer({ min: 1, max: 1_000 }),
            shrunkLength: fc.nat(15),
            extraLength: fc.nat(15),
            inputs: inputSequenceArbitrary(activeProgramOf(base), 0, 15),
          }),
        ),
        ({ base, requestId, startMs, deltaMs, outcome, seed, runs, shrunkLength, extraLength, inputs }) => {
          const running = runningFrom(base, requestId, startMs);
          const nowMs = startMs + deltaMs;
          const initialLength = shrunkLength + extraLength;

          const result: FuzzResult =
            outcome === 'VIOLATION'
              ? {
                  ok: true,
                  outcome,
                  seed,
                  runs,
                  initialLength,
                  shrunkLength,
                  trace: replayTrace(activeProgramOf(base), inputs),
                }
              : { ok: true, outcome, seed, runs };

          const next = applySessionCommand(running, PRESET_REGISTRY, {
            type: 'FUZZ_RESULT',
            requestId,
            result,
            nowMs,
          });
          const t = next.fuzzTelemetry;

          expect(t.seed).toBe(seed);
          expect(t.runs).toBe(runs);
          expect(t.elapsedMs).toBe(deltaMs);
          expect(t.requestId).toBe(requestId);
          expect(t.errorMessage).toBeUndefined();
          expect(t.validationErrors).toBeUndefined();

          if (outcome === 'VIOLATION') {
            seen.violation++;
            expect(t.status).toBe('VIOLATION_FOUND');
            expect(t.initialLength).toBe(initialLength);
            expect(t.shrunkLength).toBe(shrunkLength);
            expect(next.activeTimeline.source).toBe('FUZZ');
          } else {
            seen.noViolation++;
            expect(t.status).toBe('NO_VIOLATION_FOUND');
            expect(t.initialLength).toBeUndefined();
            expect(t.shrunkLength).toBeUndefined();
            // A clean fuzz run leaves the displayed timeline and remembered findings alone.
            expect(next.activeTimeline).toBe(running.activeTimeline);
            expect(next.lastFaultyFindings).toBe(running.lastFaultyFindings);
          }
        },
      ),
      { seed: 24, numRuns: 100 },
    );

    // Guard against a vacuous property: both outcomes were exercised.
    expect(seen.violation).toBeGreaterThan(0);
    expect(seen.noViolation).toBeGreaterThan(0);
  });

  it('Property 24 (real fuzzProgram results for every Preset and Variant): telemetry mirrors the engine result and the stored trace replays to a violation', () => {
    // **Validates: Requirements 15.2, 15.4**
    let violations = 0;
    let clean = 0;
    for (const [presetIndex, preset] of PRESET_REGISTRY.entries()) {
      for (const variant of ['FAULTY', 'FIXED'] as const) {
        const program = variant === 'FAULTY' ? preset.faulty : preset.fixed;
        const result = fuzzProgram(program, preset.invariant, {
          seed: FUZZ_SEED,
          runs: 50,
          maxLen: DEFAULT_FUZZ_MAX_LEN,
        });
        if (!result.ok) throw new Error('real presets must pass fuzz validation');

        const base: SessionState = { ...createInitialSessionState(PRESET_REGISTRY), presetIndex, variant };
        const running = runningFrom(base, 'req-24', 100);
        const next = applySessionCommand(running, PRESET_REGISTRY, {
          type: 'FUZZ_RESULT',
          requestId: 'req-24',
          result,
          nowMs: 137,
        });
        const t = next.fuzzTelemetry;
        expect(t.seed).toBe(result.seed);
        expect(t.runs).toBe(result.runs);
        expect(t.elapsedMs).toBe(37);

        if (result.outcome === 'VIOLATION') {
          violations++;
          expect(t.status).toBe('VIOLATION_FOUND');
          expect(t.initialLength).toBe(result.initialLength);
          expect(t.shrunkLength).toBe(result.shrunkLength);
          // Independent replay: the trace the session installed genuinely violates the invariant.
          const inputs = next.activeTimeline.steps.map((step) => step.input);
          const replayed = replayTrace(program, inputs);
          expect(replayed.some((step) => !evaluateInvariant(preset.invariant, step.state))).toBe(true);
        } else {
          clean++;
          expect(t.status).toBe('NO_VIOLATION_FOUND');
          expect(t.initialLength).toBeUndefined();
          expect(t.shrunkLength).toBeUndefined();
        }
      }
    }
    expect(violations).toBeGreaterThan(0);
    expect(clean).toBeGreaterThan(0);
  });
});

describe('applySessionCommand FUZZ_TICK elapsed time', () => {
  /** A fake Clock replaying `readings` in order; throws if read more often than scripted. */
  function scriptedClock(readings: readonly number[]): Clock {
    let next = 0;
    return {
      now(): number {
        const reading = readings[next];
        if (reading === undefined) throw new RangeError('scripted clock exhausted');
        next += 1;
        return reading;
      },
    };
  }

  // Feature: instrument-ui, Property 26: Elapsed fuzz time is two clock readings apart
  it('Property 26: after BEGIN_FUZZ and any FUZZ_TICK sequence, elapsedMs equals the latest reading minus the BEGIN_FUZZ reading', () => {
    // **Validates: Requirements 15.9**
    fc.assert(
      fc.property(
        sessionStateArb(),
        fc.stringMatching(/^[0-9a-f]{8}$/),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.array(fc.integer({ min: 0, max: 1_000_000 }), { minLength: 1, maxLength: 20 }),
        (base, requestId, startReading, tickReadings) => {
          const clock = scriptedClock([startReading, ...tickReadings]);
          let state = applySessionCommand(base, PRESET_REGISTRY, {
            type: 'BEGIN_FUZZ',
            requestId,
            nowMs: clock.now(),
          });
          expect(state.fuzzTelemetry.startedAtMs).toBe(startReading);

          for (const reading of tickReadings) {
            const previous = state;
            state = applySessionCommand(state, PRESET_REGISTRY, { type: 'FUZZ_TICK', nowMs: clock.now() });
            expect(state.fuzzTelemetry.status).toBe('RUNNING');
            expect(state.fuzzTelemetry.elapsedMs).toBe(reading - startReading);
            // A tick refreshes only elapsedMs; the start reading and everything else are kept.
            expect(state.fuzzTelemetry.startedAtMs).toBe(startReading);
            expect(state.fuzzTelemetry.requestId).toBe(requestId);
            expect(state.fuzzTelemetry.seed).toBe(previous.fuzzTelemetry.seed);
            expect(state.fuzzTelemetry.plannedRuns).toBe(previous.fuzzTelemetry.plannedRuns);
            expect(state.activeTimeline).toBe(previous.activeTimeline);
            expect(state.results).toBe(previous.results);
          }
          const last = tickReadings[tickReadings.length - 1];
          expect(state.fuzzTelemetry.elapsedMs).toBe((last ?? startReading) - startReading);
        },
      ),
      { seed: 26, numRuns: 100 },
    );
  });

  it('Property 26 (not RUNNING): a tick leaves telemetry unchanged', () => {
    // **Validates: Requirements 15.9**
    fc.assert(
      fc.property(sessionStateArb(), fc.nat(1_000_000), (base, nowMs) => {
        const next = applySessionCommand(base, PRESET_REGISTRY, { type: 'FUZZ_TICK', nowMs });
        if (base.fuzzTelemetry.status !== 'RUNNING') {
          expect(next.fuzzTelemetry).toEqual(base.fuzzTelemetry);
        }
      }),
      { seed: 26, numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// SessionController wiring (task 11.2)
// ---------------------------------------------------------------------------

/** A clock the test moves by hand; `now()` never reads wall time. */
class ManualClock implements Clock {
  constructor(public time = 1000) {}
  now(): number {
    return this.time;
  }
}

/** One `post` call recorded by `FakeFuzzPort`. */
interface PostedRequest {
  readonly request: FuzzRequestEnvelope;
  readonly handlers: FuzzPortHandlers;
}

/** A `FuzzPort` that records posts and cancels; it never answers on its own. */
class FakeFuzzPort implements FuzzPort {
  readonly posts: PostedRequest[] = [];
  cancels = 0;
  /** When set, `post` throws it instead of recording. */
  failWith: Error | undefined;

  post(request: FuzzRequestEnvelope, handlers: FuzzPortHandlers): void {
    if (this.failWith !== undefined) throw this.failWith;
    this.posts.push({ request, handlers });
  }

  cancel(): void {
    this.cancels += 1;
  }

  last(): PostedRequest {
    const posted = this.posts[this.posts.length - 1];
    if (posted === undefined) throw new Error('no request was posted');
    return posted;
  }
}

/**
 * `elapsedMs` of a receipt is wall-clock time, so it differs between two otherwise identical
 * BFS runs. Everything else in the state is deterministic and compared as is.
 */
function withoutWallClock(state: SessionState): unknown {
  return {
    ...state,
    results: [...state.results.entries()].map(([key, stored]) => {
      const { elapsedMs: _elapsed, ...receipt } = stored.receipt;
      void _elapsed;
      return [key, { ...stored, receipt }];
    }),
  };
}

function realFuzzResponse(request: FuzzRequestEnvelope): FuzzResult | FuzzErrorResult {
  return fuzzProgram(request.program, request.invariant, request.config);
}

function presetIdAt(index: number): string {
  const preset = PRESET_REGISTRY[index];
  if (preset === undefined) throw new RangeError(`no preset at index ${index}`);
  return preset.meta.id;
}

describe('SessionController wiring', () => {
  // Requirement 19.1
  it('starts in the initial session state and exposes the same reference until a dispatch', () => {
    // **Validates: Requirements 19.1**
    const controller = new SessionController(PRESET_REGISTRY);
    expect(controller.getState()).toEqual(createInitialSessionState(PRESET_REGISTRY));
    expect(controller.getState()).toBe(controller.getState());
  });

  it('throws a RangeError for an empty registry', () => {
    // **Validates: Requirements 19.1**
    expect(() => new SessionController([])).toThrow(RangeError);
  });

  it('notifies subscribers once per dispatch, in subscription order, with the new state', () => {
    // **Validates: Requirements 19.1**
    const controller = new SessionController(PRESET_REGISTRY);
    const calls: string[] = [];
    const seen: SessionState[] = [];
    controller.subscribe((state) => {
      calls.push('first');
      seen.push(state);
    });
    controller.subscribe(() => calls.push('second'));

    expect(calls).toEqual([]); // subscribing alone does not notify

    controller.dispatch({ type: 'TOGGLE_FIX' });

    expect(calls).toEqual(['first', 'second']);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(controller.getState());
    // The subscriber sees the post-dispatch state, not the one before.
    expect(seen[0]?.variant).toBe('FIXED');
  });

  it('notifies subscribers after a no-op command, with an unchanged state', () => {
    // **Validates: Requirements 19.1**
    const controller = new SessionController(PRESET_REGISTRY);
    const before = controller.getState();
    const seen: SessionState[] = [];
    controller.subscribe((state) => seen.push(state));

    controller.dispatch({ type: 'SELECT_PRESET', presetId: 'no-such-preset' });

    expect(controller.getState()).toBe(before);
    expect(seen).toEqual([before]);
  });

  it('stops notifying a subscriber after it unsubscribes, and leaves the others subscribed', () => {
    // **Validates: Requirements 19.1**
    const controller = new SessionController(PRESET_REGISTRY);
    let removedCalls = 0;
    let keptCalls = 0;
    const unsubscribe = controller.subscribe(() => {
      removedCalls += 1;
    });
    controller.subscribe(() => {
      keptCalls += 1;
    });

    controller.dispatch({ type: 'TOGGLE_FIX' });
    unsubscribe();
    unsubscribe(); // idempotent
    controller.dispatch({ type: 'TOGGLE_FIX' });

    expect(removedCalls).toBe(1);
    expect(keptCalls).toBe(2);
  });

  it('treats subscribing the same function twice as two independent subscriptions', () => {
    // **Validates: Requirements 19.1**
    const controller = new SessionController(PRESET_REGISTRY);
    let calls = 0;
    const listener = (): void => {
      calls += 1;
    };
    const unsubscribeFirst = controller.subscribe(listener);
    controller.subscribe(listener);

    controller.dispatch({ type: 'TOGGLE_FIX' });
    expect(calls).toBe(2);

    unsubscribeFirst();
    controller.dispatch({ type: 'TOGGLE_FIX' });
    expect(calls).toBe(3);
  });

  it('calls every subscriber even when one throws, then rethrows the first failure', () => {
    // **Validates: Requirements 19.1**
    const controller = new SessionController(PRESET_REGISTRY);
    let laterCalls = 0;
    controller.subscribe(() => {
      throw new Error('listener boom');
    });
    controller.subscribe(() => {
      laterCalls += 1;
    });

    expect(() => controller.dispatch({ type: 'TOGGLE_FIX' })).toThrow('listener boom');
    expect(laterCalls).toBe(1);
    // The state change itself was not lost.
    expect(controller.getState().variant).toBe('FIXED');
  });

  it('dispatch results equal calling applySessionCommand directly, command by command', () => {
    // **Validates: Requirements 19.1**
    const second = presetIdAt(1);
    const commands: SessionCommand[] = [
      { type: 'RUN_VERIFY' },
      { type: 'TOGGLE_FIX' },
      { type: 'RUN_VERIFY' },
      { type: 'TOGGLE_FIX' },
      { type: 'SELECT_PRESET', presetId: second },
      { type: 'SELECT_PRESET', presetId: 'no-such-preset' },
      { type: 'TOGGLE_FIX' },
      { type: 'BEGIN_FUZZ', requestId: 'r1', nowMs: 100 },
      { type: 'FUZZ_TICK', nowMs: 130 },
      { type: 'FUZZ_FAILURE', requestId: 'r1', message: 'boom' },
      { type: 'FUZZ_FAILURE', requestId: 'stale', message: 'ignored' },
    ];

    const controller = new SessionController(PRESET_REGISTRY);
    let reference = createInitialSessionState(PRESET_REGISTRY);
    const notified: SessionState[] = [];
    controller.subscribe((state) => notified.push(state));

    for (const command of commands) {
      reference = applySessionCommand(reference, PRESET_REGISTRY, command);
      controller.dispatch(command);
      expect(withoutWallClock(controller.getState())).toEqual(withoutWallClock(reference));
    }

    expect(notified).toHaveLength(commands.length);
    // The sequence really exercised verify, replay and fuzz paths.
    expect(controller.getState().results.size).toBeGreaterThan(0);
    expect(controller.getState().fuzzTelemetry.status).toBe('ERROR');
  });

  it('buildFuzzRequest equals the module-level builder for the current state', () => {
    // **Validates: Requirements 19.1**
    const controller = new SessionController(PRESET_REGISTRY);
    expect(controller.buildFuzzRequest('x')).toEqual(
      buildFuzzRequest(controller.getState(), PRESET_REGISTRY, 'x'),
    );

    controller.dispatch({ type: 'TOGGLE_FIX' });
    const request = controller.buildFuzzRequest('y');
    const preset = PRESET_REGISTRY[0];
    if (preset === undefined) throw new RangeError('registry is empty');
    expect(request.program).toBe(preset.fixed);
    expect(request.invariant).toBe(preset.invariant);
    expect(request.config).toEqual({
      seed: FUZZ_SEED,
      runs: DEFAULT_FUZZ_RUNS,
      maxLen: DEFAULT_FUZZ_MAX_LEN,
    });
  });
});

describe('SessionController fuzz wiring', () => {
  function setup(): {
    readonly controller: SessionController;
    readonly port: FakeFuzzPort;
    readonly clock: ManualClock;
  } {
    const port = new FakeFuzzPort();
    const clock = new ManualClock(1000);
    const controller = new SessionController(PRESET_REGISTRY, { clock, fuzzPort: port });
    return { controller, port, clock };
  }

  it('requestFuzz begins a RUNNING run and posts the protocol request for the displayed circuit', () => {
    // **Validates: Requirements 19.1**
    const { controller, port, clock } = setup();
    const seen: FuzzStatus[] = [];
    controller.subscribe((state) => seen.push(state.fuzzTelemetry.status));

    const requestId = controller.requestFuzz();

    expect(requestId).toBe('fuzz-1');
    const telemetry = controller.getState().fuzzTelemetry;
    expect(telemetry.status).toBe('RUNNING');
    expect(telemetry.requestId).toBe('fuzz-1');
    expect(telemetry.startedAtMs).toBe(clock.now());
    expect(seen).toEqual(['RUNNING']);

    expect(port.posts).toHaveLength(1);
    expect(port.last().request).toEqual({
      type: 'request',
      requestId: 'fuzz-1',
      ...controller.buildFuzzRequest('fuzz-1'),
    });
    expect(port.cancels).toBe(0);
  });

  it('requestFuzz posts the FIXED program after TOGGLE_FIX', () => {
    // **Validates: Requirements 19.1**
    const { controller, port } = setup();
    controller.dispatch({ type: 'TOGGLE_FIX' });

    controller.requestFuzz();

    const preset = PRESET_REGISTRY[0];
    if (preset === undefined) throw new RangeError('registry is empty');
    expect(port.last().request.program).toBe(preset.fixed);
  });

  it('requestFuzz returns undefined and changes nothing while a run is in progress', () => {
    // **Validates: Requirements 19.1**
    const { controller, port } = setup();
    controller.requestFuzz();
    const before = controller.getState();
    let notifications = 0;
    controller.subscribe(() => {
      notifications += 1;
    });

    expect(controller.requestFuzz()).toBeUndefined();

    expect(controller.getState()).toBe(before);
    expect(port.posts).toHaveLength(1);
    expect(notifications).toBe(0);
  });

  it('requestFuzz without a port returns undefined and leaves the state and subscribers alone', () => {
    // **Validates: Requirements 19.1**
    const controller = new SessionController(PRESET_REGISTRY, { clock: new ManualClock() });
    const before = controller.getState();
    let notifications = 0;
    controller.subscribe(() => {
      notifications += 1;
    });

    expect(controller.requestFuzz()).toBeUndefined();

    expect(controller.getState()).toBe(before);
    expect(notifications).toBe(0);
  });

  it('numbers requests fuzz-1, fuzz-2, ... across finished runs', () => {
    // **Validates: Requirements 19.1**
    const { controller, port } = setup();

    expect(controller.requestFuzz()).toBe('fuzz-1');
    port.last().handlers.onFailure('fuzz-1', 'first run failed');
    expect(controller.getState().fuzzTelemetry.status).toBe('ERROR');

    expect(controller.requestFuzz()).toBe('fuzz-2');
    expect(port.last().request.requestId).toBe('fuzz-2');
    expect(controller.getState().fuzzTelemetry.status).toBe('RUNNING');
    expect(controller.getState().fuzzTelemetry.requestId).toBe('fuzz-2');
  });

  it('a port result becomes FUZZ_RESULT with elapsed time taken from the Clock', () => {
    // **Validates: Requirements 19.1**
    const { controller, port, clock } = setup();
    controller.requestFuzz();
    const running = controller.getState();
    const { request, handlers } = port.last();
    const result = realFuzzResponse(request);

    clock.time = 1042;
    handlers.onResult('fuzz-1', result);

    const expected = applySessionCommand(running, PRESET_REGISTRY, {
      type: 'FUZZ_RESULT',
      requestId: 'fuzz-1',
      result,
      nowMs: 1042,
    });
    expect(controller.getState()).toEqual(expected);
    expect(controller.getState().fuzzTelemetry.status).not.toBe('RUNNING');
    expect(controller.getState().fuzzTelemetry.elapsedMs).toBe(42);
    expect(controller.getState().fuzzTelemetry.seed).toBe(FUZZ_SEED);
  });

  it('a port failure becomes FUZZ_FAILURE: status ERROR carrying the message', () => {
    // **Validates: Requirements 19.1**
    const { controller, port } = setup();
    controller.requestFuzz();

    port.last().handlers.onFailure('fuzz-1', 'worker crashed');

    const telemetry = controller.getState().fuzzTelemetry;
    expect(telemetry.status).toBe('ERROR');
    expect(telemetry.errorMessage).toBe('worker crashed');
  });

  it('a port that throws while posting turns the run into an ERROR with its message', () => {
    // **Validates: Requirements 19.1**
    const { controller, port } = setup();
    port.failWith = new Error('no worker available');

    expect(controller.requestFuzz()).toBe('fuzz-1');

    const telemetry = controller.getState().fuzzTelemetry;
    expect(telemetry.status).toBe('ERROR');
    expect(telemetry.errorMessage).toBe('no worker available');
    expect(port.posts).toHaveLength(0);
    // The failed run no longer blocks a new one.
    port.failWith = undefined;
    expect(controller.requestFuzz()).toBe('fuzz-2');
    expect(controller.getState().fuzzTelemetry.status).toBe('RUNNING');
  });

  it('tick refreshes elapsedMs of a RUNNING run from the Clock and notifies', () => {
    // **Validates: Requirements 19.1**
    const { controller, clock } = setup();
    controller.requestFuzz();
    let notifications = 0;
    controller.subscribe(() => {
      notifications += 1;
    });

    clock.time = 1250;
    controller.tick();

    expect(controller.getState().fuzzTelemetry.elapsedMs).toBe(250);
    expect(controller.getState().fuzzTelemetry.status).toBe('RUNNING');
    expect(notifications).toBe(1);
  });

  it('tick does nothing when no run is RUNNING', () => {
    // **Validates: Requirements 19.1**
    const { controller, clock } = setup();
    const before = controller.getState();
    let notifications = 0;
    controller.subscribe(() => {
      notifications += 1;
    });

    clock.time = 5000;
    controller.tick();

    expect(controller.getState()).toBe(before);
    expect(notifications).toBe(0);
  });

  describe('cancels the fuzz port', () => {
    const switches: ReadonlyArray<{ readonly name: string; readonly command: () => SessionCommand }> = [
      { name: 'SELECT_PRESET', command: () => ({ type: 'SELECT_PRESET', presetId: presetIdAt(1) }) },
      { name: 'TOGGLE_FIX', command: () => ({ type: 'TOGGLE_FIX' }) },
    ];

    for (const { name, command } of switches) {
      it(`on ${name} while RUNNING, and a late response for the old run is discarded`, () => {
        // **Validates: Requirements 19.1**
        const { controller, port } = setup();
        controller.requestFuzz();
        const { request, handlers } = port.last();
        expect(port.cancels).toBe(0);

        controller.dispatch(command());

        expect(port.cancels).toBe(1);
        expect(controller.getState().fuzzTelemetry.status).toBe('IDLE');
        expect(controller.getState().fuzzTelemetry.requestId).toBeUndefined();

        const afterSwitch = controller.getState();
        handlers.onResult('fuzz-1', realFuzzResponse(request));
        handlers.onFailure('fuzz-1', 'late failure');
        expect(withoutWallClock(controller.getState())).toEqual(withoutWallClock(afterSwitch));
        expect(controller.getState().fuzzTelemetry.status).toBe('IDLE');
      });

      it(`does not on ${name} when no run is RUNNING`, () => {
        // **Validates: Requirements 19.1**
        const { controller, port } = setup();

        controller.dispatch(command());

        expect(port.cancels).toBe(0);
      });
    }

    it('not for commands that leave the RUNNING run in place', () => {
      // **Validates: Requirements 19.1**
      const { controller, port } = setup();
      controller.requestFuzz();

      controller.dispatch({ type: 'SELECT_PRESET', presetId: 'no-such-preset' });
      controller.dispatch({ type: 'RUN_VERIFY' });
      controller.tick();

      expect(port.cancels).toBe(0);
      expect(controller.getState().fuzzTelemetry.status).toBe('RUNNING');
    });

    it('not when the run already finished, and not twice for one run', () => {
      // **Validates: Requirements 19.1**
      const { controller, port } = setup();
      controller.requestFuzz();
      port.last().handlers.onFailure('fuzz-1', 'done');
      controller.dispatch({ type: 'TOGGLE_FIX' });
      expect(port.cancels).toBe(0);

      controller.requestFuzz();
      controller.dispatch({ type: 'TOGGLE_FIX' });
      controller.dispatch({ type: 'TOGGLE_FIX' });
      expect(port.cancels).toBe(1);
    });

    it('does not fail when the controller has no port', () => {
      // **Validates: Requirements 19.1**
      const controller = new SessionController(PRESET_REGISTRY, { clock: new ManualClock() });
      controller.dispatch({ type: 'BEGIN_FUZZ', requestId: 'r', nowMs: 0 });

      expect(() => controller.dispatch({ type: 'TOGGLE_FIX' })).not.toThrow();
      expect(controller.getState().fuzzTelemetry.status).toBe('IDLE');
    });
  });
});
