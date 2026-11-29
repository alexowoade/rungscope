/**
 * Fuzzer: `fuzzProgram`, a seeded `fast-check` adversarial search for violating Input_Vector
 * sequences, with shrinking.
 *
 * How a run works:
 * - A generated case is a sequence of 1..maxLen Input_Vectors, each encoded as an integer
 *   `m` in `0..2^n-1` (bit i of m is the i-th input tag sorted by name, the kernel and BFS
 *   convention). Integers shrink toward 0 (all inputs FALSE) and arrays shrink toward shorter
 *   sequences, which gives small, readable reproductions.
 * - The predicate runs the sequence on the compiled kernel from the initial state and fails at
 *   the first scan whose resulting state violates the Invariant (same slot predicate as BFS).
 * - fast-check 4.11 only fills `RunDetails.failures` in verbose mode, so the predicate records
 *   the first failing case itself, before shrinking starts (Req 12.3). The shrunk case comes
 *   from `RunDetails.counterexample`.
 * - Both the initial and the shrunk sequences are truncated at their first violating scan.
 *   Lengths are measured after truncation.
 * - The reported trace is rebuilt with `replayTrace`, so every step comes from the reference
 *   evaluator `stepScanCycle` (Req 12.4), and is cross-checked to end in a violation.
 *
 * Shrink monotonicity (Req 12.6): fast-check minimizes the whole array, not the position of the
 * first violation, so a shrunk array can in principle violate later than the initial case did.
 * When that happens the truncated initial case is reported as the shrunk case, which keeps
 * `shrunkLength <= initialLength` without changing any other result.
 *
 * Violation in the initial state: every sequence fails before its first scan matters. The
 * result is `VIOLATION` with `runs: 0`, both lengths 0, and an empty trace, without calling
 * fast-check (consistent with BFS returning a depth-0 violation).
 *
 * Determinism (Req 12.8, 14.3): the only randomness is the supplied seed. Every run passes an
 * explicit `seed` and `numRuns` and never sets `interruptAfterTimeLimit`, so no wall-clock value
 * affects the result. The Fuzz_Result has no timing field.
 *
 * Pure, isomorphic TypeScript: no DOM, no Node built-ins, no clocks, no `Math.random`.
 *
 * Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.8, 12.9, 14.3
 */

import fc from 'fast-check';
import { getValidation } from '../plc/digest';
import { compileKernel, type CompiledKernel } from '../plc/kernel';
import type { Bit, InputVector, Program } from '../plc/types';
import type { ValidationError } from '../plc/validate';
import { compileInvariant, type SlotPredicate } from './bfs';
import { evaluateInvariant, validateInvariant, type Invariant } from './invariant';
import { replayTrace, type CounterexampleTrace } from './replay';

export type FuzzOutcome = 'VIOLATION' | 'NO_VIOLATION_FOUND';

/** Fuzz_Result (Req 12.4, 12.5). Lengths and trace are present exactly when outcome is VIOLATION. */
export interface FuzzResult {
  readonly ok: true;
  readonly outcome: FuzzOutcome;
  readonly seed: number;
  /** Runs executed: up to and including the first failing run, or all runs when none failed. */
  readonly runs: number;
  /** Scan_Cycles up to and including the first violating scan of the first failing case. */
  readonly initialLength?: number;
  /** Same measure for the shrunk case; always `<= initialLength`. */
  readonly shrunkLength?: number;
  /** Shrunk Counterexample_Trace, truncated at the first violating scan, rebuilt via replayTrace. */
  readonly trace?: CounterexampleTrace;
}

export interface FuzzErrorResult {
  readonly ok: false;
  readonly errors: readonly ValidationError[];
}

export interface FuzzConfig {
  /** fast-check seed; the only randomness source. */
  readonly seed: number;
  /** Number of generated cases (default 200). */
  readonly runs?: number;
  /** Maximum Input_Vector sequence length (default 15). */
  readonly maxLen?: number;
}

/** Defaults when the caller omits `runs` or `maxLen` (Req 12.2). */
export const DEFAULT_FUZZ_RUNS = 200;
export const DEFAULT_FUZZ_MAX_LEN = 15;

function resolveConfig(config: FuzzConfig): { seed: number; runs: number; maxLen: number } {
  const seed = config.seed;
  const runs = config.runs ?? DEFAULT_FUZZ_RUNS;
  const maxLen = config.maxLen ?? DEFAULT_FUZZ_MAX_LEN;
  if (!Number.isSafeInteger(seed)) {
    throw new RangeError(`seed must be an integer, got ${String(seed)}.`);
  }
  if (!Number.isSafeInteger(runs) || runs < 1) {
    throw new RangeError(`runs must be a positive integer, got ${String(runs)}.`);
  }
  if (!Number.isSafeInteger(maxLen) || maxLen < 1) {
    throw new RangeError(`maxLen must be a positive integer, got ${String(maxLen)}.`);
  }
  return { seed, runs, maxLen };
}

