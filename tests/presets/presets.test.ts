/**
 * Integration tests for the Preset_Registry (Req 13, 15.5).
 *
 * For each Preset: the faulty Program yields a BFS VIOLATION and the fixed Program yields SAFE or
 * BOUNDED_SAFE under default bounds, each within 500 ms (receipt `elapsedMs`); the faulty
 * counterexample has length 1..15 and replays through `stepScanCycle` to the same trace, ending
 * in (and only in) a violation; `fuzzProgram` with default settings and seed 42 finds the faulty
 * violation and finds nothing on the fixed Program.
 *
 * This file runs in the isolated `perf` Vitest project (see vitest.config.ts) so the 500 ms
 * assertions are not measured under CPU contention from parallel PBT workers.
 *
 * Requirements: 13.1, 13.2, 13.7, 13.8, 13.9, 13.10, 15.5
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { validateProgram } from '../../src/plc/validate';
import { verifyProgramBFS, type BfsSuccess } from '../../src/verifier/bfs';
import { fuzzProgram, type FuzzResult } from '../../src/verifier/fuzz';
import { evaluateInvariant, type Invariant } from '../../src/verifier/invariant';
import { replayTrace, type CounterexampleTrace } from '../../src/verifier/replay';
import { PRESET_REGISTRY } from '../../src/presets/registry';
import type { Program } from '../../src/plc/types';

const BUDGET_MS = 500;
const SEED = 42;

function bfs(program: Program, invariant: Invariant): BfsSuccess {
  const result = verifyProgramBFS(program, invariant);
  if (!result.ok) throw new Error(`Unexpected validation errors: ${JSON.stringify(result.errors)}`);
  return result;
}

function fuzz(program: Program, invariant: Invariant): FuzzResult {
  const result = fuzzProgram(program, invariant, { seed: SEED });
  if (!result.ok) throw new Error(`Unexpected validation errors: ${JSON.stringify(result.errors)}`);
  return result;
}

/** Replays the trace's inputs, checks it reproduces exactly, and that only the last state violates. */
function expectValidCounterexample(
  program: Program,
  invariant: Invariant,
  trace: CounterexampleTrace,
): void {
  const replayed = replayTrace(
    program,
    trace.map((step) => step.input),
  );
  expect(replayed).toEqual(trace);
  const states = replayed.map((step) => step.state);
  const last = states[states.length - 1];
  expect(last).toBeDefined();
  if (last !== undefined) expect(evaluateInvariant(invariant, last)).toBe(false);
  for (const state of states.slice(0, -1)) {
    expect(evaluateInvariant(invariant, state)).toBe(true);
  }
}

describe('PRESET_REGISTRY', () => {
  it('contains exactly the three presets in order (Req 13.1)', () => {
    expect(PRESET_REGISTRY.map((p) => p.meta.id)).toEqual([
      'dual-coil-conveyor-hazard',
      'thermal-interlock-race',
      'estop-timer-trap',
    ]);
  });
});

describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))(
  'preset %s',
  (_id, preset) => {
    const { faulty, fixed, invariant, meta } = preset;

    it('has non-empty metadata (Req 13.2)', () => {
      for (const field of [meta.id, meta.title, meta.hazard, meta.consequence, meta.fix]) {
        expect(typeof field).toBe('string');
        expect(field.trim().length).toBeGreaterThan(0);
      }
    });

    it('faulty Program: BFS VIOLATION within 500 ms with a replayable 1..15 scan trace (Req 13.7, 13.9)', () => {
      const { receipt, trace, blame } = bfs(faulty, invariant);
      expect(receipt.verdict).toBe('VIOLATION');
      expect(receipt.boundHit).toBe('NONE');
      expect(receipt.elapsedMs).toBeLessThan(BUDGET_MS);
      expect(trace.length).toBeGreaterThanOrEqual(1);
      expect(trace.length).toBeLessThanOrEqual(15);
      expect(receipt.counterexampleLength).toBe(trace.length);
      expect(blame).toBeDefined();
      expectValidCounterexample(faulty, invariant, trace);
    });

    it('fixed Program: BFS SAFE or BOUNDED_SAFE within 500 ms (Req 13.8)', () => {
      const { receipt, trace } = bfs(fixed, invariant);
      expect(['SAFE', 'BOUNDED_SAFE']).toContain(receipt.verdict);
      expect(receipt.elapsedMs).toBeLessThan(BUDGET_MS);
      expect(receipt.counterexampleLength).toBe(0);
      expect(trace).toHaveLength(0);
    });

    it('faulty Program: fuzzProgram seed 42 finds a replayable VIOLATION (Req 13.10)', () => {
      const result = fuzz(faulty, invariant);
      expect(result.outcome).toBe('VIOLATION');
      expect(result.seed).toBe(SEED);
      const trace = result.trace ?? [];
      expect(trace.length).toBeGreaterThanOrEqual(1);
      expect(result.shrunkLength).toBe(trace.length);
      // The fuzzer truncates at the first violating scan, so the same replay checks apply.
      expectValidCounterexample(faulty, invariant, trace);
    });

    it('fixed Program: fuzzProgram seed 42 yields NO_VIOLATION_FOUND (Req 13.10)', () => {
      const result = fuzz(fixed, invariant);
      expect(result.outcome).toBe('NO_VIOLATION_FOUND');
      expect(result.seed).toBe(SEED);
      expect(result.runs).toBe(200);
      expect(result.trace).toBeUndefined();
    });
  },
);

