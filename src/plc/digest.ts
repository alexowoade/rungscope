/**
 * Circuit_Digest and per-Program memoization.
 *
 * `circuitDigest(program) = sha256Hex(utf8Encode(serializeProgram(program)))`.
 *
 * Programs are treated as immutable values. The validation result, canonical string,
 * and digest are cached in a WeakMap keyed by the Program object, so repeated calls
 * (for example `stepScanCycle` on every scan) do not re-validate or re-hash. The cache
 * never mutates the Program, and entries are collected with the Program.
 *
 * Pure TypeScript, no DOM, no Node built-ins.
 *
 * Requirements: 6.5, 6.6, 2.8
 */

import { serializeProgram } from './canonical';
import { sha256Hex } from './sha256';
import type { Program } from './types';
import { utf8Encode } from './utf8';
import { validateProgram, type ValidationResult } from './validate';

interface ProgramCacheEntry {
  validation?: ValidationResult;
  canonical?: string;
  digest?: string;
}

const cache = new WeakMap<Program, ProgramCacheEntry>();

function entryFor(program: Program): ProgramCacheEntry {
  let entry = cache.get(program);
  if (entry === undefined) {
    entry = {};
    cache.set(program, entry);
  }
  return entry;
}

/** Cached `validateProgram` result for this Program object. */
export function getValidation(program: Program): ValidationResult {
  const entry = entryFor(program);
  if (entry.validation === undefined) {
    entry.validation = validateProgram(program);
  }
  return entry.validation;
}

/** Cached canonical serialization for this Program object. */
export function getCanonical(program: Program): string {
  const entry = entryFor(program);
  if (entry.canonical === undefined) {
    entry.canonical = serializeProgram(program);
  }
  return entry.canonical;
}

/** SHA-256 of the UTF-8 canonical serialization, as 64 lowercase hex characters. Cached. */
export function circuitDigest(program: Program): string {
  const entry = entryFor(program);
  if (entry.digest === undefined) {
    entry.digest = sha256Hex(utf8Encode(getCanonical(program)));
  }
  return entry.digest;
}
