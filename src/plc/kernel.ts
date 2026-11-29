/**
 * Compiled integer-slot kernel: the hot path for BFS model checking and fuzzing.
 *
 * The kernel has the same scan semantics as `stepScanCycle` in `scan.ts` but records no
 * telemetry and works on a flat `Int32Array` of slots:
 *
 *   [ inputs sorted by name | bits sorted by name | per Timer sorted by name: EN, TT, DN, acc ]
 *
 * Input slot order matches `sortedInputTags` (state.ts), so bit i of an `inputBits` integer is
 * the value of the i-th input tag in that order, the same convention as `enumerateInputVectors`.
 *
 * Scan semantics (identical to `stepScanCycle`):
 *   1. Latch the input image from `inputBits` into the input slots.
 *   2. Evaluate Rungs top to bottom; each Rung reads the slots as written by earlier Rungs.
 *   3. Compute each Rung_Condition once (series = AND, Branch = OR, empty = TRUE), then run
 *      the Rung's outputs in listed order: OTE/OTL/OTU on bit slots (last writer wins) and
 *      TON with discrete-tick rules.
 * The Program is compiled once into per-Rung closures (CSP-safe: no `eval`/`new Function`),
 * so a scan is one loop over those closures and performs no allocations.
 *
 * State_Key: mixed-radix encoding of the bit and Timer slots only (input image and scan counter
 * excluded). It is a `number` when the radix product is below 2^53, otherwise a decimal string
 * of the same positional value (computed with BigInt). Both are injective per Program.
 *
 * Pure, isomorphic TypeScript: no DOM, no Node built-ins, no clocks, no randomness.
 *
 * Requirements: 8.1, 8.5, 8.11
 */

import { buildSuccessorBatch, type SuccessorBatch } from './batch';
import { getValidation } from './digest';

export type { SuccessorBatch } from './batch';
import { sortedInputTags } from './state';
import type {
  Bit,
  InputVector,
  PlcState,
  Program,
  SeriesPath,
  TagRef,
  TimerState,
} from './types';

/** Bit and Timer values decoded from slots, shaped like the matching `PlcState` fields. */
export interface DecodedSlots {
  readonly inputImage: Readonly<Record<string, Bit>>;
  readonly bits: Readonly<Record<string, Bit>>;
  readonly timers: Readonly<Record<string, TimerState>>;
}

export interface CompiledKernel {
  /** Total number of slots (inputs + bits + 4 per Timer). */
  readonly slotCount: number;
  /** Number of leading input slots; the State_Key covers slots `inputCount..slotCount-1`. */
  readonly inputCount: number;
  /** Radix per slot: 2 for input, bit, EN, TT, DN slots; `preset + 1` for Timer acc slots. */
  readonly radices: readonly number[];
  /** Input tags in slot order (sorted by name). */
  readonly inputTags: readonly string[];
  /** Pure step: returns a new slot array for the next scan. `slots` is not modified. */
  step(slots: Int32Array, inputBits: number): Int32Array;
  /**
   * Allocation-free step: copies `src` into `dst`, then runs one scan on `dst`.
   * `src` and `dst` may be the same array. Returns `dst`.
   */
  stepInto(src: Int32Array, dst: Int32Array, inputBits: number): Int32Array;
  /** State_Key over bit and Timer slots (excludes the input image and scan counter). */
  encode(slots: Int32Array): number | string;
  /** Slots for `createInitialState(program)`: every slot 0. */
  initialSlots(): Int32Array;
  /** Decodes slots to input image, bit, and Timer records for comparison with a PlcState. */
  decodeSlots(slots: Int32Array): DecodedSlots;
  /** Encodes a PlcState's input image, bits, and Timers into slots (scan counter dropped). */
  slotsFromState(state: PlcState): Int32Array;
  /** Converts an InputVector into the `inputBits` integer used by `step`. */
  inputBitsFromVector(vector: InputVector): number;
  /**
   * Slot index holding the value of a TagRef (input tag, bit tag, or Timer status bit).
   * Plain tags resolve to the input slot first, then the bit slot, matching `stepScanCycle`.
   * @throws naming the tag if the Program does not declare it.
   */
  slotIndex(ref: TagRef): number;
  /**
   * Creates a bit-sliced batch that scans one source state under all `2^inputCount`
   * Input_Vectors at once (see `batch.ts`). Each call returns an independent batch.
   */
  createBatch(): SuccessorBatch;
}

// ---------------------------------------------------------------------------
// Compilation
// ---------------------------------------------------------------------------