/**
 * Number of scans up to and including the first violating one, or 0 if no scan violates.
 * Uses two scratch buffers so the predicate allocates nothing per scan.
 */
function firstViolationLength(
  kernel: CompiledKernel,
  holds: SlotPredicate,
  seq: readonly number[],
  a: Int32Array,
  b: Int32Array,
): number {
  a.fill(0); // initial state: every slot 0
  let src = a;
  let dst = b;
  for (let i = 0; i < seq.length; i++) {
    kernel.stepInto(src, dst, seq[i] as number);
    if (!holds(dst)) return i + 1;
    const t = src;
    src = dst;
    dst = t;
  }
  return 0;
}

function inputVectorFromBits(tags: readonly string[], m: number): InputVector {
  const v: Record<string, Bit> = {};
  for (let i = 0; i < tags.length; i++) {
    v[tags[i] as string] = ((m >>> i) & 1) === 1 ? 1 : 0;
  }
  return v;
}

/**
 * Fuzzes `program` against `invariant` with `fast-check` (Req 12).
 *
 * Returns `{ ok: false, errors }` without fuzzing if the Program fails validation or the
 * Invariant references an undeclared tag (Req 12.9).
 *
 * @throws RangeError if `seed`, `runs`, or `maxLen` is not an integer in range.
 */
export function fuzzProgram(
  program: Program,
  invariant: Invariant,
  config: FuzzConfig,
): FuzzResult | FuzzErrorResult {
  const programCheck = getValidation(program);
  const invariantCheck = validateInvariant(program, invariant);
  const errors: ValidationError[] = [];
  if (!programCheck.valid) errors.push(...programCheck.errors);
  if (!invariantCheck.valid) errors.push(...invariantCheck.errors);
  if (errors.length > 0) return { ok: false, errors };

  const { seed, runs, maxLen } = resolveConfig(config);
  const kernel = compileKernel(program);
  const { holds } = compileInvariant(invariant, kernel);

  if (!holds(kernel.initialSlots())) {
    return { ok: true, outcome: 'VIOLATION', seed, runs: 0, initialLength: 0, shrunkLength: 0, trace: [] };
  }

  const bufA = new Int32Array(kernel.slotCount);
  const bufB = new Int32Array(kernel.slotCount);
  const maxInput = 2 ** kernel.inputCount - 1;
  const sequences = fc.array(fc.integer({ min: 0, max: maxInput }), {
    minLength: 1,
    maxLength: maxLen,
  });

  // First failing case, captured before shrinking starts (truncated at its first violation).
  let initial: readonly number[] | undefined;
  const property = fc.property(sequences, (seq) => {
    const len = firstViolationLength(kernel, holds, seq, bufA, bufB);
    if (len === 0) return true;
    if (initial === undefined) initial = seq.slice(0, len);
    return false;
  });

  const details = fc.check(property, { seed, numRuns: runs });

  if (!details.failed) {
    return { ok: true, outcome: 'NO_VIOLATION_FOUND', seed, runs: details.numRuns };
  }
  const counterexample = details.counterexample;
  if (initial === undefined || counterexample === null) {
    // Only reachable if the predicate threw, which the kernel never does for a valid Program.
    throw new Error(`Fuzzer: fast-check failed without a counterexample: ${String(details.errorInstance)}`);
  }

  const shrunkFull = counterexample[0];
  const shrunkLen = firstViolationLength(kernel, holds, shrunkFull, bufA, bufB);
  const shrunk =
    shrunkLen > 0 && shrunkLen <= initial.length ? shrunkFull.slice(0, shrunkLen) : initial;

  const inputs = shrunk.map((m) => inputVectorFromBits(kernel.inputTags, m));
  const trace = replayTrace(program, inputs);
  const finalState = trace[trace.length - 1]?.state;
  if (finalState === undefined || evaluateInvariant(invariant, finalState)) {
    throw new Error('Internal error: kernel and stepScanCycle disagree on the fuzz counterexample.');
  }

  return {
    ok: true,
    outcome: 'VIOLATION',
    seed,
    runs: details.numRuns,
    initialLength: initial.length,
    shrunkLength: shrunk.length,
    trace,
  };
}
