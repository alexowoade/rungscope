import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/plc/sha256';
import { utf8Encode } from '../../src/plc/utf8';

// Reference digests from NIST FIPS 180-4 example values.
describe('sha256Hex (FIPS 180-4 reference vectors)', () => {
  it('hashes the empty string', () => {
    expect(sha256Hex(utf8Encode(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('hashes "abc"', () => {
    expect(sha256Hex(utf8Encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('hashes the 448-bit two-block message', () => {
    expect(
      sha256Hex(utf8Encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')),
    ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  });

  it('returns 64 lowercase hex characters', () => {
    expect(sha256Hex(utf8Encode('RungScope'))).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('utf8Encode', () => {
  it('encodes ASCII as single bytes', () => {
    expect(Array.from(utf8Encode('Az0~'))).toEqual([0x41, 0x7a, 0x30, 0x7e]);
  });

  it('encodes a 2-byte character (U+00E9)', () => {
    expect(Array.from(utf8Encode('\u00e9'))).toEqual([0xc3, 0xa9]);
  });

  it('encodes a 3-byte character (U+20AC)', () => {
    expect(Array.from(utf8Encode('\u20ac'))).toEqual([0xe2, 0x82, 0xac]);
  });

  it('encodes a surrogate pair as one 4-byte sequence (U+1F600)', () => {
    expect(Array.from(utf8Encode('\u{1F600}'))).toEqual([0xf0, 0x9f, 0x98, 0x80]);
  });

  it('replaces a lone surrogate with U+FFFD', () => {
    expect(Array.from(utf8Encode('\ud800'))).toEqual([0xef, 0xbf, 0xbd]);
  });
});
