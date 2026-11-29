/**
 * Reference scan-cycle evaluator (`stepScanCycle`).
 *
 * Semantics (classic Allen-Bradley style, simplified):
 *   1. Validate the Program (cached) and the Input_Vector.
 *   2. Latch the Input_Image from the Input_Vector; it is constant for the rest of the scan.
 *   3. Evaluate Rungs top to bottom on a working copy of bits and timers, so a write by an
 *      earlier Rung is visible to every later Rung in the same scan.
 *   4. Within a Rung, evaluate the Contact_Network left to right (series = AND,
 *      Branch = OR, empty network = TRUE) exactly once, then execute every
 *      Output_Instruction in listed order against that single Rung_Condition.
 *
 * Every Contact is evaluated (no short-circuit) so the Rung_Trace_Snapshot records the
 * energization of every Contact in left-to-right, depth-first order.
 *
 * Pure, isomorphic TypeScript: no DOM, no Node built-ins, no clocks, no randomness.
 * The supplied Program, PLC_State, and Input_Vector are never mutated.
 *
 * Requirements: 2.2-2.10, 2.12, 3.1-3.6, 4.1-4.4, 5.1-5.4
 */

import { circuitDigest, getValidation } from './digest';
import { assertInputVector } from './state';
import type {
  Bit,
  BitSnapshot,
  CoilOp,
  ContactElement,
  ContactTrace,
  InputVector,
  OutputInstruction,
  OutputTrace,
  PlcState,
  Program,
  Rung,
  RungTraceEntry,
  ScanResult,
  SeriesPath,
  TagRef,
  TimerSnapshot,
  TimerState,
} from './types';

// ---------------------------------------------------------------------------
// Working state for one Scan_Cycle
// ---------------------------------------------------------------------------

/**
 * Mutable scratch state owned by a single `stepScanCycle` call. It is built from copies
 * of the caller's records, so mutating it never touches the supplied PLC_State.
 * TimerState values are immutable and replaced wholesale on write.
 */
