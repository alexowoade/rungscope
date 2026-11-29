/**
 * TON timer-on-delay semantics for the reference scan-cycle evaluator.
 *
 * Requirements: 4.1-4.7
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stepScanCycle } from '../../src/plc/scan';
import type { Bit, InputVector, PlcState, Program, TimerSnapshot } from '../../src/plc/types';
import {
  inputSequenceArbitrary,
  inputVectorArbitrary,
  programStateArbitrary,
  validProgramArbitrary,
  zeroState,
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

function hasTonOutput(program: Program): boolean {
  return program.rungs.some((rung) => rung.outputs.some((out) => out.op === 'TON'));
}

/**
 * A valid Program with at least one TON output, a reachable state of it (so timers can be
 * mid-count or done), and the next Input_Vector to apply.
 */
const tonScenarioArbitrary: fc.Arbitrary<Scenario> = programStateArbitrary(
  step,
  { minTimers: 1 },
  8,
)
  .filter(({ program }) => hasTonOutput(program))
  .chain(({ program, state }) =>
    inputVectorArbitrary(program).map((input) => ({ program, state, input })),
  );

/** Independent statement of the TON transition rule (Req 4.1-4.4). */
function expectedTon(prev: TimerSnapshot, preset: number, condition: boolean): TimerSnapshot {
  if (!condition) return { EN: 0, TT: 0, DN: 0, acc: 0 };
  const acc = Math.min(prev.acc + 1, preset);
  const EN: Bit = 1;
  const DN: Bit = acc === preset ? 1 : 0;
  const TT: Bit = EN === 1 && DN === 0 ? 1 : 0;
  return { EN, TT, DN, acc };
}

function fields(t: TimerSnapshot): TimerSnapshot {
  return { EN: t.EN, TT: t.TT, DN: t.DN, acc: t.acc };
}

