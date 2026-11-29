/**
 * Output instruction semantics (OTE / OTL / OTU) for the reference scan-cycle evaluator.
 *
 * Requirements: 3.1-3.5 (Properties 15-16 are appended by later tasks).
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stepScanCycle } from '../../src/plc/scan';
import type { Bit, InputVector, PlcState, Program } from '../../src/plc/types';
import {
  dualCoilProgramArbitrary,
  inputSequenceArbitrary,
  inputVectorArbitrary,
  networkArbitrary,
  validProgramArbitrary,
  zeroState,
  programStateArbitrary,
  reachableStateArbitrary,
  type StepFn,
} from '../arbitraries';

const step: StepFn = (p, s, i) => stepScanCycle(p, s, i).nextState;

const SEED = 20240515;
const NUM_RUNS = 200;

interface Scenario {
  readonly program: Program;
  readonly state: PlcState;
  readonly input: InputVector;
}

/** A valid Program, a reachable state of it, and the next Input_Vector to apply. */
const scenarioArbitrary: fc.Arbitrary<Scenario> = programStateArbitrary(step, {}, 6).chain(
  ({ program, state }) => inputVectorArbitrary(program).map((input) => ({ program, state, input })),
);

/** Last coil writer of each bit tag in program order: rung index and opcode. */
function lastCoilWriters(program: Program): Map<string, { rung: number; op: 'OTE' | 'OTL' | 'OTU' }> {
  const last = new Map<string, { rung: number; op: 'OTE' | 'OTL' | 'OTU' }>();
  program.rungs.forEach((rung, ri) => {
    for (const out of rung.outputs) {
      if (out.op !== 'TON') last.set(out.target, { rung: ri, op: out.op });
    }
  });
  return last;
}

