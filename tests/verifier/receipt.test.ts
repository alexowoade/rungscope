/**
 * Verification_Receipt completeness and consistency.
 *
 * The receipt is checked against independent facts: the digest `stepScanCycle` returns, the
 * rendered Invariant, the returned trace, and (for fully explored runs) a reference BFS over the
 * reachable state space built only from `stepScanCycle`.
 *
 * Requirements: 11.1, 11.2, 11.3, 11.5
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stepScanCycle } from '../../src/plc/scan';
import { createInitialState, enumerateInputVectors } from '../../src/plc/state';
import type { PlcState, Program } from '../../src/plc/types';
import { verifyProgramBFS, type BfsBounds, type Verdict } from '../../src/verifier/bfs';
import type { Clock } from '../../src/verifier/clock';
import { evaluateInvariant, renderInvariant } from '../../src/verifier/invariant';
import { invariantArbitrary, validProgramArbitrary } from '../arbitraries';

const SEED = 1111;
const NUM_RUNS = 150;

const RECEIPT_FIELDS = [
  'verdict',
  'circuitDigest',
  'invariant',
  'exploredStates',
  'depthReached',
  'elapsedMs',
  'maxDepth',
  'maxStates',
  'boundHit',
  'truncated',
  'counterexampleLength',
].sort();

/** Small Programs, Invariants, and bounds so every verdict shows up and runs stay fast. */
const scenarioArbitrary = validProgramArbitrary({
  maxInputs: 3,
  maxBits: 3,
  maxTimers: 1,
  maxPreset: 3,
  maxRungs: 4,
  maxBranchDepth: 1,
}).chain((program) =>
  fc
    .tuple(
      invariantArbitrary(program, { maxDepth: 2 }),
      fc.integer({ min: 0, max: 6 }),
      fc.integer({ min: 1, max: 40 }),
    )
    .map(([invariant, maxDepth, maxStates]) => ({
      program,
      invariant,
      bounds: { maxDepth, maxStates } as BfsBounds,
    })),
);

/** State identity per Req 8.5: bits and Timers, excluding input image and scan counter. */
function stateKey(program: Program, s: PlcState): string {
  const bits = [...program.bits].sort().map((b) => s.bits[b]);
  const timers = [...program.timers]
    .map((t) => t.name)
    .sort()
    .map((name) => {
      const t = s.timers[name];
      return t === undefined ? null : [t.EN, t.TT, t.DN, t.acc];
    });
  return JSON.stringify([bits, timers]);
}

/** Unbounded reference BFS: number of distinct reachable states and the greatest BFS depth. */
function referenceReachability(program: Program): { count: number; eccentricity: number } {
  const vectors = enumerateInputVectors(program);
  const initial = createInitialState(program);
  const seen = new Set<string>([stateKey(program, initial)]);
  let frontier: PlcState[] = [initial];
  let eccentricity = 0;
  for (let depth = 1; frontier.length > 0; depth++) {
    const next: PlcState[] = [];
    for (const s of frontier) {
      for (const v of vectors) {
        const n = stepScanCycle(program, s, v).nextState;
        const key = stateKey(program, n);
        if (seen.has(key)) continue;
        seen.add(key);
        next.push(n);
      }
    }
    if (next.length > 0) eccentricity = depth;
    frontier = next;
  }
  return { count: seen.size, eccentricity };
}

/** Clock that advances 5 ms per read, so `elapsedMs` is checkable. */
function steppingClock(): Clock {
  let t = 100;
  return {
    now: () => {
      const v = t;
      t += 5;
      return v;
    },
  };
}

function zeroInput(program: Program): Record<string, 0> {
  const v: Record<string, 0> = {};
  for (const name of program.inputs) v[name] = 0;
  return v;
}

