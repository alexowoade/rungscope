import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compileKernel } from '../../src/plc/kernel';
import { stepScanCycle } from '../../src/plc/scan';
import { createInitialState, enumerateInputVectors } from '../../src/plc/state';
import type { ContactKind, OutputInstruction, PlcState, Program, Rung } from '../../src/plc/types';
import { invariantArbitrary, validProgramArbitrary } from '../arbitraries';
import type { Clock } from '../../src/verifier/clock';
import { DEFAULT_BOUNDS, verifyProgramBFS, type BfsSuccess, type BfsResult } from '../../src/verifier/bfs';
import { evaluateInvariant, type Invariant } from '../../src/verifier/invariant';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tagRef = (name: string): Invariant => ({ node: 'ref', ref: { sort: 'tag', name } });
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

/** Motor follows Start: two reachable states (Motor 0 and Motor 1). */
const followerProgram: Program = {
  inputs: ['Start'],
  bits: ['Motor'],
  timers: [],
  rungs: [rung('motor', [['XIC', 'Start']], [{ op: 'OTE', target: 'Motor' }])],
};

/**
 * A TON with preset 5 driven by Start. Reachable states are acc = 0..5, where acc = k first
 * appears at depth k, so the state space is a chain of 6 states.
 */
const timerChainProgram: Program = {
  inputs: ['Start'],
  bits: [],
  timers: [{ name: 'T1', preset: 5 }],
  rungs: [rung('timer', [['XIC', 'Start']], [{ op: 'TON', timer: 'T1' }])],
};

/** Always TRUE, so the search runs until it exhausts the space or hits a bound. */
const tautology: Invariant = { node: 'or', operands: [tagRef('Start'), not(tagRef('Start'))] };

/** A clock that counts reads and returns fixed ticks, so elapsedMs is predictable. */
function countingClock(ticks: readonly number[]): Clock & { readonly calls: () => number } {
  let i = 0;
  return {
    now: () => ticks[Math.min(i++, ticks.length - 1)] ?? 0,
    calls: () => i,
  };
}

