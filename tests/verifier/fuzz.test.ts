import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stepScanCycle } from '../../src/plc/scan';
import { createInitialState } from '../../src/plc/state';
import type { ContactKind, OutputInstruction, Program, Rung } from '../../src/plc/types';
import { invariantArbitrary, validProgramArbitrary } from '../arbitraries';
import {
  DEFAULT_FUZZ_MAX_LEN,
  DEFAULT_FUZZ_RUNS,
  fuzzProgram,
  type FuzzErrorResult,
  type FuzzResult,
} from '../../src/verifier/fuzz';
import { evaluateInvariant, type Invariant } from '../../src/verifier/invariant';
import { verifyProgramBFS } from '../../src/verifier/bfs';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tagRef = (name: string): Invariant => ({ node: 'ref', ref: { sort: 'tag', name } });
const timerDone = (name: string): Invariant => ({ node: 'ref', ref: { sort: 'timer', name, status: 'DN' } });
const not = (operand: Invariant): Invariant => ({ node: 'not', operand });

function rung(id: string, contacts: readonly [ContactKind, string][], outputs: readonly OutputInstruction[]): Rung {
  return {
    id,
    network: {
      path: {
        elements: contacts.map(([kind, name]) => ({
          type: 'contact' as const,
          contact: { kind, ref: { sort: 'tag' as const, name } },
        })),
      },
    },
    outputs,
  };
}

/** Motor follows Start. */
const followerProgram: Program = {
  inputs: ['Start'],
  bits: ['Motor'],
  timers: [],
  rungs: [rung('motor', [['XIC', 'Start']], [{ op: 'OTE', target: 'Motor' }])],
};

/** A TON driven by Start; DN needs `preset` consecutive scans with Start = 1. */
function timerProgram(preset: number): Program {
  return {
    inputs: ['Start'],
    bits: [],
    timers: [{ name: 'T1', preset }],
    rungs: [rung('timer', [['XIC', 'Start']], [{ op: 'TON', timer: 'T1' }])],
  };
}

/** Always TRUE. */
const tautology: Invariant = { node: 'or', operands: [tagRef('Start'), not(tagRef('Start'))] };