interface WorkingState {
  readonly inputImage: Readonly<Record<string, Bit>>;
  readonly bits: Record<string, Bit>;
  readonly timers: Record<string, TimerState>;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function readTimer(work: WorkingState, name: string): TimerState {
  if (!hasOwn(work.timers, name)) {
    throw new Error(`PLC_State has no record for declared Timer "${name}".`);
  }
  // hasOwn guarantees presence; the index type is TimerState.
  return work.timers[name] as TimerState;
}

function readBitTag(work: WorkingState, name: string): Bit {
  if (!hasOwn(work.bits, name)) {
    throw new Error(`PLC_State has no value for declared bit tag "${name}".`);
  }
  return work.bits[name] as Bit;
}

/** Reads the current value of a TagRef: input image, working bit, or working Timer status bit. */
function readRef(work: WorkingState, ref: TagRef): Bit {
  if (ref.sort === 'timer') {
    return readTimer(work, ref.name)[ref.status];
  }
  if (hasOwn(work.inputImage, ref.name)) {
    return work.inputImage[ref.name] as Bit;
  }
  return readBitTag(work, ref.name);
}

// ---------------------------------------------------------------------------
// Contact network evaluation (left to right, depth first)
// ---------------------------------------------------------------------------

function evaluateElement(work: WorkingState, element: ContactElement, out: ContactTrace[]): boolean {
  if (element.type === 'contact') {
    const { kind, ref } = element.contact;
    const bitValue = readRef(work, ref);
    const energized = kind === 'XIC' ? bitValue === 1 : bitValue === 0;
    out.push({ kind, ref, bitValue, energized });
    return energized;
  }
  // Branch: TRUE when at least one parallel path is TRUE. Every path is evaluated so
  // every Contact is recorded.
  let any = false;
  for (const path of element.branch.paths) {
    if (evaluatePath(work, path, out)) {
      any = true;
    }
  }
  return any;
}

/** Series path: TRUE when every element is TRUE. Empty path is TRUE (Req 2.6). */
function evaluatePath(work: WorkingState, path: SeriesPath, out: ContactTrace[]): boolean {
  let all = true;
  for (const element of path.elements) {
    if (!evaluateElement(work, element, out)) {
      all = false;
    }
  }
  return all;
}

// ---------------------------------------------------------------------------
// Output instructions
// ---------------------------------------------------------------------------

/** OTE / OTL / OTU (Req 3.1-3.5). Last writer in program order wins (Req 3.6). */
function executeCoil(work: WorkingState, op: CoilOp, target: string, condition: boolean): OutputTrace {
  const beforeBit = readBitTag(work, target);
  let afterBit: Bit;
  switch (op) {
    case 'OTE':
      afterBit = condition ? 1 : 0;
      break;
    case 'OTL':
      afterBit = condition ? 1 : beforeBit;
      break;
    case 'OTU':
      afterBit = condition ? 0 : beforeBit;
      break;
  }
  work.bits[target] = afterBit;
  const before: BitSnapshot = { bit: beforeBit };
  const after: BitSnapshot = { bit: afterBit };
  return { op, target, before, after };
}

function timerSnapshot(t: TimerState): TimerSnapshot {
  return { EN: t.EN, TT: t.TT, DN: t.DN, acc: t.acc };
}

/**
 * TON timer-on-delay with discrete scan ticks (Req 4.1-4.4, 5.3). One Scan_Cycle = one tick.
 *
 * TRUE condition:  EN = 1, acc = min(acc + 1, preset), DN = (acc == preset), TT = EN && !DN.
 * FALSE condition: EN = TT = DN = 0, acc = 0.
 *
 * The previous TimerState is never mutated; a new record replaces it in the working copy.
 */
function executeTon(work: WorkingState, timer: string, condition: boolean): OutputTrace {
  const prev = readTimer(work, timer);
  let next: TimerState;
  if (condition) {
    const acc = Math.min(prev.acc + 1, prev.preset);
    const EN: Bit = 1;
    const DN: Bit = acc === prev.preset ? 1 : 0;
    const TT: Bit = EN === 1 && DN === 0 ? 1 : 0;
    next = { EN, TT, DN, acc, preset: prev.preset };
  } else {
    next = { EN: 0, TT: 0, DN: 0, acc: 0, preset: prev.preset };
  }
  work.timers[timer] = next;
  return { op: 'TON', target: timer, before: timerSnapshot(prev), after: timerSnapshot(next) };
}

function executeOutput(work: WorkingState, instr: OutputInstruction, condition: boolean): OutputTrace {
  if (instr.op === 'TON') {
    return executeTon(work, instr.timer, condition);
  }
  return executeCoil(work, instr.op, instr.target, condition);
}

// ---------------------------------------------------------------------------
// Rung and scan
// ---------------------------------------------------------------------------

function executeRung(work: WorkingState, rung: Rung, index: number): RungTraceEntry {
  const contacts: ContactTrace[] = [];
  // Computed once, before any output runs (Req 2.7).
  const condition = evaluatePath(work, rung.network.path, contacts);
  const outputs: OutputTrace[] = [];
  for (const instr of rung.outputs) {
    outputs.push(executeOutput(work, instr, condition));
  }
  return { index, id: rung.id, condition, contacts, outputs };
}

/**
 * Executes one Scan_Cycle and returns the next PLC_State, the Rung_Trace_Snapshot, and the
 * Circuit_Digest.
 *
 * @throws if the Program fails validation (message lists the error codes, Req 2.12), or if the
 *         Input_Vector omits a declared input tag or contains an undeclared one (Req 2.11).
 */
export function stepScanCycle(program: Program, state: PlcState, input: InputVector): ScanResult {
  const validation = getValidation(program);
  if (!validation.valid) {
    const codes = validation.errors.map((e) => e.code).join(', ');
    const details = validation.errors.map((e) => `${e.code}: ${e.message}`).join('; ');
    throw new Error(`Program failed validation [${codes}]: ${details}`);
  }
  assertInputVector(program, input);

  // Latch the Input_Image before evaluating any Rung (Req 2.3).
  const inputImage: Record<string, Bit> = {};
  for (const name of program.inputs) {
    inputImage[name] = input[name] as Bit;
  }

  const work: WorkingState = {
    inputImage,
    bits: { ...state.bits },
    timers: { ...state.timers },
  };

  const rungs: RungTraceEntry[] = [];
  program.rungs.forEach((rung, index) => {
    rungs.push(executeRung(work, rung, index));
  });

  const scan = state.scan + 1;
  const nextState: PlcState = {
    inputImage: work.inputImage,
    bits: work.bits,
    timers: work.timers,
    scan,
  };
  return {
    nextState,
    snapshot: { scan, rungs },
    digest: circuitDigest(program),
  };
}
