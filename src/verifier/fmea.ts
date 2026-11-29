/**
 * Single-point sensor fault sweep (FMEA): every external input pinned stuck-at-0 (open wire)
 * and stuck-at-1 (welded switch), each checked with the unchanged bounded BFS.
 *
 * Fault injection rewrites only the contact networks of the Program. A contact on the faulted
 * input that is TRUE at the stuck value is removed from its series path (Constant_TRUE for an
 * empty path); any other contact on it becomes a zero-path Branch (Constant_FALSE). Declarations,
 * rung ids and order, outputs, and the Invariant are untouched, so the Invariant keeps reading
 * the real input, which is the point: the plant can differ from what the controller sees.
 *
 * Pure TypeScript: no DOM, no clocks of its own, no randomness.
 *
 * Requirements: 5.1-5.11, 10.1, 10.2
 */

import type { ContactElement, Program, SeriesPath } from '../plc/types';
import type { ValidationError } from '../plc/validate';
import {
  DEFAULT_BOUNDS,
  verifyProgramBFS,
  type BfsBounds,
  type BoundHit,
  type CounterexampleTrace,
  type Verdict,
} from './bfs';
import type { Invariant } from './invariant';

export interface FaultCase {
  readonly input: string;
  readonly stuck: 0 | 1;
}

export interface FaultMatrixRow extends FaultCase {
  readonly verdict: Verdict;
  readonly depthReached: number;
  readonly exploredStates: number;
  readonly boundHit: BoundHit;
  readonly truncated: boolean;
  /** Wall-clock time of this case; excluded from determinism comparisons. */
  readonly elapsedMs: number;
  /** Present exactly when `verdict === 'VIOLATION'`. */
  readonly counterexample?: CounterexampleTrace;
  /** Present exactly when `verdict === 'VIOLATION'`. */
  readonly faultedProgram?: Program;
  readonly wiringGuidance: string;
}

export type FmeaResult =
  | { readonly ok: true; readonly rows: readonly FaultMatrixRow[] }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** Constant_FALSE: a Branch with no paths evaluates FALSE in every evaluator. */
function constantFalse(): ContactElement {
  return { type: 'branch', branch: { paths: [] } };
}

function rewriteSeries(path: SeriesPath, fault: FaultCase): SeriesPath {
  const elements: ContactElement[] = [];
  for (const element of path.elements) {
    if (element.type === 'branch') {
      elements.push({
        type: 'branch',
        branch: { paths: element.branch.paths.map((p) => rewriteSeries(p, fault)) },
      });
      continue;
    }
    const { kind, ref } = element.contact;
    if (ref.sort !== 'tag' || ref.name !== fault.input) {
      elements.push(element);
    } else if ((kind === 'XIC') !== (fault.stuck === 1)) {
      elements.push(constantFalse());
    }
    // else: TRUE at the stuck value, so the contact drops out of the AND series.
  }
  return { elements };
}

/** Pure AST transform; never mutates `program` (Req 5.2, 5.3). */
export function buildFaultedProgram(program: Program, fault: FaultCase): Program {
  return {
    inputs: program.inputs,
    bits: program.bits,
    timers: program.timers,
    rungs: program.rungs.map((rung) => ({
      id: rung.id,
      network: { path: rewriteSeries(rung.network.path, fault) },
      outputs: rung.outputs,
    })),
  };
}

const NO_CHANGE_GUIDANCE = 'No wiring change required: the invariant holds under this fault.';

function guidanceFor(fault: FaultCase): string {
  const wiring = fault.stuck === 0 ? 'normally-closed' : 'normally-open';
  return (
    `Stuck-at-${String(fault.stuck)} on "${fault.input}" defeats the invariant. ` +
    `Wire ${fault.input} as a ${wiring} contact (so a broken wire reads the safe value) ` +
    'or add a redundant, diversely-wired sensor.'
  );
}

/** Fault cases in report order: input declaration order, stuck-at-0 before stuck-at-1 (Req 5.1). */
export function faultCases(program: Program): readonly FaultCase[] {
  const cases: FaultCase[] = [];
  for (const input of program.inputs) {
    cases.push({ input, stuck: 0 }, { input, stuck: 1 });
  }
  return cases;
}

/**
 * Runs the sweep: one unchanged `verifyProgramBFS` call per fault case (Req 5.4, 5.5).
 * Returns the verifier's validation errors instead of rows when the Circuit itself is invalid.
 */
export function runFmeaSweep(
  program: Program,
  invariant: Invariant,
  bounds: Partial<BfsBounds> = DEFAULT_BOUNDS,
): FmeaResult {
  const rows: FaultMatrixRow[] = [];
  for (const fault of faultCases(program)) {
    const faulted = buildFaultedProgram(program, fault);
    const result = verifyProgramBFS(faulted, invariant, bounds);
    if (!result.ok) return { ok: false, errors: result.errors };
    const { receipt, trace } = result;
    const base = {
      input: fault.input,
      stuck: fault.stuck,
      verdict: receipt.verdict,
      depthReached: receipt.depthReached,
      exploredStates: receipt.exploredStates,
      boundHit: receipt.boundHit,
      truncated: receipt.truncated,
      elapsedMs: receipt.elapsedMs,
    };
    rows.push(
      receipt.verdict === 'VIOLATION'
        ? { ...base, counterexample: trace, faultedProgram: faulted, wiringGuidance: guidanceFor(fault) }
        : { ...base, wiringGuidance: NO_CHANGE_GUIDANCE },
    );
  }
  return { ok: true, rows };
}
