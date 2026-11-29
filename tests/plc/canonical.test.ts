import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { programMutationArbitrary, validProgramArbitrary } from '../arbitraries';
import { deserializeProgram, serializeProgram } from '../../src/plc/canonical';
import { circuitDigest } from '../../src/plc/digest';
import { sha256Hex } from '../../src/plc/sha256';
import type { Program } from '../../src/plc/types';
import { utf8Encode } from '../../src/plc/utf8';

/** Start/stop motor seal-in with a TON-gated run lamp, covering branches, all ops, and timer refs. */
const example: Program = {
  inputs: ['stop', 'start'],
  bits: ['motor', 'lamp'],
  timers: [{ name: 'T1', preset: 3 }],
  rungs: [
    {
      id: 'seal-in',
      network: {
        path: {
          elements: [
            {
              type: 'branch',
              branch: {
                paths: [
                  { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'start' } } }] },
                  { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'motor' } } }] },
                ],
              },
            },
            { type: 'contact', contact: { kind: 'XIO', ref: { sort: 'tag', name: 'stop' } } },
          ],
        },
      },
      outputs: [{ op: 'OTE', target: 'motor' }],
    },
    {
      id: 'delay',
      network: {
        path: { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'motor' } } }] },
      },
      outputs: [{ op: 'TON', timer: 'T1' }],
    },
    {
      id: 'lamp',
      network: {
        path: {
          elements: [
            { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'timer', name: 'T1', status: 'DN' } } },
          ],
        },
      },
      outputs: [
        { op: 'OTL', target: 'lamp' },
        { op: 'OTU', target: 'lamp' },
      ],
    },
    { id: 'empty', network: { path: { elements: [] } }, outputs: [{ op: 'OTL', target: 'lamp' }] },
  ],
};

describe('circuitDigest', () => {
  it('equals sha256Hex(utf8Encode(serializeProgram(p))) for a fixed Program', () => {
    const expected = sha256Hex(utf8Encode(serializeProgram(example)));
    expect(circuitDigest(example)).toBe(expected);
    expect(circuitDigest(example)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not mutate the Program', () => {
    const before = JSON.stringify(example);
    circuitDigest(example);
    expect(JSON.stringify(example)).toBe(before);
  });
});

describe('serializeProgram', () => {
  it('sorts tag declarations by name and preserves rung order', () => {
    const parsed: unknown = JSON.parse(serializeProgram(example));
    expect(parsed).toMatchObject({
      inputs: ['start', 'stop'],
      bits: ['lamp', 'motor'],
    });
    const text = serializeProgram(example);
    expect(text.indexOf('"seal-in"')).toBeLessThan(text.indexOf('"delay"'));
    expect(text.indexOf('"OTL"')).toBeLessThan(text.indexOf('"OTU"'));
  });
});

describe('deserializeProgram', () => {
  it('reconstructs a Program that re-serializes identically', () => {
    const text = serializeProgram(example);
    expect(serializeProgram(deserializeProgram(text))).toBe(text);
  });

  const valid = serializeProgram(example);
  const malformed: readonly [string, string][] = [
    ['invalid JSON', '{"inputs":'],
    ['empty text', ''],
    ['top-level array', '[]'],
    ['top-level null', 'null'],
    ['missing key', '{"bits":[],"inputs":[],"rungs":[]}'],
    ['extra top-level key', '{"bits":[],"extra":1,"inputs":[],"rungs":[],"timers":[]}'],
    ['non-string input tag', '{"bits":[],"inputs":[1],"rungs":[],"timers":[]}'],
    ['non-numeric timer preset', '{"bits":[],"inputs":[],"rungs":[],"timers":[{"name":"T","preset":"3"}]}'],
    ['unknown output op', valid.replace('"op":"OTE"', '"op":"OTX"')],
    ['unknown contact kind', valid.replace('"kind":"XIO"', '"kind":"XIX"')],
    ['unknown timer status bit', valid.replace('"status":"DN"', '"status":"ACC"')],
    ['unknown ref sort', valid.replace('"sort":"tag"', '"sort":"word"')],
    ['coil with timer field', valid.replace('"op":"OTE","target":"motor"', '"op":"OTE","timer":"motor"')],
  ];

  it.each(malformed)('rejects %s', (_label, text) => {
    expect(() => deserializeProgram(text)).toThrow(/Malformed canonical Program/);
  });

  it('rejects branch nesting deeper than the limit', () => {
    let element = '{"contact":{"kind":"XIC","ref":{"name":"a","sort":"tag"}},"type":"contact"}';
    for (let i = 0; i < 70; i += 1) {
      element = `{"branch":{"paths":[{"elements":[${element}]}]},"type":"branch"}`;
    }
    const text = `{"bits":[],"inputs":["a"],"rungs":[{"id":"r","network":{"path":{"elements":[${element}]}},"outputs":[]}],"timers":[]}`;
    expect(() => deserializeProgram(text)).toThrow(/branch nesting exceeds/);
  });
});

// ---------------------------------------------------------------------------
// Property tests
// ---------------------------------------------------------------------------

/**
 * Rebuilds `value` with every plain object's keys inserted in a rotated order.
 * Arrays keep their element order. `salts` drives the rotation per object so
 * different objects get different key orders. Semantic content is unchanged.
 */
function reorderKeys<T>(value: T, salts: readonly number[]): T {
  let counter = 0;
  const visit = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      const items: readonly unknown[] = v;
      return items.map(visit);
    }
    if (typeof v === 'object' && v !== null) {
      const entries = Object.entries(v);
      const salt = salts.length === 0 ? 0 : (salts[counter % salts.length] ?? 0);
      counter += 1;
      const shift = entries.length === 0 ? 0 : salt % entries.length;
      const rotated = [...entries.slice(shift), ...entries.slice(0, shift)];
      const reversed = salt % 2 === 1 ? rotated.reverse() : rotated;
      const out: Record<string, unknown> = {};
      for (const [key, child] of reversed) out[key] = visit(child);
      return out;
    }
    return v;
  };
  return visit(value) as T;
}

