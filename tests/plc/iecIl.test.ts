/**
 * IL codec tests: round trip and determinism properties, parser error unit tests.
 *
 * Requirements: 3.2-3.10
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parseIlToCircuit, serializeCircuitToIl, type IlError } from '../../src/plc/iecIl';
import type { ContactElement, Program } from '../../src/plc/types';
import type { Invariant } from '../../src/verifier/invariant';
import { PRESET_REGISTRY } from '../../src/presets/registry';
import { invariantArbitrary, validProgramArbitrary } from '../arbitraries';

const ZERO_PATH_BRANCH: ContactElement = { type: 'branch', branch: { paths: [] } };

/** The shared arbitrary never builds zero-path branches, so some runs wrap/insert them. */
function withZeroPathBranches(program: Program, mode: number): Program {
  const [first, ...rest] = program.rungs;
  if (first === undefined || mode % 3 === 0) return program;
  const elements = first.network.path.elements;
  const network =
    mode % 3 === 1
      ? { path: { elements: [ZERO_PATH_BRANCH, ...elements] } }
      : {
          path: {
            elements: [
              {
                type: 'branch' as const,
                branch: {
                  paths: [{ elements }, { elements: [ZERO_PATH_BRANCH] }, { elements: [] }],
                },
              },
            ],
          },
        };
  return { ...program, rungs: [{ ...first, network }, ...rest] };
}

const circuitArbitrary: fc.Arbitrary<{ program: Program; invariant: Invariant }> = fc
  .tuple(validProgramArbitrary(), fc.nat(8))
  .map(([program, mode]) => withZeroPathBranches(program, mode))
  .chain((program) => invariantArbitrary(program).map((invariant) => ({ program, invariant })));

function errorsOf(text: string): readonly IlError[] {
  const result = parseIlToCircuit(text);
  if (result.ok) throw new Error('expected a parse failure');
  return result.errors;
}

const MINIMAL = [
  'INPUTS Start_PB',
  'BITS Motor',
  'RUNG r1',
  '  LD Start_PB',
  '  ST Motor',
  'INVARIANT Motor',
].join('\n');

describe('IL codec properties', () => {
  // Feature: live-editor-fmea, Property 1: IL round trip
  it('Property 1: parse(serialize(circuit)) equals the circuit', () => {
    fc.assert(
      fc.property(circuitArbitrary, ({ program, invariant }) => {
        const result = parseIlToCircuit(serializeCircuitToIl(program, invariant));
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.program).toEqual(program);
          expect(result.invariant).toEqual(invariant);
        }
      }),
      { numRuns: 200 },
    );
  });

  // Feature: live-editor-fmea, Property 2: IL serialization determinism
  it('Property 2: serialization is deterministic and stable under reparse', () => {
    fc.assert(
      fc.property(circuitArbitrary, ({ program, invariant }) => {
        const first = serializeCircuitToIl(program, invariant);
        expect(serializeCircuitToIl(program, invariant)).toBe(first);
        const parsed = parseIlToCircuit(first);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) expect(serializeCircuitToIl(parsed.program, parsed.invariant)).toBe(first);
      }),
      { numRuns: 100 },
    );
  });

  it('round-trips every preset circuit, faulty and fixed', () => {
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        const result = parseIlToCircuit(serializeCircuitToIl(program, preset.invariant));
        expect(result).toEqual({ ok: true, program, invariant: preset.invariant });
      }
    }
  });
});

