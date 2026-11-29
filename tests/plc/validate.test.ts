import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Program, Rung } from '../../src/plc/types';
import {
  validateProgram,
  type ValidationError,
  type ValidationErrorCode,
} from '../../src/plc/validate';
import {
  corruptedProgramArbitrary,
  dualCoilProgramArbitrary,
  validProgramArbitrary,
} from '../arbitraries';

/** A minimal valid Program used as the base for each error example. */
const base: Program = {
  inputs: ['Start'],
  bits: ['Motor'],
  timers: [{ name: 'T1', preset: 3 }],
  rungs: [
    {
      id: 'r0',
      network: {
        path: {
          elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Start' } } }],
        },
      },
      outputs: [{ op: 'OTE', target: 'Motor' }],
    },
  ],
};

function rung(id: string, overrides: Partial<Rung> = {}): Rung {
  return { id, network: { path: { elements: [] } }, outputs: [{ op: 'OTE', target: 'Motor' }], ...overrides };
}

function errorsOf(program: Program): readonly ValidationError[] {
  const result = validateProgram(program);
  if (result.valid) throw new Error('expected validation to fail');
  return result.errors;
}

describe('validateProgram', () => {
  it('accepts a well-formed Program', () => {
    expect(validateProgram(base)).toEqual({ valid: true });
  });

  it('reports UNKNOWN_TAG for an undeclared contact tag', () => {
    const program: Program = {
      ...base,
      rungs: [
        rung('r0', {
          network: {
            path: {
              elements: [{ type: 'contact', contact: { kind: 'XIO', ref: { sort: 'tag', name: 'Ghost' } } }],
            },
          },
        }),
      ],
    };
    expect(errorsOf(program)).toEqual([
      expect.objectContaining({ code: 'UNKNOWN_TAG', rungId: 'r0', tag: 'Ghost' }),
    ]);
  });

  it('reports UNKNOWN_TAG for an undeclared coil target and timer status ref', () => {
    const program: Program = {
      ...base,
      rungs: [
        rung('r0', {
          network: {
            path: {
              elements: [
                { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'timer', name: 'T9', status: 'DN' } } },
              ],
            },
          },
          outputs: [{ op: 'OTL', target: 'Nope' }],
        }),
      ],
    };
    const errors = errorsOf(program);
    expect(errors.map((e) => [e.code, e.tag, e.rungId])).toEqual([
      ['UNKNOWN_TAG', 'T9', 'r0'],
      ['UNKNOWN_TAG', 'Nope', 'r0'],
    ]);
  });

  it('reports UNKNOWN_TAG for a TON on an undeclared timer', () => {
    const program: Program = { ...base, rungs: [rung('r0', { outputs: [{ op: 'TON', timer: 'T9' }] })] };
    expect(errorsOf(program)).toEqual([
      expect.objectContaining({ code: 'UNKNOWN_TAG', rungId: 'r0', tag: 'T9' }),
    ]);
  });

  it('reports WRITE_TO_READONLY for a coil targeting an input tag', () => {
    const program: Program = { ...base, rungs: [rung('r0', { outputs: [{ op: 'OTE', target: 'Start' }] })] };
    expect(errorsOf(program)).toEqual([
      expect.objectContaining({ code: 'WRITE_TO_READONLY', rungId: 'r0', tag: 'Start' }),
    ]);
  });

  it('reports WRITE_TO_READONLY for a coil targeting a Timer', () => {
    const program: Program = { ...base, rungs: [rung('r0', { outputs: [{ op: 'OTU', target: 'T1' }] })] };
    expect(errorsOf(program)).toEqual([
      expect.objectContaining({ code: 'WRITE_TO_READONLY', rungId: 'r0', tag: 'T1' }),
    ]);
  });

  it('reports DUPLICATE_RUNG_ID once per repeated id', () => {
    const program: Program = { ...base, rungs: [rung('dup'), rung('dup'), rung('dup')] };
    expect(errorsOf(program)).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_RUNG_ID', rungId: 'dup' }),
    ]);
  });

  it('reports DUPLICATE_TAG for a name declared across categories', () => {
    const program: Program = { ...base, bits: ['Motor', 'Start'] };
    expect(errorsOf(program)).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_TAG', tag: 'Start' }),
    ]);
  });

  it.each([0, -1, 1.5])('reports INVALID_TIMER_PRESET for preset %s', (preset) => {
    const program: Program = { ...base, timers: [{ name: 'T1', preset }] };
    const errors = errorsOf(program);
    expect(errors).toEqual([expect.objectContaining({ code: 'INVALID_TIMER_PRESET', tag: 'T1' })]);
    expect(errors[0]?.message).toContain('T1');
  });

  it('reports EMPTY_OUTPUT for a rung with no outputs', () => {
    const program: Program = { ...base, rungs: [rung('empty', { outputs: [] })] };
    expect(errorsOf(program)).toEqual([
      expect.objectContaining({ code: 'EMPTY_OUTPUT', rungId: 'empty' }),
    ]);
  });

  it('reports TOO_MANY_INPUTS with the count and the limit of 8', () => {
    const inputs = Array.from({ length: 9 }, (_, i) => `I${i}`);
    const program: Program = { ...base, inputs, rungs: [rung('r0')] };
    const errors = errorsOf(program);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe('TOO_MANY_INPUTS');
    expect(errors[0]?.message).toContain('9');
    expect(errors[0]?.message).toContain('8');
  });

  it('accepts exactly 8 inputs', () => {
    const inputs = Array.from({ length: 8 }, (_, i) => `I${i}`);
    expect(validateProgram({ ...base, inputs, rungs: [rung('r0')] })).toEqual({ valid: true });
  });

  it('accepts dual-coil writes to the same bit', () => {
    const program: Program = {
      ...base,
      rungs: [rung('a'), rung('b', { outputs: [{ op: 'OTL', target: 'Motor' }, { op: 'OTU', target: 'Motor' }] })],
    };
    expect(validateProgram(program)).toEqual({ valid: true });
  });
});