const STATUS_OFFSET: Readonly<Record<'EN' | 'TT' | 'DN', number>> = { EN: 0, TT: 1, DN: 2 };

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface Layout {
  readonly slotOf: ReadonlyMap<string, number>; // input and bit tags
  readonly timerBase: ReadonlyMap<string, number>; // index of EN slot
}

function resolveRef(layout: Layout, ref: TagRef): number {
  if (ref.sort === 'timer') {
    const base = layout.timerBase.get(ref.name);
    if (base === undefined) throw new Error(`Kernel: unknown Timer "${ref.name}".`);
    return base + STATUS_OFFSET[ref.status];
  }
  const slot = layout.slotOf.get(ref.name);
  if (slot === undefined) throw new Error(`Kernel: unknown tag "${ref.name}".`);
  return slot;
}

// The Program compiles once into a tree of small closures (no `eval`/`new Function`, so it
// stays CSP-safe). Common shapes get dedicated closures: a series path of only contacts is
// checked against flat slot/expected-value arrays, short series and Branches are unrolled,
// and a Rung with one output is fused with its condition. A scan is then one loop over the
// per-Rung closures with no allocations and no instruction dispatch.

/** Rung_Condition (or sub-network) evaluator over slots. */
type Cond = (s: Int32Array) => boolean;
/** One compiled Rung: evaluates its condition once and runs its outputs in order. */
type RungFn = (s: Int32Array) => void;
/** One compiled output instruction acting on an already-computed Rung_Condition. */
type Action = (s: Int32Array, on: boolean) => void;

const TRUE_COND: Cond = () => true;
const FALSE_COND: Cond = () => false;

/** XIC is TRUE when the slot is 1; XIO is TRUE when the slot is 0. */
function contactCond(slot: number, kind: 'XIC' | 'XIO'): Cond {
  return kind === 'XIC' ? (s) => s[slot] === 1 : (s) => s[slot] === 0;
}

/** Series of contacts only: every slot must equal its expected value. */
function contactSeriesCond(slots: readonly number[], wants: readonly number[]): Cond {
  const n = slots.length;
  if (n === 1) return contactCond(slots[0] as number, wants[0] === 1 ? 'XIC' : 'XIO');
  if (n === 2) {
    const a = slots[0] as number;
    const b = slots[1] as number;
    const wa = wants[0] as number;
    const wb = wants[1] as number;
    return (s) => s[a] === wa && s[b] === wb;
  }
  if (n === 3) {
    const a = slots[0] as number;
    const b = slots[1] as number;
    const c = slots[2] as number;
    const wa = wants[0] as number;
    const wb = wants[1] as number;
    const wc = wants[2] as number;
    return (s) => s[a] === wa && s[b] === wb && s[c] === wc;
  }
  const sl = Int32Array.from(slots);
  const wl = Int32Array.from(wants);
  return (s) => {
    for (let i = 0; i < n; i++) {
      if (s[sl[i] as number] !== wl[i]) return false;
    }
    return true;
  };
}

/** AND over sub-conditions (a series path with at least one Branch). */
function allCond(conds: readonly Cond[]): Cond {
  if (conds.length === 1) return conds[0] as Cond;
  if (conds.length === 2) {
    const c0 = conds[0] as Cond;
    const c1 = conds[1] as Cond;
    return (s) => c0(s) && c1(s);
  }
  return (s) => {
    for (const c of conds) if (!c(s)) return false;
    return true;
  };
}

/** OR over sub-conditions (a Branch). */
function anyCond(conds: readonly Cond[]): Cond {
  if (conds.length === 1) return conds[0] as Cond;
  if (conds.length === 2) {
    const c0 = conds[0] as Cond;
    const c1 = conds[1] as Cond;
    return (s) => c0(s) || c1(s);
  }
  return (s) => {
    for (const c of conds) if (c(s)) return true;
    return false;
  };
}

/** Branch: OR over its paths; zero paths is FALSE (matches scan.ts). */
function compileBranch(layout: Layout, paths: readonly SeriesPath[]): Cond {
  if (paths.length === 0) return FALSE_COND;
  return anyCond(paths.map((p) => compilePath(layout, p)));
}

/**
 * Series path: AND over its elements; empty path is TRUE (Req 2.6). Evaluation order and
 * short-circuiting do not change the result because contacts have no side effects.
 */
function compilePath(layout: Layout, path: SeriesPath): Cond {
  const elements = path.elements;
  if (elements.length === 0) return TRUE_COND;
  // Each run of consecutive plain contacts folds into one flat check; order is kept.
  const conds: Cond[] = [];
  let slots: number[] = [];
  let wants: number[] = [];
  const flush = (): void => {
    if (slots.length > 0) conds.push(contactSeriesCond(slots, wants));
    slots = [];
    wants = [];
  };
  for (const element of elements) {
    if (element.type === 'contact') {
      slots.push(resolveRef(layout, element.contact.ref));
      wants.push(element.contact.kind === 'XIC' ? 1 : 0);
    } else {
      flush();
      conds.push(compileBranch(layout, element.branch.paths));
    }
  }
  flush();
  return allCond(conds);
}

