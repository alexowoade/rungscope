/**
 * Initial PLC_State construction and Input_Vector helpers.
 *
 * Pure, isomorphic TypeScript: no DOM, no Node built-ins, no randomness.
 * Tag ordering uses plain code-unit comparison (never `localeCompare`) so results
 * are identical in every runtime.
 *
 * Requirements: 2.1, 2.11, 8.4
 */

import type { Bit, InputVector, PlcState, Program, TimerState } from './types';

/** Deterministic code-unit string comparison. */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Returns the declared input tags sorted by name (code-unit order). */
export function sortedInputTags(program: Program): readonly string[] {
  return [...program.inputs].sort(compareNames);
}

/**
 * Creates the initial PLC_State: every input, bit tag, and Timer EN/TT/DN is 0,
 * every Timer acc is 0, and the scan counter is 0 (Req 2.1).
 */
export function createInitialState(program: Program): PlcState {
  const inputImage: Record<string, Bit> = {};
  for (const name of program.inputs) {
    inputImage[name] = 0;
  }
  const bits: Record<string, Bit> = {};
  for (const name of program.bits) {
    bits[name] = 0;
  }
  const timers: Record<string, TimerState> = {};
  for (const timer of program.timers) {
    timers[timer.name] = { EN: 0, TT: 0, DN: 0, acc: 0, preset: timer.preset };
  }
  return { inputImage, bits, timers, scan: 0 };
}

/**
 * Throws if the Input_Vector omits a declared input tag, contains an undeclared tag,
 * or assigns a value other than 0 or 1. The error message names the offending tag (Req 2.11).
 * Checks run in a fixed order (declared tags sorted by name, then extra keys sorted by name)
 * so the reported tag is deterministic.
 */
export function assertInputVector(program: Program, v: InputVector): void {
  const declared = new Set<string>(program.inputs);
  for (const name of sortedInputTags(program)) {
    if (!Object.prototype.hasOwnProperty.call(v, name)) {
      throw new Error(`Input vector omits declared input tag "${name}".`);
    }
    const value: unknown = v[name];
    if (value !== 0 && value !== 1) {
      throw new Error(`Input vector assigns invalid value ${String(value)} to input tag "${name}"; expected 0 or 1.`);
    }
  }
  const extras = Object.keys(v)
    .filter((key) => !declared.has(key))
    .sort(compareNames);
  const firstExtra = extras[0];
  if (firstExtra !== undefined) {
    throw new Error(`Input vector contains undeclared input tag "${firstExtra}".`);
  }
}

/**
 * Enumerates all 2^n Input_Vectors in ascending binary order (Req 8.4).
 * Input tags are sorted by name into positions 0..n-1; for m in 0..2^n-1,
 * bit i of m is the value of tag i.
 */
export function enumerateInputVectors(program: Program): readonly InputVector[] {
  const tags = sortedInputTags(program);
  const count = 2 ** tags.length;
  const vectors: InputVector[] = [];
  for (let m = 0; m < count; m++) {
    const vector: Record<string, Bit> = {};
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      if (tag !== undefined) {
        vector[tag] = ((m >> i) & 1) === 1 ? 1 : 0;
      }
    }
    vectors.push(vector);
  }
  return vectors;
}
