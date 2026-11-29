/**
 * Rung_Trace_Snapshot telemetry produced by the reference scan-cycle evaluator.
 *
 * Requirements: 5.1, 5.2, 5.3, 5.4, 5.5 (Properties 21, 22).
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stepScanCycle } from '../../src/plc/scan';
import type {
  Bit,
  ContactElement,
  ContactTrace,
  InputVector,
  PlcState,
  Program,
  SeriesPath,
  TagRef,
  TimerSnapshot,
} from '../../src/plc/types';
import { inputVectorArbitrary, programStateArbitrary, type StepFn } from '../arbitraries';

const step: StepFn = (p, s, i) => stepScanCycle(p, s, i).nextState;

const SEED = 20240523;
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

describe('Rung_Trace_Snapshot structure', () => {
  // Feature: plc-verifier, Property 21: For all Scan_Results, the Rung_Trace_Snapshot contains
  // exactly one entry per Rung in ascending rung index order, and its scan equals nextState.scan.
  // **Validates: Requirements 5.1, 5.4**
  it('Property 21: Snapshot is one ordered entry per rung with correct scan', () => {
    fc.assert(
      fc.property(scenarioArbitrary, ({ program, state, input }) => {
        const { nextState, snapshot } = stepScanCycle(program, state, input);

        expect(snapshot.scan).toBe(nextState.scan);
        expect(snapshot.rungs).toHaveLength(program.rungs.length);
        snapshot.rungs.forEach((entry, i) => {
          expect(entry.index).toBe(i);
          expect(entry.id).toBe(program.rungs[i]?.id);
          expect(entry.outputs).toHaveLength(program.rungs[i]?.outputs.length ?? -1);
        });
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 22 helpers: independent re-evaluation from recorded telemetry only
// ---------------------------------------------------------------------------

/**
 * Re-evaluates a Contact_Network using the recorded ContactTraces (consumed in left-to-right,
 * depth-first order) instead of PLC_State. Also checks that each recorded Contact matches the
 * AST Contact at that position. Returns the recomputed Rung_Condition.
 */
function reEvalPath(path: SeriesPath, contacts: readonly ContactTrace[], cursor: { i: number }): boolean {
  let all = true;
  for (const el of path.elements) {
    if (!reEvalElement(el, contacts, cursor)) all = false;
  }
  return all;
}

function reEvalElement(el: ContactElement, contacts: readonly ContactTrace[], cursor: { i: number }): boolean {
  if (el.type === 'contact') {
    const rec = contacts[cursor.i];
    cursor.i += 1;
    expect(rec).toBeDefined();
    if (rec === undefined) return false;
    expect(rec.kind).toBe(el.contact.kind);
    expect(rec.ref).toEqual(el.contact.ref);
    return rec.energized;
  }
  let any = false;
  for (const p of el.branch.paths) {
    if (reEvalPath(p, contacts, cursor)) any = true;
  }
  return any;
}

/** Shadow of bits and timers, advanced only from recorded output `after` values. */
interface Shadow {
  readonly bits: Record<string, Bit>;
  readonly timers: Record<string, TimerSnapshot>;
}

function shadowRead(shadow: Shadow, input: InputVector, ref: TagRef): Bit | undefined {
  if (ref.sort === 'timer') return shadow.timers[ref.name]?.[ref.status];
  return Object.prototype.hasOwnProperty.call(input, ref.name) ? input[ref.name] : shadow.bits[ref.name];
}

describe('Rung_Trace_Snapshot consistency', () => {
  // Feature: plc-verifier, Property 22: For all Scan_Results, re-evaluating each recorded Contact
  // from its recorded referenced bit value reproduces the recorded Contact energization, and
  // re-evaluating the Contact_Network from the recorded Contact values reproduces the recorded
  // Rung_Condition; each Output_Instruction entry records before/after values (including Timer
  // EN, TT, DN, acc for TON).
  // **Validates: Requirements 5.2, 5.3, 5.5**
  it('Property 22: Snapshot consistency', () => {
    fc.assert(
      fc.property(scenarioArbitrary, ({ program, state, input }) => {
        const { nextState, snapshot } = stepScanCycle(program, state, input);

        // Shadow starts at the pre-scan state and evolves only through recorded `after` values.
        const shadow: Shadow = { bits: { ...state.bits }, timers: {} };
        for (const [name, t] of Object.entries(state.timers)) {
          shadow.timers[name] = { EN: t.EN, TT: t.TT, DN: t.DN, acc: t.acc };
        }

        snapshot.rungs.forEach((entry, r) => {
          const rung = program.rungs[r];
          expect(rung).toBeDefined();
          if (rung === undefined) return;

          // Contacts: energization follows from recorded bit value (Req 5.2), and the recorded
          // bit value is the value visible at that point in the scan.
          for (const c of entry.contacts) {
            expect(c.energized).toBe(c.kind === 'XIC' ? c.bitValue === 1 : c.bitValue === 0);
            expect(c.bitValue).toBe(shadowRead(shadow, input, c.ref));
          }

          // Network re-evaluated from recorded contacts reproduces the Rung_Condition (Req 5.5).
          const cursor = { i: 0 };
          expect(reEvalPath(rung.network.path, entry.contacts, cursor)).toBe(entry.condition);
          expect(cursor.i).toBe(entry.contacts.length);

          // Outputs: correct op/target, before/after recorded and chained (Req 5.3).
          entry.outputs.forEach((out, k) => {
            const instr = rung.outputs[k];
            expect(instr).toBeDefined();
            if (instr === undefined) return;
            expect(out.op).toBe(instr.op);
            if (out.op === 'TON') {
              expect(instr.op === 'TON' ? instr.timer : undefined).toBe(out.target);
              for (const snap of [out.before, out.after]) {
                expect(Object.keys(snap).sort()).toEqual(['DN', 'EN', 'TT', 'acc']);
              }
              expect(out.before).toEqual(shadow.timers[out.target]);
              shadow.timers[out.target] = out.after;
            } else {
              expect(instr.op !== 'TON' ? instr.target : undefined).toBe(out.target);
              expect(Object.keys(out.before)).toEqual(['bit']);
              expect(Object.keys(out.after)).toEqual(['bit']);
              expect(out.before.bit).toBe(shadow.bits[out.target]);
              shadow.bits[out.target] = out.after.bit;
            }
          });
        });

        // The recorded after-values compose to the actual next state.
        expect(shadow.bits).toEqual(nextState.bits);
        for (const [name, t] of Object.entries(nextState.timers)) {
          expect(shadow.timers[name]).toEqual({ EN: t.EN, TT: t.TT, DN: t.DN, acc: t.acc });
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});
