import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stepScanCycle } from '../../src/plc/scan';
import { createInitialState } from '../../src/plc/state';
import type { InputVector, PlcState, Program } from '../../src/plc/types';
import { verifyProgramBFS } from '../../src/verifier/bfs';
import { fuzzProgram } from '../../src/verifier/fuzz';
import { evaluateInvariant } from '../../src/verifier/invariant';
import { replayTrace, type CounterexampleTrace } from '../../src/verifier/replay';
import { invariantArbitrary, validProgramArbitrary } from '../arbitraries';

/**
 * Seal-in motor starter with a run timer:
 *   rung `seal_in`: (XIC Start OR XIC Motor) AND XIO Stop -> OTE Motor
 *   rung `run_timer`: XIC Motor -> TON RunT (preset 2)
 */
const sealInProgram: Program = {
  inputs: ['Start', 'Stop'],
  bits: ['Motor'],
  timers: [{ name: 'RunT', preset: 2 }],
  rungs: [
    {
      id: 'seal_in',
      network: {
        path: {
          elements: [
            {
              type: 'branch',
              branch: {
                paths: [
                  { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Start' } } }] },
                  { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Motor' } } }] },
                ],
              },
            },
            { type: 'contact', contact: { kind: 'XIO', ref: { sort: 'tag', name: 'Stop' } } },
          ],
        },
      },
      outputs: [{ op: 'OTE', target: 'Motor' }],
    },
    {
      id: 'run_timer',
      network: {
        path: { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Motor' } } }] },
      },
      outputs: [{ op: 'TON', timer: 'RunT' }],
    },
  ],
};

/** Press Start, release it (seal-in holds), hold, then press Stop. */
const inputs: readonly InputVector[] = [
  { Start: 1, Stop: 0 },
  { Start: 0, Stop: 0 },
  { Start: 0, Stop: 0 },
  { Start: 0, Stop: 1 },
];

describe('replayTrace (examples, Req 9.1)', () => {
  it('matches manual stepScanCycle calls from the initial state, step by step', () => {
    const trace = replayTrace(sealInProgram, inputs);

    let state: PlcState = createInitialState(sealInProgram);
    expect(trace).toHaveLength(inputs.length);
    inputs.forEach((input, i) => {
      const expected = stepScanCycle(sealInProgram, state, input);
      const step = trace[i];
      expect(step).toBeDefined();
      expect(step?.input).toEqual(input);
      expect(step?.state).toEqual(expected.nextState);
      expect(step?.snapshot).toEqual(expected.snapshot);
      state = expected.nextState;
    });
  });

  it('produces the expected concrete seal-in and timer values', () => {
    const trace = replayTrace(sealInProgram, inputs);
    const motor = trace.map((s) => s.state.bits['Motor']);
    const acc = trace.map((s) => s.state.timers['RunT']?.acc);
    const dn = trace.map((s) => s.state.timers['RunT']?.DN);
    const scans = trace.map((s) => s.state.scan);

    expect(motor).toEqual([1, 1, 1, 0]);
    expect(acc).toEqual([1, 2, 2, 0]);
    expect(dn).toEqual([0, 1, 1, 0]);
    expect(scans).toEqual([1, 2, 3, 4]);
    expect(trace.map((s) => s.snapshot.scan)).toEqual(scans);
  });

  it('returns an empty trace for an empty input sequence', () => {
    expect(replayTrace(sealInProgram, [])).toEqual([]);
  });

  it('propagates the stepScanCycle error for a malformed Input_Vector', () => {
    expect(() => replayTrace(sealInProgram, [{ Start: 1 }])).toThrow(/Stop/);
  });
});

// ---------------------------------------------------------------------------
// Property 37 (BFS traces)
// ---------------------------------------------------------------------------

describe('BFS counterexample traces (property)', () => {
  /**
   * Feature: plc-verifier, Property 37: For all Counterexample_Traces returned by the
   * Model_Checker, every PLC_State before the final step satisfies the Invariant.
   *
   * **Validates: Requirements 9.4**
   *
   * The trace is replayed independently through `stepScanCycle` and each step is compared to
   * the BFS trace. The initial PLC_State counts as "before" step 0, so it must satisfy the
   * Invariant whenever the trace is non-empty. An empty trace means the initial state itself
   * violates the Invariant (depth-0 violation), and that case is asserted explicitly.
   */
  it('Property 37: every state before the final step satisfies the Invariant', () => {
    let violations = 0;
    let nonEmpty = 0;
    let initialViolations = 0;

    const arb = validProgramArbitrary({
      maxInputs: 3,
      maxBits: 3,
      maxTimers: 1,
      maxPreset: 3,
      maxRungs: 4,
      maxBranchDepth: 1,
    }).chain((program) =>
      invariantArbitrary(program, { maxDepth: 2 }).map((invariant) => ({ program, invariant })),
    );

    fc.assert(
      fc.property(arb, ({ program, invariant }) => {
        const result = verifyProgramBFS(program, invariant, { maxDepth: 6, maxStates: 300 });
        expect(result.ok).toBe(true);
        if (!result.ok || result.receipt.verdict !== 'VIOLATION') return;
        violations++;

        const { trace } = result;
        const initial = createInitialState(program);
        if (trace.length === 0) {
          initialViolations++;
          expect(result.receipt.counterexampleLength).toBe(0);
          expect(evaluateInvariant(invariant, initial)).toBe(false);
          return;
        }
        nonEmpty++;

        // Independent replay through the reference evaluator.
        const replayed = replayTrace(
          program,
          trace.map((s) => s.input),
        );
        expect(replayed).toEqual(trace);

        expect(evaluateInvariant(invariant, initial)).toBe(true);
        trace.forEach((step, i) => {
          const holds = evaluateInvariant(invariant, step.state);
          expect(holds).toBe(i < trace.length - 1);
        });
      }),
      { numRuns: 200, seed: 0x9_11 },
    );

    // Make sure the property is not vacuous: violations with real traces must occur.
    expect(violations).toBeGreaterThanOrEqual(40);
    expect(nonEmpty).toBeGreaterThanOrEqual(20);
    expect(initialViolations).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Property 35 (BFS and fuzzer traces)
// ---------------------------------------------------------------------------

describe('Replay fidelity of BFS and fuzzer traces (property)', () => {
  /**
   * Feature: plc-verifier, Property 35: For all Counterexample_Traces returned by the
   * Model_Checker or the Fuzzer, replaying the Input_Vectors via `replayTrace` reproduces
   * PLC_States and Rung_Trace_Snapshots deep-equal to those recorded in each step.
   *
   * **Validates: Requirements 9.2**
   *
   * Replay is done twice: once with `replayTrace` and once with hand-rolled `stepScanCycle`
   * calls from `createInitialState`, so the check does not depend on `replayTrace` alone.
   */
  it('Property 35: replaying a trace reproduces every recorded state and snapshot', () => {
    let bfsNonEmpty = 0;
    let fuzzNonEmpty = 0;

    const checkReplay = (program: Program, trace: CounterexampleTrace): void => {
      const inputSeq = trace.map((s) => s.input);
      const replayed = replayTrace(program, inputSeq);
      expect(replayed).toHaveLength(trace.length);

      let state: PlcState = createInitialState(program);
      trace.forEach((step, i) => {
        const manual = stepScanCycle(program, state, step.input);
        expect(step.state).toEqual(manual.nextState);
        expect(step.snapshot).toEqual(manual.snapshot);
        expect(replayed[i]?.state).toEqual(step.state);
        expect(replayed[i]?.snapshot).toEqual(step.snapshot);
        state = manual.nextState;
      });
    };

    const arb = validProgramArbitrary({
      maxInputs: 3,
      maxBits: 3,
      maxTimers: 1,
      maxPreset: 3,
      maxRungs: 4,
      maxBranchDepth: 1,
    }).chain((program) =>
      invariantArbitrary(program, { maxDepth: 2 }).map((invariant) => ({ program, invariant })),
    );

    fc.assert(
      fc.property(arb, fc.integer({ min: 0, max: 0x7fff_ffff }), ({ program, invariant }, seed) => {
        const bfs = verifyProgramBFS(program, invariant, { maxDepth: 6, maxStates: 300 });
        expect(bfs.ok).toBe(true);
        if (bfs.ok && bfs.receipt.verdict === 'VIOLATION') {
          if (bfs.trace.length > 0) bfsNonEmpty++;
          checkReplay(program, bfs.trace);
        }

        const fuzz = fuzzProgram(program, invariant, { seed, runs: 20, maxLen: 6 });
        expect(fuzz.ok).toBe(true);
        if (fuzz.ok && fuzz.outcome === 'VIOLATION') {
          const trace = fuzz.trace ?? [];
          if (trace.length > 0) fuzzNonEmpty++;
          checkReplay(program, trace);
        }
      }),
      { numRuns: 150, seed: 0x9_35 },
    );

    // Not vacuous: both sources must contribute real, non-empty traces.
    expect(bfsNonEmpty).toBeGreaterThanOrEqual(20);
    expect(fuzzNonEmpty).toBeGreaterThanOrEqual(20);
  });
});

// ---------------------------------------------------------------------------
// Property 36 (BFS and fuzzer traces)
// ---------------------------------------------------------------------------

describe('Replayed BFS and fuzzer traces end in a violation (property)', () => {
  /**
   * Feature: plc-verifier, Property 36: For all Counterexample_Traces returned by the
   * Model_Checker or the Fuzzer, the final replayed PLC_State violates the Invariant.
   *
   * **Validates: Requirements 8.6, 9.3**
   *
   * The final state is rebuilt independently with hand-rolled `stepScanCycle` calls from
   * `createInitialState` (and also via `replayTrace`), so the verdict does not depend on the
   * states recorded in the trace. An empty trace stands for a depth-0 violation, in which case
   * the initial PLC_State itself must violate the Invariant.
   */
  it('Property 36: the final replayed state violates the Invariant', () => {
    let bfsNonEmpty = 0;
    let fuzzNonEmpty = 0;

    const checkEndsInViolation = (
      program: Program,
      invariant: Parameters<typeof evaluateInvariant>[0],
      trace: CounterexampleTrace,
    ): void => {
      const inputSeq = trace.map((s) => s.input);
      let state: PlcState = createInitialState(program);
      for (const input of inputSeq) {
        state = stepScanCycle(program, state, input).nextState;
      }
      expect(evaluateInvariant(invariant, state)).toBe(false);

      const replayed = replayTrace(program, inputSeq);
      const last = replayed[replayed.length - 1];
      if (last !== undefined) {
        expect(last.state).toEqual(state);
        expect(evaluateInvariant(invariant, last.state)).toBe(false);
      }
    };

    const arb = validProgramArbitrary({
      maxInputs: 3,
      maxBits: 3,
      maxTimers: 1,
      maxPreset: 3,
      maxRungs: 4,
      maxBranchDepth: 1,
    }).chain((program) =>
      invariantArbitrary(program, { maxDepth: 2 }).map((invariant) => ({ program, invariant })),
    );

    fc.assert(
      fc.property(arb, fc.integer({ min: 0, max: 0x7fff_ffff }), ({ program, invariant }, seed) => {
        const bfs = verifyProgramBFS(program, invariant, { maxDepth: 6, maxStates: 300 });
        expect(bfs.ok).toBe(true);
        if (bfs.ok && bfs.receipt.verdict === 'VIOLATION') {
          if (bfs.trace.length > 0) bfsNonEmpty++;
          checkEndsInViolation(program, invariant, bfs.trace);
        }

        const fuzz = fuzzProgram(program, invariant, { seed, runs: 20, maxLen: 6 });
        expect(fuzz.ok).toBe(true);
        if (fuzz.ok && fuzz.outcome === 'VIOLATION') {
          const trace = fuzz.trace ?? [];
          if (trace.length > 0) fuzzNonEmpty++;
          checkEndsInViolation(program, invariant, trace);
        }
      }),
      { numRuns: 150, seed: 0x9_36 },
    );

    // Not vacuous: both sources must contribute real, non-empty traces.
    expect(bfsNonEmpty).toBeGreaterThanOrEqual(20);
    expect(fuzzNonEmpty).toBeGreaterThanOrEqual(20);
  });
});