/** Which locating fields each error code must carry. */
const REQUIRED_FIELDS: Readonly<Record<ValidationErrorCode, { rungId: boolean; tag: boolean }>> = {
  UNKNOWN_TAG: { rungId: true, tag: true },
  WRITE_TO_READONLY: { rungId: true, tag: true },
  DUPLICATE_RUNG_ID: { rungId: true, tag: false },
  DUPLICATE_TAG: { rungId: false, tag: true },
  INVALID_TIMER_PRESET: { rungId: false, tag: true },
  EMPTY_OUTPUT: { rungId: true, tag: false },
  TOO_MANY_INPUTS: { rungId: false, tag: false },
};

function isKnownCode(code: string): code is ValidationErrorCode {
  return Object.prototype.hasOwnProperty.call(REQUIRED_FIELDS, code);
}

function assertWellFormed(program: Program): void {
  const result = validateProgram(program);
  if (result.valid) {
    expect(result).toEqual({ valid: true });
    return;
  }
  expect(Object.keys(result).sort()).toEqual(['errors', 'valid']);
  expect(result.errors.length).toBeGreaterThan(0);
  for (const error of result.errors) {
    expect(isKnownCode(error.code)).toBe(true);
    expect(typeof error.message).toBe('string');
    expect(error.message.length).toBeGreaterThan(0);
    const required = REQUIRED_FIELDS[error.code];
    if (required.rungId) {
      expect(typeof error.rungId).toBe('string');
      expect(error.rungId?.length).toBeGreaterThan(0);
    }
    if (required.tag) {
      expect(typeof error.tag).toBe('string');
      expect(error.tag?.length).toBeGreaterThan(0);
    }
  }
}

describe('validateProgram properties', () => {
  // Feature: plc-verifier, Property 1: Validation result is always well-formed
  // **Validates: Requirements 1.3**
  it('Property 1: validation result is always well-formed', () => {
    const programArb = fc.oneof(
      validProgramArbitrary().map((program) => ({ program, expectedCode: undefined })),
      corruptedProgramArbitrary(),
    );
    fc.assert(
      fc.property(programArb, ({ program, expectedCode }) => {
        assertWellFormed(program);
        const result = validateProgram(program);
        if (expectedCode === undefined) {
          expect(result.valid).toBe(true);
        } else {
          expect(result.valid).toBe(false);
          if (!result.valid) {
            expect(result.errors.map((e) => e.code)).toContain(expectedCode);
          }
        }
      }),
      { numRuns: 200, seed: 0x5eed0001 },
    );
  });
});

describe('validateProgram dual-coil properties', () => {
  // Feature: plc-verifier, Property 2: Dual-coil writes are accepted
  // **Validates: Requirements 1.11**
  it('Property 2: dual-coil writes are accepted', () => {
    fc.assert(
      fc.property(dualCoilProgramArbitrary(), (program) => {
        expect(validateProgram(program)).toEqual({ valid: true });
      }),
      { numRuns: 200, seed: 0x5eed0002 },
    );
  });
});