function expectOk(result: BfsResult): BfsSuccess {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('expected ok result');
  return result;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('verifyProgramBFS bounds (Req 8.2)', () => {
  it('uses maxDepth 15 and maxStates 10000 by default', () => {
    expect(DEFAULT_BOUNDS).toEqual({ maxDepth: 15, maxStates: 10000 });
    const { receipt } = expectOk(verifyProgramBFS(followerProgram, tautology));
    expect(receipt.maxDepth).toBe(15);
    expect(receipt.maxStates).toBe(10000);
  });

  it('honors full and partial overrides', () => {
    const full = expectOk(verifyProgramBFS(followerProgram, tautology, { maxDepth: 3, maxStates: 7 }));
    expect(full.receipt.maxDepth).toBe(3);
    expect(full.receipt.maxStates).toBe(7);

    const depthOnly = expectOk(verifyProgramBFS(followerProgram, tautology, { maxDepth: 4 }));
    expect(depthOnly.receipt.maxDepth).toBe(4);
    expect(depthOnly.receipt.maxStates).toBe(10000);

    const statesOnly = expectOk(verifyProgramBFS(followerProgram, tautology, { maxStates: 50 }));
    expect(statesOnly.receipt.maxDepth).toBe(15);
    expect(statesOnly.receipt.maxStates).toBe(50);
  });

  it('rejects out-of-range bounds with a RangeError', () => {
    expect(() => verifyProgramBFS(followerProgram, tautology, { maxDepth: -1 })).toThrow(RangeError);
    expect(() => verifyProgramBFS(followerProgram, tautology, { maxStates: 0 })).toThrow(RangeError);
    expect(() => verifyProgramBFS(followerProgram, tautology, { maxDepth: 1.5 })).toThrow(RangeError);
  });
});

describe('verifyProgramBFS verdicts', () => {
  it('reports a violation of the initial state at depth 0 (Req 8.3)', () => {
    // Motor starts at 0, so "Motor" is FALSE before any scan.
    const result = expectOk(verifyProgramBFS(followerProgram, tagRef('Motor')));
    expect(result.receipt.verdict).toBe('VIOLATION');
    expect(result.receipt.depthReached).toBe(0);
    expect(result.receipt.exploredStates).toBe(1);
    expect(result.receipt.counterexampleLength).toBe(0);
    expect(result.trace).toEqual([]);
    expect(result.receipt.boundHit).toBe('NONE');
    expect(result.receipt.truncated).toBe(false);
    expect(result.blame).toBeDefined();
  });

  it('reports a one-scan violation with its counterexample (Req 8.6)', () => {
    const result = expectOk(verifyProgramBFS(followerProgram, not(tagRef('Motor'))));
    expect(result.receipt.verdict).toBe('VIOLATION');
    expect(result.receipt.counterexampleLength).toBe(1);
    expect(result.receipt.depthReached).toBe(1);
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0]?.input).toEqual({ Start: 1 });
    expect(result.trace[0]?.state.bits['Motor']).toBe(1);
    expect(result.receipt.boundHit).toBe('NONE');
    expect(result.receipt.truncated).toBe(false);
    expect(result.blame).toBeDefined();
  });

  it('returns SAFE when every reachable state is explored without a violation (Req 8.8)', () => {
    // Motor implies Start holds in every state, including the input image of each scan.
    const motorNeedsStart: Invariant = { node: 'implies', left: tagRef('Motor'), right: tagRef('Start') };
    const result = expectOk(verifyProgramBFS(followerProgram, motorNeedsStart));
    expect(result.receipt.verdict).toBe('SAFE');
    expect(result.receipt.exploredStates).toBe(2);
    expect(result.receipt.depthReached).toBe(1);
    expect(result.receipt.boundHit).toBe('NONE');
    expect(result.receipt.truncated).toBe(false);
    expect(result.receipt.counterexampleLength).toBe(0);
    expect(result.trace).toEqual([]);
    expect(result.blame).toBeUndefined();
  });

  it('returns SAFE for the full timer chain under default bounds', () => {
    const result = expectOk(verifyProgramBFS(timerChainProgram, tautology));
    expect(result.receipt.verdict).toBe('SAFE');
    expect(result.receipt.exploredStates).toBe(6);
    expect(result.receipt.depthReached).toBe(5);
    expect(result.receipt.truncated).toBe(false);
  });

  it('returns BOUNDED_SAFE with MAX_DEPTH when unexplored states lie beyond maxDepth (Req 8.9)', () => {
    const result = expectOk(verifyProgramBFS(timerChainProgram, tautology, { maxDepth: 2 }));
    expect(result.receipt.verdict).toBe('BOUNDED_SAFE');
    expect(result.receipt.boundHit).toBe('MAX_DEPTH');
    expect(result.receipt.truncated).toBe(true);
    expect(result.receipt.exploredStates).toBe(3);
    expect(result.receipt.depthReached).toBe(2);
    expect(result.receipt.counterexampleLength).toBe(0);
    expect(result.trace).toEqual([]);
    expect(result.blame).toBeUndefined();
  });

  it('returns SAFE, not BOUNDED_SAFE, when maxDepth equals the deepest state', () => {
    const result = expectOk(verifyProgramBFS(timerChainProgram, tautology, { maxDepth: 5 }));
    expect(result.receipt.verdict).toBe('SAFE');
    expect(result.receipt.boundHit).toBe('NONE');
    expect(result.receipt.truncated).toBe(false);
  });

  it('returns BOUNDED_SAFE with MAX_STATES when the state cap is reached (Req 8.9, 8.10)', () => {
    const result = expectOk(verifyProgramBFS(timerChainProgram, tautology, { maxStates: 2 }));
    expect(result.receipt.verdict).toBe('BOUNDED_SAFE');
    expect(result.receipt.boundHit).toBe('MAX_STATES');
    expect(result.receipt.truncated).toBe(true);
    expect(result.receipt.exploredStates).toBe(2);
    expect(result.receipt.depthReached).toBe(1);
    expect(result.receipt.counterexampleLength).toBe(0);
    expect(result.blame).toBeUndefined();
  });

  it('reports elapsedMs from the injected clock', () => {
    const clock = countingClock([10, 25]);
    const result = expectOk(verifyProgramBFS(followerProgram, tautology, undefined, clock));
    expect(result.receipt.elapsedMs).toBe(15);
    expect(clock.calls()).toBe(2);
  });
});

