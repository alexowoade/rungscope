/**
 * Equivalence of the compiled integer-slot kernel with the reference evaluator.
 *
 * Requirements: 2.5, 3.1, 4.1, 8.1
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compileKernel, type CompiledKernel } from '../../src/plc/kernel';
import { stepScanCycle } from '../../src/plc/scan';
import { createInitialState } from '../../src/plc/state';
import type { InputVector, PlcState, Program } from '../../src/plc/types';
import { inputSequenceArbitrary, networkArbitrary, validProgramArbitrary } from '../arbitraries';

const SEED = 9090;
const NUM_RUNS = 100;
const MAX_STEPS = 12;

/** Valid Program guaranteed to drive at least one TON (appends a TON rung on T0). */
const timerProgramArbitrary: fc.Arbitrary<Program> = validProgramArbitrary({ minTimers: 1 }).chain(
  (program) => {
    const pool = {
      inputs: program.inputs,
      bits: program.bits,
      timers: program.timers.map((t) => t.name),
    };
    const timer = program.timers[0]?.name ?? 'T0';
    return networkArbitrary(pool, 1).map(
      (network): Program => ({
        ...program,
        rungs: [...program.rungs, { id: 'RTON', network, outputs: [{ op: 'TON', timer }] }],
      }),
    );
  },
);

const scenarioArbitrary = fc
  .oneof(validProgramArbitrary(), timerProgramArbitrary)
  .chain((program) =>
    inputSequenceArbitrary(program, 1, MAX_STEPS).map((inputs) => ({ program, inputs })),
  );

/** Bit and Timer values (plus latched input image) of a reference PlcState. */
function referenceView(state: PlcState): Omit<PlcState, 'scan'> {
  return { inputImage: state.inputImage, bits: state.bits, timers: state.timers };
}

function kernelView(kernel: CompiledKernel, slots: Int32Array): Omit<PlcState, 'scan'> {
  return kernel.decodeSlots(slots);
}

describe('compiled kernel', () => {
  // Feature: plc-verifier, Property 9: Kernel and reference evaluator agree
  // **Validates: Requirements 2.5, 3.1, 4.1, 8.1**
  it('Property 9: step and stepInto (separate and aliased) match stepScanCycle on every scan', () => {
    fc.assert(
      fc.property(scenarioArbitrary, ({ program, inputs }) => {
        const kernel = compileKernel(program);
        let ref = createInitialState(program);
        let pure: Int32Array = kernel.initialSlots();
        let src: Int32Array = kernel.initialSlots();
        let dst: Int32Array = new Int32Array(kernel.slotCount);
        const aliased = kernel.initialSlots();

        expect(kernelView(kernel, pure)).toEqual(referenceView(ref));

        inputs.forEach((input: InputVector) => {
          const bits = kernel.inputBitsFromVector(input);
          ref = stepScanCycle(program, ref, input).nextState;
          const expected = referenceView(ref);

          // step: pure, returns a fresh array and leaves its argument untouched.
          const before = pure.slice();
          const next = kernel.step(pure, bits);
          expect(next).not.toBe(pure);
          expect(pure).toEqual(before);
          pure = next;
          expect(kernelView(kernel, pure)).toEqual(expected);

          // stepInto with distinct src/dst: writes dst, leaves src untouched.
          const srcBefore = src.slice();
          const out = kernel.stepInto(src, dst, bits);
          expect(out).toBe(dst);
          expect(src).toEqual(srcBefore);
          expect(kernelView(kernel, dst)).toEqual(expected);
          [src, dst] = [dst, src];

          // stepInto with src === dst: in-place scan.
          expect(kernel.stepInto(aliased, aliased, bits)).toBe(aliased);
          expect(kernelView(kernel, aliased)).toEqual(expected);

          // All three paths produce the same State_Key, which matches the reference state.
          const key = kernel.encode(pure);
          expect(kernel.encode(src)).toBe(key);
          expect(kernel.encode(aliased)).toBe(key);
          expect(kernel.encode(kernel.slotsFromState(ref))).toBe(key);
        });
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  // Feature: plc-verifier, Property 9: Kernel and reference evaluator agree
  // **Validates: Requirements 2.5, 3.1, 4.1, 8.1**
  it('Property 9: the bit-sliced batch matches step on every lane of every reached state', () => {
    fc.assert(
      fc.property(scenarioArbitrary, ({ program, inputs }) => {
        const kernel = compileKernel(program);
        const batch = kernel.createBatch();
        expect(batch.laneCount).toBe(2 ** kernel.inputCount);
        const lane = new Int32Array(kernel.slotCount);
        let slots = kernel.initialSlots();
        // The initial state plus every state along the input sequence.
        const sources = [slots];
        for (const input of inputs) {
          slots = kernel.step(slots, kernel.inputBitsFromVector(input));
          sources.push(slots);
        }
        for (const src of sources) {
          const before = src.slice();
          batch.expand(src);
          expect(src).toEqual(before);
          // Compare without `expect` per lane (up to 256 lanes per source); report the first miss.
          for (let m = 0; m < batch.laneCount; m++) {
            const expected = kernel.step(src, m);
            batch.laneSlots(m, lane, 0);
            const slotsMatch = lane.every((v, j) => v === expected[j]);
            const keyMatch = batch.keys === null || batch.keys[m] === kernel.encode(expected);
            if (!slotsMatch || !keyMatch) {
              expect({ lane: m, slots: Array.from(lane), key: batch.keys?.[m] }).toEqual({
                lane: m,
                slots: Array.from(expected),
                key: batch.keys === null ? undefined : kernel.encode(expected),
              });
            }
          }
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});