describe('TON semantics', () => {
  // Feature: plc-verifier, Property 17: For all Scan_Cycles, a TON with a TRUE Rung_Condition
  // sets EN=1, sets acc = min(acc+1, preset), sets DN=1 iff the updated acc equals preset, and
  // sets TT=1 iff updated EN=1 and updated DN=0; a TON with a FALSE Rung_Condition sets EN, TT,
  // DN, and acc to 0.
  // **Validates: Requirements 4.1, 4.2, 4.3, 4.4**
  it('Property 17: TON transition rule', () => {
    fc.assert(
      fc.property(tonScenarioArbitrary, ({ program, state, input }) => {
        const { nextState, snapshot } = stepScanCycle(program, state, input);
        const presets = new Map(program.timers.map((t) => [t.name, t.preset]));

        // Track each Timer through the scan, starting from the supplied state, so every
        // recorded `before` is grounded in real state rather than trusted from telemetry.
        const current = new Map<string, TimerSnapshot>();
        for (const t of program.timers) {
          const s = state.timers[t.name];
          expect(s).toBeDefined();
          if (s !== undefined) current.set(t.name, fields(s));
        }

        let tonCount = 0;
        for (const entry of snapshot.rungs) {
          for (const out of entry.outputs) {
            if (out.op !== 'TON') continue;
            tonCount++;
            const preset = presets.get(out.target);
            const prev = current.get(out.target);
            expect(preset).toBeDefined();
            expect(prev).toBeDefined();
            if (preset === undefined || prev === undefined) continue;

            expect(fields(out.before)).toEqual(prev);
            const expected = expectedTon(prev, preset, entry.condition);
            expect(fields(out.after)).toEqual(expected);
            current.set(out.target, expected);
          }
        }
        expect(tonCount).toBeGreaterThan(0);

        // The resulting PLC_State holds the value of the last TON writer of each Timer,
        // and the preset is carried through unchanged.
        for (const [name, expected] of current) {
          const t = nextState.timers[name];
          expect(t).toBeDefined();
          if (t === undefined) continue;
          expect(fields(t)).toEqual(expected);
          expect(t.preset).toBe(presets.get(name));
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  // Feature: plc-verifier, Property 18: For all Programs and Input_Vector sequences, every
  // Timer satisfies 0 <= acc <= preset after every Scan_Cycle.
  // **Validates: Requirements 4.5**
  it('Property 18: Timer bounds invariant', () => {
    const sequenceArbitrary = validProgramArbitrary({ minTimers: 1 })
      .filter(hasTonOutput)
      .chain((program) =>
        inputSequenceArbitrary(program, 1, 12).map((inputs) => ({ program, inputs })),
      );

    fc.assert(
      fc.property(sequenceArbitrary, ({ program, inputs }) => {
        let state = zeroState(program);
        for (const input of inputs) {
          state = step(program, state, input);
          for (const decl of program.timers) {
            const t = state.timers[decl.name];
            expect(t).toBeDefined();
            if (t === undefined) continue;
            expect(Number.isInteger(t.acc)).toBe(true);
            expect(t.acc).toBeGreaterThanOrEqual(0);
            expect(t.acc).toBeLessThanOrEqual(t.preset);
            expect(t.preset).toBe(decl.preset);
          }
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  // Feature: plc-verifier, Property 19: For all Programs and Input_Vector sequences, every
  // Timer satisfies DN=1 exactly when EN=1 and acc=preset, and TT=1 exactly when EN=1 and
  // DN=0, after every Scan_Cycle.
  // **Validates: Requirements 4.6**
  it('Property 19: Timer status invariant', () => {
    const sequenceArbitrary = validProgramArbitrary({ minTimers: 1 })
      .filter(hasTonOutput)
      .chain((program) =>
        inputSequenceArbitrary(program, 1, 12).map((inputs) => ({ program, inputs })),
      );

    fc.assert(
      fc.property(sequenceArbitrary, ({ program, inputs }) => {
        let state = zeroState(program);
        for (const input of inputs) {
          state = step(program, state, input);
          for (const decl of program.timers) {
            const t = state.timers[decl.name];
            expect(t).toBeDefined();
            if (t === undefined) continue;
            const expectedDN: Bit = t.EN === 1 && t.acc === t.preset ? 1 : 0;
            const expectedTT: Bit = t.EN === 1 && t.DN === 0 ? 1 : 0;
            expect(t.DN).toBe(expectedDN);
            expect(t.TT).toBe(expectedTT);
          }
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  // Feature: plc-verifier, Property 20: For all Programs with a Timer of preset P, holding that
  // Timer's Rung_Condition TRUE for P consecutive Scan_Cycles from acc=0 yields DN=1 after the
  // P-th Scan_Cycle and DN=0 after each earlier Scan_Cycle.
  // **Validates: Requirements 4.7**
  it('Property 20: Timer delay', () => {
    const DELAY_TIMER = 'TDLY';

    /**
     * A generated Program extended with a dedicated Timer `TDLY` (preset P) driven only by a
     * rung `XIC <input> -> TON TDLY`, inserted at a random rung position. The input sequence is
     * a random prefix, one scan with the driving input at 0 (so acc=0 from any reachable
     * state), then P scans with the driving input at 1 and every other input random.
     */
    const delayScenarioArbitrary = validProgramArbitrary()
      .chain((base) =>
        fc
          .tuple(
            fc.integer({ min: 1, max: 5 }),
            fc.constantFrom(...base.inputs),
            fc.integer({ min: 0, max: base.rungs.length }),
          )
          .map(([preset, driver, position]) => {
            const delayRung: Program['rungs'][number] = {
              id: 'RDLY',
              network: {
                path: {
                  elements: [
                    { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: driver } } },
                  ],
                },
              },
              outputs: [{ op: 'TON', timer: DELAY_TIMER }],
            };
            const rungs = [...base.rungs];
            rungs.splice(position, 0, delayRung);
            const program: Program = {
              ...base,
              timers: [...base.timers, { name: DELAY_TIMER, preset }],
              rungs,
            };
            return { program, preset, driver };
          }),
      )
      .chain(({ program, preset, driver }) =>
        fc
          .tuple(
            inputSequenceArbitrary(program, 0, 4),
            inputVectorArbitrary(program),
            inputSequenceArbitrary(program, preset, preset),
          )
          .map(([prefix, reset, hold]) => ({
            program,
            preset,
            prefix: [...prefix, { ...reset, [driver]: 0 as Bit }],
            hold: hold.map((v): InputVector => ({ ...v, [driver]: 1 })),
          })),
      );

    fc.assert(
      fc.property(delayScenarioArbitrary, ({ program, preset, prefix, hold }) => {
        let state = zeroState(program);
        for (const input of prefix) state = step(program, state, input);
        expect(state.timers[DELAY_TIMER]?.acc).toBe(0);

        hold.forEach((input, k) => {
          const { nextState, snapshot } = stepScanCycle(program, state, input);
          const entry = snapshot.rungs.find((r) => r.id === 'RDLY');
          expect(entry?.condition).toBe(true);

          const t = nextState.timers[DELAY_TIMER];
          expect(t).toBeDefined();
          const scansHeld = k + 1;
          expect(t?.DN).toBe(scansHeld === preset ? 1 : 0);
          state = nextState;
        });
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});