/** TON with discrete-tick rules on the 4 slots starting at `en` (EN, TT, DN, acc). */
function runTon(s: Int32Array, en: number, preset: number, on: boolean): void {
  if (on) {
    const prev = s[en + 3] as number;
    const acc = prev + 1 < preset ? prev + 1 : preset;
    const done = acc === preset ? 1 : 0;
    s[en] = 1; // EN
    s[en + 1] = 1 - done; // TT = EN && !DN
    s[en + 2] = done; // DN
    s[en + 3] = acc;
  } else {
    s[en] = 0;
    s[en + 1] = 0;
    s[en + 2] = 0;
    s[en + 3] = 0;
  }
}

type ResolvedOutput =
  | { readonly op: 'OTE' | 'OTL' | 'OTU'; readonly slot: number }
  | { readonly op: 'TON'; readonly slot: number; readonly preset: number };

function resolveOutput(
  layout: Layout,
  presets: ReadonlyMap<string, number>,
  instr: Program['rungs'][number]['outputs'][number],
): ResolvedOutput {
  if (instr.op === 'TON') {
    const slot = layout.timerBase.get(instr.timer);
    const preset = presets.get(instr.timer);
    if (slot === undefined || preset === undefined) {
      throw new Error(`Kernel: unknown Timer "${instr.timer}".`);
    }
    return { op: 'TON', slot, preset };
  }
  const slot = layout.slotOf.get(instr.target);
  if (slot === undefined) throw new Error(`Kernel: unknown bit tag "${instr.target}".`);
  return { op: instr.op, slot };
}

function outputAction(out: ResolvedOutput): Action {
  const a = out.slot;
  switch (out.op) {
    case 'OTE':
      return (s, on) => {
        s[a] = on ? 1 : 0;
      };
    case 'OTL':
      return (s, on) => {
        if (on) s[a] = 1;
      };
    case 'OTU':
      return (s, on) => {
        if (on) s[a] = 0;
      };
    case 'TON': {
      const preset = out.preset;
      return (s, on) => runTon(s, a, preset, on);
    }
  }
}

/** A Rung with exactly one output: condition and output fused into one closure. */
function singleOutputRung(cond: Cond, out: ResolvedOutput): RungFn {
  const a = out.slot;
  switch (out.op) {
    case 'OTE':
      return (s) => {
        s[a] = cond(s) ? 1 : 0;
      };
    case 'OTL':
      return (s) => {
        if (cond(s)) s[a] = 1;
      };
    case 'OTU':
      return (s) => {
        if (cond(s)) s[a] = 0;
      };
    case 'TON': {
      const preset = out.preset;
      return (s) => runTon(s, a, preset, cond(s));
    }
  }
}

function compileRungs(layout: Layout, program: Program): readonly RungFn[] {
  const presets = new Map<string, number>();
  for (const t of program.timers) presets.set(t.name, t.preset);
  return program.rungs.map((rung): RungFn => {
    const cond = compilePath(layout, rung.network.path);
    const outs = rung.outputs.map((o) => resolveOutput(layout, presets, o));
    if (outs.length === 1) return singleOutputRung(cond, outs[0] as ResolvedOutput);
    // One Rung_Condition, computed before any output runs, drives every output (Req 2.7).
    const actions = outs.map(outputAction);
    return (s) => {
      const on = cond(s);
      for (const act of actions) act(s, on);
    };
  });
}

