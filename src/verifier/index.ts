/**
 * Public API of the verifier (pure TypeScript, no DOM).
 *
 * Exported: Invariant construction, evaluation, rendering, and validation; the bounded BFS
 * model checker and its receipt types; counterexample replay; blame analysis; the fast-check
 * fuzzer; and the injectable clock.
 *
 * Internal (not re-exported): `compileInvariant` and its `CompiledInvariant` / `SlotPredicate`
 * types (kernel-slot predicates used only by BFS and the fuzzer), and `blamedTagRefs` (a step
 * inside `analyzeBlame`).
 *
 * Requirements: 14.1, 14.4
 */

export {
  evaluateInvariant,
  formatTagRef,
  invariantTagRefs,
  renderInvariant,
  validateInvariant,
} from './invariant';
export type { Invariant } from './invariant';

export { DEFAULT_BOUNDS, verifyProgramBFS } from './bfs';
export type {
  BfsBounds,
  BfsErrorResult,
  BfsResult,
  BfsSuccess,
  BoundHit,
  Verdict,
  VerificationReceipt,
} from './bfs';

export { replayTrace } from './replay';
export type { CounterexampleTrace, TraceStep } from './replay';

export { analyzeBlame } from './blame';
export type { BlameEntry, BlameReport } from './blame';

export { DEFAULT_FUZZ_MAX_LEN, DEFAULT_FUZZ_RUNS, fuzzProgram } from './fuzz';
export type { FuzzConfig, FuzzErrorResult, FuzzOutcome, FuzzResult } from './fuzz';

export { defaultClock } from './clock';
export type { Clock } from './clock';

export { buildFaultedProgram, faultCases, runFmeaSweep } from './fmea';
export type { FaultCase, FaultMatrixRow, FmeaResult } from './fmea';