describe('OTE semantics', () => {
  // Feature: plc-verifier, Property 13: For all Scan_Cycles, an OTE instruction leaves its
  // target bit equal to 1 when its Rung_Condition is TRUE and 0 when FALSE (subject to later
  // writers in the same scan).
  // **Validates: Requirements 3.1**
  it('Property 13: OTE writes the rung condition', () => {
    fc.assert(
      fc.property(scenarioArbitrary, ({ program, state, input }) => {
        const { nextState, snapshot } = stepScanCycle(program, state, input);

        // Immediately after each OTE executes, its target equals the Rung_Condition.
        for (const entry of snapshot.rungs) {
          const expected: Bit = entry.condition ? 1 : 0;
          for (const out of entry.outputs) {
            if (out.op === 'OTE') expect(out.after.bit).toBe(expected);
          }
        }

        // When an OTE is the last writer of a bit in the scan, the bit keeps that value.
        for (const [tag, writer] of lastCoilWriters(program)) {
          if (writer.op !== 'OTE') continue;
          const entry = snapshot.rungs[writer.rung];
          expect(entry).toBeDefined();
          if (entry === undefined) continue;
          expect(nextState.bits[tag]).toBe(entry.condition ? 1 : 0);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

describe('OTL / OTU semantics', () => {
  // Feature: plc-verifier, Property 14: For all Scan_Cycles, an OTL with a TRUE Rung_Condition
  // sets its bit to 1 and with a FALSE condition leaves it unchanged, and an OTU with a TRUE
  // Rung_Condition sets its bit to 0 and with a FALSE condition leaves it unchanged.
  // **Validates: Requirements 3.2, 3.3, 3.4, 3.5**
  it('Property 14: latch and unlatch semantics', () => {
    fc.assert(
      fc.property(scenarioArbitrary, ({ program, state, input }) => {
        const { snapshot } = stepScanCycle(program, state, input);

        // Track the working bit values independently, starting from the supplied state,
        // so each instruction's recorded "before" is checked against the real prior value.
        const working: Record<string, Bit> = { ...state.bits };
        for (const entry of snapshot.rungs) {
          for (const out of entry.outputs) {
            if (out.op === 'TON') continue;
            const prior = working[out.target];
            expect(out.before).toEqual({ bit: prior });
            let expected: Bit | undefined;
            if (out.op === 'OTL') expected = entry.condition ? 1 : prior;
            else if (out.op === 'OTU') expected = entry.condition ? 0 : prior;
            else expected = entry.condition ? 1 : 0;
            expect(out.after).toEqual({ bit: expected });
            if (expected !== undefined) working[out.target] = expected;
          }
        }
      }),
      { seed: SEED + 14, numRuns: NUM_RUNS },
    );
  });
});

/**
 * Dual-coil scenarios: Programs where at least two Rungs write the same bit tag, a reachable
 * state of that Program, and the next Input_Vector. Guarantees multi-writer scans are exercised.
 */
const dualCoilScenarioArbitrary: fc.Arbitrary<Scenario> = dualCoilProgramArbitrary().chain((program) =>
  fc
    .tuple(reachableStateArbitrary(program, step, 6), inputVectorArbitrary(program))
    .map(([{ state }, input]) => ({ program, state, input })),
);

type CoilOpName = 'OTE' | 'OTL' | 'OTU';

/** Every coil writer of each bit tag, in program order (rung index, then output index). */
function coilWritersInOrder(program: Program): Map<string, { rung: number; op: CoilOpName }[]> {
  const writers = new Map<string, { rung: number; op: CoilOpName }[]>();
  program.rungs.forEach((rung, ri) => {
    for (const out of rung.outputs) {
      if (out.op === 'TON') continue;
      const list = writers.get(out.target) ?? [];
      list.push({ rung: ri, op: out.op });
      writers.set(out.target, list);
    }
  });
  return writers;
}

describe('Last writer wins', () => {
  // Feature: plc-verifier, Property 15: For all Scan_Cycles in which multiple Output_Instructions
  // write the same bit, the bit's value after the Scan_Cycle equals the effect of the last such
  // instruction in program order.
  // **Validates: Requirements 3.6**
  it('Property 15: last writer wins within a scan', () => {
    fc.assert(
      fc.property(dualCoilScenarioArbitrary, ({ program, state, input }) => {
        const { nextState, snapshot } = stepScanCycle(program, state, input);
        const writers = coilWritersInOrder(program);

        // The generator guarantees at least one multi-writer bit.
        const multi = [...writers.entries()].filter(([, list]) => list.length >= 2);
        expect(multi.length).toBeGreaterThan(0);

        for (const [tag, list] of multi) {
          // Effect computed without the recorded before/after values: walk writers from the
          // last one backward. OTE always decides the value; OTL/OTU decide it only when their
          // Rung_Condition is TRUE, otherwise they leave the value from earlier writers.
          let expected: Bit | undefined;
          for (let k = list.length - 1; k >= 0 && expected === undefined; k--) {
            const w = list[k];
            if (w === undefined) continue;
            const entry = snapshot.rungs[w.rung];
            expect(entry).toBeDefined();
            if (entry === undefined) continue;
            if (w.op === 'OTE') expected = entry.condition ? 1 : 0;
            else if (entry.condition) expected = w.op === 'OTL' ? 1 : 0;
          }
          // No writer had an effect: the bit keeps its value from the prior PLC_State.
          if (expected === undefined) expected = state.bits[tag];
          expect(nextState.bits[tag]).toBe(expected);

          // The final value also equals the "after" of the last writer in program order.
          const last = list[list.length - 1];
          if (last === undefined) continue;
          const lastEntry = snapshot.rungs[last.rung];
          const lastTrace = lastEntry?.outputs.filter((o) => o.op !== 'TON' && o.target === tag).at(-1);
          expect(lastTrace?.after).toEqual({ bit: nextState.bits[tag] });
        }
      }),
      { seed: SEED + 15, numRuns: NUM_RUNS },
    );
  });
});

interface LatchScenario {
  readonly program: Program;
  readonly inputs: readonly InputVector[];
}

/**
 * A valid Program extended with a fresh bit `BL` that only an appended OTL rung and an
 * appended OTU rung write, plus an Input_Vector sequence. The appended networks read from the
 * full tag pool (including `BL`), so latch-only bits are always present and exercised.
 */
const latchScenarioArbitrary: fc.Arbitrary<LatchScenario> = validProgramArbitrary({ maxRungs: 6 })
  .chain((base) => {
    const pool = {
      inputs: base.inputs,
      bits: [...base.bits, 'BL'],
      timers: base.timers.map((t) => t.name),
    };
    return fc
      .tuple(networkArbitrary(pool), networkArbitrary(pool), fc.boolean())
      .map(([netL, netU, latchFirst]): Program => {
        const otl = { id: 'RLATCH', network: netL, outputs: [{ op: 'OTL' as const, target: 'BL' }] };
        const otu = { id: 'RUNLATCH', network: netU, outputs: [{ op: 'OTU' as const, target: 'BL' }] };
        return {
          ...base,
          bits: pool.bits,
          rungs: [...base.rungs, ...(latchFirst ? [otl, otu] : [otu, otl])],
        };
      });
  })
  .chain((program) => inputSequenceArbitrary(program, 1, 10).map((inputs) => ({ program, inputs })));

/** Bits that no OTE writes (written only by OTL/OTU, or not written at all). */
function latchOnlyBits(program: Program): readonly string[] {
  const oteTargets = new Set<string>();
  for (const rung of program.rungs) {
    for (const out of rung.outputs) if (out.op === 'OTE') oteTargets.add(out.target);
  }
  return program.bits.filter((b) => !oteTargets.has(b));
}

describe('Latch retention', () => {
  // Feature: plc-verifier, Property 16: For all Programs and Input_Vector sequences, a bit
  // written only by OTL/OTU instructions changes value between consecutive Scan_Cycles only when
  // an OTL or OTU targeting that bit had a TRUE Rung_Condition during that Scan_Cycle.
  // **Validates: Requirements 3.7**
  it('Property 16: latch retention', () => {
    fc.assert(
      fc.property(latchScenarioArbitrary, ({ program, inputs }) => {
        const tags = latchOnlyBits(program);
        expect(tags).toContain('BL');

        let state = zeroState(program);
        for (const input of inputs) {
          const { nextState, snapshot } = stepScanCycle(program, state, input);
          for (const tag of tags) {
            if (nextState.bits[tag] === state.bits[tag]) continue;
            // The bit changed: some OTL/OTU on it must have fired with a TRUE condition.
            const fired = snapshot.rungs.some(
              (entry) =>
                entry.condition &&
                entry.outputs.some((o) => (o.op === 'OTL' || o.op === 'OTU') && o.target === tag),
            );
            expect(fired).toBe(true);
          }
          state = nextState;
        }
      }),
      { seed: SEED + 16, numRuns: NUM_RUNS },
    );
  });
});
