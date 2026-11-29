import { describe, expect, it } from 'vitest';
import type { Program } from '../../src/plc/types';
import fc from 'fast-check';
import { assertInputVector, createInitialState } from '../../src/plc/state';
import { validProgramArbitrary } from '../arbitraries';

/** Minimal valid Program with two input tags. */
const program: Program = {
  inputs: ['Start', 'Stop'],
  bits: ['Motor'],
  timers: [],
  rungs: [
    {
      id: 'R0',
      network: {
        path: {
          elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Start' } } }],
        },
      },
      outputs: [{ op: 'OTE', target: 'Motor' }],
    },
  ],
};

describe('assertInputVector (Req 2.11)', () => {
  it('accepts a vector assigning every declared input tag', () => {
    expect(() => assertInputVector(program, { Start: 1, Stop: 0 })).not.toThrow();
  });

  it('throws naming the omitted declared input tag', () => {
    expect(() => assertInputVector(program, { Start: 1 })).toThrow(/"Stop"/);
  });

  it('throws naming the undeclared input tag', () => {
    expect(() => assertInputVector(program, { Start: 1, Stop: 0, Ghost: 1 })).toThrow(/"Ghost"/);
  });
});

describe('createInitialState (Req 2.1)', () => {
  // Feature: plc-verifier, Property 3: Initial state is fully zeroed
  // **Validates: Requirements 2.1**
  it('Property 3: every input, bit, and Timer EN/TT/DN/acc is 0 and scan is 0', () => {
    fc.assert(
      fc.property(validProgramArbitrary(), (p) => {
        const s = createInitialState(p);
        expect(s.scan).toBe(0);
        expect(Object.keys(s.inputImage).sort()).toEqual([...p.inputs].sort());
        for (const name of p.inputs) expect(s.inputImage[name]).toBe(0);
        expect(Object.keys(s.bits).sort()).toEqual([...p.bits].sort());
        for (const name of p.bits) expect(s.bits[name]).toBe(0);
        expect(Object.keys(s.timers).sort()).toEqual(p.timers.map((t) => t.name).sort());
        for (const t of p.timers) {
          expect(s.timers[t.name]).toEqual({ EN: 0, TT: 0, DN: 0, acc: 0, preset: t.preset });
        }
      }),
      { numRuns: 100, seed: 20250203 },
    );
  });
});
