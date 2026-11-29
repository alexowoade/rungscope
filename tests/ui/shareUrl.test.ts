/**
 * Share_Codec tests: round trip property and decode failures (pure, no DOM).
 *
 * Requirements: 9.1, 9.2, 9.3, 9.7, 9.8
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { serializeCircuitToIl } from '../../src/plc/iecIl';
import type { Program } from '../../src/plc/types';
import { utf8Encode } from '../../src/plc/utf8';
import { decodeShareHash, encodeShareHash } from '../../src/ui/shareUrl';
import type { Invariant } from '../../src/verifier/invariant';
import { invariantArbitrary, validProgramArbitrary } from '../arbitraries';

const MINIMAL: Program = {
  inputs: ['Start_PB'],
  bits: ['Motor'],
  timers: [],
  rungs: [
    {
      id: 'r1',
      network: { path: { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Start_PB' } } }] } },
      outputs: [{ op: 'OTE', target: 'Motor' }],
    },
  ],
};
const MINIMAL_INVARIANT: Invariant = { node: 'ref', ref: { sort: 'tag', name: 'Motor' } };

/** Independent base64url of arbitrary text, using the platform encoder. */
function platformBase64url(text: string): string {
  return btoa(String.fromCharCode(...utf8Encode(text)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function firstError(hash: string): { line: number; message: string } {
  const result = decodeShareHash(hash);
  if (result.ok) throw new Error('expected a decode failure');
  const [first] = result.errors;
  if (first === undefined) throw new Error('no errors reported');
  return first;
}

describe('share link codec', () => {
  // Feature: live-editor-fmea, Property 5: Share link round trip
  it('Property 5: decode(encode(circuit)) equals the circuit, in a URL-safe unpadded hash', () => {
    fc.assert(
      fc.property(
        validProgramArbitrary().chain((program) =>
          invariantArbitrary(program).map((invariant) => ({ program, invariant })),
        ),
        ({ program, invariant }) => {
          const hash = encodeShareHash(program, invariant);
          expect(hash).toMatch(/^#rung=[A-Za-z0-9_-]*$/);
          const result = decodeShareHash(hash);
          expect(result.ok).toBe(true);
          if (result.ok) {
            expect(result.program).toEqual(program);
            expect(result.invariant).toEqual(invariant);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('matches the platform base64url of the IL text', () => {
    expect(encodeShareHash(MINIMAL, MINIMAL_INVARIANT)).toBe(
      `#rung=${platformBase64url(serializeCircuitToIl(MINIMAL, MINIMAL_INVARIANT))}`,
    );
  });

  it('rejects characters outside the base64url alphabet', () => {
    expect(firstError('#rung=abc+def/').message).toBe('Share link is not valid base64url.');
    expect(firstError('#rung=ab cd').line).toBe(1);
  });

  it('rejects a truncated payload', () => {
    const hash = encodeShareHash(MINIMAL, MINIMAL_INVARIANT);
    expect(decodeShareHash(hash.slice(0, hash.length - 7)).ok).toBe(false);
    expect(firstError('#rung=A').message).toBe('Share link is not valid base64url.');
  });

  it('rejects a hash without a rung value', () => {
    expect(firstError('').message).toBe('Share link has no "rung=" value.');
    expect(firstError('#other=1').message).toBe('Share link has no "rung=" value.');
  });

  it('rejects payloads that are not valid UTF-8', () => {
    expect(firstError('#rung=_w').message).toBe('Share link does not contain valid UTF-8 text.');
  });

  it('rejects a multi-byte rung id the same way as the IL validator, with its line', () => {
    const program: Program = { ...MINIMAL, rungs: [{ ...MINIMAL.rungs[0], id: 'Rü' } as Program['rungs'][number]] };
    const error = firstError(encodeShareHash(program, MINIMAL_INVARIANT));
    expect(error.line).toBe(3);
    expect(error.message).toContain('Rü');
  });

  it('reports the line of the first IL error for valid base64url that is not IL', () => {
    const error = firstError(`#rung=${platformBase64url('INPUTS A\nBOGUS X\n')}`);
    expect(error).toEqual({ line: 2, message: 'Unknown instruction "BOGUS".' });
  });

  it('decodes the same hash to equal results every time', () => {
    const hash = encodeShareHash(MINIMAL, MINIMAL_INVARIANT);
    expect(decodeShareHash(hash)).toEqual(decodeShareHash(hash));
    expect(decodeShareHash(hash)).toEqual({ ok: true, program: MINIMAL, invariant: MINIMAL_INVARIANT });
  });
});
