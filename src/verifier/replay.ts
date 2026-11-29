/**
 * Counterexample trace types and `replayTrace`.
 *
 * The trace types live here (not in `bfs.ts`) so that `blame.ts` and `bfs.ts` can both
 * import them without a circular dependency. `bfs.ts` re-exports them.
 *
 * `replayTrace` rebuilds every step through `stepScanCycle`, the reference evaluator,
 * starting from `createInitialState`. A trace is therefore fully determined by the
 * Program plus its Input_Vector sequence.
 *
 * Pure TypeScript: no DOM, no Node built-ins, no clocks, no randomness.
 *
 * Requirements: 9.1
 */

import { stepScanCycle } from '../plc/scan';
import { createInitialState } from '../plc/state';
import type { InputVector, PlcState, Program, RungTraceSnapshot } from '../plc/types';

/** One step of a Counterexample_Trace: the input applied, the resulting state, and telemetry. */
export interface TraceStep {
  readonly input: InputVector;
  readonly state: PlcState;
  readonly snapshot: RungTraceSnapshot;
}

/**
 * Ordered steps from the initial PLC_State. Step 0's `state` is the result of applying
 * the first Input_Vector to the initial state. An empty trace means no scans were run.
 */
export type CounterexampleTrace = readonly TraceStep[];

/**
 * Applies `inputs` in order via `stepScanCycle`, starting from `createInitialState(program)`,
 * and returns one TraceStep per Input_Vector (Req 9.1).
 *
 * @throws if the Program fails validation or an Input_Vector is malformed
 *         (propagated from `stepScanCycle`).
 */
export function replayTrace(program: Program, inputs: readonly InputVector[]): CounterexampleTrace {
  const steps: TraceStep[] = [];
  let state = createInitialState(program);
  for (const input of inputs) {
    const result = stepScanCycle(program, state, input);
    steps.push({ input, state: result.nextState, snapshot: result.snapshot });
    state = result.nextState;
  }
  return steps;
}