describe('verifyProgramBFS input errors (Req 8.13)', () => {
  it('returns structured errors and skips exploration for an invalid Program', () => {
    const invalid: Program = {
      inputs: ['Start'],
      bits: ['Motor'],
      timers: [],
      rungs: [rung('motor', [['XIC', 'Ghost']], [{ op: 'OTE', target: 'Motor' }])],
    };
    const clock = countingClock([0]);
    const result = verifyProgramBFS(invalid, tautology, undefined, clock);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.code)).toContain('UNKNOWN_TAG');
    expect(result.errors.some((e) => e.tag === 'Ghost' || e.message.includes('Ghost'))).toBe(true);
    // The clock is read only around exploration, so zero reads means nothing was explored.
    expect(clock.calls()).toBe(0);
  });

  it('returns structured errors and skips exploration for an Invariant with an unknown tag', () => {
    const clock = countingClock([0]);
    const result = verifyProgramBFS(followerProgram, tagRef('Phantom'), undefined, clock);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.code)).toEqual(['UNKNOWN_TAG']);
    expect(result.errors[0]?.message).toContain('Phantom');
    expect(clock.calls()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Property tests
// ---------------------------------------------------------------------------

/** Valid Programs whose input declarations are permuted, so the name sort is exercised. */
const shuffledInputsProgramArbitrary: fc.Arbitrary<Program> = validProgramArbitrary({
  maxRungs: 3,
  maxBranchDepth: 1,
}).chain((program) =>
  fc
    .shuffledSubarray([...program.inputs], { minLength: program.inputs.length, maxLength: program.inputs.length })
    .map((inputs): Program => ({ ...program, inputs })),
);

/** Independent reference: plain code-unit comparison, as required by Req 8.4. */
function sortByCodeUnit(names: readonly string[]): string[] {
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

describe('enumerateInputVectors properties', () => {
  // Feature: plc-verifier, Property 30: For all valid Programs with n input tags,
  // enumerateInputVectors yields exactly 2^n distinct Input_Vectors in ascending binary order
  // with input tags sorted by name.
  it('Property 30: yields 2^n distinct vectors in ascending binary order over sorted tags', () => {
    /** **Validates: Requirements 8.4** */
    fc.assert(
      fc.property(shuffledInputsProgramArbitrary, (program) => {
        const tags = sortByCodeUnit(program.inputs);
        const n = tags.length;
        const vectors = enumerateInputVectors(program);

        if (vectors.length !== 2 ** n) return false;

        const tagKey = tags.join('\u0000');
        const seen = new Set<string>();
        for (let m = 0; m < vectors.length; m++) {
          const vector = vectors[m];
          if (vector === undefined) return false;
          // Each vector assigns exactly the declared input tags.
          if (sortByCodeUnit(Object.keys(vector)).join('\u0000') !== tagKey) return false;
          // Tag i (sorted by name) carries bit i of the vector's position m, so decoding the
          // vector as a binary number gives back m (ascending order).
          let decoded = 0;
          for (let i = 0; i < n; i++) {
            const value = vector[tags[i] as string];
            if (value !== ((m >>> i) & 1)) return false;
            if (value === 1) decoded |= 1 << i;
          }
          if (decoded !== m) return false;
          seen.add(tags.map((tag) => String(vector[tag])).join(''));
        }
        return seen.size === 2 ** n;
      }),
      { numRuns: 100, seed: 0x5eed_0030 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 31: State_Key injectivity and dedup
// ---------------------------------------------------------------------------

/** Padding bits added to push the radix product to 2^56 >= 2^53 (string State_Key path). */
const PADDING_BITS = 56;

/**
 * Appends PADDING_BITS bit tags, each copied by OTE from a generated bit. The padding bits are
 * a function of the generated bits, so the reachable state count does not change, but every
 * State_Key becomes a BigInt-derived decimal string.
 */
function padProgram(program: Program): Program {
  const padding = Array.from({ length: PADDING_BITS }, (_, k) => `P${k}`);
  const rungs = padding.map((name, k) =>
    rung(`PR${k}`, [['XIC', program.bits[k % program.bits.length] as string]], [{ op: 'OTE', target: name }]),
  );
  return { ...program, bits: [...program.bits, ...padding], rungs: [...program.rungs, ...rungs] };
}

/** Independent reference key: bit and Timer values only (input image and scan excluded). */
function referenceKey(program: Program, state: PlcState): string {
  const bits = [...program.bits].sort().map((name) => state.bits[name]);
  const timers = program.timers
    .map((t) => t.name)
    .sort()
    .map((name) => {
      const t = state.timers[name];
      return t === undefined ? null : [t.EN, t.TT, t.DN, t.acc];
    });
  return JSON.stringify([bits, timers]);
}

/** Small valid Programs, either as generated (numeric keys) or padded (string keys). */
const keyedProgramArbitrary: fc.Arbitrary<{ readonly program: Program; readonly padded: boolean }> = fc
  .tuple(
    validProgramArbitrary({ maxInputs: 3, maxBits: 3, maxTimers: 1, maxPreset: 3, maxRungs: 4, maxBranchDepth: 1 }),
    fc.boolean(),
  )
  .map(([program, padded]) => ({ program: padded ? padProgram(program) : program, padded }));

describe('State_Key properties', () => {
  // Feature: plc-verifier, Property 31: For all reachable PLC_States of a Program, the State_Key
  // is equal for two states exactly when their bit and Timer values are equal (scan counter and
  // input image excluded), so each distinct relevant state is expanded at most once.
  it('Property 31: State_Keys are injective over bit/Timer values and dedup exploration', () => {
    /** **Validates: Requirements 8.5** */
    fc.assert(
      fc.property(keyedProgramArbitrary, ({ program, padded }) => {
        const kernel = compileKernel(program);
        const batch = kernel.createBatch();
        const vectors = enumerateInputVectors(program);
        const expectedKeyType = padded ? 'string' : 'number';
        // The batch computes numeric keys itself; it has none on the string path.
        expect(batch.keys === null).toBe(padded);

        // Reference BFS with stepScanCycle, deduped by the reference key. Every transition's
        // resulting state is recorded, so states that differ only in input image or scan
        // counter are compared too.
        const refToKernel = new Map<string, number | string>();
        const kernelToRef = new Map<number | string, string>();
        const record = (state: PlcState): number | string => {
          const ref = referenceKey(program, state);
          const key = kernel.encode(kernel.slotsFromState(state));
          expect(typeof key).toBe(expectedKeyType);
          const prevKey = refToKernel.get(ref);
          if (prevKey !== undefined) expect(key).toBe(prevKey); // equal values => equal keys
          const prevRef = kernelToRef.get(key);
          if (prevRef !== undefined) expect(ref).toBe(prevRef); // equal keys => equal values
          refToKernel.set(ref, key);
          kernelToRef.set(key, ref);
          return key;
        };

        const initial = createInitialState(program);
        record(initial);
        const seen = new Set<string>([referenceKey(program, initial)]);
        let frontier: PlcState[] = [initial];
        let depth = 0;
        const laneSlots = new Int32Array(kernel.slotCount);
        while (frontier.length > 0) {
          const next: PlcState[] = [];
          for (const state of frontier) {
            batch.expand(kernel.slotsFromState(state));
            vectors.forEach((vector, m) => {
              const succ = stepScanCycle(program, state, vector).nextState;
              const key = record(succ);
              // Batch lane m is the scan under Input_Vector m; its key must match.
              batch.laneSlots(m, laneSlots, 0);
              expect(kernel.encode(laneSlots)).toBe(key);
              if (batch.keys !== null) expect(batch.keys[m]).toBe(key);
              const ref = referenceKey(program, succ);
              if (!seen.has(ref)) {
                seen.add(ref);
                next.push(succ);
              }
            });
          }
          if (next.length > 0) depth++;
          frontier = next;
        }
        expect(kernelToRef.size).toBe(seen.size);

        // Dedup: with bounds that cannot bind, BFS admits each distinct state exactly once.
        const result = expectOk(verifyProgramBFS(program, tautologyOver(program), { maxDepth: 1000, maxStates: 100000 }));
        expect(result.receipt.verdict).toBe('SAFE');
        expect(result.receipt.exploredStates).toBe(seen.size);
        expect(result.receipt.depthReached).toBe(depth);
      }),
      { numRuns: 100, seed: 0x5eed_0031 },
    );
  });
});

/** `I OR NOT I` over the Program's first input tag. */
function tautologyOver(program: Program): Invariant {
  const ref = tagRef(program.inputs[0] as string);
  return { node: 'or', operands: [ref, not(ref)] };
}

// ---------------------------------------------------------------------------
// Property 32: minimal-depth violations
// ---------------------------------------------------------------------------

/**
 * Full-state key for the reference search: input image, bits, and Timers (scan excluded).
 * The input image is kept because an Invariant may read input tags, so two states that share
 * bits and Timers can still differ in whether they violate.
 */
function fullStateKey(program: Program, state: PlcState): string {
  const inputs = sortByCodeUnit(program.inputs).map((name) => state.inputImage[name]);
  return JSON.stringify([inputs, referenceKey(program, state)]);
}

/**
 * Independent reference: level-by-level search with stepScanCycle and evaluateInvariant only
 * (no kernel, no batch). Returns the minimum Depth of any reachable violating state, or null
 * when every reachable state satisfies the Invariant.
 */
function referenceMinViolationDepth(program: Program, invariant: Invariant): number | null {
  const initial = createInitialState(program);
  if (!evaluateInvariant(invariant, initial)) return 0;
  const vectors = enumerateInputVectors(program);
  const seen = new Set<string>([fullStateKey(program, initial)]);
  let frontier: PlcState[] = [initial];
  for (let depth = 1; frontier.length > 0; depth++) {
    const next: PlcState[] = [];
    for (const state of frontier) {
      for (const vector of vectors) {
        const succ = stepScanCycle(program, state, vector).nextState;
        if (!evaluateInvariant(invariant, succ)) return depth;
        const key = fullStateKey(program, succ);
        if (!seen.has(key)) {
          seen.add(key);
          next.push(succ);
        }
      }
    }
    frontier = next;
  }
  return null;
}

/**
 * Small Programs with an Invariant. When `preferInitiallySafe` is set and the Invariant fails
 * on the initial state, it is negated, so most cases need at least one scan to violate and
 * the minimal depth is non-trivial. The remaining cases keep depth-0 violations in the mix.
 */
const programInvariantArbitrary: fc.Arbitrary<{ readonly program: Program; readonly invariant: Invariant }> =
  validProgramArbitrary({ maxInputs: 3, maxBits: 3, maxTimers: 1, maxPreset: 3, maxRungs: 4, maxBranchDepth: 1 })
    .chain((program) =>
      fc.tuple(fc.constant(program), invariantArbitrary(program, { maxDepth: 2 }), fc.boolean()),
    )
    .map(([program, inv, preferInitiallySafe]) => {
      const flip = preferInitiallySafe && !evaluateInvariant(inv, createInitialState(program));
      return { program, invariant: flip ? not(inv) : inv };
    });

describe('BFS minimality properties', () => {
  // Feature: plc-verifier, Property 32: For all Programs and Invariants for which
  // verifyProgramBFS returns VIOLATION, no Input_Vector sequence shorter than the returned
  // Counterexample_Trace drives the initial state to a violating state.
  it('Property 32: a VIOLATION trace has the minimum violating depth', () => {
    /** **Validates: Requirements 8.1, 8.6, 8.7** */
    let violations = 0;
    let deepViolations = 0;
    let runs = 0;
    fc.assert(
      fc.property(programInvariantArbitrary, ({ program, invariant }) => {
        runs++;
        // Bounds that cannot bind on these small Programs, so the verdict is exact.
        const result = expectOk(verifyProgramBFS(program, invariant, { maxDepth: 1000, maxStates: 100000 }));
        const minDepth = referenceMinViolationDepth(program, invariant);

        if (minDepth === null) {
          expect(result.receipt.verdict).toBe('SAFE');
          return;
        }
        expect(result.receipt.verdict).toBe('VIOLATION');
        violations++;
        if (minDepth > 0) deepViolations++;

        // Minimality: the trace length equals the reference shortest violating depth.
        expect(result.trace).toHaveLength(minDepth);
        expect(result.receipt.counterexampleLength).toBe(minDepth);

        // Independent replay through stepScanCycle: the returned inputs genuinely reach a
        // violating state, and every recorded step matches the reference evaluator.
        let state = createInitialState(program);
        for (const step of result.trace) {
          const scanned = stepScanCycle(program, state, step.input);
          expect(step.state).toEqual(scanned.nextState);
          expect(step.snapshot).toEqual(scanned.snapshot);
          state = scanned.nextState;
        }
        expect(evaluateInvariant(invariant, state)).toBe(false);
      }),
      { numRuns: 150, seed: 0x5eed_0032 },
    );
    // A meaningful share of cases must exercise the minimality claim beyond depth 0.
    expect(runs).toBeGreaterThanOrEqual(150);
    expect(violations).toBeGreaterThanOrEqual(runs * 0.25);
    expect(deepViolations).toBeGreaterThanOrEqual(runs * 0.15);
  });
});

// ---------------------------------------------------------------------------
// Property 33: explored state count respects the bound
// ---------------------------------------------------------------------------

interface BoundedRun {
  readonly program: Program;
  readonly invariant: Invariant;
  readonly maxStates: number;
  readonly maxDepth: number | undefined;
}

/** Programs paired with their full reachable state count (unbounded tautology run). */
const sizedProgramArbitrary: fc.Arbitrary<{ readonly program: Program; readonly total: number }> =
  validProgramArbitrary({ maxInputs: 3, maxBits: 4, maxTimers: 2, maxPreset: 4, maxRungs: 5, maxBranchDepth: 1 }).map(
    (program) => {
      const full = expectOk(verifyProgramBFS(program, tautologyOver(program), { maxDepth: 1000, maxStates: 100000 }));
      return { program, total: full.receipt.exploredStates };
    },
  );

/**
 * Tight cases: a Program with at least 2 reachable states, a tautology (no violation can end
 * the search early), default maxDepth, and maxStates strictly below the reachable count, so the
 * MAX_STATES bound must bind.
 */
const tightRunArbitrary: fc.Arbitrary<BoundedRun> = sizedProgramArbitrary
  .filter(({ total }) => total >= 2)
  .chain(({ program, total }) =>
    fc.record({
      program: fc.constant(program),
      invariant: fc.constant(tautologyOver(program)),
      maxStates: fc.integer({ min: 1, max: total - 1 }),
      maxDepth: fc.constant(undefined),
    }),
  );

/**
 * Loose cases: any Program, a tautology or a generated Invariant, maxStates around the
 * reachable count, and an optional maxDepth, so SAFE, VIOLATION, and MAX_DEPTH results are
 * all checked against the bound too.
 */
const looseRunArbitrary: fc.Arbitrary<BoundedRun> = sizedProgramArbitrary.chain(({ program, total }) =>
  fc.record({
    program: fc.constant(program),
    invariant: fc.oneof(fc.constant(tautologyOver(program)), invariantArbitrary(program, { maxDepth: 2 })),
    maxStates: fc.integer({ min: 1, max: total + 3 }),
    maxDepth: fc.option(fc.integer({ min: 0, max: 15 }), { nil: undefined }),
  }),
);

const boundedRunArbitrary: fc.Arbitrary<BoundedRun> = fc.oneof(tightRunArbitrary, looseRunArbitrary);

describe('BFS state bound properties', () => {
  // Feature: plc-verifier, Property 33: For all Programs, Invariants, and bounds, the receipt's
  // exploredStates is at most maxStates.
  it('Property 33: exploredStates never exceeds maxStates and bound hits are flagged truncated', () => {
    /** **Validates: Requirements 8.10** */
    let runs = 0;
    let maxStatesHits = 0;
    fc.assert(
      fc.property(boundedRunArbitrary, ({ program, invariant, maxStates, maxDepth }) => {
        runs++;
        const bounds = maxDepth === undefined ? { maxStates } : { maxStates, maxDepth };
        const { receipt, trace } = expectOk(verifyProgramBFS(program, invariant, bounds));

        expect(receipt.maxStates).toBe(maxStates);
        expect(receipt.exploredStates).toBeGreaterThanOrEqual(1);
        expect(receipt.exploredStates).toBeLessThanOrEqual(maxStates);

        // `truncated` is true exactly when a bound stopped the search (BOUNDED_SAFE).
        expect(receipt.truncated).toBe(receipt.boundHit !== 'NONE');
        expect(receipt.verdict === 'BOUNDED_SAFE').toBe(receipt.boundHit !== 'NONE');
        if (receipt.boundHit === 'MAX_STATES') {
          maxStatesHits++;
          expect(receipt.truncated).toBe(true);
          // The cap stops admission exactly at maxStates.
          expect(receipt.exploredStates).toBe(maxStates);
        }
        if (receipt.boundHit === 'MAX_DEPTH') expect(receipt.truncated).toBe(true);

        // A VIOLATION under tight bounds must still be a genuine counterexample.
        if (receipt.verdict === 'VIOLATION') {
          let state = createInitialState(program);
          for (const step of trace) {
            const scanned = stepScanCycle(program, state, step.input);
            expect(step.state).toEqual(scanned.nextState);
            state = scanned.nextState;
          }
          expect(evaluateInvariant(invariant, state)).toBe(false);
        }
      }),
      { numRuns: 150, seed: 0x5eed_0033 },
    );
    // The bound must actually bind in a meaningful share of cases.
    expect(runs).toBeGreaterThanOrEqual(150);
    expect(maxStatesHits).toBeGreaterThanOrEqual(runs * 0.3);
  });
});

// ---------------------------------------------------------------------------
// Property 34: model checker determinism
// ---------------------------------------------------------------------------

/** Drops `elapsedMs`, the only receipt field allowed to differ between runs. */
function withoutElapsed(result: BfsResult): unknown {
  if (!result.ok) return result;
  const { elapsedMs: _elapsedMs, ...receipt } = result.receipt;
  return { ...result, receipt };
}

/** A Program, an Invariant, and optional bounds that sometimes bind (to cover BOUNDED_SAFE). */
const determinismRunArbitrary: fc.Arbitrary<{
  readonly program: Program;
  readonly invariant: Invariant;
  readonly bounds: Partial<{ maxDepth: number; maxStates: number }> | undefined;
}> = programInvariantArbitrary.chain(({ program, invariant }) =>
  fc.record({
    program: fc.constant(program),
    invariant: fc.oneof(fc.constant(invariant), fc.constant(tautologyOver(program))),
    bounds: fc.option(
      fc.record(
        { maxDepth: fc.integer({ min: 0, max: 15 }), maxStates: fc.integer({ min: 1, max: 64 }) },
        { requiredKeys: [] },
      ),
      { nil: undefined },
    ),
  }),
);

describe('BFS determinism properties', () => {
  // Feature: plc-verifier, Property 34: For all valid Programs and Invariants, two calls to
  // verifyProgramBFS with identical arguments produce Verification_Receipts and
  // Counterexample_Traces that are deep-equal after excluding elapsedMs.
  it('Property 34: identical arguments give deep-equal results apart from elapsedMs', () => {
    /** **Validates: Requirements 8.12** */
    fc.assert(
      fc.property(determinismRunArbitrary, ({ program, invariant, bounds }) => {
        // The second run uses structurally equal but fresh objects, so per-Program WeakMap
        // caches (validation, digest, kernel) are rebuilt instead of reused. The clocks differ
        // so that elapsedMs differs and only that field is excluded from the comparison.
        const programCopy = structuredClone(program);
        const invariantCopy = structuredClone(invariant);
        const boundsCopy = bounds === undefined ? undefined : structuredClone(bounds);
        expect(programCopy).not.toBe(program);
        expect(programCopy).toEqual(program);

        const first = verifyProgramBFS(program, invariant, bounds, countingClock([0, 3]));
        const second = verifyProgramBFS(programCopy, invariantCopy, boundsCopy, countingClock([100, 250]));
        const again = verifyProgramBFS(program, invariant, bounds, countingClock([7, 7]));

        expect(withoutElapsed(second)).toEqual(withoutElapsed(first));
        expect(withoutElapsed(again)).toEqual(withoutElapsed(first));
        if (first.ok && second.ok) {
          expect(first.receipt.elapsedMs).toBe(3);
          expect(second.receipt.elapsedMs).toBe(150);
        }
      }),
      { numRuns: 100, seed: 0x5eed_0034 },
    );
  });
});