describe('IL parser errors', () => {
  it('parses the minimal circuit', () => {
    expect(parseIlToCircuit(MINIMAL).ok).toBe(true);
  });

  it('reports an unknown mnemonic with its line and token', () => {
    const errors = errorsOf(MINIMAL.replace('ST Motor', 'STORE Motor'));
    expect(errors).toContainEqual({ line: 5, message: 'Unknown instruction "STORE".' });
  });

  it('reports an unbalanced AND( at the line of the opener', () => {
    const text = ['INPUTS A', 'BITS M', 'RUNG r', 'AND(', 'LD A', 'ST M', 'INVARIANT M'].join('\n');
    // The opener sits on line 4; its missing ")" is reported there.
    expect(errorsOf(text).some((e) => e.line === 4 && e.message.includes('AND('))).toBe(true);
  });

  it('reports an unbalanced OR( at the line of the opener', () => {
    const text = [
      'INPUTS A, B', 'BITS M', 'RUNG r', 'AND(', 'LD A', 'OR(', 'LD B', 'ST M', 'INVARIANT M',
    ].join('\n');
    expect(errorsOf(text).some((e) => e.line === 6 && e.message.includes('OR('))).toBe(true);
  });

  it('reports a stray ")" at its own line', () => {
    const text = MINIMAL.replace('ST Motor', 'ST Motor\n)');
    expect(errorsOf(text)).toContainEqual({
      line: 6,
      message: 'Unbalanced ")": no matching "AND(" or "OR(".',
    });
  });

  it('reports malformed declarations', () => {
    expect(errorsOf(MINIMAL.replace('INPUTS Start_PB', 'INPUTS Start PB!'))[0]?.line).toBe(1);
    expect(errorsOf(MINIMAL.replace('INPUTS Start_PB', 'TIMERS T0=abc')).some((e) => e.line === 1)).toBe(true);
  });

  it('rejects TRUE and FALSE as names', () => {
    const asInput = errorsOf(MINIMAL.replace('INPUTS Start_PB', 'INPUTS TRUE'));
    expect(asInput[0]).toEqual({ line: 1, message: 'RESERVED_NAME: "TRUE" cannot be declared in INPUTS.' });
    const asRung = errorsOf(MINIMAL.replace('RUNG r1', 'RUNG FALSE'));
    expect(asRung.some((e) => e.line === 3 && e.message.startsWith('RESERVED_NAME'))).toBe(true);
    const asOperand = errorsOf(MINIMAL.replace('LD Start_PB', 'LD TRUE\n  AND TRUE'));
    expect(asOperand.some((e) => e.message.startsWith('RESERVED_NAME'))).toBe(true);
  });

  it('forwards validator errors: program-wide at line 1, rung-level at the RUNG line', () => {
    const duplicate = errorsOf(MINIMAL.replace('BITS Motor', 'BITS Motor, Start_PB'));
    expect(duplicate[0]?.line).toBe(1);
    expect(duplicate[0]?.message.startsWith('DUPLICATE_TAG:')).toBe(true);

    const unknown = errorsOf(MINIMAL.replace('LD Start_PB', 'LD Nowhere'));
    expect(unknown[0]?.line).toBe(3);
    expect(unknown[0]?.message.startsWith('UNKNOWN_TAG:')).toBe(true);
  });

  it('forwards invariant validation errors at the INVARIANT line', () => {
    const errors = errorsOf(MINIMAL.replace('INVARIANT Motor', 'INVARIANT Ghost'));
    expect(errors[0]?.line).toBe(6);
    expect(errors[0]?.message.startsWith('UNKNOWN_TAG:')).toBe(true);
  });

  it('reports a missing INVARIANT line', () => {
    expect(errorsOf(MINIMAL.replace('INVARIANT Motor', '')).some((e) => e.message === 'Missing INVARIANT line.')).toBe(true);
  });

  it('reports a malformed INVARIANT expression', () => {
    const errors = errorsOf(MINIMAL.replace('INVARIANT Motor', 'INVARIANT NOT(Motor, Motor)'));
    expect(errors[0]).toEqual({ line: 6, message: 'Invariant: NOT takes exactly one operand.' });
  });

  it('reports several errors together, ordered by line', () => {
    const text = MINIMAL.replace('LD Start_PB', 'LOAD Start_PB').replace('ST Motor', 'STORE Motor');
    const lines = errorsOf(text).map((e) => e.line);
    expect(lines).toEqual([4, 5]);
  });

  it('keeps a bare contact distinct from a one-path branch wrapping it', () => {
    const bare = parseIlToCircuit(MINIMAL);
    const wrapped = parseIlToCircuit(MINIMAL.replace('  LD Start_PB', '  AND(\n  LD Start_PB\n  )'));
    expect(bare.ok && wrapped.ok).toBe(true);
    if (bare.ok && wrapped.ok) {
      expect(bare.program.rungs[0]?.network.path.elements[0]?.type).toBe('contact');
      expect(wrapped.program.rungs[0]?.network.path.elements[0]?.type).toBe('branch');
      expect(bare.program).not.toEqual(wrapped.program);
    }
  });

  it('never throws on arbitrary text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        const result = parseIlToCircuit(text);
        if (!result.ok) {
          expect(result.errors.length).toBeGreaterThan(0);
          for (const e of result.errors) expect(e.line).toBeGreaterThanOrEqual(1);
        }
      }),
      { numRuns: 200 },
    );
  });
});