function expectOk(result: FuzzResult | FuzzErrorResult): FuzzResult {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('expected ok result');
  return result;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('fuzzProgram defaults (Req 12.2)', () => {
  it('uses 200 runs and maxLen 15 when the config omits them', () => {
    expect(DEFAULT_FUZZ_RUNS).toBe(200);
    expect(DEFAULT_FUZZ_MAX_LEN).toBe(15);

    const safe = expectOk(fuzzProgram(followerProgram, tautology, { seed: 7 }));
    expect(safe.runs).toBe(200);

    // Omitting runs/maxLen matches passing the defaults explicitly, for safe and violating cases.
    const violating = not(tagRef('Motor'));
    expect(fuzzProgram(followerProgram, violating, { seed: 7 })).toEqual(
      fuzzProgram(followerProgram, violating, { seed: 7, runs: 200, maxLen: 15 }),
    );
    expect(fuzzProgram(timerProgram(3), not(timerDone('T1')), { seed: 7 })).toEqual(
      fuzzProgram(timerProgram(3), not(timerDone('T1')), { seed: 7, runs: 200, maxLen: 15 }),
    );
  });

  it('never generates sequences longer than maxLen', () => {
    // DN needs 16 consecutive scans, which the default maxLen of 15 cannot reach.
    const beyond = expectOk(fuzzProgram(timerProgram(16), not(timerDone('T1')), { seed: 1 }));
    expect(beyond.outcome).toBe('NO_VIOLATION_FOUND');

    // DN needs 2 scans; maxLen 1 cannot reach it.
    const capped = expectOk(fuzzProgram(timerProgram(2), not(timerDone('T1')), { seed: 1, maxLen: 1 }));
    expect(capped.outcome).toBe('NO_VIOLATION_FOUND');
  });

  it('honors an explicit runs override', () => {
    const result = expectOk(fuzzProgram(followerProgram, tautology, { seed: 3, runs: 17 }));
    expect(result.runs).toBe(17);
  });

  it('rejects out-of-range config values with a RangeError', () => {
    expect(() => fuzzProgram(followerProgram, tautology, { seed: 1.5 })).toThrow(RangeError);
    expect(() => fuzzProgram(followerProgram, tautology, { seed: 1, runs: 0 })).toThrow(RangeError);
    expect(() => fuzzProgram(followerProgram, tautology, { seed: 1, maxLen: 0 })).toThrow(RangeError);
    expect(() => fuzzProgram(followerProgram, tautology, { seed: 1, maxLen: 2.5 })).toThrow(RangeError);
  });
});

describe('fuzzProgram outcomes', () => {
  it('reports NO_VIOLATION_FOUND with the seed and run count for a safe Program (Req 12.5)', () => {
    const result = expectOk(fuzzProgram(followerProgram, tautology, { seed: 42 }));
    expect(result).toEqual({ ok: true, outcome: 'NO_VIOLATION_FOUND', seed: 42, runs: 200 });
    expect(result.initialLength).toBeUndefined();
    expect(result.shrunkLength).toBeUndefined();
    expect(result.trace).toBeUndefined();
  });

  it('finds a one-scan violation and returns a shrunk, replayable trace', () => {
    const invariant = not(tagRef('Motor'));
    const result = expectOk(fuzzProgram(followerProgram, invariant, { seed: 42 }));
    expect(result.outcome).toBe('VIOLATION');
    expect(result.seed).toBe(42);
    expect(result.runs).toBeGreaterThanOrEqual(1);
    // The first failing case may start with Start = 0, so it can violate later than scan 1.
    expect(result.initialLength).toBeGreaterThanOrEqual(1);
    expect(result.shrunkLength).toBe(1);

    const trace = result.trace ?? [];
    expect(trace).toHaveLength(1);
    expect(trace[0]?.input).toEqual({ Start: 1 });
    const final = trace[trace.length - 1]?.state;
    expect(final).toBeDefined();
    if (final !== undefined) expect(evaluateInvariant(invariant, final)).toBe(false);
  });

  it('shrinks a multi-scan timer violation to the minimal length', () => {
    const invariant = not(timerDone('T1'));
    const result = expectOk(fuzzProgram(timerProgram(3), invariant, { seed: 42 }));
    expect(result.outcome).toBe('VIOLATION');
    expect(result.shrunkLength).toBe(3);
    expect(result.initialLength).toBeGreaterThanOrEqual(3);

    const trace = result.trace ?? [];
    expect(trace.map((step) => step.input)).toEqual([{ Start: 1 }, { Start: 1 }, { Start: 1 }]);
    // Earlier steps hold; only the final step violates.
    trace.slice(0, -1).forEach((step) => expect(evaluateInvariant(invariant, step.state)).toBe(true));
    const final = trace[trace.length - 1]?.state;
    if (final !== undefined) expect(evaluateInvariant(invariant, final)).toBe(false);
  });

  it('reports a violation of the initial state with zero runs and an empty trace', () => {
    const result = expectOk(fuzzProgram(followerProgram, tagRef('Motor'), { seed: 5 }));
    expect(result).toEqual({
      ok: true,
      outcome: 'VIOLATION',
      seed: 5,
      runs: 0,
      initialLength: 0,
      shrunkLength: 0,
      trace: [],
    });
  });
});

describe('fuzzProgram input validation (Req 12.9)', () => {
  it('returns { ok: false } for an invalid Program', () => {
    const invalid: Program = {
      ...followerProgram,
      rungs: [rung('bad', [['XIC', 'Start']], [{ op: 'OTE', target: 'Start' }])],
    };
    const result = fuzzProgram(invalid, tautology, { seed: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.code)).toContain('WRITE_TO_READONLY');
  });

  it('returns { ok: false } for an Invariant naming an undeclared tag', () => {
    const result = fuzzProgram(followerProgram, tagRef('Ghost'), { seed: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.code).toBe('UNKNOWN_TAG');
      expect(result.errors[0]?.message).toContain('Ghost');
    }
  });

  it('reports validation errors before checking the config', () => {
    // An invalid config would throw; validation failure must short-circuit first.
    const result = fuzzProgram(followerProgram, tagRef('Ghost'), { seed: 1, runs: 0 });
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Property 45: shrink monotonicity
// ---------------------------------------------------------------------------

/**
 * Small Programs with an Invariant that holds on the initial state (negated when it does not),
 * so every VIOLATION needs at least one scan and the shrinker has something to work on.
 * Initially violated Invariants are covered by the unit test above.
 */
const fuzzCaseArbitrary: fc.Arbitrary<{
  readonly program: Program;
  readonly invariant: Invariant;
  readonly seed: number;
}> = validProgramArbitrary({ maxInputs: 3, maxBits: 3, maxTimers: 1, maxPreset: 3, maxRungs: 4, maxBranchDepth: 1 })
  .chain((program) =>
    fc.tuple(fc.constant(program), invariantArbitrary(program, { maxDepth: 2 }), fc.integer({ min: 0, max: 0x7fff_ffff })),
  )
  .map(([program, inv, seed]) => {
    const flip = !evaluateInvariant(inv, createInitialState(program));
    return { program, invariant: flip ? not(inv) : inv, seed };
  });

describe('fuzzProgram shrinking properties', () => {
  // Feature: plc-verifier, Property 45: For all Fuzz_Results with outcome VIOLATION, the shrunk
  // counterexample length is less than or equal to the initial counterexample length, and the
  // returned trace is truncated at the first violating Scan_Cycle.
  it('Property 45: shrunkLength <= initialLength and the trace ends at the first violation', () => {
    /** **Validates: Requirements 12.3, 12.4, 12.6** */
    let cases = 0;
    let violations = 0;
    let reduced = 0;
    fc.assert(
      fc.property(fuzzCaseArbitrary, ({ program, invariant, seed }) => {
        cases++;
        const result = expectOk(fuzzProgram(program, invariant, { seed, runs: 30, maxLen: 8 }));
        if (result.outcome === 'NO_VIOLATION_FOUND') {
          expect(result.initialLength).toBeUndefined();
          expect(result.shrunkLength).toBeUndefined();
          expect(result.trace).toBeUndefined();
          return;
        }
        violations++;
        const initialLength = result.initialLength ?? -1;
        const shrunkLength = result.shrunkLength ?? -1;
        const trace = result.trace ?? [];

        // Monotonicity (Req 12.6), within the generated length range.
        expect(shrunkLength).toBeGreaterThanOrEqual(1);
        expect(shrunkLength).toBeLessThanOrEqual(initialLength);
        expect(initialLength).toBeLessThanOrEqual(8);
        if (shrunkLength < initialLength) reduced++;

        // The trace is the shrunk case (Req 12.4).
        expect(trace).toHaveLength(shrunkLength);

        // Independent replay through stepScanCycle: every recorded step matches the reference
        // evaluator, the Invariant holds before the last step, and fails at the last step.
        let state = createInitialState(program);
        trace.forEach((step, i) => {
          const scanned = stepScanCycle(program, state, step.input);
          expect(step.state).toEqual(scanned.nextState);
          expect(step.snapshot).toEqual(scanned.snapshot);
          state = scanned.nextState;
          expect(evaluateInvariant(invariant, state)).toBe(i < trace.length - 1);
        });
      }),
      { numRuns: 120, seed: 0x5eed_0045 },
    );
    expect(cases).toBeGreaterThanOrEqual(120);
    // Enough cases must exercise the shrinker, and some must actually shorten the case.
    expect(violations).toBeGreaterThanOrEqual(cases * 0.25);
    expect(reduced).toBeGreaterThanOrEqual(5);
  });
});

// ---------------------------------------------------------------------------
// Property 46: fuzzer never beats the BFS minimum
// ---------------------------------------------------------------------------

describe('fuzzProgram vs. BFS minimality', () => {
  // Feature: plc-verifier, Property 46: For all Programs and Invariants that yield both a Fuzzer
  // VIOLATION and a BFS VIOLATION, the shrunk counterexample length is greater than or equal to
  // the BFS Counterexample_Trace length.
  it('Property 46: shrunkLength >= BFS counterexample length', () => {
    /** **Validates: Requirements 12.7** */
    const maxLen = 8;
    // maxDepth covers every fuzzer sequence length, and maxStates exceeds the state space of the
    // generated Programs (at most 3 bits and 1 timer with preset <= 3), so BFS explores every
    // state reachable within maxLen scans and cannot miss a shorter violation.
    const bounds = { maxDepth: maxLen, maxStates: 10_000 };
    let both = 0;
    fc.assert(
      fc.property(fuzzCaseArbitrary, ({ program, invariant, seed }) => {
        const fuzz = expectOk(fuzzProgram(program, invariant, { seed, runs: 30, maxLen }));
        if (fuzz.outcome !== 'VIOLATION') return;

        const bfs = verifyProgramBFS(program, invariant, bounds);
        expect(bfs.ok).toBe(true);
        if (!bfs.ok) return;
        // A fuzzer violation within maxLen scans is reachable within maxDepth, so BFS must find one.
        expect(bfs.receipt.verdict).toBe('VIOLATION');
        both++;

        const bfsLength = bfs.trace.length;
        expect(bfs.receipt.counterexampleLength).toBe(bfsLength);
        expect(fuzz.shrunkLength ?? -1).toBeGreaterThanOrEqual(bfsLength);

        // Replay the BFS trace through the reference evaluator to confirm it is a real violation.
        let state = createInitialState(program);
        bfs.trace.forEach((step) => {
          state = stepScanCycle(program, state, step.input).nextState;
        });
        expect(evaluateInvariant(invariant, state)).toBe(false);
      }),
      { numRuns: 120, seed: 0x5eed_0046 },
    );
    expect(both).toBeGreaterThanOrEqual(30);
  });
});

// ---------------------------------------------------------------------------
// Property 47: fuzzer determinism
// ---------------------------------------------------------------------------

describe('fuzzProgram determinism', () => {
  // Feature: plc-verifier, Property 47: For all Programs, Invariants, and seeds, two calls to
  // fuzzProgram with identical arguments produce deep-equal Fuzz_Results.
  it('Property 47: identical Program, Invariant, and seed yield deep-equal Fuzz_Results', () => {
    /** **Validates: Requirements 12.1, 12.8** */
    let cases = 0;
    let violations = 0;
    fc.assert(
      fc.property(fuzzCaseArbitrary, ({ program, invariant, seed }) => {
        cases++;
        const config = { seed, runs: 30, maxLen: 8 };
        const first = fuzzProgram(program, invariant, config);
        const second = fuzzProgram(program, invariant, config);
        // Fresh deep copies defeat any per-Program WeakMap cache (validation, digest, kernel),
        // so equality must come from the computation itself, not a shared cached object.
        const programCopy = structuredClone(program);
        const invariantCopy = structuredClone(invariant);
        expect(programCopy).not.toBe(program);
        const third = fuzzProgram(programCopy, invariantCopy, { ...config });

        expect(second).toEqual(first);
        expect(third).toEqual(first);

        const result = expectOk(first);
        expect(result.seed).toBe(seed);
        if (result.outcome === 'VIOLATION') violations++;
      }),
      { numRuns: 120, seed: 0x5eed_0047 },
    );
    expect(cases).toBeGreaterThanOrEqual(120);
    // Determinism must be exercised on the shrinking path, not only on NO_VIOLATION_FOUND.
    expect(violations).toBeGreaterThanOrEqual(30);
  });
});