describe('Verification_Receipt', () => {
  // Feature: plc-verifier, Property 44: Receipt is complete and consistent
  // **Validates: Requirements 11.1, 11.2, 11.3, 11.5**
  it('Property 44: receipt is complete and consistent, with truncated === (boundHit !== NONE)', () => {
    const seenVerdicts = new Set<Verdict>();

    fc.assert(
      fc.property(scenarioArbitrary, ({ program, invariant, bounds }) => {
        const result = verifyProgramBFS(program, invariant, bounds, steppingClock());
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const { receipt, trace } = result;
        seenVerdicts.add(receipt.verdict);

        // Req 11.1: every field present, and nothing else.
        expect(Object.keys(receipt).sort()).toEqual(RECEIPT_FIELDS);
        expect(['SAFE', 'VIOLATION', 'BOUNDED_SAFE']).toContain(receipt.verdict);
        expect(['NONE', 'MAX_DEPTH', 'MAX_STATES']).toContain(receipt.boundHit);
        expect(receipt.invariant).toBe(renderInvariant(invariant));
        expect(receipt.maxDepth).toBe(bounds.maxDepth);
        expect(receipt.maxStates).toBe(bounds.maxStates);
        expect(receipt.elapsedMs).toBe(5);
        expect(Number.isInteger(receipt.exploredStates)).toBe(true);
        expect(receipt.exploredStates).toBeGreaterThanOrEqual(1);
        expect(receipt.exploredStates).toBeLessThanOrEqual(bounds.maxStates);

        // Req 11.3: digest equals the one stepScanCycle returns for the same Program.
        const initial = createInitialState(program);
        const scanDigest = stepScanCycle(program, initial, zeroInput(program)).digest;
        expect(receipt.circuitDigest).toBe(scanDigest);
        expect(receipt.circuitDigest).toMatch(/^[0-9a-f]{64}$/);

        // Req 11.1: counterexampleLength matches the trace and is 0 when no violation exists.
        // A violation of the initial state itself is a depth-0 VIOLATION with an empty trace.
        expect(receipt.counterexampleLength).toBe(trace.length);
        if (receipt.verdict !== 'VIOLATION') {
          expect(receipt.counterexampleLength).toBe(0);
        } else if (receipt.counterexampleLength === 0) {
          expect(evaluateInvariant(invariant, initial)).toBe(false);
        }

        // Req 11.5 + user decision: boundHit and truncated agree with the verdict.
        expect(receipt.truncated).toBe(receipt.boundHit !== 'NONE');
        if (receipt.verdict === 'SAFE' || receipt.verdict === 'VIOLATION') {
          expect(receipt.boundHit).toBe('NONE');
          expect(receipt.truncated).toBe(false);
        } else {
          expect(receipt.boundHit).not.toBe('NONE');
          expect(receipt.truncated).toBe(true);
        }

        // Req 11.2: depthReached is the greatest Depth discovered.
        expect(receipt.depthReached).toBeLessThanOrEqual(bounds.maxDepth);
        if (receipt.verdict === 'VIOLATION') {
          // BFS order: the violating state is the deepest one discovered.
          expect(receipt.depthReached).toBe(receipt.counterexampleLength);
        } else {
          const ref = referenceReachability(program);
          if (receipt.verdict === 'SAFE') {
            // Fully explored: matches an independent reachability computation.
            expect(receipt.exploredStates).toBe(ref.count);
            expect(receipt.depthReached).toBe(ref.eccentricity);
          } else if (receipt.boundHit === 'MAX_DEPTH') {
            expect(receipt.depthReached).toBe(bounds.maxDepth);
            expect(ref.eccentricity).toBeGreaterThan(bounds.maxDepth);
          } else {
            expect(receipt.exploredStates).toBe(bounds.maxStates);
            expect(ref.count).toBeGreaterThan(bounds.maxStates);
          }
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );

    // The generator must actually exercise every verdict.
    expect([...seenVerdicts].sort()).toEqual(['BOUNDED_SAFE', 'SAFE', 'VIOLATION']);
  });
});