function buildKernel(program: Program): CompiledKernel {
  const validation = getValidation(program);
  if (!validation.valid) {
    const codes = validation.errors.map((e) => e.code).join(', ');
    throw new Error(`Program failed validation [${codes}]; cannot compile kernel.`);
  }

  const inputTags = sortedInputTags(program);
  const bitTags = [...program.bits].sort(compareNames);
  const timerDecls = [...program.timers].sort((a, b) => compareNames(a.name, b.name));

  const slotOf = new Map<string, number>();
  const timerBase = new Map<string, number>();
  const radices: number[] = [];
  inputTags.forEach((name, i) => {
    slotOf.set(name, i);
    radices.push(2);
  });
  const inputCount = inputTags.length;
  bitTags.forEach((name, i) => {
    slotOf.set(name, inputCount + i);
    radices.push(2);
  });
  let next = inputCount + bitTags.length;
  for (const t of timerDecls) {
    timerBase.set(t.name, next);
    radices.push(2, 2, 2, t.preset + 1);
    next += 4;
  }
  const slotCount = next;
  const layout: Layout = { slotOf, timerBase };

  const rungs = compileRungs(layout, program);
  const rungCount = rungs.length;

  // State_Key multipliers over slots inputCount..slotCount-1.
  let product = 1;
  const multipliers = new Float64Array(slotCount);
  for (let i = inputCount; i < slotCount; i++) {
    multipliers[i] = product;
    product *= radices[i] as number;
  }
  const numericKey = product < 2 ** 53;
  const bigRadices = numericKey ? [] : radices.map((r) => BigInt(r));

  function runScan(s: Int32Array, inputBits: number): void {
    for (let i = 0; i < inputCount; i++) {
      s[i] = (inputBits >>> i) & 1;
    }
    for (let r = 0; r < rungCount; r++) {
      (rungs[r] as RungFn)(s);
    }
  }

  function encode(slots: Int32Array): number | string {
    if (numericKey) {
      let key = 0;
      for (let i = inputCount; i < slotCount; i++) {
        key += (slots[i] as number) * (multipliers[i] as number);
      }
      return key;
    }
    let key = 0n;
    for (let i = slotCount - 1; i >= inputCount; i--) {
      key = key * (bigRadices[i] as bigint) + BigInt(slots[i] as number);
    }
    return key.toString(10);
  }

  function decodeSlots(slots: Int32Array): DecodedSlots {
    const inputImage: Record<string, Bit> = {};
    for (const name of program.inputs) {
      inputImage[name] = slots[slotOf.get(name) as number] === 1 ? 1 : 0;
    }
    const bits: Record<string, Bit> = {};
    for (const name of program.bits) {
      bits[name] = slots[slotOf.get(name) as number] === 1 ? 1 : 0;
    }
    const timers: Record<string, TimerState> = {};
    for (const t of program.timers) {
      const b = timerBase.get(t.name) as number;
      timers[t.name] = {
        EN: slots[b] === 1 ? 1 : 0,
        TT: slots[b + 1] === 1 ? 1 : 0,
        DN: slots[b + 2] === 1 ? 1 : 0,
        acc: slots[b + 3] as number,
        preset: t.preset,
      };
    }
    return { inputImage, bits, timers };
  }

  function slotsFromState(state: PlcState): Int32Array {
    const s = new Int32Array(slotCount);
    for (const [name, slot] of slotOf) {
      const value = slot < inputCount ? state.inputImage[name] : state.bits[name];
      s[slot] = value === 1 ? 1 : 0;
    }
    for (const [name, b] of timerBase) {
      const t = state.timers[name];
      if (t === undefined) throw new Error(`PLC_State has no record for declared Timer "${name}".`);
      s[b] = t.EN;
      s[b + 1] = t.TT;
      s[b + 2] = t.DN;
      s[b + 3] = t.acc;
    }
    return s;
  }

  function inputBitsFromVector(vector: InputVector): number {
    let m = 0;
    for (let i = 0; i < inputCount; i++) {
      if (vector[inputTags[i] as string] === 1) m |= 1 << i;
    }
    return m;
  }

  return {
    slotCount,
    inputCount,
    radices,
    inputTags,
    step(slots, inputBits) {
      const dst = slots.slice();
      runScan(dst, inputBits);
      return dst;
    },
    stepInto(src, dst, inputBits) {
      if (src !== dst) {
        // A plain loop beats TypedArray#set for the short slot vectors used here.
        for (let i = 0; i < slotCount; i++) dst[i] = src[i] as number;
      }
      runScan(dst, inputBits);
      return dst;
    },
    encode,
    initialSlots: () => new Int32Array(slotCount),
    decodeSlots,
    slotsFromState,
    inputBitsFromVector,
    slotIndex: (ref) => resolveRef(layout, ref),
    createBatch: () =>
      buildSuccessorBatch({
        program,
        slotCount,
        inputCount,
        bitSlot: slotOf,
        timerBase,
        resolve: (ref) => resolveRef(layout, ref),
        multipliers: numericKey ? multipliers : null,
      }),
  };
}

const kernelCache = new WeakMap<Program, CompiledKernel>();

/**
 * Compiles (and memoizes per Program object) the integer-slot kernel.
 * @throws if the Program fails validation.
 */
export function compileKernel(program: Program): CompiledKernel {
  let kernel = kernelCache.get(program);
  if (kernel === undefined) {
    kernel = buildKernel(program);
    kernelCache.set(program, kernel);
  }
  return kernel;
}