describe('preset violation depths', () => {
  const lengthOf = (id: string): number => {
    const preset = PRESET_REGISTRY.find((p) => p.meta.id === id);
    if (preset === undefined) throw new Error(`Missing preset ${id}`);
    return bfs(preset.faulty, preset.invariant).trace.length;
  };

  it('dual-coil-conveyor-hazard violates in a single scan (intra-scan overwrite)', () => {
    expect(lengthOf('dual-coil-conveyor-hazard')).toBe(1);
  });

  it('thermal-interlock-race needs the 4 to 6 scan TON/valve/latch sequence to violate', () => {
    const length = lengthOf('thermal-interlock-race');
    expect(length).toBeGreaterThanOrEqual(4);
    expect(length).toBeLessThanOrEqual(6);
  });
});

describe('Preset_Registry properties', () => {
  // Feature: plc-verifier, Property 48: For all Presets in the registry, both the faulty and fixed
  // Programs pass validation and declare the same set of input tags.
  // **Validates: Requirements 13.6**
  it('Property 48: faulty and fixed Programs both validate and share input tags', () => {
    fc.assert(
      fc.property(fc.constantFrom(...PRESET_REGISTRY), (preset) => {
        expect(validateProgram(preset.faulty)).toEqual({ valid: true });
        expect(validateProgram(preset.fixed)).toEqual({ valid: true });
        const faultyInputs = [...preset.faulty.inputs].sort();
        const fixedInputs = [...preset.fixed.inputs].sort();
        expect(new Set(faultyInputs).size).toBe(faultyInputs.length);
        expect(fixedInputs).toEqual(faultyInputs);
      }),
      { seed: 48, numRuns: 100 },
    );
  });

  // Feature: plc-verifier, Property 49: For all Presets, the Blame_Report for the faulty Program
  // names at least one rung id belonging to a Rung that differs between the faulty and fixed
  // Programs.
  // **Validates: Requirements 13.11**
  it('Property 49: faulty blame names a rung that differs from the fixed Program', () => {
    fc.assert(
      fc.property(fc.constantFrom(...PRESET_REGISTRY), (preset) => {
        const { blame } = bfs(preset.faulty, preset.invariant);
        expect(blame).toBeDefined();
        const entries = blame?.entries ?? [];

        // A faulty rung differs when the fixed Program has no rung with that id, or the
        // fixed rung with that id has different contacts or outputs.
        const fixedById = new Map(preset.fixed.rungs.map((r) => [r.id, JSON.stringify(r)]));
        const differs = (rungId: string): boolean => {
          const faultyRung = preset.faulty.rungs.find((r) => r.id === rungId);
          if (faultyRung === undefined) return false;
          return fixedById.get(rungId) !== JSON.stringify(faultyRung);
        };

        // INPUT entries carry rungId ''; only rung entries can name a differing rung.
        const rungEntries = entries.filter((e) => e.op !== 'INPUT');
        for (const entry of rungEntries) {
          expect(preset.faulty.rungs[entry.rungIndex]?.id).toBe(entry.rungId);
        }
        expect(rungEntries.some((e) => differs(e.rungId))).toBe(true);
      }),
      { seed: 49, numRuns: 100 },
    );
  });
});