function permutation<T>(items: readonly T[]): fc.Arbitrary<T[]> {
  return fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });
}

describe('canonical serialization properties', () => {
  // Feature: plc-verifier, Property 23: Canonical serialization ignores key and declaration order
  it('Property 23: output is identical under key-order and tag-declaration permutations', () => {
    /** **Validates: Requirements 6.3** */
    const arb = validProgramArbitrary().chain((program) =>
      fc.record({
        program: fc.constant(program),
        inputs: permutation(program.inputs),
        bits: permutation(program.bits),
        timers: permutation(program.timers),
        salts: fc.array(fc.nat({ max: 1000 }), { minLength: 1, maxLength: 16 }),
      }),
    );
    fc.assert(
      fc.property(arb, ({ program, inputs, bits, timers, salts }) => {
        const permuted: Program = reorderKeys({ ...program, inputs, bits, timers }, salts);
        expect(serializeProgram(permuted)).toBe(serializeProgram(program));
      }),
      { numRuns: 200, seed: 23 },
    );
  });
});

describe('digest properties', () => {
  // Feature: plc-verifier, Property 24: Digest determinism
  it('Property 24: computing the Circuit_Digest twice yields identical 64-char lowercase hex', () => {
    /** **Validates: Requirements 6.6** */
    fc.assert(
      fc.property(validProgramArbitrary(), (program) => {
        const first = circuitDigest(program);
        const second = circuitDigest(program);
        // A structurally equal copy is a fresh WeakMap key, so this recomputes from scratch
        // and checks determinism of the hash itself, not just the cache.
        const copy: Program = structuredClone(program);
        const recomputed = circuitDigest(copy);
        expect(first).toMatch(/^[0-9a-f]{64}$/);
        expect(second).toBe(first);
        expect(recomputed).toBe(first);
      }),
      { numRuns: 200, seed: 24 },
    );
  });
});

describe('digest sensitivity properties', () => {
  // Feature: plc-verifier, Property 25: Digest sensitivity
  it('Property 25: any single-field mutation produces a different Circuit_Digest', () => {
    /** **Validates: Requirements 6.4, 6.7** */
    fc.assert(
      fc.property(programMutationArbitrary(), ({ original, mutated, description }) => {
        const before = circuitDigest(original);
        const after = circuitDigest(mutated);
        expect(after, description).toMatch(/^[0-9a-f]{64}$/);
        expect(after, description).not.toBe(before);
      }),
      { numRuns: 200, seed: 25 },
    );
  });
});

describe('serialization round-trip properties', () => {
  // Feature: plc-verifier, Property 26: Serialization round-trip
  it('Property 26: serialize, deserialize, serialize yields the first serialization', () => {
    /** **Validates: Requirements 6.4, 6.8, 6.9** */
    fc.assert(
      fc.property(validProgramArbitrary(), (program) => {
        const first = serializeProgram(program);
        const restored = deserializeProgram(first);
        expect(serializeProgram(restored)).toBe(first);
        expect(circuitDigest(restored)).toBe(circuitDigest(program));
      }),
      { numRuns: 200, seed: 26 },
    );
  });
});
