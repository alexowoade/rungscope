/**
 * Share_Codec: `#rung=<unpadded base64url of the UTF-8 IL text>[&presetId=<Preset id>]`.
 *
 * Pure functions over strings. The only IL parser and serializer is `src/plc/iecIl.ts`; this
 * module adds the URL-safe transport. No DOM, no `location`, no clipboard, no network. The impure
 * steps (reading the hash, `history.replaceState`, clipboard) live in `app.ts`.
 *
 * `presetId` is optional and only a hint for which Preset (plant mimic, mapping, hazard text) the
 * circuit belongs to; the circuit itself is always the `rung` value. Links without it (every link
 * made before it existed) still decode, and the session infers the Preset from the circuit.
 *
 * Requirements: 9.1, 9.2, 9.3, 9.9
 */

import { parseIlToCircuit, serializeCircuitToIl, utf8Encode, type Program } from '../plc';
import type { Invariant } from '../verifier';

export const SHARE_HASH_PREFIX = '#rung=';

/** Hash parameter carrying the Preset id hint. */
export const SHARE_PRESET_PARAM = 'presetId';

/** Shape of a Preset id (`meta.id`); anything else in the hash is ignored, never interpolated. */
const PRESET_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface ShareDecodeError {
  readonly line: number;
  readonly message: string;
}

export type ShareDecodeResult =
  | {
      readonly ok: true;
      readonly program: Program;
      readonly invariant: Invariant;
      /** Present only when the link carries a well-formed `presetId`. */
      readonly presetId?: string;
    }
  | { readonly ok: false; readonly errors: readonly ShareDecodeError[] };

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64urlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += ALPHABET.charAt((n >> 18) & 63) + ALPHABET.charAt((n >> 12) & 63);
    if (i + 1 < bytes.length) out += ALPHABET.charAt((n >> 6) & 63);
    if (i + 2 < bytes.length) out += ALPHABET.charAt(n & 63);
  }
  return out;
}

/** Returns undefined for characters outside the alphabet or an impossible length. */
function base64urlDecode(text: string): Uint8Array | undefined {
  if (text.length % 4 === 1) return undefined;
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of text) {
    const value = ALPHABET.indexOf(ch);
    if (value < 0) return undefined;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  // Canonical form: leftover bits must be zero, so every payload has exactly one spelling.
  if (acc !== 0) return undefined;
  return Uint8Array.from(bytes);
}

/** Strict UTF-8 decoder; undefined on any malformed, overlong, or surrogate sequence. */
function utf8Decode(bytes: Uint8Array): string | undefined {
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i] ?? 0;
    let cp: number;
    let extra: number;
    let min: number;
    if (b < 0x80) {
      cp = b;
      extra = 0;
      min = 0;
    } else if (b >= 0xc2 && b < 0xe0) {
      cp = b & 0x1f;
      extra = 1;
      min = 0x80;
    } else if (b >= 0xe0 && b < 0xf0) {
      cp = b & 0x0f;
      extra = 2;
      min = 0x800;
    } else if (b >= 0xf0 && b < 0xf5) {
      cp = b & 0x07;
      extra = 3;
      min = 0x10000;
    } else {
      return undefined;
    }
    for (let k = 1; k <= extra; k++) {
      const c = bytes[i + k];
      if (c === undefined || (c & 0xc0) !== 0x80) return undefined;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
    out += String.fromCodePoint(cp);
    i += extra + 1;
  }
  return out;
}

/**
 * `#rung=` + unpadded base64url of the UTF-8 IL text, INVARIANT header included (Req 9.1),
 * followed by `&presetId=<id>` when a well-formed `presetId` is given.
 */
export function encodeShareHash(program: Program, invariant: Invariant, presetId?: string): string {
  const hash = SHARE_HASH_PREFIX + base64urlEncode(utf8Encode(serializeCircuitToIl(program, invariant)));
  return presetId !== undefined && PRESET_ID_PATTERN.test(presetId)
    ? `${hash}&${SHARE_PRESET_PARAM}=${presetId}`
    : hash;
}

/** Decodes a hash string such as `#rung=...[&presetId=...]`. Never throws (Req 9.2, 9.7). */
export function decodeShareHash(hash: string): ShareDecodeResult {
  const fail = (message: string): ShareDecodeResult => ({ ok: false, errors: [{ line: 1, message }] });
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const parts = body.split('&');
  const pair = parts.find((part) => part.startsWith('rung='));
  if (pair === undefined) return fail('Share link has no "rung=" value.');
  const bytes = base64urlDecode(pair.slice('rung='.length));
  if (bytes === undefined) return fail('Share link is not valid base64url.');
  const text = utf8Decode(bytes);
  if (text === undefined) return fail('Share link does not contain valid UTF-8 text.');
  const parsed = parseIlToCircuit(text);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  const presetPrefix = `${SHARE_PRESET_PARAM}=`;
  const presetId = parts.find((part) => part.startsWith(presetPrefix))?.slice(presetPrefix.length);
  return presetId !== undefined && PRESET_ID_PATTERN.test(presetId)
    ? { ok: true, program: parsed.program, invariant: parsed.invariant, presetId }
    : { ok: true, program: parsed.program, invariant: parsed.invariant };
}
